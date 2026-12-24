import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { JSDOM } from 'jsdom';
import { createBridgeServer, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_ID = loadDefaultPinnedExtensionId();
const contentScriptSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');
const pageHookSource = fs.readFileSync(path.resolve(__dirname, '../extension/page-hook.js'), 'utf8');

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function mountFrameDom(html, url) {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const hookFn = new dom.window.Function('globalThis', pageHookSource);
  hookFn(dom.window);
  const contentFn = new dom.window.Function('globalThis', contentScriptSource);
  contentFn(dom.window);
  const engine = dom.window.__EX_DEV_CREATE_ENGINE__(dom.window, dom.window.document);
  return { dom, engine };
}

async function setupBackgroundHarness({ manifestVersion = 3, framesByTab, frameEnginesByTab, tabsMap }) {
  const port = await pickFreePort();
  const bridge = createBridgeServer({ host: '127.0.0.1', port });
  await bridge.start();

  const listeners = {
    webRequest: {
      onBeforeRequest: [],
      onHeadersReceived: [],
      onCompleted: [],
      onErrorOccurred: []
    },
    webNavigation: {
      onBeforeNavigate: [],
      onCommitted: [],
      onErrorOccurred: []
    },
    runtimeOnMessage: [],
    tabsOnRemoved: []
  };

  const prevChrome = globalThis.chrome;
  const prevWS = globalThis.WebSocket;

  class MockExtWebSocket extends WebSocket {
    constructor(url) {
      super(url, { headers: { Origin: `chrome-extension://${PINNED_ID}` } });
    }
  }

  function maybeCb(cb, value, errMsg = null) {
    if (typeof cb === 'function') {
      setTimeout(() => {
        if (errMsg) {
          globalThis.chrome.runtime.lastError = { message: errMsg };
          try { cb(undefined); } finally { globalThis.chrome.runtime.lastError = null; }
        } else {
          globalThis.chrome.runtime.lastError = null;
          cb(value);
        }
      }, 0);
      return undefined;
    }
    if (errMsg) return Promise.reject(new Error(errMsg));
    return Promise.resolve(value);
  }

  globalThis.WebSocket = MockExtWebSocket;
  globalThis.chrome = {
    runtime: {
      id: PINNED_ID,
      lastError: null,
      getManifest: () => ({ version: '1.0.0', manifest_version: manifestVersion }),
      onMessage: { addListener: (fn) => listeners.runtimeOnMessage.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} }
    },
    storage: {
      local: {
        get: (_key, cb) => maybeCb(cb, { exDevConfig: { host: '127.0.0.1', port, token: '', enabled: true } }),
        set: (_items, cb) => maybeCb(cb, undefined)
      }
    },
    ...(manifestVersion === 2
      ? { browserAction: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} } }
      : { action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} } }),
    alarms: {
      create: () => {},
      onAlarm: { addListener: () => {} }
    },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => listeners.webRequest.onBeforeRequest.push(fn) },
      onHeadersReceived: { addListener: (fn) => listeners.webRequest.onHeadersReceived.push(fn) },
      onCompleted: { addListener: (fn) => listeners.webRequest.onCompleted.push(fn) },
      onErrorOccurred: { addListener: (fn) => listeners.webRequest.onErrorOccurred.push(fn) }
    },
    webNavigation: {
      onBeforeNavigate: { addListener: (fn) => listeners.webNavigation.onBeforeNavigate.push(fn) },
      onCommitted: { addListener: (fn) => listeners.webNavigation.onCommitted.push(fn) },
      onErrorOccurred: { addListener: (fn) => listeners.webNavigation.onErrorOccurred.push(fn) },
      getAllFrames: ({ tabId }, cb) => maybeCb(cb, framesByTab.get(tabId) || [])
    },
    windows: {
      getLastFocused: (cb) => maybeCb(cb, { id: 1, focused: true, state: 'normal' }),
      get: (_id, cb) => maybeCb(cb, { id: 1, focused: true, state: 'normal' }),
      onRemoved: { addListener: () => {} }
    },
    tabs: {
      query: (_q, cb) => maybeCb(cb, Array.from(tabsMap.values())),
      get: (id, cb) => {
        const t = tabsMap.get(id);
        return maybeCb(cb, t ? { ...t } : undefined, t ? null : `Tab ${id} not found`);
      },
      update: (id, opts, cb) => {
        const t = tabsMap.get(id);
        if (t) Object.assign(t, opts);
        return maybeCb(cb, t ? { ...t } : undefined);
      },
      sendMessage: (tabId, payload, opts, cb) => {
        const frameId = opts?.frameId ?? 0;
        const frameEngine = frameEnginesByTab.get(tabId)?.get(frameId);
        if (!frameEngine) {
          return maybeCb(cb, undefined, `Cannot access frame ${frameId}`);
        }
        if (typeof cb === 'function') {
          Promise.resolve(frameEngine.handleAction(payload.action, payload.params || {}))
            .then((res) => maybeCb(cb, res))
            .catch((err) => maybeCb(cb, undefined, err.message));
          return undefined;
        }
        return frameEngine.handleAction(payload.action, payload.params || {});
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: (fn) => listeners.tabsOnRemoved.push(fn) }
    }
  };

  const bgUrl = `${pathToFileURL(path.resolve(__dirname, '../extension/background.js')).href}?diag=${manifestVersion}_${Date.now()}_${Math.random()}`;
  await import(bgUrl);
  // Wait for WS handshake
  await bridge.call('status', {});

  return {
    bridge,
    listeners,
    emit(group, eventName, details) {
      for (const fn of listeners[group][eventName]) fn(details);
    },
    async cleanup() {
      await new Promise((resolve) => {
        if (listeners.runtimeOnMessage.length === 0) return resolve();
        listeners.runtimeOnMessage[0](
          { __exDevPopup: true, cmd: 'update_config', config: { enabled: false } },
          {},
          () => resolve()
        );
      });
      await bridge.close();
      await new Promise((r) => setTimeout(r, 30));
      globalThis.chrome = prevChrome;
      globalThis.WebSocket = prevWS;
    }
  };
}

test('diagnoses double-nested iframe CSP frame-ancestors block (HTTP 200 -> onHeadersReceived -> ERR_BLOCKED_BY_RESPONSE -> chrome-error://) in MV3', async () => {
  const topFrame = mountFrameDom(
    '<html><head><title>Portal A</title></head><body><h1>Portal A</h1><iframe id="mid-frame" name="mid" src="http://127.0.0.1:18102/wrap"></iframe></body></html>',
    'http://127.0.0.1:18101/'
  );
  const midFrame = mountFrameDom(
    '<html><head><title>Mid B</title></head><body><h2>Mid B</h2><iframe id="child-frame" name="child" src="http://127.0.0.1:18103/app"></iframe></body></html>',
    'http://127.0.0.1:18102/wrap'
  );

  const tabId = 50;
  const tabsMap = new Map([[tabId, { id: tabId, windowId: 1, index: 0, active: true, title: 'Portal A', url: 'http://127.0.0.1:18101/', status: 'complete' }]]);
  const framesByTab = new Map([[tabId, [
    { frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18101/', errorOccurred: false },
    { frameId: 11, parentFrameId: 0, url: 'http://127.0.0.1:18102/wrap', errorOccurred: false },
    { frameId: 22, parentFrameId: 11, url: 'chrome-error://chromewebdata/', errorOccurred: true }
  ]]]);
  const frameEnginesByTab = new Map([[tabId, new Map([[0, topFrame.engine], [11, midFrame.engine]])]]);

  const harness = await setupBackgroundHarness({ manifestVersion: 3, framesByTab, frameEnginesByTab, tabsMap });
  try {
    const t0 = Date.now();
    // 1. Frame 0 & 11 navigate & commit cleanly
    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18101/', timeStamp: t0 });
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18101/', timeStamp: t0 + 5 });
    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 11, parentFrameId: 0, url: 'http://127.0.0.1:18102/wrap', timeStamp: t0 + 10 });
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 11, parentFrameId: 0, url: 'http://127.0.0.1:18102/wrap', timeStamp: t0 + 15 });

    // 2. Frame 22 loads C: server returns HTTP 200 with TWO CSP headers (first allows only 'self' + B, forgetting grandparent A!)
    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 22, parentFrameId: 11, url: 'http://127.0.0.1:18103/app', timeStamp: t0 + 20 });
    harness.emit('webRequest', 'onBeforeRequest', { requestId: 'req-c', tabId, frameId: 22, parentFrameId: 11, method: 'GET', url: 'http://127.0.0.1:18103/app', type: 'sub_frame', initiator: 'http://127.0.0.1:18102', timeStamp: t0 + 21 });
    harness.emit('webRequest', 'onHeadersReceived', {
      requestId: 'req-c',
      tabId,
      frameId: 22,
      parentFrameId: 11,
      url: 'http://127.0.0.1:18103/app',
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: [
        { name: 'Content-Security-Policy', value: "frame-ancestors 'self' http://127.0.0.1:18102" },
        { name: 'Content-Security-Policy', value: "default-src 'self'" }
      ],
      timeStamp: t0 + 30
    });
    // Notice onCompleted does NOT fire! Chromium aborts after headers with ERR_BLOCKED_BY_RESPONSE
    harness.emit('webRequest', 'onErrorOccurred', { requestId: 'req-c', tabId, frameId: 22, error: 'net::ERR_BLOCKED_BY_RESPONSE', timeStamp: t0 + 32 });
    harness.emit('webNavigation', 'onErrorOccurred', { tabId, frameId: 22, parentFrameId: 11, url: 'http://127.0.0.1:18103/app', error: 'net::ERR_BLOCKED_BY_RESPONSE', timeStamp: t0 + 33 });
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 22, parentFrameId: 11, url: 'chrome-error://chromewebdata/', timeStamp: t0 + 35 });

    // Check browser_snapshot surfaces failedFrames, ancestorChain, domIframe, and root-cause diagnosis
    const snap = await harness.bridge.call('snapshot', { tabId });
    assert.equal(snap.iframes.length, 1);
    assert.equal(snap.iframes[0].id, 'mid-frame');
    assert.equal(snap.failedFrames.length, 1);

    const ff = snap.failedFrames[0];
    assert.equal(ff.frameId, 22);
    assert.equal(ff.parentFrameId, 11);
    assert.equal(ff.committedUrl, 'chrome-error://chromewebdata/');
    assert.equal(ff.intendedUrl, 'http://127.0.0.1:18103/app');
    assert.equal(ff.httpStatus, 200);
    assert.equal(ff.navigationError, 'net::ERR_BLOCKED_BY_RESPONSE');
    assert.ok(ff.responseHeaders['content-security-policy'].includes("frame-ancestors 'self' http://127.0.0.1:18102"));
    assert.ok(ff.responseHeaders['content-security-policy'].includes("default-src 'self'"), 'Multiple CSP headers must be merged, not overwritten');
    assert.deepEqual(ff.ancestorChain.map((a) => a.origin), ['http://127.0.0.1:18101', 'http://127.0.0.1:18102']);
    assert.equal(ff.diagnosis.category, 'csp_frame_ancestors');
    assert.equal(ff.diagnosis.violatingAncestors.length, 1);
    assert.equal(ff.diagnosis.violatingAncestors[0].frameId, 0);
    assert.equal(ff.diagnosis.violatingAncestors[0].origin, 'http://127.0.0.1:18101');
    assert.ok(ff.diagnosis.summary.includes('Immediate parent is allowed, but an upper ancestor'));
    assert.equal(ff.domIframe.id, 'child-frame');
    assert.ok(ff.domIframe.ref.startsWith('f11:'));

    // Also surfaced in skippedFrames
    assert.ok(snap.skippedFrames.some((s) => s.frameId === 22 && s.errorOccurred === true && s.httpStatus === 200));

    // Check browser_network preserves statusCode=200 + CSP header despite onErrorOccurred (no onCompleted!)
    const netRes = await harness.bridge.call('network', { tabId, source: 'webRequest', failedOnly: true });
    assert.equal(netRes.browserRequests.entries.length, 1);
    const reqEntry = netRes.browserRequests.entries[0];
    assert.equal(reqEntry.statusCode, 200);
    assert.equal(reqEntry.parentFrameId, 11);
    assert.equal(reqEntry.error, 'net::ERR_BLOCKED_BY_RESPONSE');
    assert.ok(reqEntry.responseHeaders['content-security-policy'].includes('frame-ancestors'));
    assert.equal(reqEntry.diagnosis.category, 'csp_frame_ancestors');
    assert.equal(netRes.failedFrames.length, 1);

    // Check browser_console deduplicates the 3 back-to-back failure callbacks into ONE diagnostic entry, matchable via levels=['csp'] and ['error']
    const cspLogs = await harness.bridge.call('console', { tabId, levels: ['csp'] });
    assert.equal(cspLogs.entries.length, 1, 'Back-to-back webRequest/webNavigation/onCommitted events must deduplicate into 1 entry');
    assert.equal(cspLogs.entries[0].source, 'webNavigation');
    assert.equal(cspLogs.entries[0].category, 'csp_frame_ancestors');
    assert.equal(cspLogs.entries[0].httpStatus, 200);
    assert.equal(cspLogs.failedFrames.length, 1);

    const errLogs = await harness.bridge.call('console', { tabId, levels: ['error'] });
    assert.equal(errLogs.entries.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test('diagnoses QiAnXin MV2 (Chrome 90/102) onCompleted-then-chrome-error X-Frame-Options SAMEORIGIN & pre-existing failed frames', async () => {
  const topFrame = mountFrameDom(
    '<html><head><title>QAX Portal</title></head><body><iframe id="xfo-wrap" src="http://127.0.0.1:18202/mid"></iframe><iframe id="pre-broken" src="http://127.0.0.1:18299/old"></iframe></body></html>',
    'http://127.0.0.1:18201/'
  );
  const midFrame = mountFrameDom(
    '<html><head><title>SameOrigin Mid</title></head><body><iframe id="xfo-leaf" src="http://127.0.0.1:18202/secret"></iframe></body></html>',
    'http://127.0.0.1:18202/mid'
  );

  const tabId = 60;
  const tabsMap = new Map([[tabId, { id: tabId, windowId: 1, index: 0, active: true, title: 'QAX Portal', url: 'http://127.0.0.1:18201/', status: 'complete' }]]);
  const framesByTab = new Map([[tabId, [
    { frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18201/', errorOccurred: false },
    { frameId: 5, parentFrameId: 0, url: 'http://127.0.0.1:18202/mid', errorOccurred: false },
    { frameId: 6, parentFrameId: 5, url: 'chrome-error://chromewebdata/', errorOccurred: true },
    { frameId: 7, parentFrameId: 0, url: 'chrome-error://chromewebdata/', errorOccurred: true }
  ]]]);
  const frameEnginesByTab = new Map([[tabId, new Map([[0, topFrame.engine], [5, midFrame.engine]])]]);

  const harness = await setupBackgroundHarness({ manifestVersion: 2, framesByTab, frameEnginesByTab, tabsMap });
  try {
    const t0 = Date.now();
    // Simulate Chrome 90/102 MV2 where onCommitted OMITS parentFrameId AND webRequest fires onCompleted(200) instead of onErrorOccurred!
    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18201/', timeStamp: t0 });
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 0, url: 'http://127.0.0.1:18201/', timeStamp: t0 + 2 });

    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 5, parentFrameId: 0, url: 'http://127.0.0.1:18202/mid', timeStamp: t0 + 5 });
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 5, url: 'http://127.0.0.1:18202/mid', timeStamp: t0 + 8 });

    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 6, parentFrameId: 5, url: 'http://127.0.0.1:18202/secret', timeStamp: t0 + 10 });
    harness.emit('webRequest', 'onBeforeRequest', { requestId: 'req-xfo', tabId, frameId: 6, parentFrameId: 5, method: 'GET', url: 'http://127.0.0.1:18202/secret', type: 'sub_frame', timeStamp: t0 + 11 });
    harness.emit('webRequest', 'onHeadersReceived', {
      requestId: 'req-xfo',
      tabId,
      frameId: 6,
      parentFrameId: 5,
      url: 'http://127.0.0.1:18202/secret',
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: [{ name: 'X-Frame-Options', value: 'SAMEORIGIN' }],
      timeStamp: t0 + 15
    });
    harness.emit('webRequest', 'onCompleted', {
      requestId: 'req-xfo',
      tabId,
      frameId: 6,
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: [{ name: 'X-Frame-Options', value: 'SAMEORIGIN' }],
      timeStamp: t0 + 16
    });
    // Renderer commits chrome-error:// with NO parentFrameId and NO webRequest.onErrorOccurred!
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 6, url: 'chrome-error://chromewebdata/', timeStamp: t0 + 18 });

    // Frame 7 had ZERO navigation/request events (pre-existing broken iframe before extension load)
    const pageData = await harness.bridge.call('get_page_data', { tabId, sections: ['meta', 'iframes'] });
    assert.equal(pageData.failedFrames.length, 2);

    const xfoFail = pageData.failedFrames.find((f) => f.frameId === 6);
    assert.equal(xfoFail.diagnosis.category, 'x_frame_options');
    assert.equal(xfoFail.diagnosis.violatingAncestors.length, 1);
    assert.equal(xfoFail.diagnosis.violatingAncestors[0].frameId, 0);
    assert.ok(xfoFail.diagnosis.summary.includes('Immediate parent is same-origin, but an upper ancestor'));

    const preExistingFail = pageData.failedFrames.find((f) => f.frameId === 7);
    assert.equal(preExistingFail.diagnosis.category, 'frame_error');
    assert.ok(preExistingFail.diagnosis.summary.includes('Reload the tab'));

    // browser_console synthesizes the pre-existing broken frame AND returns the XFO diagnostic
    const logs = await harness.bridge.call('console', { tabId, levels: ['browser-error'] });
    assert.equal(logs.entries.length, 2);
    assert.ok(logs.entries.some((e) => e.frameId === 6 && e.category === 'x_frame_options'));
    assert.ok(logs.entries.some((e) => e.frameId === 7 && e.category === 'frame_error'));
  } finally {
    await harness.cleanup();
  }
});

test('diagnoses parent CSP frame-src block and network connection refused errors', async () => {
  const topFrame = mountFrameDom(
    '<html><body><iframe id="blocked-by-parent" src="http://127.0.0.1:18302/x"></iframe><iframe id="conn-refused" src="http://127.0.0.1:18399/down"></iframe></body></html>',
    'http://127.0.0.1:18301/'
  );

  const tabId = 70;
  const tabsMap = new Map([[tabId, { id: tabId, windowId: 1, index: 0, active: true, title: 'Strict Parent', url: 'http://127.0.0.1:18301/', status: 'complete' }]]);
  const framesByTab = new Map([[tabId, [
    { frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18301/', errorOccurred: false },
    { frameId: 31, parentFrameId: 0, url: 'chrome-error://chromewebdata/', errorOccurred: true },
    { frameId: 32, parentFrameId: 0, url: 'chrome-error://chromewebdata/', errorOccurred: true }
  ]]]);
  const frameEnginesByTab = new Map([[tabId, new Map([[0, topFrame.engine]])]]);

  const harness = await setupBackgroundHarness({ manifestVersion: 3, framesByTab, frameEnginesByTab, tabsMap });
  try {
    const t0 = Date.now();
    harness.emit('webRequest', 'onBeforeRequest', { requestId: 'req-top', tabId, frameId: 0, parentFrameId: -1, method: 'GET', url: 'http://127.0.0.1:18301/', type: 'main_frame', timeStamp: t0 });
    harness.emit('webRequest', 'onHeadersReceived', {
      requestId: 'req-top',
      tabId,
      frameId: 0,
      parentFrameId: -1,
      url: 'http://127.0.0.1:18301/',
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: [{ name: 'Content-Security-Policy', value: "frame-src 'self'" }],
      timeStamp: t0 + 3
    });
    harness.emit('webNavigation', 'onCommitted', { tabId, frameId: 0, parentFrameId: -1, url: 'http://127.0.0.1:18301/', timeStamp: t0 + 5 });

    // Frame 31: blocked by parent's frame-src 'self' before network response
    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 31, parentFrameId: 0, url: 'http://127.0.0.1:18302/x', timeStamp: t0 + 10 });
    harness.emit('webNavigation', 'onErrorOccurred', { tabId, frameId: 31, parentFrameId: 0, url: 'http://127.0.0.1:18302/x', error: 'net::ERR_BLOCKED_BY_CSP', timeStamp: t0 + 12 });

    // Frame 32: real TCP connection refused
    harness.emit('webNavigation', 'onBeforeNavigate', { tabId, frameId: 32, parentFrameId: 0, url: 'http://127.0.0.1:18399/down', timeStamp: t0 + 15 });
    harness.emit('webRequest', 'onBeforeRequest', { requestId: 'req-down', tabId, frameId: 32, parentFrameId: 0, method: 'GET', url: 'http://127.0.0.1:18399/down', type: 'sub_frame', timeStamp: t0 + 16 });
    harness.emit('webRequest', 'onErrorOccurred', { requestId: 'req-down', tabId, frameId: 32, error: 'net::ERR_CONNECTION_REFUSED', timeStamp: t0 + 20 });
    harness.emit('webNavigation', 'onErrorOccurred', { tabId, frameId: 32, parentFrameId: 0, url: 'http://127.0.0.1:18399/down', error: 'net::ERR_CONNECTION_REFUSED', timeStamp: t0 + 21 });

    const snap = await harness.bridge.call('snapshot', { tabId });
    assert.equal(snap.failedFrames.length, 2);
    const parentCspFail = snap.failedFrames.find((f) => f.frameId === 31);
    assert.equal(parentCspFail.diagnosis.category, 'csp_frame_src');
    assert.ok(parentCspFail.diagnosis.summary.includes("frame-src 'self'"));

    const netFail = snap.failedFrames.find((f) => f.frameId === 32);
    assert.equal(netFail.diagnosis.category, 'network_error');
    assert.equal(netFail.navigationError, 'net::ERR_CONNECTION_REFUSED');
  } finally {
    await harness.cleanup();
  }
});
