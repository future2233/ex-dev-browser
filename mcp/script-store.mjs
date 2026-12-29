import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SCRIPT_SCHEMA_VERSION = 1;

export const SUPPORTED_SCRIPT_ACTIONS = new Set([
  'open_tab',
  'activate_tab',
  'close_tab',
  'navigate',
  'click',
  'fill',
  'select',
  'check',
  'hover',
  'press_key',
  'scroll',
  'drag',
  'upload_file',
  'wait',
  'get_page_data',
  'query',
  'snapshot',
  'screenshot',
  'storage',
  'console',
  'network',
  'dialog',
  'assert'
]);

export function resolveDefaultScriptsDir() {
  if (process.env.EX_DEV_SCRIPTS_DIR) {
    return path.resolve(process.env.EX_DEV_SCRIPTS_DIR);
  }
  return path.join(os.homedir(), '.ex-dev', 'scripts');
}

export function sanitizeScriptId(raw) {
  const s = String(raw || '').trim();
  if (!s) {
    const err = new Error('Script id is required');
    err.code = 'INVALID_SCRIPT_ID';
    throw err;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(s)) {
    const err = new Error(`Invalid script id "${s}". Use 1-80 chars of letters, digits, ".", "_", or "-" starting with a letter or digit.`);
    err.code = 'INVALID_SCRIPT_ID';
    throw err;
  }
  return s;
}

export function slugifyScriptId(name) {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii || `script-${Date.now()}`;
}

function normalizeLocator(loc) {
  if (!loc || typeof loc !== 'object') return null;
  const out = {};
  for (const k of ['selector', 'xpath', 'text', 'role', 'tag', 'frameUrlContains']) {
    if (typeof loc[k] === 'string' && loc[k].trim()) out[k] = loc[k].trim();
  }
  if (typeof loc.exact === 'boolean') out.exact = loc.exact;
  if (typeof loc.pierceShadow === 'boolean') out.pierceShadow = loc.pierceShadow;
  if (typeof loc.visibleOnly === 'boolean') out.visibleOnly = loc.visibleOnly;
  if (typeof loc.index === 'number' && Number.isInteger(loc.index) && loc.index >= 0) out.index = loc.index;
  if (typeof loc.x === 'number' && typeof loc.y === 'number') {
    out.x = loc.x;
    out.y = loc.y;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeStep(rawStep, index) {
  if (!rawStep || typeof rawStep !== 'object') {
    throw new Error(`Step #${index + 1} must be an object`);
  }
  const action = String(rawStep.action || '').trim();
  if (!SUPPORTED_SCRIPT_ACTIONS.has(action)) {
    throw new Error(`Step #${index + 1} has unsupported action "${action}"`);
  }

  const step = {
    id: typeof rawStep.id === 'string' && rawStep.id.trim() ? rawStep.id.trim() : `s${index + 1}`,
    action
  };
  if (typeof rawStep.name === 'string' && rawStep.name.trim()) {
    step.name = rawStep.name.trim();
  }
  if (Array.isArray(rawStep.locators)) {
    const cleaned = rawStep.locators.map(normalizeLocator).filter(Boolean);
    if (cleaned.length > 0) step.locators = cleaned;
  }
  if (Array.isArray(rawStep.sourceLocators)) {
    const cleaned = rawStep.sourceLocators.map(normalizeLocator).filter(Boolean);
    if (cleaned.length > 0) step.sourceLocators = cleaned;
  }
  if (Array.isArray(rawStep.targetLocators)) {
    const cleaned = rawStep.targetLocators.map(normalizeLocator).filter(Boolean);
    if (cleaned.length > 0) step.targetLocators = cleaned;
  }

  const params = rawStep.params && typeof rawStep.params === 'object' && !Array.isArray(rawStep.params)
    ? { ...rawStep.params }
    : {};
  // Never persist volatile transient refs inside saved scripts
  delete params.ref;
  delete params.sourceRef;
  delete params.targetRef;
  step.params = params;

  if (typeof rawStep.frameUrlContains === 'string' && rawStep.frameUrlContains.trim()) {
    step.frameUrlContains = rawStep.frameUrlContains.trim();
  }
  if (typeof rawStep.autoWaitMs === 'number' && rawStep.autoWaitMs >= 0) {
    step.autoWaitMs = Math.min(120000, Math.round(rawStep.autoWaitMs));
  }
  if (rawStep.waitBefore && typeof rawStep.waitBefore === 'object') {
    step.waitBefore = { ...rawStep.waitBefore };
  }
  if (rawStep.waitAfter && typeof rawStep.waitAfter === 'object') {
    step.waitAfter = { ...rawStep.waitAfter };
  }
  if (typeof rawStep.retries === 'number' && rawStep.retries >= 0) {
    step.retries = Math.min(5, Math.floor(rawStep.retries));
  }
  if (typeof rawStep.retryDelayMs === 'number' && rawStep.retryDelayMs >= 0) {
    step.retryDelayMs = Math.min(30000, Math.round(rawStep.retryDelayMs));
  }
  if (rawStep.onError === 'skip' || rawStep.onError === 'stop') {
    step.onError = rawStep.onError;
  }
  if (rawStep.confirm === true) {
    step.confirm = true;
  }
  if (typeof rawStep.saveAs === 'string' && rawStep.saveAs.trim()) {
    step.saveAs = rawStep.saveAs.trim();
  }
  if (typeof rawStep.extractPath === 'string' && rawStep.extractPath.trim()) {
    step.extractPath = rawStep.extractPath.trim();
  }
  if (typeof rawStep.timeoutMs === 'number' && rawStep.timeoutMs >= 1000) {
    step.timeoutMs = Math.min(300000, Math.round(rawStep.timeoutMs));
  }
  return step;
}

function normalizeInputs(rawInputs) {
  if (!rawInputs || typeof rawInputs !== 'object' || Array.isArray(rawInputs)) {
    return {};
  }
  const out = {};
  for (const [key, def] of Object.entries(rawInputs)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) continue;
    if (def && typeof def === 'object' && !Array.isArray(def)) {
      const entry = {
        type: ['string', 'number', 'boolean', 'array', 'object'].includes(def.type) ? def.type : 'string'
      };
      if (typeof def.required === 'boolean') entry.required = def.required;
      if (def.default !== undefined) entry.default = def.default;
      if (typeof def.description === 'string' && def.description.trim()) entry.description = def.description.trim();
      if (def.sensitive === true) entry.sensitive = true;
      out[key] = entry;
    } else {
      out[key] = { type: 'string', default: def };
    }
  }
  return out;
}

export function validateAndNormalizeScript(raw, existing = null) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Script definition must be an object');
  }
  const id = sanitizeScriptId(raw.id || (existing && existing.id) || slugifyScriptId(raw.name));
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;

  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    throw new Error('Script must contain a non-empty steps array');
  }

  const steps = raw.steps.map((s, idx) => normalizeStep(s, idx));
  const now = new Date().toISOString();
  const prevVersion = existing && typeof existing.version === 'number' ? existing.version : 0;

  const allowedOrigins = Array.isArray(raw.allowedOrigins)
    ? Array.from(new Set(raw.allowedOrigins.map((o) => String(o || '').trim().replace(/\/+$/, '')).filter(Boolean)))
    : [];

  const tags = Array.isArray(raw.tags)
    ? Array.from(new Set(raw.tags.map((t) => String(t || '').trim()).filter(Boolean)))
    : [];

  const defaults = raw.defaults && typeof raw.defaults === 'object' ? {} : undefined;
  if (defaults && raw.defaults) {
    if (typeof raw.defaults.autoWaitMs === 'number') defaults.autoWaitMs = Math.min(120000, Math.max(0, Math.round(raw.defaults.autoWaitMs)));
    if (typeof raw.defaults.stepDelayMs === 'number') defaults.stepDelayMs = Math.min(30000, Math.max(0, Math.round(raw.defaults.stepDelayMs)));
    if (typeof raw.defaults.retries === 'number') defaults.retries = Math.min(5, Math.max(0, Math.floor(raw.defaults.retries)));
    if (raw.defaults.onError === 'skip' || raw.defaults.onError === 'stop') defaults.onError = raw.defaults.onError;
  }

  const script = {
    schemaVersion: SCRIPT_SCHEMA_VERSION,
    id,
    name,
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    version: typeof raw.version === 'number' && raw.version > prevVersion ? raw.version : (prevVersion + 1),
    createdAt: (existing && existing.createdAt) || raw.createdAt || now,
    updatedAt: now,
    allowedOrigins,
    inputs: normalizeInputs(raw.inputs),
    steps
  };

  if (typeof raw.startUrl === 'string' && raw.startUrl.trim()) {
    script.startUrl = raw.startUrl.trim();
  }
  if (tags.length > 0) {
    script.tags = tags;
  }
  if (defaults && Object.keys(defaults).length > 0) {
    script.defaults = defaults;
  }
  if (typeof raw.rolledBackFromVersion === 'number') {
    script.rolledBackFromVersion = raw.rolledBackFromVersion;
  }
  return script;
}

export function summarizeScript(script) {
  return {
    id: script.id,
    name: script.name,
    description: script.description || '',
    version: script.version || 1,
    stepCount: Array.isArray(script.steps) ? script.steps.length : 0,
    startUrl: script.startUrl || null,
    allowedOrigins: script.allowedOrigins || [],
    inputs: script.inputs || {},
    tags: script.tags || [],
    createdAt: script.createdAt || null,
    updatedAt: script.updatedAt || null
  };
}

export function exportScriptCode(script, format = 'mjs', options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number(options.port) || 19366;
  const fmt = String(format || 'mjs').toLowerCase();

  if (fmt === 'json') {
    return {
      format: 'json',
      filename: `${script.id}.json`,
      code: JSON.stringify(script, null, 2) + '\n'
    };
  }

  if (fmt === 'py' || fmt === 'python') {
    const scriptJson = JSON.stringify(script, null, 2);
    const code = `#!/usr/bin/env python3
"""
Auto-exported ex-dev-browser replay script: ${script.name} (${script.id})
Runs directly against the local ex-dev bridge (http://${host}:${port}) with zero LLM calls.

Usage:
  python ${script.id}.py --inputs '{"key":"value"}'
  python ${script.id}.py --bridge http://${host}:${port} --tab-id 123
"""
import argparse
import json
import sys
import urllib.error
import urllib.request

SCRIPT = json.loads(${JSON.stringify(scriptJson)})


def call_bridge(base_url: str, path: str, payload: dict, token: str = "") -> dict:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["x-ex-dev-token"] = token
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {e.code}: {body}") from e


def main() -> int:
    parser = argparse.ArgumentParser(description=SCRIPT.get("name") or SCRIPT["id"])
    parser.add_argument("--bridge", default="http://${host}:${port}", help="ex-dev bridge URL")
    parser.add_argument("--token", default="", help="Optional EX_DEV_TOKEN")
    parser.add_argument("--tab-id", type=int, default=None, help="Target Chrome tabId")
    parser.add_argument("--open-new-tab", action="store_true", help="Open a new tab before running")
    parser.add_argument("--background-window", action="store_true", help="Run in unfocused worker window")
    parser.add_argument("--confirmed", action="store_true", help="Pre-confirm steps marked confirm=true")
    parser.add_argument("--inputs", default="{}", help="JSON object of script input variables")
    args = parser.parse_args()

    payload = {
        "script": SCRIPT,
        "inputs": json.loads(args.inputs),
        "openNewTab": args.open_new_tab,
        "backgroundWindow": args.background_window,
        "confirmed": args.confirmed,
    }
    if args.tab_id is not None:
        payload["tabId"] = args.tab_id

    res = call_bridge(args.bridge, "/scripts/run", payload, token=args.token)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
`;
    return {
      format: 'py',
      filename: `${script.id}.py`,
      code
    };
  }

  // Default: standalone Node 20+ ESM script (.mjs)
  const scriptJson = JSON.stringify(script, null, 2);
  const code = `#!/usr/bin/env node
/**
 * Auto-exported ex-dev-browser replay script: ${script.name} (${script.id})
 * Runs directly against the local ex-dev bridge (http://${host}:${port}) with zero LLM calls.
 *
 * Usage:
 *   node ${script.id}.mjs --inputs '{"key":"value"}'
 *   node ${script.id}.mjs --bridge http://${host}:${port} --open-new-tab
 */

const SCRIPT = ${scriptJson};

function parseCli(argv) {
  const out = {
    bridge: process.env.EX_DEV_BRIDGE_URL || 'http://${host}:${port}',
    token: process.env.EX_DEV_TOKEN || '',
    tabId: undefined,
    openNewTab: false,
    backgroundWindow: false,
    confirmed: false,
    inputs: {}
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bridge' && argv[i + 1]) out.bridge = argv[++i];
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (a === '--tab-id' && argv[i + 1]) out.tabId = Number(argv[++i]);
    else if (a === '--inputs' && argv[i + 1]) out.inputs = JSON.parse(argv[++i]);
    else if (a === '--open-new-tab') out.openNewTab = true;
    else if (a === '--background-window') out.backgroundWindow = true;
    else if (a === '--confirmed') out.confirmed = true;
  }
  return out;
}

const opts = parseCli(process.argv.slice(2));
const headers = { 'content-type': 'application/json' };
if (opts.token) headers['x-ex-dev-token'] = opts.token;

const resp = await fetch(\`\${opts.bridge.replace(/\\/+$/, '')}/scripts/run\`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    script: SCRIPT,
    inputs: opts.inputs,
    tabId: opts.tabId,
    openNewTab: opts.openNewTab,
    backgroundWindow: opts.backgroundWindow,
    confirmed: opts.confirmed
  })
});

const data = await resp.json();
console.log(JSON.stringify(data, null, 2));
if (!resp.ok || !data.ok) {
  process.exit(1);
}
`;
  return {
    format: 'mjs',
    filename: `${script.id}.mjs`,
    code
  };
}

export function createScriptStore(options = {}) {
  const scriptsDir = path.resolve(options.scriptsDir || resolveDefaultScriptsDir());
  const maxHistory = Math.max(1, Math.min(50, Number(options.maxHistory) || 10));

  function ensureDir() {
    fs.mkdirSync(scriptsDir, { recursive: true });
  }

  function filePathFor(id) {
    const safeId = sanitizeScriptId(id);
    return path.join(scriptsDir, `${safeId}.json`);
  }

  function historyDirFor(id) {
    const safeId = sanitizeScriptId(id);
    return path.join(scriptsDir, '.history', safeId);
  }

  function archiveVersion(script) {
    if (!script || !script.id || typeof script.version !== 'number') return;
    const hDir = historyDirFor(script.id);
    fs.mkdirSync(hDir, { recursive: true });
    const snapPath = path.join(hDir, `v${script.version}.json`);
    fs.writeFileSync(snapPath, JSON.stringify(script, null, 2) + '\n', 'utf8');

    // Prune older snapshots beyond maxHistory
    const files = fs.readdirSync(hDir)
      .map((name) => {
        const m = /^v(\d+)\.json$/.exec(name);
        return m ? { name, version: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.version - a.version);
    for (const stale of files.slice(maxHistory)) {
      try { fs.unlinkSync(path.join(hDir, stale.name)); } catch { /* ignore */ }
    }
  }

  function writeAtomic(fp, data) {
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, fp);
  }

  function listScripts() {
    if (!fs.existsSync(scriptsDir)) return [];
    const items = [];
    for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const full = path.join(scriptsDir, entry.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (parsed && typeof parsed.id === 'string' && Array.isArray(parsed.steps)) {
          items.push(summarizeScript(parsed));
        }
      } catch {
        // skip corrupted non-script json files
      }
    }
    items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return items;
  }

  function getScript(id) {
    const fp = filePathFor(id);
    if (!fs.existsSync(fp)) {
      const err = new Error(`Script "${id}" not found`);
      err.code = 'SCRIPT_NOT_FOUND';
      throw err;
    }
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  }

  function saveScript(rawScript) {
    ensureDir();
    let existing = null;
    if (rawScript && rawScript.id) {
      try {
        existing = getScript(rawScript.id);
      } catch {
        existing = null;
      }
    }
    if (existing) {
      archiveVersion(existing);
    }
    const normalized = validateAndNormalizeScript(rawScript, existing);
    writeAtomic(filePathFor(normalized.id), normalized);
    return normalized;
  }

  function getScriptHistory(id) {
    const safeId = sanitizeScriptId(id);
    const current = getScript(safeId);
    const hDir = historyDirFor(safeId);
    const versions = [];
    if (fs.existsSync(hDir)) {
      for (const entry of fs.readdirSync(hDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const m = /^v(\d+)\.json$/.exec(entry.name);
        if (!m) continue;
        try {
          const snap = JSON.parse(fs.readFileSync(path.join(hDir, entry.name), 'utf8'));
          versions.push({
            version: snap.version || Number(m[1]),
            name: snap.name || safeId,
            description: snap.description || '',
            stepCount: Array.isArray(snap.steps) ? snap.steps.length : 0,
            updatedAt: snap.updatedAt || null
          });
        } catch {
          // ignore unreadable history entry
        }
      }
    }
    versions.sort((a, b) => b.version - a.version);
    return {
      id: safeId,
      currentVersion: current.version || 1,
      historyCount: versions.length,
      history: versions
    };
  }

  function rollbackScript(id, targetVersion = null) {
    const safeId = sanitizeScriptId(id);
    const current = getScript(safeId);
    const hDir = historyDirFor(safeId);
    if (!fs.existsSync(hDir)) {
      const err = new Error(`No version history available for script "${safeId}"`);
      err.code = 'HISTORY_NOT_FOUND';
      throw err;
    }
    const available = fs.readdirSync(hDir)
      .map((name) => {
        const m = /^v(\d+)\.json$/.exec(name);
        return m ? { name, version: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.version - a.version);

    if (available.length === 0) {
      const err = new Error(`No version history available for script "${safeId}"`);
      err.code = 'HISTORY_NOT_FOUND';
      throw err;
    }

    const chosen = typeof targetVersion === 'number'
      ? available.find((v) => v.version === targetVersion)
      : available[0];

    if (!chosen) {
      const err = new Error(`Version v${targetVersion} not found in history for script "${safeId}". Available: ${available.map((v) => `v${v.version}`).join(', ')}`);
      err.code = 'HISTORY_NOT_FOUND';
      throw err;
    }

    const snapshot = JSON.parse(fs.readFileSync(path.join(hDir, chosen.name), 'utf8'));
    archiveVersion(current);
    const restored = validateAndNormalizeScript({
      ...snapshot,
      id: safeId,
      version: (current.version || 1) + 1,
      rolledBackFromVersion: chosen.version
    }, current);
    writeAtomic(filePathFor(safeId), restored);
    return {
      rolledBack: true,
      id: safeId,
      previousVersion: current.version || 1,
      restoredFromVersion: chosen.version,
      newVersion: restored.version,
      script: restored
    };
  }

  function deleteScript(id) {
    const safeId = sanitizeScriptId(id);
    const fp = filePathFor(safeId);
    if (!fs.existsSync(fp)) {
      const err = new Error(`Script "${safeId}" not found`);
      err.code = 'SCRIPT_NOT_FOUND';
      throw err;
    }
    fs.unlinkSync(fp);
    const hDir = historyDirFor(safeId);
    if (fs.existsSync(hDir)) {
      fs.rmSync(hDir, { recursive: true, force: true });
    }
    return { deleted: true, id: safeId };
  }

  return {
    scriptsDir,
    listScripts,
    getScript,
    saveScript,
    getScriptHistory,
    rollbackScript,
    deleteScript,
    exportScript(id, format = 'mjs', opts = {}) {
      const script = getScript(id);
      return exportScriptCode(script, format, opts);
    }
  };
}
