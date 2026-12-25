import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createScriptStore, validateAndNormalizeScript } from './script-store.mjs';
import { createActionRecorder } from './script-recorder.mjs';
import { runScript as executeScript } from './script-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_EXT_PATH = path.join(__dirname, 'pinned-extension.json');

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 19366;
export const DEFAULT_RPC_TIMEOUT_MS = Math.max(1000, Number(process.env.EX_DEV_RPC_TIMEOUT_MS) || 30000);
export const BRIDGE_SERVICE_NAME = 'ex-dev-bridge';
export const BRIDGE_VERSION = '1.1.0';

export function loadDefaultPinnedExtensionId() {
  try {
    if (!fs.existsSync(PINNED_EXT_PATH)) return null;
    const data = JSON.parse(fs.readFileSync(PINNED_EXT_PATH, 'utf8'));
    if (data && typeof data.extensionId === 'string' && /^[a-p]{32}$/.test(data.extensionId)) {
      return data.extensionId;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveAllowedExtensionIds(options = {}) {
  if (options.allowAnyExtension === true || process.env.EX_DEV_ALLOW_ANY_EXTENSION === '1') {
    return null; // allow any chrome-extension:// origin
  }
  if (Array.isArray(options.allowedExtensionIds)) {
    return options.allowedExtensionIds.filter(Boolean);
  }
  if (process.env.EX_DEV_ALLOWED_EXTENSION_IDS) {
    return process.env.EX_DEV_ALLOWED_EXTENSION_IDS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const pinned = loadDefaultPinnedExtensionId();
  return pinned ? [pinned] : null;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isAllowedOrigin(origin, allowedExtensionIds = null) {
  if (!origin) return true; // Local Node / CLI client without browser Origin header
  const m = /^chrome-extension:\/\/([a-p]{32})$/i.exec(origin);
  if (!m) return false;
  if (!allowedExtensionIds || allowedExtensionIds.length === 0) return true;
  return allowedExtensionIds.includes(m[1].toLowerCase());
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

export function createBridgeServer(options = {}) {
  const host = options.host || DEFAULT_HOST;
  const port = Number(options.port) || DEFAULT_PORT;
  const token = options.token || '';
  const allowedExtensionIds = resolveAllowedExtensionIds(options);
  const logger = options.logger || (() => {});
  const scriptStore = createScriptStore({ scriptsDir: options.scriptsDir });
  const recorder = createActionRecorder();

  let extensionWs = null;
  let extensionInfo = null;
  let connectedAt = null;
  const pending = new Map();
  const extensionWaiters = [];

  function notifyExtensionConnected() {
    while (extensionWaiters.length > 0) {
      const waiter = extensionWaiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(true);
    }
  }

  function waitForExtension(waitMs = 2500) {
    if (extensionWs && extensionWs.readyState === 1) {
      return Promise.resolve(true);
    }
    if (waitMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = extensionWaiters.indexOf(waiter);
        if (idx >= 0) extensionWaiters.splice(idx, 1);
        resolve(false);
      }, waitMs);
      extensionWaiters.push(waiter);
    });
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  }

  async function callExtension(action, params = {}, callOpts = {}) {
    const timeoutMs = Math.max(1000, Number(callOpts.timeoutMs) || DEFAULT_RPC_TIMEOUT_MS);
    const waitForExtMs = typeof callOpts.waitForExtensionMs === 'number' ? callOpts.waitForExtensionMs : 2500;
    const skipTrace = Boolean(callOpts.skipTrace);
    const traceParams = callOpts.traceParams || params;
    const started = Date.now();

    if (!extensionWs || extensionWs.readyState !== 1) {
      await waitForExtension(waitForExtMs);
    }
    if (!extensionWs || extensionWs.readyState !== 1) {
      const err = new Error(
        `Chrome extension (ex-dev) is not connected to ws://${host}:${port}/ws. `
        + `Load ex-dev/extension in chrome://extensions and ensure it is enabled.`
      );
      err.code = 'EXTENSION_NOT_CONNECTED';
      throw err;
    }

    const id = crypto.randomUUID();
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          const err = new Error(`RPC action "${action}" timed out after ${timeoutMs}ms`);
          err.code = 'RPC_TIMEOUT';
          reject(err);
        }, timeoutMs);

        pending.set(id, { resolve, reject, timer, action });
        try {
          extensionWs.send(JSON.stringify({ type: 'rpc', id, action, params }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
      if (!skipTrace) {
        recorder.recordAction({
          action,
          params: traceParams,
          result,
          ok: true,
          durationMs: Date.now() - started
        });
      }
      return result;
    } catch (err) {
      if (!skipTrace) {
        recorder.recordAction({
          action,
          params: traceParams,
          ok: false,
          error: err?.message || String(err),
          durationMs: Date.now() - started
        });
      }
      throw err;
    }
  }

  const internalBridgeAdapter = { call: callExtension };

  function listScripts() {
    return {
      scriptsDir: scriptStore.scriptsDir,
      scripts: scriptStore.listScripts()
    };
  }

  function getScript(id) {
    return scriptStore.getScript(id);
  }

  function saveScript(payload = {}) {
    if (payload.fromTrace) {
      const compiled = recorder.compile({
        id: payload.id,
        name: payload.name,
        description: payload.description,
        source: payload.source,
        tabId: payload.tabId,
        lastN: payload.lastN,
        includeActions: payload.includeActions,
        includeObservations: payload.includeObservations,
        includeDataExtraction: payload.includeDataExtraction,
        parameterize: payload.parameterize,
        allowedOrigins: payload.allowedOrigins,
        restrictOrigins: payload.restrictOrigins,
        startUrl: payload.startUrl,
        extractSaveAs: payload.extractSaveAs
      });
      if (!compiled.steps || compiled.steps.length === 0) {
        const err = new Error('No replayable actions found in recorded trace. Perform actions first or pass explicit steps.');
        err.code = 'EMPTY_TRACE';
        throw err;
      }
      if (payload.tags) compiled.tags = payload.tags;
      if (payload.defaults) compiled.defaults = { ...compiled.defaults, ...payload.defaults };
      if (payload.inputs) compiled.inputs = { ...compiled.inputs, ...payload.inputs };
      const saved = scriptStore.saveScript(compiled);
      return { compiledFromTrace: true, script: saved };
    }
    const raw = payload.script && typeof payload.script === 'object' ? payload.script : payload;
    const saved = scriptStore.saveScript(raw);
    return { compiledFromTrace: false, script: saved };
  }

  function deleteScript(id) {
    return scriptStore.deleteScript(id);
  }

  function getScriptHistory(id) {
    return scriptStore.getScriptHistory(id);
  }

  function rollbackScript(id, version = null) {
    return scriptStore.rollbackScript(id, typeof version === 'number' ? version : null);
  }

  function exportScript(id, format = 'mjs') {
    const actualPort = server.address()?.port ?? port;
    return scriptStore.exportScript(id, format, { host, port: actualPort });
  }

  async function runScript(payload = {}) {
    let targetScript;
    if (payload.scriptId) {
      targetScript = scriptStore.getScript(payload.scriptId);
    } else if (payload.script && typeof payload.script === 'object') {
      targetScript = validateAndNormalizeScript(payload.script);
    } else {
      const err = new Error('runScript requires either scriptId or inline script');
      err.code = 'INVALID_PARAMS';
      throw err;
    }
    return await executeScript(internalBridgeAdapter, targetScript, {
      inputs: payload.inputs || {},
      tabId: payload.tabId,
      openNewTab: Boolean(payload.openNewTab),
      backgroundWindow: Boolean(payload.backgroundWindow),
      confirmed: Boolean(payload.confirmed),
      startStepIndex: payload.startStepIndex,
      stopAtStepIndex: payload.stopAtStepIndex,
      dryRun: Boolean(payload.dryRun),
      defaultAutoWaitMs: payload.defaultAutoWaitMs
    });
  }

  function getTrace(opts = {}) {
    return recorder.getEntries(opts);
  }

  function startTrace(opts = {}) {
    return recorder.start(opts);
  }

  function stopTrace() {
    return recorder.stop();
  }

  function clearTrace(opts = {}) {
    return recorder.clear(opts);
  }

  async function handleBridgeControlOp(op, payload = {}) {
    switch (op) {
      case 'list_scripts': return listScripts();
      case 'get_script': return getScript(payload.id || payload.scriptId);
      case 'save_script': return saveScript(payload);
      case 'delete_script': return deleteScript(payload.id || payload.scriptId);
      case 'script_history': return getScriptHistory(payload.id || payload.scriptId);
      case 'script_rollback': return rollbackScript(payload.id || payload.scriptId, payload.version);
      case 'run_script': return await runScript(payload);
      case 'export_script': return exportScript(payload.id || payload.scriptId, payload.format || 'mjs');
      case 'trace_status': return recorder.getStatus();
      case 'get_trace': return getTrace(payload);
      case 'trace_start': return startTrace(payload);
      case 'trace_stop': return stopTrace();
      case 'trace_clear': return clearTrace(payload);
      default: {
        const err = new Error(`Unknown bridge control op: ${op}`);
        err.code = 'UNKNOWN_OP';
        throw err;
      }
    }
  }

  function getStatus() {
    return {
      ok: true,
      service: BRIDGE_SERVICE_NAME,
      version: BRIDGE_VERSION,
      mode: 'host',
      host,
      port: server.address()?.port ?? port,
      pairingMode: allowedExtensionIds ? (token ? 'pinned-id+token' : 'pinned-extension-id') : (token ? 'token' : 'open-local'),
      allowedExtensionIds: allowedExtensionIds || ['*'],
      tokenRequired: Boolean(token),
      extensionConnected: Boolean(extensionWs && extensionWs.readyState === 1),
      extensionInfo,
      connectedAt,
      pendingRequests: pending.size,
      scriptsDir: scriptStore.scriptsDir,
      scriptCount: scriptStore.listScripts().length,
      trace: recorder.getStatus()
    };
  }

  function checkHttpToken(req, res, urlObj) {
    if (!token) return true;
    const supplied = req.headers['x-ex-dev-token'] || urlObj.searchParams.get('token') || '';
    if (!safeEqual(supplied, token)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized: invalid token' }));
      return false;
    }
    return true;
  }

  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  function sendErr(res, err) {
    const code = err?.code || 'INTERNAL_ERROR';
    const status = code === 'EXTENSION_NOT_CONNECTED'
      ? 503
      : ((code === 'SCRIPT_NOT_FOUND' || code === 'HISTORY_NOT_FOUND')
        ? 404
        : (['INVALID_SCRIPT_ID', 'INVALID_PARAMS', 'MISSING_INPUT', 'EMPTY_TRACE'].includes(code) ? 400 : 500));
    sendJson(res, status, {
      ok: false,
      code,
      error: err?.message || String(err)
    });
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${host}:${port}`);
    const origin = req.headers.origin;

    if (!isAllowedOrigin(origin, allowedExtensionIds)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(getStatus()));
      return;
    }

    if (req.method === 'POST' && urlObj.pathname === '/rpc') {
      if (!checkHttpToken(req, res, urlObj)) return;

      try {
        const body = await readJsonBody(req);
        if (!body || typeof body.action !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Missing string field: action' });
          return;
        }
        const paramsObj = body.params || {};
        const inferredParamTimeout = typeof paramsObj.timeoutMs === 'number'
          ? (['wait', 'open_tab', 'navigate', 'select'].includes(body.action)
            ? paramsObj.timeoutMs + 5000
            : paramsObj.timeoutMs)
          : undefined;
        const result = await callExtension(body.action, paramsObj, {
          timeoutMs: body.timeoutMs ?? inferredParamTimeout,
          waitForExtensionMs: body.waitForExtensionMs,
          skipTrace: Boolean(body.skipTrace),
          traceParams: body.traceParams
        });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        const status = err.code === 'EXTENSION_NOT_CONNECTED' ? 503 : 500;
        sendJson(res, status, {
          ok: false,
          code: err.code || 'RPC_ERROR',
          error: err.message || String(err)
        });
      }
      return;
    }

    // --- Trace recording endpoints ---
    if (urlObj.pathname === '/trace' && req.method === 'GET') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const tabIdRaw = urlObj.searchParams.get('tabId');
        const limitRaw = urlObj.searchParams.get('limit');
        const resData = getTrace({
          source: urlObj.searchParams.get('source') || undefined,
          tabId: tabIdRaw !== null && tabIdRaw !== '' ? Number(tabIdRaw) : undefined,
          onlyOk: urlObj.searchParams.get('onlyOk') === 'true',
          limit: limitRaw ? Number(limitRaw) : undefined
        });
        sendJson(res, 200, { ok: true, result: resData });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    if (urlObj.pathname === '/trace/start' && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, result: startTrace(body || {}) });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    if (urlObj.pathname === '/trace/stop' && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        sendJson(res, 200, { ok: true, result: stopTrace() });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    if (urlObj.pathname === '/trace/clear' && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, result: clearTrace(body || {}) });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    // --- Reusable Script (Playbook) endpoints ---
    if (urlObj.pathname === '/scripts' && req.method === 'GET') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        sendJson(res, 200, { ok: true, result: listScripts() });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    if (urlObj.pathname === '/scripts' && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, result: saveScript(body || {}) });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    if (urlObj.pathname === '/scripts/run' && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const body = await readJsonBody(req);
        const result = await runScript(body || {});
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    const scriptRunMatch = /^\/scripts\/([^/]+)\/run$/.exec(urlObj.pathname);
    if (scriptRunMatch && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const body = await readJsonBody(req);
        const scriptId = decodeURIComponent(scriptRunMatch[1]);
        const result = await runScript({ ...(body || {}), scriptId });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    const scriptExportMatch = /^\/scripts\/([^/]+)\/export$/.exec(urlObj.pathname);
    if (scriptExportMatch && req.method === 'GET') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const scriptId = decodeURIComponent(scriptExportMatch[1]);
        const format = urlObj.searchParams.get('format') || 'mjs';
        sendJson(res, 200, { ok: true, result: exportScript(scriptId, format) });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    const scriptHistoryMatch = /^\/scripts\/([^/]+)\/history$/.exec(urlObj.pathname);
    if (scriptHistoryMatch && req.method === 'GET') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const scriptId = decodeURIComponent(scriptHistoryMatch[1]);
        sendJson(res, 200, { ok: true, result: getScriptHistory(scriptId) });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    const scriptRollbackMatch = /^\/scripts\/([^/]+)\/rollback$/.exec(urlObj.pathname);
    if (scriptRollbackMatch && req.method === 'POST') {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const body = await readJsonBody(req);
        const scriptId = decodeURIComponent(scriptRollbackMatch[1]);
        sendJson(res, 200, { ok: true, result: rollbackScript(scriptId, body?.version) });
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    const scriptItemMatch = /^\/scripts\/([^/]+)$/.exec(urlObj.pathname);
    if (scriptItemMatch && (req.method === 'GET' || req.method === 'DELETE')) {
      if (!checkHttpToken(req, res, urlObj)) return;
      try {
        const scriptId = decodeURIComponent(scriptItemMatch[1]);
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, result: getScript(scriptId) });
        } else {
          sendJson(res, 200, { ok: true, result: deleteScript(scriptId) });
        }
      } catch (err) {
        sendErr(res, err);
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });
  server.requestTimeout = 0;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 50 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', `http://${host}:${port}`);
    if (urlObj.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin, allowedExtensionIds)) {
      logger(`[ex-dev] Rejected WS upgrade from forbidden origin: ${origin}`);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (token) {
      const supplied = urlObj.searchParams.get('token') || req.headers['x-ex-dev-token'] || '';
      if (!safeEqual(supplied, token)) {
        logger('[ex-dev] Rejected WS upgrade due to invalid token');
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    if (extensionWs && extensionWs !== ws) {
      try {
        extensionWs.close(1000, 'Replaced by newer extension connection');
      } catch {
        // ignore
      }
    }
    extensionWs = ws;
    connectedAt = new Date().toISOString();
    extensionInfo = { connected: true };
    logger('[ex-dev] Chrome extension WebSocket connected');
    notifyExtensionConnected();

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        if (token && !safeEqual(msg.token || '', token)) {
          ws.close(1008, 'Invalid token');
          return;
        }
        if (allowedExtensionIds && msg.extensionId && !allowedExtensionIds.includes(String(msg.extensionId).toLowerCase())) {
          ws.close(1008, `Extension ID ${msg.extensionId} is not paired`);
          return;
        }
        extensionInfo = {
          client: msg.client || 'chrome-extension',
          version: msg.version || 'unknown',
          extensionId: msg.extensionId || ''
        };
        ws.send(JSON.stringify({ type: 'hello_ack', service: BRIDGE_SERVICE_NAME, version: BRIDGE_VERSION }));
        return;
      }

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        return;
      }

      if (msg.type === 'bridge_request' && msg.id && msg.op) {
        Promise.resolve()
          .then(() => handleBridgeControlOp(msg.op, msg.payload || {}))
          .then((result) => {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: 'bridge_response', id: msg.id, ok: true, result }));
            }
          })
          .catch((err) => {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'bridge_response',
                id: msg.id,
                ok: false,
                error: { message: err?.message || String(err), code: err?.code || 'BRIDGE_CONTROL_ERROR' }
              }));
            }
          });
        return;
      }

      if (msg.type === 'rpc_result' && msg.id) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          const err = new Error(msg.error?.message || `Action "${entry.action}" failed`);
          err.code = msg.error?.code || 'EXTENSION_ERROR';
          entry.reject(err);
        }
      }
    });

    ws.on('close', () => {
      if (extensionWs === ws) {
        extensionWs = null;
        extensionInfo = null;
        connectedAt = null;
        rejectAllPending('Chrome extension disconnected while request was in flight');
        logger('[ex-dev] Chrome extension WebSocket disconnected');
      }
    });

    ws.on('error', () => {
      // close handler will clean up
    });
  });

  async function start() {
    return await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        const actualPort = server.address()?.port ?? port;
        logger(`[ex-dev] Bridge listening on http://${host}:${actualPort} (ws://${host}:${actualPort}/ws)`);
        resolve({ host, port: actualPort });
      });
    });
  }

  async function close() {
    rejectAllPending('Bridge shutting down');
    for (const w of extensionWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve(false);
    }
    if (extensionWs) {
      try { extensionWs.close(1001, 'Server shutting down'); } catch { /* ignore */ }
      extensionWs = null;
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    mode: 'host',
    start,
    close,
    call: callExtension,
    getStatus,
    listScripts,
    getScript,
    saveScript,
    deleteScript,
    getScriptHistory,
    rollbackScript,
    runScript,
    exportScript,
    getTrace,
    startTrace,
    stopTrace,
    clearTrace,
    server
  };
}

export function createBridgeClient(options = {}) {
  const host = options.host || DEFAULT_HOST;
  const port = Number(options.port) || DEFAULT_PORT;
  const token = options.token || '';
  const baseUrl = `http://${host}:${port}`;

  async function requestJson(method, urlPath, body, timeoutMs = 30000) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers['x-ex-dev-token'] = token;

    const resp = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs + 3000)
    });

    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      const err = new Error(data?.error || `Bridge ${method} ${urlPath} failed with HTTP ${resp.status}`);
      err.code = data?.code || 'BRIDGE_PROXY_ERROR';
      throw err;
    }
    return data.result;
  }

  async function getStatus() {
    const resp = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) {
      throw new Error(`Bridge health check failed: HTTP ${resp.status}`);
    }
    const data = await resp.json();
    return { ...data, mode: 'proxy' };
  }

  async function call(action, params = {}, callOpts = {}) {
    const timeoutMs = Math.max(1000, Number(callOpts.timeoutMs) || DEFAULT_RPC_TIMEOUT_MS);
    return await requestJson('POST', '/rpc', {
      action,
      params,
      timeoutMs,
      waitForExtensionMs: callOpts.waitForExtensionMs,
      skipTrace: Boolean(callOpts.skipTrace),
      traceParams: callOpts.traceParams
    }, timeoutMs);
  }

  return {
    mode: 'proxy',
    call,
    getStatus,
    listScripts: () => requestJson('GET', '/scripts'),
    getScript: (id) => requestJson('GET', `/scripts/${encodeURIComponent(id)}`),
    saveScript: (payload) => requestJson('POST', '/scripts', payload || {}),
    deleteScript: (id) => requestJson('DELETE', `/scripts/${encodeURIComponent(id)}`),
    getScriptHistory: (id) => requestJson('GET', `/scripts/${encodeURIComponent(id)}/history`),
    rollbackScript: (id, version = null) => requestJson('POST', `/scripts/${encodeURIComponent(id)}/rollback`, typeof version === 'number' ? { version } : {}),
    runScript: (payload) => {
      const targetPath = payload?.scriptId
        ? `/scripts/${encodeURIComponent(payload.scriptId)}/run`
        : '/scripts/run';
      return requestJson('POST', targetPath, payload || {}, Math.max(120000, Number(payload?.timeoutMs) || 300000));
    },
    exportScript: (id, format = 'mjs') => requestJson('GET', `/scripts/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`),
    getTrace: (opts = {}) => {
      const qs = new URLSearchParams();
      if (opts.source) qs.set('source', opts.source);
      if (typeof opts.tabId === 'number') qs.set('tabId', String(opts.tabId));
      if (opts.onlyOk) qs.set('onlyOk', 'true');
      if (typeof opts.limit === 'number') qs.set('limit', String(opts.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return requestJson('GET', `/trace${suffix}`);
    },
    startTrace: (opts = {}) => requestJson('POST', '/trace/start', opts || {}),
    stopTrace: () => requestJson('POST', '/trace/stop', {}),
    clearTrace: (opts = {}) => requestJson('POST', '/trace/clear', opts || {}),
    close: async () => {}
  };
}

export async function ensureBridge(options = {}) {
  const host = options.host || DEFAULT_HOST;
  const port = Number(options.port) || DEFAULT_PORT;
  const token = options.token || '';
  const logger = options.logger || (() => {});

  const bridge = createBridgeServer({
    host,
    port,
    token,
    scriptsDir: options.scriptsDir,
    allowedExtensionIds: options.allowedExtensionIds,
    allowAnyExtension: options.allowAnyExtension,
    logger
  });
  try {
    await bridge.start();
    return bridge;
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      const client = createBridgeClient({ host, port, token });
      try {
        const status = await client.getStatus();
        if (status && status.service === BRIDGE_SERVICE_NAME) {
          logger(`[ex-dev] Attached to existing ex-dev bridge at http://${host}:${port}`);
          return client;
        }
      } catch {
        // Fall through to rethrow original EADDRINUSE with helpful context
      }
      throw new Error(`Port ${host}:${port} is already in use by another process (not ex-dev-bridge). Set EX_DEV_PORT to choose another port.`);
    }
    throw err;
  }
}
