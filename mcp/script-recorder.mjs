import crypto from 'node:crypto';
import { slugifyScriptId } from './script-store.mjs';

const MAX_ROLLING_TRACE = 250;

const INTERACTIVE_ACTIONS = new Set([
  'click', 'fill', 'select', 'check', 'hover', 'press_key', 'scroll', 'drag', 'upload_file'
]);

const DEFAULT_NOISE_ACTIONS = new Set([
  'status', 'list_tabs', 'snapshot', 'query', 'console', 'network', 'screenshot'
]);

function extractOrigin(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.origin;
    }
  } catch {
    // ignore
  }
  return null;
}

function buildFallbackLocatorsFromParams(params = {}, prefix = '') {
  const key = (name) => prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name;
  const locatorsKey = prefix ? `${prefix}Locators` : 'locators';
  if (Array.isArray(params[locatorsKey]) && params[locatorsKey].length > 0) {
    return params[locatorsKey];
  }
  const out = [];
  if (params[key('selector')]) {
    const loc = { selector: params[key('selector')] };
    if (typeof params[key('index')] === 'number') loc.index = params[key('index')];
    out.push(loc);
  }
  if (params[key('xpath')]) {
    const loc = { xpath: params[key('xpath')] };
    if (typeof params[key('index')] === 'number') loc.index = params[key('index')];
    out.push(loc);
  }
  if (params[key('text')]) {
    const loc = { text: params[key('text')] };
    if (typeof params.exact === 'boolean') loc.exact = params.exact;
    if (params.role) loc.role = params.role;
    if (params.tag) loc.tag = params.tag;
    if (typeof params[key('index')] === 'number') loc.index = params[key('index')];
    out.push(loc);
  }
  const xKey = prefix === 'target' ? 'toX' : (prefix === 'source' ? 'fromX' : 'x');
  const yKey = prefix === 'target' ? 'toY' : (prefix === 'source' ? 'fromY' : 'y');
  if (typeof params[xKey] === 'number' && typeof params[yKey] === 'number') {
    out.push({ x: params[xKey], y: params[yKey] });
  }
  return out;
}

function sanitizeTraceParams(action, params = {}, sensitive = false) {
  const clean = { ...(params || {}) };
  // Never store giant base64 upload buffers in trace memory
  if (action === 'upload_file' && Array.isArray(clean.files)) {
    clean.files = clean.files.map((f) => ({ name: f.name, mimeType: f.mimeType, omittedBase64: true }));
  }
  if (sensitive && typeof clean.value === 'string') {
    clean.value = '[REDACTED_SENSITIVE]';
  }
  return clean;
}

function cleanStepParams(action, rawParams = {}) {
  const skipKeys = new Set([
    'tabId', 'frameId', 'ref', 'selector', 'xpath', 'text', 'exact', 'role', 'tag', 'index',
    'pierceShadow', 'allFrames', 'locators', 'timeoutMs', 'keepAwake',
    'sourceRef', 'sourceSelector', 'sourceXpath', 'sourceText', 'sourceLocators',
    'targetRef', 'targetSelector', 'targetXpath', 'targetText', 'targetLocators',
    'fromX', 'fromY', 'toX', 'toY', 'x', 'y', 'files'
  ]);

  // For wait / get_page_data / query, keep selector/text/exact as operational params
  if (action === 'wait' || action === 'get_page_data' || action === 'query' || action === 'snapshot') {
    for (const k of ['selector', 'xpath', 'text', 'exact', 'role', 'tag', 'pierceShadow', 'allFrames']) {
      skipKeys.delete(k);
    }
  }

  const out = {};
  for (const [k, v] of Object.entries(rawParams || {})) {
    if (skipKeys.has(k)) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function applyParameterizationValue(val, rules) {
  if (typeof val === 'string') {
    for (const rule of rules) {
      if (val === rule.literal) {
        return `{{${rule.varName}}}`;
      }
      if (val.includes(rule.literal)) {
        return val.split(rule.literal).join(`{{${rule.varName}}}`);
      }
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => applyParameterizationValue(item, rules));
  }
  if (val && typeof val === 'object') {
    const next = {};
    for (const [k, v] of Object.entries(val)) {
      next[k] = applyParameterizationValue(v, rules);
    }
    return next;
  }
  return val;
}

function describeStepLabel(action, step, targetName) {
  const label = targetName ? `"${targetName.slice(0, 32)}"` : '';
  switch (action) {
    case 'open_tab': return `Open tab ${step.params?.url || ''}`.trim();
    case 'navigate': return step.params?.url ? `Navigate to ${step.params.url}` : `Navigate (${step.params?.type || 'reload'})`;
    case 'click': return label ? `Click ${label}` : 'Click element';
    case 'fill': return label ? `Fill ${label}` : 'Fill input';
    case 'select': return label ? `Select on ${label}` : 'Select option';
    case 'check': return label ? `${step.params?.checked === false ? 'Uncheck' : 'Check'} ${label}` : 'Toggle checkbox';
    case 'hover': return label ? `Hover ${label}` : 'Hover element';
    case 'press_key': return `Press ${step.params?.key || 'key'}`;
    case 'scroll': return step.params?.intoView ? `Scroll ${label || 'element'} into view` : `Scroll ${step.params?.direction || step.params?.position || 'page'}`;
    case 'drag': return 'Drag and drop';
    case 'upload_file': return label ? `Upload file to ${label}` : 'Upload file';
    case 'wait': return 'Wait for page condition';
    case 'get_page_data': return 'Extract page data';
    default: return action;
  }
}

export function compileTraceToScript(entries = [], options = {}) {
  const tabIdFilter = typeof options.tabId === 'number' ? options.tabId : null;
  const includeActions = Array.isArray(options.includeActions) && options.includeActions.length > 0
    ? new Set(options.includeActions)
    : null;
  const includeObservations = Boolean(options.includeObservations);
  const keepFinalExtraction = options.includeDataExtraction !== false;

  // 1. Filter to successful entries matching optional tab filter
  let filtered = (entries || []).filter((e) => {
    if (!e || !e.ok) return false;
    if (tabIdFilter !== null && e.tabId !== tabIdFilter) return false;
    if (includeActions) return includeActions.has(e.action);
    if (includeObservations) return true;
    if (DEFAULT_NOISE_ACTIONS.has(e.action)) return false;
    if (e.action === 'dialog') {
      const op = String(e.params?.operation || 'status').toLowerCase();
      if (op !== 'arm' && op !== 'set' && op !== 'disarm') return false;
    }
    return true;
  });

  // Keep only the last get_page_data if multiple exploratory reads occurred, unless caller wants all
  if (!includeActions && !includeObservations && keepFinalExtraction) {
    let lastExtractIdx = -1;
    for (let i = filtered.length - 1; i >= 0; i--) {
      if (filtered[i].action === 'get_page_data') {
        lastExtractIdx = i;
        break;
      }
    }
    filtered = filtered.filter((e, idx) => e.action !== 'get_page_data' || idx === lastExtractIdx);
  } else if (!includeActions && !includeObservations && !keepFinalExtraction) {
    filtered = filtered.filter((e) => e.action !== 'get_page_data');
  }

  // 2. Deduplicate consecutive fills targeting the exact same element (keep final value)
  const merged = [];
  for (const entry of filtered) {
    const prev = merged[merged.length - 1];
    if (
      prev
      && prev.action === 'fill'
      && entry.action === 'fill'
      && prev.tabId === entry.tabId
      && prev.frameId === entry.frameId
      && JSON.stringify(prev.targetLocators || []) === JSON.stringify(entry.targetLocators || [])
      && (prev.targetLocators?.length > 0 || (prev.params?.selector && prev.params.selector === entry.params?.selector))
    ) {
      merged[merged.length - 1] = entry;
      continue;
    }
    merged.push(entry);
  }

  // 3. Prepare parameterization rules
  const inputs = {};
  const rules = [];
  if (options.parameterize && typeof options.parameterize === 'object') {
    for (const [literal, spec] of Object.entries(options.parameterize)) {
      if (!literal) continue;
      if (typeof spec === 'string') {
        const varName = spec.trim();
        if (!varName) continue;
        rules.push({ literal, varName });
        inputs[varName] = { type: 'string', default: literal, description: `Parameterized value for "${literal}"` };
      } else if (spec && typeof spec === 'object' && spec.name) {
        const varName = String(spec.name).trim();
        rules.push({ literal, varName });
        inputs[varName] = {
          type: spec.type || 'string',
          required: Boolean(spec.required),
          ...(spec.default !== undefined ? { default: spec.default } : (spec.required ? {} : { default: literal })),
          ...(spec.description ? { description: spec.description } : {}),
          ...(spec.sensitive ? { sensitive: true } : {})
        };
      }
    }
  }
  // Longer literals first so partial substrings don't clobber longer matches
  rules.sort((a, b) => b.literal.length - a.literal.length);

  // 4. Convert each trace entry to a durable Playbook step
  const origins = new Set();
  let firstUrl = null;
  let secretCounter = 0;
  const steps = [];

  for (let i = 0; i < merged.length; i++) {
    const entry = merged[i];
    const nextEntry = merged[i + 1];

    const candidateUrl = entry.params?.url || entry.pageUrl || entry.tabUrl || '';
    if (!firstUrl && /^https?:/i.test(candidateUrl)) firstUrl = candidateUrl;
    for (const u of [entry.params?.url, entry.pageUrl, entry.tabUrl]) {
      const origin = extractOrigin(u);
      if (origin) origins.add(origin);
    }

    const params = cleanStepParams(entry.action, entry.params);
    const step = {
      id: `s${steps.length + 1}`,
      action: entry.action,
      params
    };

    if (entry.action === 'drag') {
      const srcLocs = (entry.sourceLocators && entry.sourceLocators.length > 0)
        ? entry.sourceLocators
        : buildFallbackLocatorsFromParams(entry.params, 'source');
      const dstLocs = (entry.targetElementLocators && entry.targetElementLocators.length > 0)
        ? entry.targetElementLocators
        : buildFallbackLocatorsFromParams(entry.params, 'target');
      if (srcLocs.length > 0) step.sourceLocators = srcLocs;
      if (dstLocs.length > 0) step.targetLocators = dstLocs;
    } else if (INTERACTIVE_ACTIONS.has(entry.action)) {
      const locs = (entry.targetLocators && entry.targetLocators.length > 0)
        ? entry.targetLocators
        : buildFallbackLocatorsFromParams(entry.params);
      if (locs.length > 0) step.locators = locs;
    }

    if (entry.frameId > 0 && entry.frameUrl) {
      try {
        const u = new URL(entry.frameUrl);
        step.frameUrlContains = `${u.origin}${u.pathname}`;
      } catch {
        step.frameUrlContains = entry.frameUrl;
      }
    }

    // Auto-redact sensitive inputs (e.g. password fields) into required input parameters
    if (entry.action === 'fill' && entry.sensitive) {
      secretCounter += 1;
      const varName = secretCounter === 1 ? 'password' : `secret_${secretCounter}`;
      step.params.value = `{{${varName}}}`;
      inputs[varName] = {
        type: 'string',
        required: true,
        sensitive: true,
        description: `Sensitive input for ${entry.targetName || 'protected field'}`
      };
    }

    // Apply user-specified value parameterization
    if (rules.length > 0) {
      step.params = applyParameterizationValue(step.params, rules);
    }

    // Insert smart post-navigation stability wait if click/Enter triggered URL change and next step isn't already wait/navigate
    if (
      (entry.action === 'click' || (entry.action === 'fill' && entry.params?.pressEnter))
      && entry.urlChanged
      && (!nextEntry || (nextEntry.action !== 'wait' && nextEntry.action !== 'navigate'))
    ) {
      step.waitAfter = { domStableMs: 500, timeoutMs: 10000 };
    }

    // Auto-save output for get_page_data extraction step
    if (entry.action === 'get_page_data') {
      step.saveAs = options.extractSaveAs || 'pageData';
    }

    step.name = describeStepLabel(entry.action, step, entry.targetName);
    steps.push(step);
  }

  const name = options.name || options.id || 'Recorded Browser Workflow';
  const id = options.id || slugifyScriptId(name);
  const allowedOrigins = Array.isArray(options.allowedOrigins)
    ? options.allowedOrigins
    : (options.restrictOrigins === false ? [] : Array.from(origins));

  return {
    id,
    name,
    description: options.description || `Compiled from ${steps.length} recorded browser actions`,
    startUrl: options.startUrl || firstUrl || undefined,
    allowedOrigins,
    inputs,
    defaults: {
      autoWaitMs: 5000,
      retries: 1,
      retryDelayMs: 400
    },
    steps
  };
}

export function createActionRecorder() {
  let seq = 0;
  const rolling = [];
  let session = {
    recording: false,
    sessionId: null,
    startedAt: null,
    stoppedAt: null,
    tabIdFilter: null,
    entries: []
  };

  function recordAction({ action, params, result, error, ok, durationMs }) {
    seq += 1;
    const target = result && typeof result === 'object' ? result.target : null;
    const sensitive = Boolean(target && target.sensitive);
    const targetLocators = Array.isArray(target?.locators) ? target.locators : [];
    const sourceLocators = Array.isArray(result?.from?.locators) ? result.from.locators : [];
    const targetElementLocators = Array.isArray(result?.to?.locators) ? result.to.locators : [];
    const tabId = typeof result?.tabId === 'number'
      ? result.tabId
      : (typeof params?.tabId === 'number' ? params.tabId : null);

    const entry = {
      seq,
      ts: Date.now(),
      action,
      params: sanitizeTraceParams(action, params, sensitive),
      ok: Boolean(ok),
      durationMs: Math.max(0, Number(durationMs) || 0),
      tabId,
      frameId: typeof result?.frameId === 'number' ? result.frameId : (typeof params?.frameId === 'number' ? params.frameId : 0),
      frameUrl: result?.frameUrl || '',
      tabUrl: result?.tabUrl || result?.url || '',
      pageUrl: result?.currentUrl || result?.url || result?.tabUrl || '',
      urlChanged: Boolean(result?.urlChanged),
      targetName: target?.name || '',
      targetLocators,
      sourceLocators,
      targetElementLocators,
      sensitive,
      error: ok ? null : String(error || 'Action failed')
    };

    rolling.push(entry);
    if (rolling.length > MAX_ROLLING_TRACE) {
      rolling.splice(0, rolling.length - MAX_ROLLING_TRACE);
    }

    if (session.recording) {
      if (session.tabIdFilter === null || entry.tabId === session.tabIdFilter) {
        session.entries.push(entry);
      }
    }

    return entry;
  }

  function start(opts = {}) {
    session = {
      recording: true,
      sessionId: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      stoppedAt: null,
      tabIdFilter: typeof opts.tabId === 'number' ? opts.tabId : null,
      entries: []
    };
    return getStatus();
  }

  function stop() {
    if (session.recording) {
      session.recording = false;
      session.stoppedAt = new Date().toISOString();
    }
    return getStatus();
  }

  function clear(opts = {}) {
    if (opts.all !== false) {
      rolling.length = 0;
    }
    session.entries = [];
    return getStatus();
  }

  function getStatus() {
    return {
      recording: session.recording,
      sessionId: session.sessionId,
      startedAt: session.startedAt,
      stoppedAt: session.stoppedAt,
      tabIdFilter: session.tabIdFilter,
      sessionEntryCount: session.entries.length,
      rollingEntryCount: rolling.length
    };
  }

  function getEntries(opts = {}) {
    const source = opts.source || (session.entries.length > 0 ? 'session' : 'rolling');
    let list = source === 'session' ? [...session.entries] : [...rolling];
    if (typeof opts.tabId === 'number') {
      list = list.filter((e) => e.tabId === opts.tabId);
    }
    if (opts.onlyOk) {
      list = list.filter((e) => e.ok);
    }
    const limit = typeof opts.limit === 'number' && opts.limit > 0 ? Math.min(MAX_ROLLING_TRACE, opts.limit) : null;
    if (limit && list.length > limit) {
      list = list.slice(list.length - limit);
    }
    return {
      source,
      status: getStatus(),
      count: list.length,
      entries: list
    };
  }

  return {
    recordAction,
    start,
    stop,
    clear,
    getStatus,
    getEntries,
    compile(options = {}) {
      const { entries } = getEntries({
        source: options.source,
        tabId: options.tabId,
        limit: options.lastN
      });
      return compileTraceToScript(entries, options);
    }
  };
}
