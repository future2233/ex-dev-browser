const MANIFEST = chrome.runtime && typeof chrome.runtime.getManifest === 'function'
  ? chrome.runtime.getManifest()
  : {};
const EXTENSION_VERSION = MANIFEST.version || '1.0.0';
const MANIFEST_VERSION = Number(MANIFEST.manifest_version) || 3;
const IS_MV2 = MANIFEST_VERSION === 2;
const ALARM_NAME = 'ex-dev-watchdog';
const STORAGE_KEY = 'exDevConfig';
const MAX_LOGS = 40;
const MAX_WEB_REQUESTS_PER_TAB = 200;

function callChrome(target, methodName, ...args) {
  const fn = target && target[methodName];
  if (typeof fn !== 'function') {
    return Promise.reject(new Error(`Chrome API "${methodName}" is unavailable`));
  }
  // Preserve native MV3 Promise path untouched on Chrome 116+
  if (!IS_MV2) {
    return Promise.resolve().then(() => fn.apply(target, args));
  }
  // MV2 (Chrome 80/90/102 / QiAnXin): chrome.* APIs rely on callback + runtime.lastError
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(res);
    };
    const callback = (result) => {
      const lastErr = chrome.runtime && chrome.runtime.lastError;
      if (lastErr) {
        finish(new Error(lastErr.message || String(lastErr)));
      } else {
        finish(null, result);
      }
    };
    try {
      const maybePromise = fn.call(target, ...args, callback);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((res) => finish(null, res), (err) => finish(err));
      }
    } catch (err) {
      finish(err);
    }
  });
}

function getActionApi() {
  return chrome.action || chrome.browserAction || null;
}

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 19366,
  token: '',
  enabled: true
};

let config = { ...DEFAULT_CONFIG };
let ws = null;
let connectionState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected'
let lastError = '';
let reconnectTimer = null;
let heartbeatTimer = null;
let reconnectAttempts = 0;
let actionLogs = [];
let workerWindowId = null;

// Passive chrome.webRequest per-tab ring buffer (no debugger permission required)
const webRequestsByTab = new Map();
const webRequestById = new Map();

function getTabWebRequests(tabId) {
  let list = webRequestsByTab.get(tabId);
  if (!list) {
    list = [];
    webRequestsByTab.set(tabId, list);
  }
  return list;
}

function setupWebRequestListeners() {
  if (!chrome.webRequest) return;
  const filter = { urls: ['<all_urls>'] };

  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (typeof details.tabId !== 'number' || details.tabId < 0) return;
    const entry = {
      requestId: details.requestId,
      tabId: details.tabId,
      frameId: details.frameId,
      method: details.method,
      url: details.url,
      type: details.type,
      startedAt: Math.round(details.timeStamp),
      durationMs: null,
      statusCode: null,
      statusLine: '',
      fromCache: false,
      ip: null,
      error: null,
      responseHeaders: {}
    };
    const list = getTabWebRequests(details.tabId);
    list.push(entry);
    webRequestById.set(details.requestId, entry);
    if (list.length > MAX_WEB_REQUESTS_PER_TAB) {
      const removed = list.splice(0, list.length - MAX_WEB_REQUESTS_PER_TAB);
      for (const r of removed) webRequestById.delete(r.requestId);
    }
  }, filter);

  chrome.webRequest.onCompleted.addListener((details) => {
    const entry = webRequestById.get(details.requestId);
    if (!entry) return;
    entry.statusCode = details.statusCode;
    entry.statusLine = details.statusLine || '';
    entry.fromCache = Boolean(details.fromCache);
    entry.ip = details.ip || null;
    entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry.startedAt));
    if (Array.isArray(details.responseHeaders)) {
      const hdrs = {};
      for (const h of details.responseHeaders) {
        if (h && h.name) hdrs[h.name.toLowerCase()] = String(h.value || '').slice(0, 400);
      }
      entry.responseHeaders = hdrs;
    }
  }, filter, ['responseHeaders']);

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    const entry = webRequestById.get(details.requestId);
    if (!entry) return;
    entry.error = details.error || 'net::ERR_FAILED';
    entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry.startedAt));
  }, filter);

  chrome.tabs.onRemoved.addListener((tabId) => {
    const list = webRequestsByTab.get(tabId);
    if (list) {
      for (const r of list) webRequestById.delete(r.requestId);
      webRequestsByTab.delete(tabId);
    }
  });

  if (chrome.windows && chrome.windows.onRemoved) {
    chrome.windows.onRemoved.addListener((winId) => {
      if (workerWindowId === winId) {
        workerWindowId = null;
      }
    });
  }
}

async function keepTabAwake(tabId) {
  if (typeof tabId !== 'number') return false;
  try {
    await callChrome(chrome.tabs, 'update', tabId, { autoDiscardable: false });
    return true;
  } catch {
    return false;
  }
}

function swSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getWindowOcclusionMeta(tab, visibilityState) {
  let windowState = 'unknown';
  let windowFocused = false;
  try {
    if (typeof tab.windowId === 'number' && chrome.windows && chrome.windows.get) {
      const win = await callChrome(chrome.windows, 'get', tab.windowId);
      if (win) {
        windowState = win.state || 'normal';
        windowFocused = Boolean(win.focused);
      }
    }
  } catch {
    // ignore
  }
  const vis = visibilityState || 'unknown';
  const likelyOccluded = Boolean(vis === 'hidden' && (windowState === 'minimized' || tab.active));
  const out = {
    windowState,
    windowFocused,
    visibilityState: vis,
    likelyOccluded
  };
  if (likelyOccluded) {
    out.occlusionHint = windowState === 'minimized'
      ? 'Chrome window is minimized; Canvas/rAF rendering is paused until restored.'
      : 'Chrome window appears occluded by another window (Windows Native Window Occlusion), which pauses Canvas/rAF rendering. Launch Chrome with --disable-backgrounding-occluded-windows or expose part of the Chrome window.';
  }
  return out;
}

async function ensureWorkerWindow(initialUrl = 'about:blank') {
  if (typeof workerWindowId === 'number') {
    try {
      const existing = await callChrome(chrome.windows, 'get', workerWindowId);
      if (existing && typeof existing.id === 'number') {
        return { windowId: existing.id, createdWindow: false, initialTab: null };
      }
    } catch {
      workerWindowId = null;
    }
  }

  const created = await callChrome(chrome.windows, 'create', {
    url: initialUrl,
    focused: false,
    type: 'normal',
    state: 'normal',
    width: 1280,
    height: 860
  });
  workerWindowId = created.id;
  const initialTab = Array.isArray(created.tabs) && created.tabs.length > 0 ? created.tabs[0] : null;
  return { windowId: created.id, createdWindow: true, initialTab };
}

setupWebRequestListeners();

function logAction(entry) {
  actionLogs.unshift(entry);
  if (actionLogs.length > MAX_LOGS) {
    actionLogs.length = MAX_LOGS;
  }
}

async function loadConfig() {
  try {
    const data = await callChrome(chrome.storage.local, 'get', STORAGE_KEY);
    if (data && data[STORAGE_KEY]) {
      config = { ...DEFAULT_CONFIG, ...data[STORAGE_KEY] };
    }
  } catch {
    config = { ...DEFAULT_CONFIG };
  }
  return config;
}

async function saveConfig(partial) {
  config = { ...config, ...partial };
  await callChrome(chrome.storage.local, 'set', { [STORAGE_KEY]: config });
  return config;
}

function updateBadge() {
  const actionApi = getActionApi();
  if (!actionApi) return;
  if (!config.enabled) {
    actionApi.setBadgeText({ text: 'OFF' });
    actionApi.setBadgeBackgroundColor({ color: '#64748b' });
    return;
  }
  if (connectionState === 'connected') {
    actionApi.setBadgeText({ text: 'ON' });
    actionApi.setBadgeBackgroundColor({ color: '#16a34a' });
  } else {
    actionApi.setBadgeText({ text: '...' });
    actionApi.setBadgeBackgroundColor({ color: '#d97706' });
  }
}

function clearTimers() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function disconnectSocket() {
  clearTimers();
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
  connectionState = 'disconnected';
  updateBadge();
}

function scheduleReconnect() {
  if (!config.enabled) return;
  if (reconnectTimer) return;
  const delays = [800, 1500, 3000, 5000];
  const delay = delays[Math.min(reconnectAttempts, delays.length - 1)];
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function connect() {
  await loadConfig();
  if (!config.enabled) {
    disconnectSocket();
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  clearTimers();
  connectionState = 'connecting';
  updateBadge();

  const host = (config.host || '127.0.0.1').trim();
  const port = Number(config.port) || 19366;
  const qs = config.token ? `?token=${encodeURIComponent(config.token)}` : '';
  const url = `ws://${host}:${port}/ws${qs}`;

  let socket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    lastError = String(err.message || err);
    connectionState = 'disconnected';
    updateBadge();
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    reconnectAttempts = 0;
    lastError = '';
    connectionState = 'connected';
    updateBadge();

    sendWs({
      type: 'hello',
      client: 'chrome-extension',
      version: EXTENSION_VERSION,
      manifestVersion: MANIFEST_VERSION,
      extensionId: chrome.runtime.id,
      token: config.token || ''
    });

    heartbeatTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendWs({ type: 'ping', ts: Date.now() });
      }
    }, 20000);
  };

  socket.onmessage = async (event) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'pong' || msg.type === 'hello_ack') {
      return;
    }
    if (msg.type === 'ping') {
      sendWs({ type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'rpc' && msg.id && msg.action) {
      const started = Date.now();
      try {
        const result = await handleRpc(msg.action, msg.params || {});
        const durationMs = Date.now() - started;
        logAction({
          ts: Date.now(),
          action: msg.action,
          tabId: result && typeof result === 'object' ? result.tabId : msg.params?.tabId,
          ok: true,
          durationMs
        });
        sendWs({
          type: 'rpc_result',
          id: msg.id,
          ok: true,
          result
        });
      } catch (err) {
        const durationMs = Date.now() - started;
        const message = err && err.message ? err.message : String(err);
        logAction({
          ts: Date.now(),
          action: msg.action,
          tabId: msg.params?.tabId,
          ok: false,
          error: message,
          durationMs
        });
        sendWs({
          type: 'rpc_result',
          id: msg.id,
          ok: false,
          error: {
            message,
            code: err && err.code ? err.code : 'EXECUTION_ERROR'
          }
        });
      }
    }
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    lastError = '连接失败';
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    clearTimers();
    ws = null;
    connectionState = 'disconnected';
    if (ev.reason) {
      lastError = ev.reason;
    }
    updateBadge();
    scheduleReconnect();
  };
}

function isRestrictedUrl(url) {
  if (!url) return false;
  return /^(chrome|chrome-extension|edge|devtools|view-source|about:newtab|chrome-search|se|qax|360se):/i.test(url)
    || /^https?:\/\/chromewebstore\.google\.com\//i.test(url)
    || /^https?:\/\/chrome\.google\.com\/webstore/i.test(url);
}

function isFrameScriptableUrl(url) {
  if (!url) return false;
  return /^(https?|file):/i.test(url) || url === 'about:blank' || url === 'about:srcdoc';
}

async function resolveTab(tabId) {
  if (typeof tabId === 'number') {
    const tab = await callChrome(chrome.tabs, 'get', tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found`);
    return tab;
  }
  const focusedTabs = await callChrome(chrome.tabs, 'query', { active: true, lastFocusedWindow: true });
  if (focusedTabs && focusedTabs.length > 0) {
    return focusedTabs[0];
  }
  const anyActive = await callChrome(chrome.tabs, 'query', { active: true });
  if (anyActive && anyActive.length > 0) {
    return anyActive[0];
  }
  const allTabs = await callChrome(chrome.tabs, 'query', {});
  if (allTabs && allTabs.length > 0) {
    return allTabs[0];
  }
  throw new Error('No open tabs found in Chrome');
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = async (timedOut = false) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      try {
        const tab = await callChrome(chrome.tabs, 'get', tabId);
        resolve({ tab, timedOut });
      } catch {
        resolve({ tab: null, timedOut });
      }
    };

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        done(false);
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => done(true), Math.max(500, timeoutMs));

    callChrome(chrome.tabs, 'get', tabId).then((tab) => {
      if (tab && tab.status === 'complete') {
        // Give navigation a brief moment in case update just started
      }
    }).catch(() => done(false));
  });
}

async function injectContentScript(tabId, frameId) {
  if (!IS_MV2 && chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
    await callChrome(chrome.scripting, 'executeScript', {
      target: { tabId, frameIds: [frameId] },
      files: ['content.js']
    });
    return;
  }
  if (chrome.tabs && typeof chrome.tabs.executeScript === 'function') {
    await callChrome(chrome.tabs, 'executeScript', tabId, {
      frameId,
      file: 'content.js',
      runAt: 'document_idle',
      matchAboutBlank: true
    });
    return;
  }
  if (chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
    await callChrome(chrome.scripting, 'executeScript', {
      target: { tabId, frameIds: [frameId] },
      files: ['content.js']
    });
    return;
  }
  throw new Error('No script injection API available');
}

async function sendToFrame(tabId, frameId, action, params = {}) {
  const payload = { __exDev: true, action, params };
  try {
    const res = await callChrome(chrome.tabs, 'sendMessage', tabId, payload, { frameId });
    return res;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (msg.includes('Receiving end does not exist') || msg.includes('Could not establish connection')) {
      await injectContentScript(tabId, frameId);
      return await callChrome(chrome.tabs, 'sendMessage', tabId, payload, { frameId });
    }
    throw err;
  }
}

async function getTabFrames(tabId, maxFrames = 15) {
  try {
    const frames = await callChrome(chrome.webNavigation, 'getAllFrames', { tabId });
    if (!Array.isArray(frames) || frames.length === 0) {
      return [{ frameId: 0, parentFrameId: -1, url: '' }];
    }
    const sorted = frames
      .filter((f) => f.frameId === 0 || isFrameScriptableUrl(f.url))
      .sort((a, b) => a.frameId - b.frameId)
      .slice(0, maxFrames);
    if (!sorted.some((f) => f.frameId === 0)) {
      sorted.unshift({ frameId: 0, parentFrameId: -1, url: '' });
    }
    return sorted;
  } catch {
    return [{ frameId: 0, parentFrameId: -1, url: '' }];
  }
}

function parseFrameFromRef(ref) {
  if (typeof ref !== 'string') return null;
  const match = /^f(\d+):(e\d+)$/i.exec(ref.trim());
  if (!match) return null;
  return { frameId: Number(match[1]), localRef: match[2] };
}

function prefixFrameRefs(value, frameId) {
  if (!value || typeof value !== 'object') return value;
  const prefix = `f${frameId}:`;
  const tag = (r) => (typeof r === 'string' && !r.startsWith('f') ? prefix + r : r);

  if (Array.isArray(value)) {
    return value.map((item) => prefixFrameRefs(item, frameId));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if ((k === 'ref' || k === 'activeElementRef') && typeof v === 'string') {
      out[k] = tag(v);
    } else if ((k === 'interactiveRefs' || k === '_beforeOverlayRefs') && Array.isArray(v)) {
      out[k] = v.map(tag);
    } else if (v && typeof v === 'object') {
      out[k] = prefixFrameRefs(v, frameId);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function handleMultiFrameObservation(tab, action, params) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot inspect restricted Chrome page: ${tab.url}`);
  }

  const explicitFrameId = typeof params.frameId === 'number' ? params.frameId : null;
  const includeAllFrames = explicitFrameId === null && params.allFrames !== false;
  const frames = explicitFrameId !== null
    ? [{ frameId: explicitFrameId, parentFrameId: -1, url: tab.url }]
    : includeAllFrames
      ? await getTabFrames(tab.id, params.maxFrames || 15)
      : [{ frameId: 0, parentFrameId: -1, url: tab.url }];

  const frameResults = [];
  const skippedFrames = [];

  await Promise.all(frames.map(async (frame) => {
    try {
      const resp = await sendToFrame(tab.id, frame.frameId, action, params);
      if (!resp || resp.ok === false) {
        skippedFrames.push({
          frameId: frame.frameId,
          url: frame.url,
          reason: resp?.error || 'Frame returned error'
        });
        return;
      }
      frameResults.push({
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        url: frame.url || resp.data?.url || '',
        data: prefixFrameRefs(resp.data, frame.frameId)
      });
    } catch (err) {
      skippedFrames.push({
        frameId: frame.frameId,
        url: frame.url,
        reason: String(err && err.message ? err.message : err)
      });
    }
  }));

  frameResults.sort((a, b) => a.frameId - b.frameId);
  if (frameResults.length === 0) {
    const firstReason = skippedFrames[0]?.reason || 'No accessible frame responded';
    throw new Error(`Failed to inspect tab ${tab.id} (${tab.url}): ${firstReason}`);
  }

  const main = frameResults.find((f) => f.frameId === 0) || frameResults[0];
  const subframes = frameResults.filter((f) => f !== main);

  if (action === 'snapshot') {
    const occlusion = await getWindowOcclusionMeta(tab, main.data.visibilityState);
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      tabTitle: tab.title,
      tabUrl: tab.url,
      frameId: main.frameId,
      ...main.data,
      ...occlusion,
      subframes: subframes.map((sf) => ({
        frameId: sf.frameId,
        parentFrameId: sf.parentFrameId,
        url: sf.url,
        title: sf.data.title,
        overlays: sf.data.overlays,
        elements: sf.data.elements,
        elementCount: sf.data.elementCount
      })),
      framesSummary: frameResults.map((f) => ({
        frameId: f.frameId,
        parentFrameId: f.parentFrameId,
        url: f.url,
        elementCount: f.data.elementCount ?? 0
      })),
      skippedFrames
    };
  }

  if (action === 'get_page_data') {
    const occlusion = await getWindowOcclusionMeta(tab, main.data.meta?.visibilityState);
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      tabTitle: tab.title,
      tabUrl: tab.url,
      frameId: main.frameId,
      ...main.data,
      ...occlusion,
      subframes: subframes.map((sf) => ({
        frameId: sf.frameId,
        parentFrameId: sf.parentFrameId,
        url: sf.url,
        ...sf.data
      })),
      framesSummary: frameResults.map((f) => ({
        frameId: f.frameId,
        parentFrameId: f.parentFrameId,
        url: f.url
      })),
      skippedFrames
    };
  }

  // query
  const matches = [];
  for (const fr of frameResults) {
    for (const item of fr.data.matches || []) {
      matches.push({ frameId: fr.frameId, frameUrl: fr.url, ...item });
    }
  }
  return {
    tabId: tab.id,
    tabUrl: tab.url,
    totalMatches: matches.length,
    matches,
    skippedFrames
  };
}

async function ensurePageHookInFrame(tabId, frameId) {
  try {
    if (!IS_MV2 && chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
      await callChrome(chrome.scripting, 'executeScript', {
        target: { tabId, frameIds: [frameId] },
        world: 'MAIN',
        files: ['page-hook.js']
      });
      return true;
    }
    if (chrome.tabs && typeof chrome.tabs.executeScript === 'function') {
      await callChrome(chrome.tabs, 'executeScript', tabId, {
        frameId,
        file: 'page-hook-loader.js',
        runAt: 'document_start',
        matchAboutBlank: true
      });
      // Give the injected <script src="chrome-extension://.../page-hook.js"> a moment to execute
      await swSleep(60);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function queryWebRequestBuffer(tabId, params = {}) {
  const list = webRequestsByTab.get(tabId) || [];
  const urlContains = params.urlContains ? String(params.urlContains).toLowerCase() : '';
  const method = params.method ? String(params.method).toUpperCase() : '';
  const statusMin = typeof params.statusMin === 'number' ? params.statusMin : null;
  const statusMax = typeof params.statusMax === 'number' ? params.statusMax : null;
  const failedOnly = Boolean(params.failedOnly);
  const types = Array.isArray(params.resourceTypes) && params.resourceTypes.length > 0
    ? new Set(params.resourceTypes.map((t) => String(t).toLowerCase()))
    : null;
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 50));

  let items = list.filter((item) => {
    if (urlContains && !item.url.toLowerCase().includes(urlContains)) return false;
    if (method && item.method !== method) return false;
    if (types && !types.has(String(item.type).toLowerCase())) return false;
    if (statusMin !== null && (item.statusCode === null || item.statusCode < statusMin)) return false;
    if (statusMax !== null && (item.statusCode === null || item.statusCode > statusMax)) return false;
    if (failedOnly && !(item.error || (item.statusCode !== null && item.statusCode >= 400))) return false;
    return true;
  });

  const totalMatched = items.length;
  if (items.length > limit) {
    items = items.slice(items.length - limit);
  }

  if (params.clear) {
    for (const r of list) webRequestById.delete(r.requestId);
    webRequestsByTab.set(tabId, []);
  }

  return {
    totalBuffered: (webRequestsByTab.get(tabId) || []).length,
    totalMatched,
    entries: items
  };
}

async function handleConsoleOrNetwork(tab, action, params) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot inspect restricted Chrome page: ${tab.url}`);
  }

  const source = action === 'network' ? (params.source || 'all') : 'api';
  const needPageHook = action === 'console' || source === 'all' || source === 'api';
  const needWebRequest = action === 'network' && (source === 'all' || source === 'webRequest');

  const explicitFrameId = typeof params.frameId === 'number' ? params.frameId : null;
  const includeAllFrames = explicitFrameId === null && params.allFrames !== false;
  const frames = needPageHook
    ? (explicitFrameId !== null
      ? [{ frameId: explicitFrameId, parentFrameId: -1, url: tab.url }]
      : includeAllFrames
        ? await getTabFrames(tab.id, params.maxFrames || 15)
        : [{ frameId: 0, parentFrameId: -1, url: tab.url }])
    : [];

  const entries = [];
  const framesSummary = [];
  const skippedFrames = [];
  let hookNewlyInjected = false;

  if (needPageHook) {
    await Promise.all(frames.map(async (frame) => {
      try {
        let resp = await sendToFrame(tab.id, frame.frameId, action, params);
        if (resp && resp.ok && resp.data && resp.data.hookActive === false) {
          const injected = await ensurePageHookInFrame(tab.id, frame.frameId);
          if (injected) {
            hookNewlyInjected = true;
            resp = await sendToFrame(tab.id, frame.frameId, action, params);
          }
        }
        if (!resp || !resp.ok) {
          skippedFrames.push({ frameId: frame.frameId, url: frame.url, reason: resp?.error || 'Frame error' });
          return;
        }
        const frameEntries = (resp.data.entries || []).map((e) => ({
          frameId: frame.frameId,
          ...e
        }));
        entries.push(...frameEntries);
        framesSummary.push({
          frameId: frame.frameId,
          url: frame.url,
          hookActive: Boolean(resp.data.hookActive),
          hookInstalledAt: resp.data.hookInstalledAt || null,
          matchedCount: frameEntries.length
        });
      } catch (err) {
        skippedFrames.push({
          frameId: frame.frameId,
          url: frame.url,
          reason: String(err && err.message ? err.message : err)
        });
      }
    }));
  }

  const limit = Math.min(300, Math.max(1, Number(params.limit) || (action === 'console' ? 100 : 50)));
  if (action === 'console') {
    entries.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const sliced = entries.length > limit ? entries.slice(entries.length - limit) : entries;
    return {
      tabId: tab.id,
      tabUrl: tab.url,
      hookNewlyInjected,
      note: hookNewlyInjected
        ? 'Page hook was just injected into this already-open tab; console logs emitted after this point will be captured.'
        : undefined,
      totalMatched: entries.length,
      entries: sliced,
      framesSummary,
      skippedFrames
    };
  }

  // network
  entries.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const apiSliced = entries.length > limit ? entries.slice(entries.length - limit) : entries;
  const result = {
    tabId: tab.id,
    tabUrl: tab.url,
    source,
    hookNewlyInjected,
    note: hookNewlyInjected
      ? 'Page hook was just injected into this already-open tab; fetch/XHR bodies after this point will be captured (browserRequests from webRequest are already captured).'
      : undefined
  };
  if (needPageHook) {
    result.apiRequests = {
      totalMatched: entries.length,
      entries: apiSliced,
      framesSummary,
      skippedFrames
    };
  }
  if (needWebRequest) {
    result.browserRequests = queryWebRequestBuffer(tab.id, params);
  }
  return result;
}

async function handleWaitAction(tab, params = {}) {
  const timeoutMs = Math.min(60000, Math.max(100, Number(params.timeoutMs) || 10000));
  const start = Date.now();
  const hasCondition = Boolean(params.selector || params.text || params.urlContains || params.urlRegex || params.domStableMs);

  // Pure delay runs directly in Service Worker (never throttled by background/occluded tabs)
  if (typeof params.ms === 'number' && !hasCondition) {
    const delay = Math.min(30000, Math.max(0, params.ms));
    await swSleep(delay);
    return {
      tabId: tab.id,
      frameId: typeof params.frameId === 'number' ? params.frameId : 0,
      waitedMs: Date.now() - start,
      condition: 'ms',
      timerSource: 'service-worker'
    };
  }

  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot wait on restricted Chrome page: ${tab.url}`);
  }

  const frameId = typeof params.frameId === 'number' ? params.frameId : 0;

  // DOM stability wait: MutationObserver runs in page, unthrottled polling runs in Service Worker
  if (params.domStableMs) {
    const quietMs = Math.min(10000, Math.max(100, Number(params.domStableMs)));
    const startResp = await sendToFrame(tab.id, frameId, '__dom_stability_start', {});
    if (!startResp || !startResp.ok) {
      throw new Error(startResp?.error || 'Failed to start DOM stability watcher');
    }
    const watchId = startResp.data.watchId;
    try {
      while (Date.now() - start < timeoutMs) {
        await swSleep(50);
        const checkResp = await sendToFrame(tab.id, frameId, '__dom_stability_check', { watchId });
        if (checkResp && checkResp.ok && checkResp.data.quietMs >= quietMs) {
          return {
            tabId: tab.id,
            frameId,
            stable: true,
            waitedMs: Date.now() - start,
            mutationCount: checkResp.data.mutationCount,
            condition: 'domStableMs',
            timerSource: 'service-worker'
          };
        }
      }
      const err = new Error(`DOM did not stabilize for ${quietMs}ms within ${timeoutMs}ms`);
      err.code = 'TIMEOUT';
      throw err;
    } finally {
      try {
        await sendToFrame(tab.id, frameId, '__dom_stability_stop', { watchId });
      } catch {
        // ignore if frame navigated away
      }
    }
  }

  // Selector / text / URL condition polling driven by unthrottled Service Worker timer
  const urlRegex = params.urlRegex ? new RegExp(params.urlRegex) : null;
  const onlyUrlCondition = Boolean((params.urlContains || params.urlRegex) && !params.selector && !params.text);

  while (Date.now() - start <= timeoutMs) {
    if (onlyUrlCondition) {
      try {
        const curTab = await callChrome(chrome.tabs, 'get', tab.id);
        const curUrl = curTab?.url || '';
        const okContains = !params.urlContains || curUrl.includes(params.urlContains);
        const okRegex = !urlRegex || urlRegex.test(curUrl);
        if (okContains && okRegex) {
          return {
            tabId: tab.id,
            frameId,
            matched: true,
            waitedMs: Date.now() - start,
            url: curUrl,
            timerSource: 'service-worker'
          };
        }
      } catch {
        // retry until timeout
      }
    } else {
      try {
        const checkResp = await sendToFrame(tab.id, frameId, '__check_wait_condition', params);
        if (checkResp && checkResp.ok && checkResp.data?.matched) {
          return {
            tabId: tab.id,
            frameId,
            matched: true,
            waitedMs: Date.now() - start,
            url: checkResp.data.url || tab.url || '',
            visibilityState: checkResp.data.visibilityState,
            timerSource: 'service-worker'
          };
        }
      } catch {
        // tolerate transient navigation/frame disconnect and keep polling
      }
    }
    await swSleep(80);
  }

  const err = new Error(`Wait condition timed out after ${timeoutMs}ms`);
  err.code = 'TIMEOUT';
  throw err;
}

async function handleActionWithSwWait(tab, action, params = {}) {
  const defaultWait = action === 'click' ? 120 : (action === 'hover' ? 150 : 80);
  const maxWait = action === 'click' ? 5000 : 3000;
  const waitAfterMs = typeof params.waitAfterMs === 'number'
    ? Math.min(maxWait, Math.max(0, params.waitAfterMs))
    : defaultWait;

  const immediateParams = {
    ...params,
    waitAfterMs: 0,
    _returnBeforeState: waitAfterMs > 0 && (action === 'click' || action === 'hover')
  };

  const result = await handleTargetedAction(tab, action, immediateParams);

  const beforeUrl = result._beforeUrl;
  const beforeOverlayRefs = Array.isArray(result._beforeOverlayRefs) ? result._beforeOverlayRefs : null;
  delete result._beforeUrl;
  delete result._beforeOverlayRefs;

  if (waitAfterMs <= 0) {
    return result;
  }

  // Wait inside Service Worker so occluded/background tab setTimeout throttling never stalls actions
  await swSleep(waitAfterMs);

  try {
    const probe = await sendToFrame(tab.id, result.frameId, '__get_overlays', {});
    if (probe && probe.ok && probe.data) {
      const prefixed = prefixFrameRefs(probe.data, result.frameId);
      if (action === 'click' || action === 'hover') {
        const beforeSet = new Set(beforeOverlayRefs || []);
        result.newOverlays = (prefixed.overlays || []).filter((o) => !beforeSet.has(o.ref));
      }
      if (action === 'click') {
        const curUrl = prefixed.url || result.currentUrl || '';
        result.currentUrl = curUrl;
        if (typeof beforeUrl === 'string') {
          result.urlChanged = curUrl !== beforeUrl;
        }
      }
      if (action === 'press_key') {
        result.activeElementRef = prefixed.activeElementRef ?? result.activeElementRef;
      }
    }
  } catch {
    // Frame may have navigated after click/Enter; update URL from tabs API cleanly
    if (action === 'click') {
      try {
        const refreshed = await callChrome(chrome.tabs, 'get', tab.id);
        if (refreshed && refreshed.url) {
          result.currentUrl = refreshed.url;
          if (typeof beforeUrl === 'string') {
            result.urlChanged = refreshed.url !== beforeUrl;
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return result;
}

async function handleTargetedAction(tab, action, params) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot operate on restricted Chrome page: ${tab.url}`);
  }

  const parsedRef = parseFrameFromRef(params.ref);
  const parsedTargetRef = parseFrameFromRef(params.targetRef);
  let frameId = typeof params.frameId === 'number'
    ? params.frameId
    : (parsedRef ? parsedRef.frameId : (parsedTargetRef ? parsedTargetRef.frameId : 0));

  const normalizedParams = { ...params };
  if (parsedRef) normalizedParams.ref = parsedRef.localRef;
  if (parsedTargetRef) normalizedParams.targetRef = parsedTargetRef.localRef;

  const resp = await sendToFrame(tab.id, frameId, action, normalizedParams);
  if (resp && resp.ok) {
    return {
      tabId: tab.id,
      frameId,
      ...prefixFrameRefs(resp.data, frameId)
    };
  }

  // Auto-fallback across child iframes when selector/xpath/text target wasn't found in main frame
  const canProbeSubframes =
    resp?.code === 'NOT_FOUND'
    && typeof params.frameId !== 'number'
    && !parsedRef
    && params.allFrames !== false;

  if (canProbeSubframes) {
    const frames = await getTabFrames(tab.id, 15);
    for (const frame of frames) {
      if (frame.frameId === frameId) continue;
      try {
        const subResp = await sendToFrame(tab.id, frame.frameId, action, normalizedParams);
        if (subResp && subResp.ok) {
          return {
            tabId: tab.id,
            frameId: frame.frameId,
            ...prefixFrameRefs(subResp.data, frame.frameId)
          };
        }
      } catch {
        // continue searching frames
      }
    }
  }

  const err = new Error(resp?.error || `Action "${action}" failed in frame ${frameId}`);
  err.code = resp?.code || 'ACTION_FAILED';
  throw err;
}

async function handleRpc(action, params) {
  switch (action) {
    case 'status': {
      let activeTab = null;
      try {
        const t = await resolveTab();
        const occ = await getWindowOcclusionMeta(t, 'unknown');
        let vis = 'unknown';
        if (!isRestrictedUrl(t.url)) {
          try {
            const ping = await sendToFrame(t.id, 0, '__ping', {});
            if (ping && ping.ok && ping.data?.visibilityState) {
              vis = ping.data.visibilityState;
            }
          } catch {
            // ignore
          }
        }
        const finalOcc = vis !== 'unknown' ? await getWindowOcclusionMeta(t, vis) : occ;
        activeTab = {
          tabId: t.id,
          windowId: t.windowId,
          title: t.title,
          url: t.url,
          status: t.status,
          ...finalOcc
        };
      } catch {
        activeTab = null;
      }
      return {
        extensionVersion: EXTENSION_VERSION,
        manifestVersion: MANIFEST_VERSION,
        extensionId: chrome.runtime.id,
        connectionState,
        bridgeHost: config.host,
        bridgePort: config.port,
        tokenConfigured: Boolean(config.token),
        workerWindowId,
        activeTab
      };
    }

    case 'list_tabs': {
      const tabs = await callChrome(chrome.tabs, 'query', {});
      let focusedWindowId = null;
      try {
        const win = await callChrome(chrome.windows, 'getLastFocused');
        focusedWindowId = win?.id ?? null;
      } catch {
        // ignore
      }
      return {
        focusedWindowId,
        workerWindowId,
        count: tabs.length,
        tabs: tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          index: t.index,
          active: t.active,
          inFocusedWindow: t.windowId === focusedWindowId,
          inWorkerWindow: workerWindowId !== null && t.windowId === workerWindowId,
          autoDiscardable: t.autoDiscardable,
          title: t.title || '',
          url: t.url || '',
          status: t.status || '',
          pinned: Boolean(t.pinned),
          incognito: Boolean(t.incognito)
        }))
      };
    }

    case 'open_tab': {
      const url = params.url || 'about:blank';
      const useBackgroundWindow = Boolean(params.backgroundWindow);
      const keepAwake = params.keepAwake !== false;

      let created;
      let createdWindow = false;
      if (useBackgroundWindow) {
        const winInfo = await ensureWorkerWindow(url);
        createdWindow = winInfo.createdWindow;
        if (winInfo.createdWindow && winInfo.initialTab) {
          created = winInfo.initialTab;
        } else {
          const activeInWorker = params.active === true;
          created = await callChrome(chrome.tabs, 'create', {
            windowId: winInfo.windowId,
            url,
            active: activeInWorker
          });
        }
      } else {
        const active = params.active !== false;
        const createOpts = { url, active };
        if (typeof params.windowId === 'number') {
          createOpts.windowId = params.windowId;
        }
        created = await callChrome(chrome.tabs, 'create', createOpts);
      }

      let keptAwake = false;
      if (keepAwake) {
        keptAwake = await keepTabAwake(created.id);
      }

      let finalTab = created;
      let timedOut = false;
      if (params.waitUntil !== 'none' && /^https?:/i.test(url)) {
        const waited = await waitForTabComplete(created.id, params.timeoutMs || 15000);
        if (waited.tab) finalTab = waited.tab;
        timedOut = waited.timedOut;
      } else if (keptAwake) {
        try {
          finalTab = await callChrome(chrome.tabs, 'get', created.id);
        } catch {
          // ignore
        }
      }
      return {
        tabId: finalTab.id,
        windowId: finalTab.windowId,
        inWorkerWindow: workerWindowId !== null && finalTab.windowId === workerWindowId,
        createdWorkerWindow: createdWindow,
        autoDiscardable: finalTab.autoDiscardable,
        title: finalTab.title || '',
        url: finalTab.url || url,
        status: finalTab.status || '',
        timedOut
      };
    }

    case 'activate_tab': {
      const tab = await resolveTab(params.tabId);
      await callChrome(chrome.tabs, 'update', tab.id, { active: true });
      if (params.focusWindow !== false && typeof tab.windowId === 'number') {
        try {
          await callChrome(chrome.windows, 'update', tab.windowId, { focused: true });
        } catch {
          // ignore
        }
      }
      const updated = await callChrome(chrome.tabs, 'get', tab.id);
      return {
        tabId: updated.id,
        windowId: updated.windowId,
        title: updated.title || '',
        url: updated.url || '',
        active: updated.active
      };
    }

    case 'close_tab': {
      const tab = await resolveTab(params.tabId);
      await callChrome(chrome.tabs, 'remove', tab.id);
      return { closed: true, tabId: tab.id, url: tab.url || '' };
    }

    case 'navigate': {
      const tab = await resolveTab(params.tabId);
      if (typeof params.tabId === 'number' && params.keepAwake !== false) {
        await keepTabAwake(tab.id);
      }
      const navType = params.type || (params.url ? 'url' : 'reload');
      const waitUntil = params.waitUntil || 'complete';
      const timeoutMs = params.timeoutMs || 15000;

      if (navType === 'url') {
        if (!params.url) throw new Error('navigate type="url" requires url');
        await callChrome(chrome.tabs, 'update', tab.id, { url: params.url });
      } else if (navType === 'reload') {
        await callChrome(chrome.tabs, 'reload', tab.id, { bypassCache: Boolean(params.ignoreCache) });
      } else if (navType === 'back') {
        await callChrome(chrome.tabs, 'goBack', tab.id);
      } else if (navType === 'forward') {
        await callChrome(chrome.tabs, 'goForward', tab.id);
      } else {
        throw new Error(`Unsupported navigate type: ${navType}`);
      }

      let finalTab = await callChrome(chrome.tabs, 'get', tab.id);
      let timedOut = false;
      if (waitUntil !== 'none') {
        const waited = await waitForTabComplete(tab.id, timeoutMs);
        if (waited.tab) finalTab = waited.tab;
        timedOut = waited.timedOut;
      }

      return {
        tabId: finalTab.id,
        title: finalTab.title || '',
        url: finalTab.url || '',
        status: finalTab.status || '',
        timedOut
      };
    }

    case 'screenshot': {
      const tab = await resolveTab(params.tabId);
      if (!tab.active && params.activateIfNeeded !== false) {
        await callChrome(chrome.tabs, 'update', tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 150));
      }
      const format = params.format === 'jpeg' ? 'jpeg' : 'png';
      const options = { format };
      if (format === 'jpeg' && typeof params.quality === 'number') {
        options.quality = Math.min(100, Math.max(1, Math.round(params.quality)));
      }
      const dataUrl = await callChrome(chrome.tabs, 'captureVisibleTab', tab.windowId, options);
      const commaIdx = dataUrl.indexOf(',');
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
      return {
        tabId: tab.id,
        title: tab.title || '',
        url: tab.url || '',
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        base64
      };
    }

    case 'snapshot':
    case 'get_page_data':
    case 'query': {
      const tab = await resolveTab(params.tabId);
      if (typeof params.tabId === 'number' && params.keepAwake !== false) {
        await keepTabAwake(tab.id);
      }
      return await handleMultiFrameObservation(tab, action, params);
    }

    case 'console':
    case 'network': {
      const tab = await resolveTab(params.tabId);
      if (typeof params.tabId === 'number' && params.keepAwake !== false) {
        await keepTabAwake(tab.id);
      }
      return await handleConsoleOrNetwork(tab, action, params);
    }

    case 'click':
    case 'hover':
    case 'press_key': {
      const tab = await resolveTab(params.tabId);
      if (typeof params.tabId === 'number' && params.keepAwake !== false) {
        await keepTabAwake(tab.id);
      }
      return await handleActionWithSwWait(tab, action, params);
    }

    case 'wait': {
      const tab = await resolveTab(params.tabId);
      if (typeof params.tabId === 'number' && params.keepAwake !== false) {
        await keepTabAwake(tab.id);
      }
      return await handleWaitAction(tab, params);
    }

    case 'fill':
    case 'select':
    case 'check':
    case 'scroll':
    case 'drag':
    case 'upload_file':
    case 'storage': {
      const tab = await resolveTab(params.tabId);
      if (typeof params.tabId === 'number' && params.keepAwake !== false) {
        await keepTabAwake(tab.id);
      }
      return await handleTargetedAction(tab, action, params);
    }

    default:
      throw new Error(`Unknown RPC action: ${action}`);
  }
}

// Popup message handler
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.__exDevPopup) return;
  (async () => {
    if (message.cmd === 'get_state') {
      await loadConfig();
      sendResponse({
        config,
        connectionState,
        lastError,
        logs: actionLogs
      });
      return;
    }
    if (message.cmd === 'update_config') {
      await saveConfig(message.config || {});
      disconnectSocket();
      reconnectAttempts = 0;
      if (config.enabled) {
        connect();
      }
      sendResponse({ ok: true, config });
      return;
    }
    if (message.cmd === 'reconnect') {
      disconnectSocket();
      reconnectAttempts = 0;
      await connect();
      sendResponse({ ok: true });
      return;
    }
    if (message.cmd === 'clear_logs') {
      actionLogs = [];
      sendResponse({ ok: true });
    }
  })();
  return true;
});

function ensureWatchdogAlarm() {
  if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: IS_MV2 ? 1 : 0.5 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    connect();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  ensureWatchdogAlarm();
  connect();
});

chrome.runtime.onStartup.addListener(() => {
  ensureWatchdogAlarm();
  connect();
});

// Boot on service worker wake
ensureWatchdogAlarm();
connect();
