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
const MAX_BROWSER_DIAGNOSTICS_PER_TAB = 100;
const MAX_DIALOG_EVENTS_PER_TAB = 100;
const MAX_CLOSED_DIALOG_TABS = 20;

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
const pendingBridgeRequests = new Map();
let bridgeReqSeq = 0;

// Passive chrome.webRequest & chrome.webNavigation per-tab buffers (no debugger permission required)
const webRequestsByTab = new Map();
const webRequestById = new Map();
const frameNavStateByTab = new Map();
const browserDiagnosticsByTab = new Map();
const dialogPolicyByTab = new Map();
const dialogEventsByTab = new Map();
const closedDialogTabOrder = [];
let browserDiagSeq = 0;

function normalizeBackgroundDialogAction(raw, fallback = 'dismiss') {
  const val = String(raw || '').toLowerCase();
  if (val === 'accept' || val === 'ok' || val === 'confirm' || val === 'yes' || val === 'true') return 'accept';
  if (val === 'dismiss' || val === 'cancel' || val === 'no' || val === 'false') return 'dismiss';
  if (val === 'passthrough' || val === 'native') return 'passthrough';
  return fallback;
}

function normalizeBackgroundDialogPolicy(raw = {}) {
  const enabled = raw.enabled !== false;
  const defaultAction = normalizeBackgroundDialogAction(raw.defaultAction ?? raw.action, 'dismiss');
  const defaultPromptText = raw.defaultPromptText !== undefined && raw.defaultPromptText !== null
    ? String(raw.defaultPromptText)
    : (raw.promptText !== undefined && raw.promptText !== null ? String(raw.promptText) : '');
  let expiresAt = null;
  if (typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0) {
    expiresAt = raw.expiresAt;
  } else if (typeof raw.ttlMs === 'number' && Number.isFinite(raw.ttlMs) && raw.ttlMs > 0) {
    expiresAt = Date.now() + Math.min(3600000, Math.max(1000, Math.round(raw.ttlMs)));
  }
  const rules = [];
  if (Array.isArray(raw.rules)) {
    for (let i = 0; i < raw.rules.length && i < 50; i += 1) {
      const r = raw.rules[i];
      if (!r || typeof r !== 'object') continue;
      const rType = ['alert', 'confirm', 'prompt', 'any'].includes(String(r.type || 'any').toLowerCase())
        ? String(r.type || 'any').toLowerCase()
        : 'any';
      rules.push({
        id: r.id ? String(r.id) : `rule_${i + 1}`,
        type: rType,
        match: r.match !== undefined && r.match !== null ? String(r.match) : '',
        regex: r.regex !== undefined && r.regex !== null ? String(r.regex) : '',
        action: normalizeBackgroundDialogAction(r.action, defaultAction),
        promptText: r.promptText !== undefined && r.promptText !== null ? String(r.promptText) : undefined,
        once: Boolean(r.once)
      });
    }
  }
  return {
    enabled,
    defaultAction,
    defaultPromptText,
    expiresAt,
    rules
  };
}

function recordBackgroundDialogEvent(tabId, frameId, entry) {
  if (typeof tabId !== 'number' || tabId < 0 || !entry || typeof entry !== 'object') return;
  let list = dialogEventsByTab.get(tabId);
  if (!list) {
    list = [];
    dialogEventsByTab.set(tabId, list);
  }
  const eventId = entry.eventId || `${tabId}_${frameId}_${entry.ts || Date.now()}_${entry.type || ''}_${entry.message || ''}`;
  if (list.some((item) => item.eventId === eventId)) return;
  list.push({
    ...entry,
    eventId,
    tabId,
    frameId: typeof frameId === 'number' ? frameId : 0
  });
  if (list.length > MAX_DIALOG_EVENTS_PER_TAB) {
    list.splice(0, list.length - MAX_DIALOG_EVENTS_PER_TAB);
  }
}

function getActiveTabDialogPolicy(tabId) {
  const policy = dialogPolicyByTab.get(tabId);
  if (!policy) return null;
  if (policy.enabled && policy.expiresAt && Date.now() > policy.expiresAt) {
    dialogPolicyByTab.delete(tabId);
    return null;
  }
  return policy;
}

const SECURITY_HEADER_NAMES = [
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'cross-origin-resource-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'access-control-allow-origin',
  'location'
];

const LONG_HEADER_NAMES = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
  'location'
]);

function getTabWebRequests(tabId) {
  let list = webRequestsByTab.get(tabId);
  if (!list) {
    list = [];
    webRequestsByTab.set(tabId, list);
  }
  return list;
}

function getTabFrameNavMap(tabId) {
  let map = frameNavStateByTab.get(tabId);
  if (!map) {
    map = new Map();
    frameNavStateByTab.set(tabId, map);
  }
  return map;
}

function getTabBrowserDiagnostics(tabId) {
  let list = browserDiagnosticsByTab.get(tabId);
  if (!list) {
    list = [];
    browserDiagnosticsByTab.set(tabId, list);
  }
  return list;
}

function extractResponseHeaders(rawHeaders) {
  const hdrs = {};
  if (!Array.isArray(rawHeaders)) return hdrs;
  for (const h of rawHeaders) {
    if (!h || !h.name) continue;
    const key = String(h.name).toLowerCase();
    const maxLen = LONG_HEADER_NAMES.has(key) ? 1600 : 400;
    const val = String(h.value || '').trim();
    if (!val) continue;
    if (Object.prototype.hasOwnProperty.call(hdrs, key)) {
      const merged = `${hdrs[key]}, ${val}`;
      hdrs[key] = merged.slice(0, maxLen);
    } else {
      hdrs[key] = val.slice(0, maxLen);
    }
  }
  return hdrs;
}

function pickSecurityHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const key of SECURITY_HEADER_NAMES) {
    if (Object.prototype.hasOwnProperty.call(headers, key) && headers[key]) {
      out[key] = headers[key];
    }
  }
  return out;
}

function isErrorPageUrl(url) {
  return typeof url === 'string' && /^chrome-error:/i.test(url);
}

function parseUrlOriginInfo(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    const protocol = u.protocol.toLowerCase();
    const defaultPort = protocol === 'https:' || protocol === 'wss:'
      ? '443'
      : (protocol === 'http:' || protocol === 'ws:' ? '80' : '');
    const effectivePort = u.port || defaultPort;
    return {
      url: u.href,
      origin: u.origin && u.origin !== 'null' ? u.origin.toLowerCase() : `${protocol}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}`,
      protocol,
      hostname: u.hostname.toLowerCase(),
      port: u.port || '',
      effectivePort,
      pathname: u.pathname || '/'
    };
  } catch {
    return null;
  }
}

function parseCspDirectiveTokens(cspHeaderValue, directiveName) {
  if (!cspHeaderValue || typeof cspHeaderValue !== 'string') return [];
  const targetDir = directiveName.toLowerCase();
  const policies = cspHeaderValue.split(',');
  const results = [];
  for (const rawPolicy of policies) {
    const directives = rawPolicy.split(';');
    for (const rawDir of directives) {
      const trimmed = rawDir.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts[0].toLowerCase() === targetDir) {
        results.push({
          rawDirective: trimmed,
          tokens: parts.slice(1)
        });
        break; // First occurrence per policy wins per CSP3 spec
      }
    }
  }
  return results;
}

function matchesCspSource(candidateInfo, rawToken, targetInfo) {
  if (!candidateInfo || !rawToken) return false;
  const token = rawToken.trim();
  const lower = token.toLowerCase();
  if (!lower || lower === "'none'") return false;
  if (lower === "'self'") {
    return Boolean(targetInfo && candidateInfo.origin === targetInfo.origin);
  }
  if (lower === '*') {
    return ['http:', 'https:', 'ws:', 'wss:'].includes(candidateInfo.protocol);
  }
  // Scheme source e.g. "https:" or "http:"
  if (/^[a-z][a-z0-9+.-]*:$/.test(lower)) {
    return candidateInfo.protocol === lower;
  }
  // Ignore quoted non-origin keywords like 'unsafe-inline', 'strict-dynamic', etc.
  if (lower.startsWith("'") && lower.endsWith("'")) {
    return false;
  }

  // Host source: [scheme://][host|[ipv6]][:port|*][/path]
  const m = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\[[^\]]+\]|[^/:]+)(?::(\d+|\*))?(\/.*)?$/i.exec(token);
  if (!m) return false;
  const srcScheme = m[1] ? `${m[1].toLowerCase()}:` : null;
  const srcHost = m[2].toLowerCase();
  const srcPort = m[3] || null;
  const srcPath = m[4] || null;

  if (srcScheme) {
    if (candidateInfo.protocol !== srcScheme) return false;
  } else if (targetInfo) {
    const allowedUpgrade = targetInfo.protocol === 'http:' && candidateInfo.protocol === 'https:';
    if (candidateInfo.protocol !== targetInfo.protocol && !allowedUpgrade) return false;
  }

  if (srcHost === '*') {
    // Matches any host
  } else if (srcHost.startsWith('*.')) {
    const suffix = srcHost.slice(1); // ".example.com"
    if (!candidateInfo.hostname.endsWith(suffix) || candidateInfo.hostname.length <= suffix.length) {
      return false;
    }
  } else if (candidateInfo.hostname !== srcHost) {
    return false;
  }

  if (srcPort === '*') {
    // Matches any port
  } else if (srcPort) {
    if (candidateInfo.effectivePort !== srcPort) return false;
  } else {
    const expectedDefault = srcScheme
      ? (srcScheme === 'https:' || srcScheme === 'wss:' ? '443' : (srcScheme === 'http:' || srcScheme === 'ws:' ? '80' : ''))
      : (targetInfo ? targetInfo.effectivePort : (candidateInfo.protocol === 'https:' ? '443' : '80'));
    if (expectedDefault && candidateInfo.effectivePort !== expectedDefault) return false;
  }

  if (srcPath && srcPath !== '/') {
    if (srcPath.endsWith('/')) {
      if (!candidateInfo.pathname.startsWith(srcPath)) return false;
    } else if (candidateInfo.pathname !== srcPath) {
      return false;
    }
  }

  return true;
}

function buildAncestorChain(tabId, startParentFrameId, liveFramesById = null) {
  const navMap = frameNavStateByTab.get(tabId);
  const chain = [];
  const visited = new Set();
  let curId = typeof startParentFrameId === 'number' ? startParentFrameId : -1;

  while (curId >= 0 && !visited.has(curId) && chain.length < 20) {
    visited.add(curId);
    const live = liveFramesById ? liveFramesById.get(curId) : null;
    const nav = navMap ? navMap.get(curId) : null;
    const url = (live && live.url && !isErrorPageUrl(live.url))
      ? live.url
      : (nav?.intendedUrl || nav?.committedUrl || live?.url || '');
    const parsed = parseUrlOriginInfo(url);
    chain.unshift({
      frameId: curId,
      url,
      origin: parsed ? parsed.origin : ''
    });
    const nextParent = typeof live?.parentFrameId === 'number'
      ? live.parentFrameId
      : (typeof nav?.parentFrameId === 'number' ? nav.parentFrameId : (curId === 0 ? -1 : 0));
    if (nextParent === curId) break;
    curId = nextParent;
  }
  return chain;
}

function findLatestFrameRequest(tabId, frameId, intendedUrl = '') {
  const list = webRequestsByTab.get(tabId);
  if (!list || list.length === 0) return null;
  const expectedType = frameId === 0 ? 'main_frame' : 'sub_frame';
  let fallback = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r.frameId !== frameId) continue;
    if (r.type !== expectedType && r.type !== 'main_frame' && r.type !== 'sub_frame') continue;
    if (intendedUrl && (r.url === intendedUrl || r.redirectedFrom === intendedUrl)) {
      return r;
    }
    if (!fallback) fallback = r;
  }
  return fallback;
}

function diagnoseFrameFailure({
  frameId,
  parentFrameId,
  committedUrl,
  intendedUrl,
  navError,
  ancestorChain,
  matchedReq,
  parentReq
}) {
  const effectiveUrl = intendedUrl || matchedReq?.url || '';
  const targetInfo = parseUrlOriginInfo(effectiveUrl);
  const effectiveNavError = navError || matchedReq?.error || null;
  const httpStatus = typeof matchedReq?.statusCode === 'number' ? matchedReq.statusCode : null;
  const secHeaders = pickSecurityHeaders(matchedReq?.responseHeaders);
  const parentSecHeaders = pickSecurityHeaders(parentReq?.responseHeaders);
  const ancestors = Array.isArray(ancestorChain) ? ancestorChain : [];
  const validAncestors = ancestors
    .map((a) => ({ ...a, info: parseUrlOriginInfo(a.url) }))
    .filter((a) => a.info);

  // 1. Check child enforced Content-Security-Policy frame-ancestors (takes precedence over X-Frame-Options per CSP3)
  const cspHeader = secHeaders['content-security-policy'] || '';
  const frameAncestorDirectives = parseCspDirectiveTokens(cspHeader, 'frame-ancestors');
  if (frameAncestorDirectives.length > 0 && validAncestors.length > 0) {
    for (const dir of frameAncestorDirectives) {
      const violating = [];
      for (const anc of validAncestors) {
        const allowed = dir.tokens.some((tok) => matchesCspSource(anc.info, tok, targetInfo));
        if (!allowed) {
          violating.push({ frameId: anc.frameId, url: anc.url, origin: anc.info.origin });
        }
      }
      if (violating.length > 0) {
        const immediateParent = validAncestors[validAncestors.length - 1];
        const immediateParentAllowed = !violating.some((v) => v.frameId === immediateParent.frameId);
        const nestedNote = validAncestors.length > 1 && immediateParentAllowed
          ? ' Immediate parent is allowed, but an upper ancestor in the nested iframe chain violates frame-ancestors.'
          : (validAncestors.length > 1 ? ' Note: frame-ancestors validates EVERY ancestor in nested iframes.' : '');
        const violatingList = violating.map((v) => `f${v.frameId} (${v.origin})`).join(', ');
        return {
          category: 'csp_frame_ancestors',
          confidence: 'high',
          httpStatus,
          navigationError: effectiveNavError,
          policy: dir.rawDirective,
          violatingAncestors: violating,
          summary: `Blocked by CSP "${dir.rawDirective}"${httpStatus !== null ? ` (server returned HTTP ${httpStatus}, browser refused iframe rendering)` : ''}. Violating ancestor(s): ${violatingList}.${nestedNote}`
        };
      }
    }
  }

  // 2. Check X-Frame-Options (only enforced when no CSP frame-ancestors directive is present)
  const xfoRaw = secHeaders['x-frame-options'] || '';
  if (xfoRaw && frameAncestorDirectives.length === 0 && validAncestors.length > 0) {
    const xfoTokens = xfoRaw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (xfoTokens.includes('DENY')) {
      const violating = validAncestors.map((a) => ({ frameId: a.frameId, url: a.url, origin: a.info.origin }));
      return {
        category: 'x_frame_options',
        confidence: 'high',
        httpStatus,
        navigationError: effectiveNavError,
        policy: `X-Frame-Options: ${xfoRaw}`,
        violatingAncestors: violating,
        summary: `Blocked by X-Frame-Options: ${xfoRaw}${httpStatus !== null ? ` (server returned HTTP ${httpStatus})` : ''}. Framing is denied for all ancestors.`
      };
    }
    if (xfoTokens.includes('SAMEORIGIN') && targetInfo) {
      const violating = validAncestors
        .filter((a) => a.info.origin !== targetInfo.origin)
        .map((a) => ({ frameId: a.frameId, url: a.url, origin: a.info.origin }));
      if (violating.length > 0) {
        const immediateParent = validAncestors[validAncestors.length - 1];
        const nestedNote = validAncestors.length > 1 && immediateParent.info.origin === targetInfo.origin
          ? ' Immediate parent is same-origin, but an upper ancestor in the nested iframe chain is cross-origin.'
          : '';
        const violatingList = violating.map((v) => `f${v.frameId} (${v.origin})`).join(', ');
        return {
          category: 'x_frame_options',
          confidence: 'high',
          httpStatus,
          navigationError: effectiveNavError,
          policy: `X-Frame-Options: ${xfoRaw}`,
          violatingAncestors: violating,
          summary: `Blocked by X-Frame-Options: ${xfoRaw}${httpStatus !== null ? ` (server returned HTTP ${httpStatus})` : ''}. Cross-origin ancestor(s): ${violatingList} vs target ${targetInfo.origin}.${nestedNote}`
        };
      }
    }
  }

  // 3. Check parent frame CSP frame-src / child-src when blocked before response
  const errStr = String(effectiveNavError || '');
  if (/ERR_BLOCKED_BY_(CSP|CLIENT)/i.test(errStr) && parentSecHeaders['content-security-policy'] && targetInfo) {
    const parentFrame = validAncestors.length > 0 ? validAncestors[validAncestors.length - 1] : null;
    const parentInfo = parentFrame ? parentFrame.info : null;
    const parentCsp = parentSecHeaders['content-security-policy'];
    let dirs = parseCspDirectiveTokens(parentCsp, 'frame-src');
    if (dirs.length === 0) dirs = parseCspDirectiveTokens(parentCsp, 'child-src');
    if (dirs.length === 0) dirs = parseCspDirectiveTokens(parentCsp, 'default-src');
    for (const dir of dirs) {
      const allowed = dir.tokens.some((tok) => matchesCspSource(targetInfo, tok, parentInfo));
      if (!allowed) {
        return {
          category: 'csp_frame_src',
          confidence: 'high',
          httpStatus,
          navigationError: effectiveNavError,
          policy: dir.rawDirective,
          violatingAncestors: parentFrame ? [{ frameId: parentFrame.frameId, url: parentFrame.url, origin: parentFrame.info.origin }] : [],
          summary: `Blocked by parent frame f${parentFrameId} CSP "${dir.rawDirective}": refused to frame ${targetInfo.origin} (${errStr}).`
        };
      }
    }
  }

  // 4. ERR_BLOCKED_BY_RESPONSE (CORP / COEP / other response header policy)
  if (/ERR_BLOCKED_BY_RESPONSE/i.test(errStr)) {
    const corp = secHeaders['cross-origin-resource-policy'] || '';
    const parentCoep = parentSecHeaders['cross-origin-embedder-policy'] || '';
    if (corp || parentCoep) {
      return {
        category: 'corp_coep_blocked',
        confidence: 'medium',
        httpStatus,
        navigationError: effectiveNavError,
        policy: [corp ? `CORP: ${corp}` : '', parentCoep ? `Parent COEP: ${parentCoep}` : ''].filter(Boolean).join('; '),
        violatingAncestors: [],
        summary: `Blocked by response isolation policy (${errStr})${httpStatus !== null ? ` after HTTP ${httpStatus}` : ''}: ${[corp ? `Cross-Origin-Resource-Policy=${corp}` : '', parentCoep ? `parent Cross-Origin-Embedder-Policy=${parentCoep}` : ''].filter(Boolean).join(', ')}.`
      };
    }
    return {
      category: 'blocked_by_response',
      confidence: 'medium',
      httpStatus,
      navigationError: effectiveNavError,
      policy: cspHeader || xfoRaw || '',
      violatingAncestors: [],
      summary: `Frame f${frameId} blocked by browser response policy (${errStr})${httpStatus !== null ? ` after server returned HTTP ${httpStatus}` : ''}. Inspect responseHeaders (CSP frame-ancestors / X-Frame-Options / CORP / COEP).`
    };
  }

  // 5. TLS / certificate errors
  if (/ERR_(CERT|SSL)_/i.test(errStr)) {
    return {
      category: 'tls_error',
      confidence: 'high',
      httpStatus,
      navigationError: effectiveNavError,
      policy: '',
      violatingAncestors: [],
      summary: `TLS/certificate error (${errStr}) while loading frame f${frameId}${effectiveUrl ? ` (${effectiveUrl})` : ''}.`
    };
  }

  // 6. Transport / DNS / connection errors
  if (errStr) {
    return {
      category: 'network_error',
      confidence: 'high',
      httpStatus,
      navigationError: effectiveNavError,
      policy: '',
      violatingAncestors: [],
      summary: `Navigation failed (${errStr}) for frame f${frameId}${effectiveUrl ? ` (${effectiveUrl})` : ''}${httpStatus !== null ? ` (HTTP ${httpStatus})` : ''}.`
    };
  }

  // 7. HTTP 4xx/5xx error
  if (httpStatus !== null && httpStatus >= 400) {
    return {
      category: 'http_error',
      confidence: 'medium',
      httpStatus,
      navigationError: null,
      policy: '',
      violatingAncestors: [],
      summary: `Frame f${frameId}${effectiveUrl ? ` (${effectiveUrl})` : ''} failed with HTTP ${httpStatus}.`
    };
  }

  // 8. Pre-existing chrome-error:// frame observed before webRequest/webNavigation listeners saw it
  return {
    category: 'frame_error',
    confidence: 'low',
    httpStatus,
    navigationError: null,
    policy: '',
    violatingAncestors: [],
    summary: `Frame f${frameId} committed "${committedUrl || 'chrome-error://chromewebdata/'}" before navigation/response headers were observed. Reload the tab to capture HTTP status, CSP/X-Frame-Options headers, and exact net::ERR_* code.`
  };
}

function recordBrowserDiagnostic(tabId, entry) {
  const list = getTabBrowserDiagnostics(tabId);
  const now = entry.ts || Date.now();
  const url = entry.intendedUrl || entry.committedUrl || '';
  const category = entry.diagnosis?.category || 'frame_error';

  // Deduplicate/upgrade when webRequest.onErrorOccurred, webNavigation.onErrorOccurred, and onCommitted(chrome-error://) fire back-to-back
  for (let i = list.length - 1; i >= 0; i--) {
    const prev = list[i];
    if (now - prev.ts > 1500) break;
    if (prev.frameId === entry.frameId && (prev.url === url || !prev.url || !url)) {
      const rank = (cat) => (cat === 'csp_frame_ancestors' || cat === 'x_frame_options' || cat === 'csp_frame_src' ? 3 : (cat === 'frame_error' ? 1 : 2));
      if (rank(category) >= rank(prev.category) || (!prev.navigationError && entry.navigationError)) {
        prev.ts = now;
        prev.parentFrameId = typeof entry.parentFrameId === 'number' ? entry.parentFrameId : prev.parentFrameId;
        prev.category = category;
        prev.url = url || prev.url;
        prev.text = entry.diagnosis?.summary || entry.navigationError || prev.text;
        prev.navigationError = entry.navigationError || prev.navigationError;
        prev.httpStatus = typeof entry.httpStatus === 'number' ? entry.httpStatus : prev.httpStatus;
        prev.responseHeaders = Object.keys(entry.responseHeaders || {}).length > 0 ? entry.responseHeaders : prev.responseHeaders;
        prev.ancestorChain = (entry.ancestorChain && entry.ancestorChain.length > 0) ? entry.ancestorChain : prev.ancestorChain;
        prev.diagnosis = entry.diagnosis || prev.diagnosis;
      }
      return;
    }
  }

  browserDiagSeq += 1;
  list.push({
    id: `nav_${browserDiagSeq}`,
    ts: now,
    frameId: entry.frameId,
    parentFrameId: entry.parentFrameId,
    level: 'error',
    source: 'webNavigation',
    category,
    url,
    text: entry.diagnosis?.summary || entry.navigationError || 'Frame navigation failed',
    navigationError: entry.navigationError || null,
    httpStatus: typeof entry.httpStatus === 'number' ? entry.httpStatus : null,
    responseHeaders: entry.responseHeaders || {},
    ancestorChain: entry.ancestorChain || [],
    diagnosis: entry.diagnosis || null
  });
  if (list.length > MAX_BROWSER_DIAGNOSTICS_PER_TAB) {
    list.splice(0, list.length - MAX_BROWSER_DIAGNOSTICS_PER_TAB);
  }
}

function recordFrameFailureEvent({ tabId, frameId, parentFrameId, intendedUrl, committedUrl, navError, ts, matchedReq }) {
  const navMap = getTabFrameNavMap(tabId);
  const prev = navMap.get(frameId) || {};
  const resolvedParent = typeof parentFrameId === 'number' && parentFrameId >= 0
    ? parentFrameId
    : (typeof prev.parentFrameId === 'number' ? prev.parentFrameId : (frameId === 0 ? -1 : 0));
  const resolvedIntended = (intendedUrl && !isErrorPageUrl(intendedUrl))
    ? intendedUrl
    : (prev.intendedUrl || matchedReq?.url || '');
  const req = matchedReq || findLatestFrameRequest(tabId, frameId, resolvedIntended);
  const parentReq = resolvedParent >= 0 ? findLatestFrameRequest(tabId, resolvedParent) : null;
  const ancestorChain = buildAncestorChain(tabId, resolvedParent);
  const effectiveError = navError || prev.lastError || req?.error || null;
  const resolvedCommitted = committedUrl || prev.committedUrl || 'chrome-error://chromewebdata/';

  const diagnosis = diagnoseFrameFailure({
    frameId,
    parentFrameId: resolvedParent,
    committedUrl: resolvedCommitted,
    intendedUrl: resolvedIntended || req?.url || '',
    navError: effectiveError,
    ancestorChain,
    matchedReq: req,
    parentReq
  });

  const finalUrl = resolvedIntended || req?.url || '';
  navMap.set(frameId, {
    ...prev,
    frameId,
    parentFrameId: resolvedParent,
    intendedUrl: finalUrl,
    committedUrl: resolvedCommitted,
    lastError: effectiveError,
    errorAt: ts || Date.now(),
    status: 'error',
    lastDiagnosis: diagnosis
  });

  if (req) {
    if (effectiveError) req.navigationError = effectiveError;
    req.diagnosis = diagnosis;
  }

  // Skip bare ERR_ABORTED noise from normal redirects/SPA cancellations unless a CSP/XFO block was diagnosed
  const isNoisyAbort = /^net::ERR_ABORTED$/i.test(String(effectiveError || ''))
    && diagnosis.category !== 'csp_frame_ancestors'
    && diagnosis.category !== 'x_frame_options'
    && diagnosis.category !== 'csp_frame_src';
  if (!isNoisyAbort) {
    recordBrowserDiagnostic(tabId, {
      ts: ts || Date.now(),
      frameId,
      parentFrameId: resolvedParent,
      intendedUrl: finalUrl,
      committedUrl: resolvedCommitted,
      navigationError: effectiveError,
      httpStatus: typeof req?.statusCode === 'number' ? req.statusCode : null,
      responseHeaders: pickSecurityHeaders(req?.responseHeaders),
      ancestorChain,
      diagnosis
    });
  }
}

function queryBrowserDiagnostics(tabId, params = {}) {
  const list = browserDiagnosticsByTab.get(tabId) || [];
  const explicitFrameId = typeof params.frameId === 'number' ? params.frameId : null;
  const levels = Array.isArray(params.levels) && params.levels.length > 0
    ? new Set(params.levels.map((l) => String(l).toLowerCase()))
    : null;
  const search = params.search ? String(params.search).toLowerCase() : '';

  const matched = list.filter((item) => {
    if (explicitFrameId !== null && item.frameId !== explicitFrameId) return false;
    if (levels) {
      const isCspLike = item.category === 'csp_frame_ancestors' || item.category === 'csp_frame_src' || item.category === 'x_frame_options';
      const hitLevel = levels.has(item.level)
        || levels.has('browser-error')
        || (isCspLike && levels.has('csp'));
      if (!hitLevel) return false;
    }
    if (search && !String(item.text || '').toLowerCase().includes(search) && !String(item.url || '').toLowerCase().includes(search)) {
      return false;
    }
    return true;
  });

  if (params.clear) {
    if (explicitFrameId !== null) {
      browserDiagnosticsByTab.set(tabId, list.filter((item) => item.frameId !== explicitFrameId));
    } else {
      browserDiagnosticsByTab.set(tabId, []);
    }
  }

  return matched;
}

function setupWebRequestListeners() {
  if (!chrome.webRequest) return;
  const filter = { urls: ['<all_urls>'] };

  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (typeof details.tabId !== 'number' || details.tabId < 0) return;
    const parentFrameId = typeof details.parentFrameId === 'number' ? details.parentFrameId : -1;
    const entry = {
      requestId: details.requestId,
      tabId: details.tabId,
      frameId: details.frameId,
      parentFrameId,
      initiator: details.initiator || details.documentUrl || null,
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
      navigationError: null,
      diagnosis: null,
      responseHeaders: {}
    };
    const list = getTabWebRequests(details.tabId);
    list.push(entry);
    webRequestById.set(details.requestId, entry);
    if (list.length > MAX_WEB_REQUESTS_PER_TAB) {
      const removed = list.splice(0, list.length - MAX_WEB_REQUESTS_PER_TAB);
      for (const r of removed) webRequestById.delete(r.requestId);
    }

    if (details.type === 'main_frame' || details.type === 'sub_frame') {
      const navMap = getTabFrameNavMap(details.tabId);
      const prev = navMap.get(details.frameId) || {};
      navMap.set(details.frameId, {
        ...prev,
        frameId: details.frameId,
        parentFrameId: parentFrameId >= 0 ? parentFrameId : (typeof prev.parentFrameId === 'number' ? prev.parentFrameId : (details.frameId === 0 ? -1 : 0)),
        intendedUrl: isErrorPageUrl(details.url) ? (prev.intendedUrl || '') : details.url
      });
    }
  }, filter);

  if (chrome.webRequest.onHeadersReceived && typeof chrome.webRequest.onHeadersReceived.addListener === 'function') {
    chrome.webRequest.onHeadersReceived.addListener((details) => {
      const entry = webRequestById.get(details.requestId);
      if (!entry) return;
      if (details.url && details.url !== entry.url) {
        if (!entry.redirectedFrom) entry.redirectedFrom = entry.url;
        entry.url = details.url;
      }
      entry.statusCode = details.statusCode;
      entry.statusLine = details.statusLine || '';
      if (Array.isArray(details.responseHeaders)) {
        entry.responseHeaders = extractResponseHeaders(details.responseHeaders);
      }
      if ((entry.type === 'main_frame' || entry.type === 'sub_frame') && entry.url && !isErrorPageUrl(entry.url)) {
        const navMap = getTabFrameNavMap(entry.tabId);
        const prev = navMap.get(entry.frameId) || {};
        navMap.set(entry.frameId, {
          ...prev,
          frameId: entry.frameId,
          parentFrameId: entry.parentFrameId >= 0 ? entry.parentFrameId : (typeof prev.parentFrameId === 'number' ? prev.parentFrameId : (entry.frameId === 0 ? -1 : 0)),
          intendedUrl: entry.url
        });
      }
    }, filter, ['responseHeaders']);
  }

  chrome.webRequest.onCompleted.addListener((details) => {
    const entry = webRequestById.get(details.requestId);
    if (!entry) return;
    if (details.url && details.url !== entry.url) {
      if (!entry.redirectedFrom) entry.redirectedFrom = entry.url;
      entry.url = details.url;
    }
    entry.statusCode = details.statusCode;
    entry.statusLine = details.statusLine || '';
    entry.fromCache = Boolean(details.fromCache);
    entry.ip = details.ip || null;
    entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry.startedAt));
    if (Array.isArray(details.responseHeaders)) {
      entry.responseHeaders = extractResponseHeaders(details.responseHeaders);
    }
  }, filter, ['responseHeaders']);

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    const entry = webRequestById.get(details.requestId);
    if (!entry) return;
    entry.error = details.error || 'net::ERR_FAILED';
    entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry.startedAt));
    if (entry.type === 'main_frame' || entry.type === 'sub_frame') {
      recordFrameFailureEvent({
        tabId: entry.tabId,
        frameId: entry.frameId,
        parentFrameId: entry.parentFrameId,
        intendedUrl: entry.url,
        navError: entry.error,
        ts: Math.round(details.timeStamp || Date.now()),
        matchedReq: entry
      });
    }
  }, filter);

  chrome.tabs.onRemoved.addListener((tabId) => {
    const list = webRequestsByTab.get(tabId);
    if (list) {
      for (const r of list) webRequestById.delete(r.requestId);
      webRequestsByTab.delete(tabId);
    }
    frameNavStateByTab.delete(tabId);
    browserDiagnosticsByTab.delete(tabId);
    dialogPolicyByTab.delete(tabId);
    if (dialogEventsByTab.has(tabId)) {
      const idx = closedDialogTabOrder.indexOf(tabId);
      if (idx >= 0) closedDialogTabOrder.splice(idx, 1);
      closedDialogTabOrder.push(tabId);
      while (closedDialogTabOrder.length > MAX_CLOSED_DIALOG_TABS) {
        const oldest = closedDialogTabOrder.shift();
        if (oldest !== undefined) dialogEventsByTab.delete(oldest);
      }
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

function setupWebNavigationListeners() {
  if (!chrome.webNavigation) return;

  if (chrome.webNavigation.onBeforeNavigate && typeof chrome.webNavigation.onBeforeNavigate.addListener === 'function') {
    chrome.webNavigation.onBeforeNavigate.addListener((details) => {
      if (typeof details.tabId !== 'number' || details.tabId < 0) return;
      const navMap = getTabFrameNavMap(details.tabId);
      if (details.frameId === 0) {
        navMap.clear();
      }
      const prev = navMap.get(details.frameId) || {};
      const parentFrameId = typeof details.parentFrameId === 'number'
        ? details.parentFrameId
        : (typeof prev.parentFrameId === 'number' ? prev.parentFrameId : (details.frameId === 0 ? -1 : 0));
      navMap.set(details.frameId, {
        frameId: details.frameId,
        parentFrameId,
        intendedUrl: isErrorPageUrl(details.url) ? (prev.intendedUrl || '') : (details.url || ''),
        committedUrl: prev.committedUrl || '',
        lastError: null,
        errorAt: null,
        status: 'loading',
        lastDiagnosis: null
      });
    });
  }

  if (chrome.webNavigation.onCommitted && typeof chrome.webNavigation.onCommitted.addListener === 'function') {
    chrome.webNavigation.onCommitted.addListener((details) => {
      if (typeof details.tabId !== 'number' || details.tabId < 0) return;
      const navMap = getTabFrameNavMap(details.tabId);
      const prev = navMap.get(details.frameId) || {};
      // Preserve parentFrameId from onBeforeNavigate/webRequest because Chrome <106 (MV2 QiAnXin) omits it on onCommitted
      const parentFrameId = typeof details.parentFrameId === 'number'
        ? details.parentFrameId
        : (typeof prev.parentFrameId === 'number' ? prev.parentFrameId : (details.frameId === 0 ? -1 : 0));
      const committedUrl = details.url || '';
      if (isErrorPageUrl(committedUrl)) {
        recordFrameFailureEvent({
          tabId: details.tabId,
          frameId: details.frameId,
          parentFrameId,
          intendedUrl: prev.intendedUrl || '',
          committedUrl,
          navError: prev.lastError || null,
          ts: Math.round(details.timeStamp || Date.now())
        });
      } else {
        navMap.set(details.frameId, {
          frameId: details.frameId,
          parentFrameId,
          intendedUrl: committedUrl,
          committedUrl,
          lastError: null,
          errorAt: null,
          status: 'committed',
          lastDiagnosis: null
        });
        // Re-sync armed tab dialog policy across cross-origin navigations / newly committed iframes
        const activePolicy = getActiveTabDialogPolicy(details.tabId);
        if (activePolicy && activePolicy.enabled && !isRestrictedUrl(committedUrl)) {
          sendToFrame(details.tabId, details.frameId, 'dialog', {
            operation: 'arm',
            ...activePolicy
          }).catch(() => {});
        }
      }
    });
  }

  if (chrome.webNavigation.onErrorOccurred && typeof chrome.webNavigation.onErrorOccurred.addListener === 'function') {
    chrome.webNavigation.onErrorOccurred.addListener((details) => {
      if (typeof details.tabId !== 'number' || details.tabId < 0) return;
      recordFrameFailureEvent({
        tabId: details.tabId,
        frameId: details.frameId,
        parentFrameId: typeof details.parentFrameId === 'number' ? details.parentFrameId : -1,
        intendedUrl: details.url || '',
        navError: details.error || 'net::ERR_FAILED',
        ts: Math.round(details.timeStamp || Date.now())
      });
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
setupWebNavigationListeners();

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

function rejectPendingBridgeRequests(reason) {
  for (const [id, entry] of pendingBridgeRequests.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    pendingBridgeRequests.delete(id);
  }
}

function requestBridge(op, payload = {}, timeoutMs = 60000) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('Bridge WebSocket is not connected'));
  }
  bridgeReqSeq += 1;
  const id = `breq_${Date.now()}_${bridgeReqSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingBridgeRequests.delete(id);
      reject(new Error(`Bridge request "${op}" timed out after ${timeoutMs}ms`));
    }, Math.max(2000, timeoutMs));
    pendingBridgeRequests.set(id, { resolve, reject, timer });
    try {
      sendWs({ type: 'bridge_request', id, op, payload });
    } catch (err) {
      clearTimeout(timer);
      pendingBridgeRequests.delete(id);
      reject(err);
    }
  });
}

function disconnectSocket() {
  clearTimers();
  rejectPendingBridgeRequests('Bridge WebSocket disconnected');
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
    if (msg.type === 'bridge_response' && msg.id) {
      const pending = pendingBridgeRequests.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingBridgeRequests.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error?.message || msg.error || 'Bridge request failed'));
      }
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
    rejectPendingBridgeRequests(ev.reason || 'Bridge WebSocket closed');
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

function buildFailedFrameReport(tabId, rawFrame, liveFramesById) {
  const navMap = frameNavStateByTab.get(tabId);
  const navState = navMap ? navMap.get(rawFrame.frameId) : null;
  const parentFrameId = typeof rawFrame.parentFrameId === 'number'
    ? rawFrame.parentFrameId
    : (typeof navState?.parentFrameId === 'number' ? navState.parentFrameId : (rawFrame.frameId === 0 ? -1 : 0));
  const committedUrl = rawFrame.url || navState?.committedUrl || 'chrome-error://chromewebdata/';
  const initialIntended = navState?.intendedUrl || '';
  const matchedReq = findLatestFrameRequest(tabId, rawFrame.frameId, initialIntended);
  const intendedUrl = initialIntended || matchedReq?.url || '';
  const parentReq = parentFrameId >= 0 ? findLatestFrameRequest(tabId, parentFrameId) : null;
  const ancestorChain = buildAncestorChain(tabId, parentFrameId, liveFramesById);
  const navError = navState?.lastError || matchedReq?.error || null;

  const diagnosis = diagnoseFrameFailure({
    frameId: rawFrame.frameId,
    parentFrameId,
    committedUrl,
    intendedUrl,
    navError,
    ancestorChain,
    matchedReq,
    parentReq
  });

  return {
    frameId: rawFrame.frameId,
    parentFrameId,
    committedUrl,
    intendedUrl,
    errorOccurred: true,
    navigationError: navError,
    httpStatus: typeof matchedReq?.statusCode === 'number' ? matchedReq.statusCode : null,
    responseHeaders: pickSecurityHeaders(matchedReq?.responseHeaders),
    ancestorChain,
    diagnosis
  };
}

async function inspectTabFrames(tabId, maxFrames = 15) {
  try {
    const frames = await callChrome(chrome.webNavigation, 'getAllFrames', { tabId });
    if (!Array.isArray(frames) || frames.length === 0) {
      return {
        scriptableFrames: [{ frameId: 0, parentFrameId: -1, url: '' }],
        failedFrames: [],
        allFrames: [{ frameId: 0, parentFrameId: -1, url: '' }]
      };
    }

    const liveFramesById = new Map();
    for (const f of frames) {
      liveFramesById.set(f.frameId, f);
    }

    const failedFrames = [];
    const scriptable = [];
    for (const f of frames) {
      const isFailed = Boolean(f.errorOccurred) || isErrorPageUrl(f.url);
      if (isFailed) {
        failedFrames.push(buildFailedFrameReport(tabId, f, liveFramesById));
        continue;
      }
      if (f.frameId === 0 || isFrameScriptableUrl(f.url)) {
        scriptable.push(f);
      }
    }

    scriptable.sort((a, b) => a.frameId - b.frameId);
    failedFrames.sort((a, b) => a.frameId - b.frameId);

    const slicedScriptable = scriptable.slice(0, maxFrames);
    const mainFailed = failedFrames.some((f) => f.frameId === 0);
    if (!mainFailed && !slicedScriptable.some((f) => f.frameId === 0)) {
      slicedScriptable.unshift({ frameId: 0, parentFrameId: -1, url: '' });
    }

    return {
      scriptableFrames: slicedScriptable,
      failedFrames,
      allFrames: frames
    };
  } catch {
    return {
      scriptableFrames: [{ frameId: 0, parentFrameId: -1, url: '' }],
      failedFrames: [],
      allFrames: [{ frameId: 0, parentFrameId: -1, url: '' }]
    };
  }
}

async function getTabFrames(tabId, maxFrames = 15) {
  const inspected = await inspectTabFrames(tabId, maxFrames);
  return inspected.scriptableFrames;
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

function enrichFailedFramesWithDomIframes(failedFrames, frameResults) {
  if (!Array.isArray(failedFrames) || failedFrames.length === 0) return failedFrames;
  const iframesByParentFrame = new Map();
  for (const fr of frameResults) {
    if (Array.isArray(fr.data?.iframes) && fr.data.iframes.length > 0) {
      iframesByParentFrame.set(fr.frameId, fr.data.iframes);
    }
  }
  return failedFrames.map((ff) => {
    const parentIframes = iframesByParentFrame.get(ff.parentFrameId);
    if (!parentIframes || parentIframes.length === 0) return ff;
    const matchedDomIframe = ff.intendedUrl
      ? parentIframes.find((item) => item.resolvedSrc === ff.intendedUrl || item.src === ff.intendedUrl)
      : (parentIframes.length === 1 ? parentIframes[0] : null);
    if (!matchedDomIframe) return ff;
    return {
      ...ff,
      intendedUrl: ff.intendedUrl || matchedDomIframe.resolvedSrc || matchedDomIframe.src || '',
      domIframe: {
        ref: matchedDomIframe.ref,
        id: matchedDomIframe.id,
        name: matchedDomIframe.name,
        src: matchedDomIframe.src,
        resolvedSrc: matchedDomIframe.resolvedSrc,
        sandbox: matchedDomIframe.sandbox
      }
    };
  });
}

async function handleMultiFrameObservation(tab, action, params) {
  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot inspect restricted Chrome page: ${tab.url}`);
  }

  const explicitFrameId = typeof params.frameId === 'number' ? params.frameId : null;
  const includeAllFrames = explicitFrameId === null && params.allFrames !== false;
  const inspected = await inspectTabFrames(tab.id, params.maxFrames || 15);
  const frames = explicitFrameId !== null
    ? (inspected.failedFrames.some((f) => f.frameId === explicitFrameId)
      ? []
      : [{ frameId: explicitFrameId, parentFrameId: -1, url: tab.url }])
    : includeAllFrames
      ? inspected.scriptableFrames
      : (inspected.failedFrames.some((f) => f.frameId === 0)
        ? []
        : [{ frameId: 0, parentFrameId: -1, url: tab.url }]);

  const scopedFailedFrames = explicitFrameId !== null
    ? inspected.failedFrames.filter((f) => f.frameId === explicitFrameId)
    : (includeAllFrames ? inspected.failedFrames : inspected.failedFrames.filter((f) => f.frameId === 0));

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
  const failedFrames = enrichFailedFramesWithDomIframes(scopedFailedFrames, frameResults);

  for (const ff of failedFrames) {
    skippedFrames.push({
      frameId: ff.frameId,
      parentFrameId: ff.parentFrameId,
      url: ff.committedUrl,
      intendedUrl: ff.intendedUrl,
      errorOccurred: true,
      navigationError: ff.navigationError,
      httpStatus: ff.httpStatus,
      reason: ff.diagnosis?.summary || `Frame failed to load (${ff.committedUrl})`
    });
  }

  if (frameResults.length === 0) {
    const firstDiag = failedFrames[0]?.diagnosis?.summary;
    const firstReason = firstDiag || skippedFrames[0]?.reason || 'No accessible frame responded';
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
        iframes: sf.data.iframes,
        elements: sf.data.elements,
        elementCount: sf.data.elementCount
      })),
      framesSummary: frameResults.map((f) => ({
        frameId: f.frameId,
        parentFrameId: f.parentFrameId,
        url: f.url,
        elementCount: f.data.elementCount ?? 0
      })),
      failedFrames,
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
      failedFrames,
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
    failedFrames,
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
      try {
        await callChrome(chrome.scripting, 'executeScript', {
          target: { tabId, frameIds: [frameId] },
          files: ['dialog-relay.js']
        });
      } catch {
        // best-effort isolated-world relay for already-open tabs
      }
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
    if (failedOnly && !(item.error || item.navigationError || (item.statusCode !== null && item.statusCode >= 400))) return false;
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

function filterDialogEntries(entries, params = {}) {
  const typeFilter = params.type && params.type !== 'any' ? String(params.type).toLowerCase() : '';
  const search = params.search ? String(params.search).toLowerCase() : '';
  const limit = Math.min(MAX_DIALOG_EVENTS_PER_TAB, Math.max(1, Number(params.limit) || 50));

  let items = entries.filter((item) => {
    if (typeFilter && item.type !== typeFilter) return false;
    if (search && !String(item.message || '').toLowerCase().includes(search)) return false;
    return true;
  });
  items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const totalMatched = items.length;
  if (items.length > limit) {
    items = items.slice(items.length - limit);
  }
  return { totalMatched, entries: items };
}

function mergeDialogEntries(primary = [], secondary = []) {
  const byId = new Map();
  for (const item of [...primary, ...secondary]) {
    if (!item || typeof item !== 'object') continue;
    const key = item.eventId || `${item.tabId ?? ''}_${item.frameId ?? 0}_${item.ts || 0}_${item.type || ''}_${item.message || ''}`;
    if (!byId.has(key)) {
      byId.set(key, { ...item, eventId: key });
    }
  }
  return Array.from(byId.values());
}

async function handleDialogAction(params = {}) {
  const op = String(params.operation || 'status').toLowerCase();
  if (!['arm', 'set', 'disarm', 'status', 'history', 'clear'].includes(op)) {
    throw new Error(`Unsupported dialog operation: ${op}`);
  }

  // Global history/clear across all tabs (including recently closed popup windows)
  if ((op === 'history' || op === 'clear') && params.allTabs === true) {
    const allEntries = [];
    for (const list of dialogEventsByTab.values()) {
      allEntries.push(...list);
    }
    if (op === 'clear') {
      dialogEventsByTab.clear();
      closedDialogTabOrder.length = 0;
      return { operation: 'clear', allTabs: true, cleared: true };
    }
    const filtered = filterDialogEntries(allEntries, params);
    if (params.clear) {
      dialogEventsByTab.clear();
      closedDialogTabOrder.length = 0;
    }
    return {
      operation: 'history',
      allTabs: true,
      totalMatched: filtered.totalMatched,
      entries: filtered.entries
    };
  }

  let tab = null;
  try {
    tab = await resolveTab(params.tabId);
  } catch (err) {
    // Allow reading/clearing buffered dialog events even after a popup tab auto-closed (e.g., confirm -> window.close())
    if ((op === 'history' || op === 'clear') && typeof params.tabId === 'number') {
      const bgList = dialogEventsByTab.get(params.tabId) || [];
      if (op === 'clear') {
        dialogEventsByTab.delete(params.tabId);
        return {
          tabId: params.tabId,
          tabClosed: true,
          operation: 'clear',
          cleared: true
        };
      }
      const filtered = filterDialogEntries(bgList, params);
      if (params.clear) {
        dialogEventsByTab.delete(params.tabId);
      }
      return {
        tabId: params.tabId,
        tabClosed: true,
        operation: 'history',
        policy: null,
        totalMatched: filtered.totalMatched,
        entries: filtered.entries
      };
    }
    throw err;
  }

  if (typeof params.tabId === 'number' && params.keepAwake !== false) {
    await keepTabAwake(tab.id);
  }

  if (isRestrictedUrl(tab.url)) {
    if (op === 'history' || op === 'clear') {
      const bgList = dialogEventsByTab.get(tab.id) || [];
      if (op === 'clear') {
        dialogEventsByTab.delete(tab.id);
        return { tabId: tab.id, tabUrl: tab.url, operation: 'clear', cleared: true };
      }
      const filtered = filterDialogEntries(bgList, params);
      if (params.clear) dialogEventsByTab.delete(tab.id);
      return {
        tabId: tab.id,
        tabUrl: tab.url,
        operation: 'history',
        policy: getActiveTabDialogPolicy(tab.id),
        totalMatched: filtered.totalMatched,
        entries: filtered.entries
      };
    }
    throw new Error(`Cannot configure dialog hook on restricted Chrome page: ${tab.url}`);
  }

  const explicitFrameId = typeof params.frameId === 'number' ? params.frameId : null;
  const includeAllFrames = explicitFrameId === null && params.allFrames !== false;
  const inspected = await inspectTabFrames(tab.id, params.maxFrames || 15);
  const frames = explicitFrameId !== null
    ? (inspected.failedFrames.some((f) => f.frameId === explicitFrameId)
      ? []
      : [{ frameId: explicitFrameId, parentFrameId: -1, url: tab.url }])
    : includeAllFrames
      ? inspected.scriptableFrames
      : (inspected.failedFrames.some((f) => f.frameId === 0)
        ? []
        : [{ frameId: 0, parentFrameId: -1, url: tab.url }]);

  const normalizedOp = op === 'set' ? 'arm' : op;
  let frameParams = { ...params, operation: normalizedOp };
  let activePolicy = getActiveTabDialogPolicy(tab.id);

  if (normalizedOp === 'arm') {
    activePolicy = normalizeBackgroundDialogPolicy({ ...params, enabled: true });
    dialogPolicyByTab.set(tab.id, activePolicy);
    frameParams = { operation: 'arm', ...activePolicy };
  } else if (normalizedOp === 'disarm') {
    dialogPolicyByTab.delete(tab.id);
    activePolicy = null;
    frameParams = { operation: 'disarm' };
  }

  const frameEntries = [];
  const framesSummary = [];
  const skippedFrames = [];
  let hookNewlyInjected = false;
  let observedPolicy = activePolicy;

  await Promise.all(frames.map(async (frame) => {
    try {
      let resp = await sendToFrame(tab.id, frame.frameId, 'dialog', frameParams);
      if (resp && resp.ok && resp.data && resp.data.hookActive === false) {
        const injected = await ensurePageHookInFrame(tab.id, frame.frameId);
        if (injected) {
          hookNewlyInjected = true;
          resp = await sendToFrame(tab.id, frame.frameId, 'dialog', frameParams);
        }
      }
      if (!resp || !resp.ok) {
        skippedFrames.push({ frameId: frame.frameId, url: frame.url, reason: resp?.error || 'Frame error' });
        return;
      }
      if (resp.data?.policy && (frame.frameId === 0 || !observedPolicy)) {
        observedPolicy = resp.data.policy;
      }
      if (Array.isArray(resp.data?.entries)) {
        for (const e of resp.data.entries) {
          const enriched = { tabId: tab.id, frameId: frame.frameId, ...e };
          frameEntries.push(enriched);
          recordBackgroundDialogEvent(tab.id, frame.frameId, enriched);
        }
      }
      framesSummary.push({
        frameId: frame.frameId,
        url: frame.url,
        hookActive: Boolean(resp.data?.hookActive),
        hookInstalledAt: resp.data?.hookInstalledAt || null
      });
    } catch (err) {
      skippedFrames.push({
        frameId: frame.frameId,
        url: frame.url,
        reason: String(err && err.message ? err.message : err)
      });
    }
  }));

  if (normalizedOp === 'clear') {
    dialogEventsByTab.delete(tab.id);
    return {
      tabId: tab.id,
      tabUrl: tab.url,
      operation: 'clear',
      cleared: true,
      policy: observedPolicy,
      framesSummary,
      skippedFrames
    };
  }

  const bgList = dialogEventsByTab.get(tab.id) || [];
  const mergedAll = mergeDialogEntries(bgList, frameEntries);
  const filtered = filterDialogEntries(mergedAll, params);

  if (normalizedOp === 'history' && params.clear) {
    dialogEventsByTab.delete(tab.id);
  }

  if (normalizedOp === 'arm' || normalizedOp === 'disarm') {
    return {
      tabId: tab.id,
      tabUrl: tab.url,
      operation: normalizedOp,
      hookNewlyInjected,
      policy: observedPolicy,
      framesSummary,
      skippedFrames
    };
  }

  if (normalizedOp === 'status') {
    return {
      tabId: tab.id,
      tabUrl: tab.url,
      operation: 'status',
      hookNewlyInjected,
      policy: observedPolicy,
      bufferedCount: mergedAll.length,
      recentEntries: filtered.entries.slice(-10),
      framesSummary,
      skippedFrames
    };
  }

  // history
  return {
    tabId: tab.id,
    tabUrl: tab.url,
    operation: 'history',
    hookNewlyInjected,
    policy: observedPolicy,
    totalMatched: filtered.totalMatched,
    entries: filtered.entries,
    framesSummary,
    skippedFrames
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
  const inspected = await inspectTabFrames(tab.id, params.maxFrames || 15);
  const frames = needPageHook
    ? (explicitFrameId !== null
      ? (inspected.failedFrames.some((f) => f.frameId === explicitFrameId)
        ? []
        : [{ frameId: explicitFrameId, parentFrameId: -1, url: tab.url }])
      : includeAllFrames
        ? inspected.scriptableFrames
        : (inspected.failedFrames.some((f) => f.frameId === 0)
          ? []
          : [{ frameId: 0, parentFrameId: -1, url: tab.url }]))
    : [];

  const scopedFailedFrames = explicitFrameId !== null
    ? inspected.failedFrames.filter((f) => f.frameId === explicitFrameId)
    : (includeAllFrames ? inspected.failedFrames : inspected.failedFrames.filter((f) => f.frameId === 0));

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

  for (const ff of scopedFailedFrames) {
    skippedFrames.push({
      frameId: ff.frameId,
      parentFrameId: ff.parentFrameId,
      url: ff.committedUrl,
      intendedUrl: ff.intendedUrl,
      errorOccurred: true,
      navigationError: ff.navigationError,
      httpStatus: ff.httpStatus,
      reason: ff.diagnosis?.summary || `Frame failed to load (${ff.committedUrl})`
    });
  }

  const limit = Math.min(300, Math.max(1, Number(params.limit) || (action === 'console' ? 100 : 50)));
  if (action === 'console') {
    const navDiagnostics = queryBrowserDiagnostics(tab.id, params);
    const coveredFrameIds = new Set(navDiagnostics.map((d) => d.frameId));
    const levelsFilter = Array.isArray(params.levels) && params.levels.length > 0
      ? new Set(params.levels.map((l) => String(l).toLowerCase()))
      : null;
    const searchFilter = params.search ? String(params.search).toLowerCase() : '';
    const synthesized = [];
    for (const ff of scopedFailedFrames) {
      if (coveredFrameIds.has(ff.frameId)) continue;
      const cat = ff.diagnosis?.category || 'frame_error';
      const isCspLike = cat === 'csp_frame_ancestors' || cat === 'csp_frame_src' || cat === 'x_frame_options';
      if (levelsFilter && !(levelsFilter.has('error') || levelsFilter.has('browser-error') || (isCspLike && levelsFilter.has('csp')))) {
        continue;
      }
      const text = ff.diagnosis?.summary || `Frame f${ff.frameId} failed to load (${ff.committedUrl})`;
      const url = ff.intendedUrl || ff.committedUrl || '';
      if (searchFilter && !text.toLowerCase().includes(searchFilter) && !url.toLowerCase().includes(searchFilter)) {
        continue;
      }
      synthesized.push({
        id: `frame_${ff.frameId}`,
        ts: Date.now(),
        frameId: ff.frameId,
        parentFrameId: ff.parentFrameId,
        level: 'error',
        source: 'webNavigation',
        category: cat,
        url,
        text,
        navigationError: ff.navigationError || null,
        httpStatus: ff.httpStatus,
        responseHeaders: ff.responseHeaders || {},
        ancestorChain: ff.ancestorChain || [],
        diagnosis: ff.diagnosis || null
      });
    }
    const mergedEntries = [...entries, ...navDiagnostics, ...synthesized];
    mergedEntries.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const sliced = mergedEntries.length > limit ? mergedEntries.slice(mergedEntries.length - limit) : mergedEntries;
    return {
      tabId: tab.id,
      tabUrl: tab.url,
      hookNewlyInjected,
      note: hookNewlyInjected
        ? 'Page hook was just injected into this already-open tab; console logs emitted after this point will be captured.'
        : undefined,
      totalMatched: mergedEntries.length,
      entries: sliced,
      framesSummary,
      failedFrames: scopedFailedFrames,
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
    result.failedFrames = scopedFailedFrames;
  }
  return result;
}

async function handleWaitAction(tab, params = {}) {
  const timeoutMs = Math.min(300000, Math.max(100, Number(params.timeoutMs) || 10000));
  const start = Date.now();
  const hasCondition = Boolean(params.selector || params.text || params.urlContains || params.urlRegex || params.domStableMs);

  // Pure delay runs directly in Service Worker (never throttled by background/occluded tabs)
  if (typeof params.ms === 'number' && !hasCondition) {
    const delay = Math.min(120000, Math.max(0, params.ms));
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
    const quietMs = Math.min(30000, Math.max(100, Number(params.domStableMs)));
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
  const maxWait = 15000;
  const waitAfterMs = typeof params.waitAfterMs === 'number'
    ? Math.min(maxWait, Math.max(0, params.waitAfterMs))
    : defaultWait;

  const dialogCursorBefore = (dialogEventsByTab.get(tab.id) || []).length;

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
    const newDialogs = (dialogEventsByTab.get(tab.id) || []).slice(dialogCursorBefore);
    if (newDialogs.length > 0) {
      result.interceptedDialogs = newDialogs;
    }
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
        // Tab may have auto-closed after an intercepted dialog -> window.close()
        result.tabClosed = true;
      }
    }
  }

  const newDialogs = (dialogEventsByTab.get(tab.id) || []).slice(dialogCursorBefore);
  if (newDialogs.length > 0) {
    result.interceptedDialogs = newDialogs;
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
  let resolvedFrameUrl = frameId === 0 ? (tab.url || '') : '';

  if (typeof params.frameId !== 'number' && !parsedRef && !parsedTargetRef && params.frameUrlContains) {
    const frames = await getTabFrames(tab.id, 20);
    const needle = String(params.frameUrlContains).toLowerCase();
    const matchedFrame = frames.find((f) => String(f.url || '').toLowerCase().includes(needle));
    if (matchedFrame) {
      frameId = matchedFrame.frameId;
      resolvedFrameUrl = matchedFrame.url || '';
    }
  }

  const normalizedParams = { ...params };
  if (parsedRef) normalizedParams.ref = parsedRef.localRef;
  if (parsedTargetRef) normalizedParams.targetRef = parsedTargetRef.localRef;

  const resp = await sendToFrame(tab.id, frameId, action, normalizedParams);
  if (resp && resp.ok) {
    if (frameId > 0 && !resolvedFrameUrl) {
      try {
        const frames = await getTabFrames(tab.id, 20);
        resolvedFrameUrl = frames.find((f) => f.frameId === frameId)?.url || '';
      } catch { /* ignore */ }
    }
    const out = {
      tabId: tab.id,
      frameId,
      tabUrl: tab.url || '',
      ...prefixFrameRefs(resp.data, frameId)
    };
    if (frameId > 0 && resolvedFrameUrl) out.frameUrl = resolvedFrameUrl;
    return out;
  }

  // Auto-fallback across child iframes when selector/xpath/text target wasn't found in main frame
  const canProbeSubframes =
    resp?.code === 'NOT_FOUND'
    && typeof params.frameId !== 'number'
    && !parsedRef
    && !params.frameUrlContains
    && params.allFrames !== false;

  if (canProbeSubframes) {
    const frames = await getTabFrames(tab.id, 15);
    for (const frame of frames) {
      if (frame.frameId === frameId) continue;
      try {
        const subResp = await sendToFrame(tab.id, frame.frameId, action, normalizedParams);
        if (subResp && subResp.ok) {
          const out = {
            tabId: tab.id,
            frameId: frame.frameId,
            tabUrl: tab.url || '',
            ...prefixFrameRefs(subResp.data, frame.frameId)
          };
          if (frame.frameId > 0 && frame.url) out.frameUrl = frame.url;
          return out;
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

    case 'dialog': {
      return await handleDialogAction(params);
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

// Popup & dialog relay message handler
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.__exDevDialogEvent && message.entry) {
    const tabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : -1;
    const frameId = sender && typeof sender.frameId === 'number' ? sender.frameId : 0;
    if (tabId >= 0) {
      recordBackgroundDialogEvent(tabId, frameId, message.entry);
    }
    return false;
  }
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
      return;
    }
    if (message.cmd === 'bridge_api') {
      try {
        const timeoutMs = typeof message.timeoutMs === 'number' ? message.timeoutMs : 120000;
        const result = await requestBridge(message.op, message.payload || {}, timeoutMs);
        sendResponse({ ok: true, result });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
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
