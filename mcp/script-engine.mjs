import fs from 'node:fs/promises';
import path from 'node:path';

const TARGETED_ACTIONS = new Set([
  'click', 'fill', 'select', 'check', 'hover', 'press_key', 'scroll', 'drag', 'upload_file'
]);

const RETRYABLE_AUTO_WAIT_CODES = new Set(['NOT_FOUND', 'STALE_REF']);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function inferMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const map = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.zip': 'application/zip'
  };
  return map[ext] || 'application/octet-stream';
}

export function getByPath(obj, dotPath) {
  if (!dotPath) return obj;
  const segments = String(dotPath).split('.').filter(Boolean);
  let cur = obj;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
    } else {
      cur = cur[seg];
    }
  }
  return cur;
}

export function resolveInputs(scriptInputs = {}, supplied = {}) {
  const resolved = { ...(supplied || {}) };
  const missing = [];
  for (const [name, def] of Object.entries(scriptInputs || {})) {
    if (resolved[name] === undefined || resolved[name] === null || resolved[name] === '') {
      if (def && def.default !== undefined) {
        resolved[name] = def.default;
      } else if (def && def.required) {
        missing.push(name);
      }
    }
  }
  if (missing.length > 0) {
    const err = new Error(`Missing required script input(s): ${missing.join(', ')}`);
    err.code = 'MISSING_INPUT';
    err.missingInputs = missing;
    throw err;
  }
  return resolved;
}

export function renderTemplates(value, context) {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/.exec(value);
    if (exactMatch) {
      const found = getByPath(context, exactMatch[1]);
      return found !== undefined ? found : value;
    }
    return value.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (whole, keyPath) => {
      const found = getByPath(context, keyPath);
      if (found === undefined || found === null) return whole;
      return typeof found === 'object' ? JSON.stringify(found) : String(found);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderTemplates(item, context));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = renderTemplates(v, context);
    }
    return out;
  }
  return value;
}

export function isUrlAllowedByOrigins(url, allowedOrigins = []) {
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return true;
  if (!url || typeof url !== 'string') return false;
  if (url === 'about:blank') return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const actualOrigin = parsed.origin.toLowerCase();
  for (const rawRule of allowedOrigins) {
    const rule = String(rawRule || '').trim().toLowerCase().replace(/\/+$/, '');
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule === actualOrigin) return true;
    // Wildcard subdomain support: https://*.example.com
    const wild = /^(https?):\/\/\*\.([^/:]+)(?::(\d+))?$/i.exec(rule);
    if (wild) {
      const wantProto = `${wild[1]}:`;
      const suffix = `.${wild[2]}`;
      const wantPort = wild[3] || '';
      if (parsed.protocol === wantProto
        && parsed.hostname.toLowerCase().endsWith(suffix)
        && (!wantPort || parsed.port === wantPort)) {
        return true;
      }
    }
  }
  return false;
}

async function resolveCurrentTabUrl(bridge, tabId) {
  try {
    if (typeof tabId === 'number') {
      const tabsRes = await bridge.call('list_tabs', {}, { timeoutMs: 8000, skipTrace: true });
      const found = (tabsRes?.tabs || []).find((t) => t.tabId === tabId);
      return found?.url || '';
    }
    const status = await bridge.call('status', {}, { timeoutMs: 5000, skipTrace: true });
    return status?.activeTab?.url || '';
  } catch {
    return '';
  }
}

async function captureBreakpointContext(bridge, tabId) {
  const ctx = {};
  try {
    const snap = await bridge.call('snapshot', {
      ...(typeof tabId === 'number' ? { tabId } : {}),
      maxElements: 60,
      allFrames: true
    }, { timeoutMs: 10000, skipTrace: true });
    ctx.url = snap.tabUrl || snap.url || '';
    ctx.title = snap.tabTitle || snap.title || '';
    ctx.overlays = snap.overlays || [];
    ctx.elementCount = snap.elementCount ?? (snap.elements?.length || 0);
    ctx.elements = (snap.elements || []).slice(0, 40);
    if (snap.failedFrames && snap.failedFrames.length > 0) {
      ctx.failedFrames = snap.failedFrames;
    }
  } catch (err) {
    ctx.snapshotError = err?.message || String(err);
  }
  return ctx;
}

function isRetryableAutoWaitError(err) {
  if (!err) return false;
  if (RETRYABLE_AUTO_WAIT_CODES.has(err.code)) return true;
  const msg = String(err.message || '');
  return /No element matched|None of \d+ locators matched|not found or detached|Receiving end does not exist/i.test(msg);
}

function buildRpcParamsForStep(step, renderedParams, renderedLocators, renderedSourceLocators, renderedTargetLocators, activeTabId) {
  const rpcParams = { ...(renderedParams || {}) };
  if (typeof activeTabId === 'number' && typeof rpcParams.tabId !== 'number') {
    rpcParams.tabId = activeTabId;
  }
  if (step.frameUrlContains && !rpcParams.frameUrlContains && typeof rpcParams.frameId !== 'number') {
    rpcParams.frameUrlContains = step.frameUrlContains;
  }
  if (Array.isArray(renderedLocators) && renderedLocators.length > 0) {
    rpcParams.locators = renderedLocators;
  }
  if (Array.isArray(renderedSourceLocators) && renderedSourceLocators.length > 0) {
    rpcParams.sourceLocators = renderedSourceLocators;
  }
  if (Array.isArray(renderedTargetLocators) && renderedTargetLocators.length > 0) {
    rpcParams.targetLocators = renderedTargetLocators;
  }
  return rpcParams;
}

async function evaluateAssertOnce(bridge, params, outputs, activeTabId) {
  const failures = [];
  const checked = [];
  const tabScope = typeof activeTabId === 'number' ? { tabId: activeTabId } : {};

  // 1. Output-level assertions (in-memory, against prior saveAs outputs)
  if (params.outputPath) {
    const actual = getByPath(outputs, params.outputPath);
    checked.push(`outputPath:${params.outputPath}`);
    if (params.notEmpty) {
      const empty = actual === undefined || actual === null || actual === ''
        || (Array.isArray(actual) && actual.length === 0)
        || (typeof actual === 'object' && !Array.isArray(actual) && Object.keys(actual).length === 0);
      if (empty) {
        failures.push(`Expected outputs.${params.outputPath} to be non-empty, got ${JSON.stringify(actual)}`);
      }
    }
    if (params.equals !== undefined) {
      const eq = JSON.stringify(actual) === JSON.stringify(params.equals);
      if (!eq) {
        failures.push(`Expected outputs.${params.outputPath} === ${JSON.stringify(params.equals)}, got ${JSON.stringify(actual)}`);
      }
    }
    if (params.contains !== undefined) {
      const needle = String(params.contains);
      const hay = typeof actual === 'string' ? actual : JSON.stringify(actual ?? '');
      if (!hay.includes(needle)) {
        failures.push(`Expected outputs.${params.outputPath} to contain ${JSON.stringify(needle)}, got ${hay.slice(0, 200)}`);
      }
    }
    if (params.notContains !== undefined) {
      const needle = String(params.notContains);
      const hay = typeof actual === 'string' ? actual : JSON.stringify(actual ?? '');
      if (hay.includes(needle)) {
        failures.push(`Expected outputs.${params.outputPath} NOT to contain ${JSON.stringify(needle)}`);
      }
    }
    if (typeof params.minLength === 'number') {
      const len = Array.isArray(actual) || typeof actual === 'string' ? actual.length : -1;
      if (len < params.minLength) {
        failures.push(`Expected outputs.${params.outputPath} length >= ${params.minLength}, got ${len}`);
      }
    }
    if (params.regex) {
      const re = new RegExp(params.regex);
      const hay = typeof actual === 'string' ? actual : JSON.stringify(actual ?? '');
      if (!re.test(hay)) {
        failures.push(`Expected outputs.${params.outputPath} to match /${params.regex}/, got ${hay.slice(0, 200)}`);
      }
    }
  }

  // 2. URL assertions
  if (params.urlContains || params.urlRegex) {
    const curUrl = await resolveCurrentTabUrl(bridge, activeTabId);
    checked.push('url');
    if (params.urlContains && !curUrl.includes(String(params.urlContains))) {
      failures.push(`Expected URL to contain "${params.urlContains}", actual "${curUrl}"`);
    }
    if (params.urlRegex && !(new RegExp(params.urlRegex).test(curUrl))) {
      failures.push(`Expected URL to match /${params.urlRegex}/, actual "${curUrl}"`);
    }
  }

  // 3. Selector visibility / existence assertions
  if (params.selectorVisible) {
    checked.push(`selectorVisible:${params.selectorVisible}`);
    const q = await bridge.call('query', { ...tabScope, selector: params.selectorVisible, visibleOnly: true, maxResults: 5 }, { timeoutMs: 10000, skipTrace: true });
    const count = q?.matches?.length ?? q?.totalMatches ?? 0;
    if (count === 0) {
      failures.push(`Expected visible element matching "${params.selectorVisible}", found 0`);
    }
  }
  if (params.selectorExists) {
    checked.push(`selectorExists:${params.selectorExists}`);
    const q = await bridge.call('query', { ...tabScope, selector: params.selectorExists, visibleOnly: false, maxResults: 5 }, { timeoutMs: 10000, skipTrace: true });
    const count = q?.matches?.length ?? q?.totalMatches ?? 0;
    if (count === 0) {
      failures.push(`Expected element matching "${params.selectorExists}" to exist, found 0`);
    }
  }
  if (params.selectorHidden) {
    checked.push(`selectorHidden:${params.selectorHidden}`);
    const q = await bridge.call('query', { ...tabScope, selector: params.selectorHidden, visibleOnly: true, maxResults: 5 }, { timeoutMs: 10000, skipTrace: true });
    const count = q?.matches?.length ?? q?.totalMatches ?? 0;
    if (count > 0) {
      failures.push(`Expected "${params.selectorHidden}" to be hidden/absent, but found ${count} visible match(es)`);
    }
  }

  // 4. Page text assertions (optionally scoped to params.selector)
  if (params.textContains !== undefined || params.textNotContains !== undefined) {
    checked.push('text');
    const pageData = await bridge.call('get_page_data', {
      ...tabScope,
      ...(params.selector ? { selector: params.selector } : {}),
      sections: ['text'],
      maxChars: 50000
    }, { timeoutMs: 15000, skipTrace: true });
    const pageText = pageData?.text?.content || '';
    const wants = Array.isArray(params.textContains)
      ? params.textContains
      : (params.textContains !== undefined ? [params.textContains] : []);
    for (const w of wants) {
      if (!pageText.includes(String(w))) {
        failures.push(`Expected page text to contain "${w}"`);
      }
    }
    const forbids = Array.isArray(params.textNotContains)
      ? params.textNotContains
      : (params.textNotContains !== undefined ? [params.textNotContains] : []);
    for (const f of forbids) {
      if (pageText.includes(String(f))) {
        failures.push(`Expected page text NOT to contain "${f}"`);
      }
    }
  }

  // 5. Console log assertions
  if (params.consoleContains !== undefined || params.consoleNotContains !== undefined) {
    checked.push('console');
    const con = await bridge.call('console', { ...tabScope, limit: 100 }, { timeoutMs: 10000, skipTrace: true });
    const joined = (con?.entries || []).map((e) => `[${e.level}] ${e.text}`).join('\n');
    if (params.consoleContains !== undefined && !joined.includes(String(params.consoleContains))) {
      failures.push(`Expected console logs to contain "${params.consoleContains}"`);
    }
    if (params.consoleNotContains !== undefined && joined.includes(String(params.consoleNotContains))) {
      failures.push(`Expected console logs NOT to contain "${params.consoleNotContains}"`);
    }
  }

  if (checked.length === 0) {
    const err = new Error('assert step requires at least one condition (outputPath, urlContains, urlRegex, selectorVisible, selectorExists, selectorHidden, textContains, textNotContains, consoleContains, consoleNotContains)');
    err.code = 'INVALID_PARAMS';
    throw err;
  }

  return { passed: failures.length === 0, checked, failures };
}

async function executeAssertStep(bridge, step, renderedParams, outputs, activeTabId, defaultWaitMs) {
  const hasLiveDomCheck = Boolean(
    renderedParams.urlContains || renderedParams.urlRegex
    || renderedParams.selectorVisible || renderedParams.selectorExists || renderedParams.selectorHidden
    || renderedParams.textContains !== undefined || renderedParams.textNotContains !== undefined
    || renderedParams.consoleContains !== undefined || renderedParams.consoleNotContains !== undefined
  );
  const waitMs = typeof step.autoWaitMs === 'number'
    ? step.autoWaitMs
    : (typeof renderedParams.timeoutMs === 'number'
      ? renderedParams.timeoutMs
      : (hasLiveDomCheck ? Math.min(defaultWaitMs, 3000) : 0));

  const deadline = Date.now() + Math.max(0, waitMs);
  let lastEval;
  while (true) {
    lastEval = await evaluateAssertOnce(bridge, renderedParams, outputs, activeTabId);
    if (lastEval.passed) {
      return { asserted: true, checked: lastEval.checked };
    }
    if (!hasLiveDomCheck || Date.now() >= deadline) {
      const err = new Error(`Assertion failed: ${lastEval.failures.join('; ')}`);
      err.code = 'ASSERTION_FAILED';
      err.failures = lastEval.failures;
      throw err;
    }
    await sleep(200);
  }
}

export async function runScript(bridge, script, options = {}) {
  const startedAt = Date.now();
  const defaults = script.defaults || {};
  const defaultAutoWaitMs = typeof options.defaultAutoWaitMs === 'number'
    ? options.defaultAutoWaitMs
    : (typeof defaults.autoWaitMs === 'number' ? defaults.autoWaitMs : 5000);
  const stepDelayMs = typeof defaults.stepDelayMs === 'number' ? defaults.stepDelayMs : 0;

  const resolvedInputs = resolveInputs(script.inputs, options.inputs);
  const outputs = {};
  const stepResults = [];
  const startStepIndex = Math.max(0, Number(options.startStepIndex) || 0);
  const stopAtStepIndex = typeof options.stopAtStepIndex === 'number'
    ? Math.min(script.steps.length - 1, options.stopAtStepIndex)
    : script.steps.length - 1;

  let activeTabId = typeof options.tabId === 'number' ? options.tabId : undefined;
  let openedTab = null;

  // Dry run mode: render all steps & verify inputs/origins without touching Chrome
  if (options.dryRun) {
    const preview = [];
    const ctx = { ...resolvedInputs, outputs };
    for (let i = startStepIndex; i <= stopAtStepIndex; i++) {
      const step = script.steps[i];
      preview.push({
        index: i,
        id: step.id,
        name: step.name || step.action,
        action: step.action,
        locators: renderTemplates(step.locators, ctx),
        params: renderTemplates(step.params || {}, ctx),
        confirm: Boolean(step.confirm),
        saveAs: step.saveAs || null
      });
    }
    return {
      ok: true,
      status: 'dry_run',
      scriptId: script.id,
      name: script.name,
      inputs: resolvedInputs,
      steps: preview,
      durationMs: Date.now() - startedAt
    };
  }

  // Optional openNewTab before steps begin (if first executed step isn't already open_tab)
  const firstStep = script.steps[startStepIndex];
  if (options.openNewTab && firstStep && firstStep.action !== 'open_tab') {
    const initialUrl = renderTemplates(script.startUrl || 'about:blank', { ...resolvedInputs, outputs });
    if (initialUrl !== 'about:blank' && !isUrlAllowedByOrigins(initialUrl, script.allowedOrigins)) {
      return {
        ok: false,
        status: 'failed',
        code: 'ORIGIN_NOT_ALLOWED',
        scriptId: script.id,
        error: `startUrl "${initialUrl}" is not allowed by script allowedOrigins`,
        durationMs: Date.now() - startedAt
      };
    }
    openedTab = await bridge.call('open_tab', {
      url: initialUrl,
      backgroundWindow: Boolean(options.backgroundWindow),
      keepAwake: true
    }, { timeoutMs: 25000, skipTrace: true });
    activeTabId = openedTab.tabId;
  }

  // Pre-flight origin check when operating directly on an existing tab whose first step does not navigate
  if (
    script.allowedOrigins?.length > 0
    && firstStep
    && firstStep.action !== 'open_tab'
    && firstStep.action !== 'navigate'
  ) {
    const currentUrl = await resolveCurrentTabUrl(bridge, activeTabId);
    if (currentUrl && !isUrlAllowedByOrigins(currentUrl, script.allowedOrigins)) {
      return {
        ok: false,
        status: 'failed',
        code: 'ORIGIN_NOT_ALLOWED',
        scriptId: script.id,
        tabId: activeTabId ?? null,
        error: `Current tab URL "${currentUrl}" does not match script allowedOrigins (${script.allowedOrigins.join(', ')})`,
        durationMs: Date.now() - startedAt
      };
    }
  }

  for (let i = startStepIndex; i <= stopAtStepIndex; i++) {
    const step = script.steps[i];
    const templateCtx = { ...resolvedInputs, outputs };
    const renderedParams = renderTemplates(step.params || {}, templateCtx);
    const renderedLocators = renderTemplates(step.locators, templateCtx);
    const renderedSourceLocators = renderTemplates(step.sourceLocators, templateCtx);
    const renderedTargetLocators = renderTemplates(step.targetLocators, templateCtx);
    const renderedWaitBefore = step.waitBefore ? renderTemplates(step.waitBefore, templateCtx) : null;
    const renderedWaitAfter = step.waitAfter ? renderTemplates(step.waitAfter, templateCtx) : null;

    if (step.confirm && !options.confirmed) {
      return {
        ok: false,
        status: 'confirmation_required',
        scriptId: script.id,
        name: script.name,
        tabId: activeTabId ?? null,
        pausedAtStepIndex: i,
        pendingStep: {
          id: step.id,
          name: step.name || step.action,
          action: step.action,
          locators: renderedLocators,
          params: renderedParams
        },
        completedCount: stepResults.length,
        steps: stepResults,
        outputs,
        durationMs: Date.now() - startedAt
      };
    }

    // Enforce allowedOrigins on navigation / open_tab steps
    if ((step.action === 'navigate' || step.action === 'open_tab') && renderedParams.url) {
      if (!isUrlAllowedByOrigins(renderedParams.url, script.allowedOrigins)) {
        return {
          ok: false,
          status: 'failed',
          code: 'ORIGIN_NOT_ALLOWED',
          scriptId: script.id,
          tabId: activeTabId ?? null,
          failedStepIndex: i,
          failedStep: { id: step.id, name: step.name || step.action, action: step.action },
          error: `Step "${step.id}" target URL "${renderedParams.url}" is not in allowedOrigins (${script.allowedOrigins.join(', ')})`,
          completedCount: stepResults.length,
          steps: stepResults,
          outputs,
          durationMs: Date.now() - startedAt
        };
      }
    }

    const stepStart = Date.now();
    const maxRetries = typeof step.retries === 'number'
      ? step.retries
      : (typeof defaults.retries === 'number' ? defaults.retries : 0);
    const retryDelayMs = typeof step.retryDelayMs === 'number' ? step.retryDelayMs : 400;
    const autoWaitMs = typeof step.autoWaitMs === 'number' ? step.autoWaitMs : defaultAutoWaitMs;

    let stepResult = null;
    let stepErr = null;
    let attempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts = attempt + 1;
      stepErr = null;
      try {
        if (renderedWaitBefore) {
          await bridge.call('wait', {
            ...(typeof activeTabId === 'number' ? { tabId: activeTabId } : {}),
            ...renderedWaitBefore
          }, {
            timeoutMs: Math.max(renderedWaitBefore.timeoutMs || 15000, renderedWaitBefore.ms || 0) + 5000,
            skipTrace: true
          });
        }

        if (step.action === 'assert') {
          stepResult = await executeAssertStep(bridge, step, renderedParams, outputs, activeTabId, defaultAutoWaitMs);
        } else {
          const rpcParams = buildRpcParamsForStep(
            step,
            renderedParams,
            renderedLocators,
            renderedSourceLocators,
            renderedTargetLocators,
            activeTabId
          );

          // Local file upload support inside script playback
          if (step.action === 'upload_file' && Array.isArray(rpcParams.filePaths) && rpcParams.filePaths.length > 0) {
            const files = [];
            for (const fp of rpcParams.filePaths) {
              const buf = await fs.readFile(fp);
              files.push({
                name: path.basename(fp),
                mimeType: inferMimeType(fp),
                base64: buf.toString('base64')
              });
            }
            delete rpcParams.filePaths;
            rpcParams.files = files;
          }

          // Handle backgroundWindow override on first open_tab step if caller asked for it
          if (step.action === 'open_tab' && options.backgroundWindow && rpcParams.backgroundWindow === undefined) {
            rpcParams.backgroundWindow = true;
          }

          const rpcTimeoutMs = step.timeoutMs || (
            step.action === 'wait'
              ? Math.max(rpcParams.timeoutMs || 10000, rpcParams.ms || 0) + 5000
              : (step.action === 'navigate' || step.action === 'open_tab'
                ? (rpcParams.timeoutMs || 15000) + 5000
                : 30000)
          );

          const isTargeted = TARGETED_ACTIONS.has(step.action)
            && Boolean(
              rpcParams.locators?.length
              || rpcParams.selector
              || rpcParams.xpath
              || rpcParams.text
              || rpcParams.sourceLocators?.length
            );

          if (isTargeted && autoWaitMs > 0) {
            const deadline = Date.now() + autoWaitMs;
            while (true) {
              try {
                stepResult = await bridge.call(step.action, rpcParams, { timeoutMs: rpcTimeoutMs, skipTrace: true });
                break;
              } catch (err) {
                if (!isRetryableAutoWaitError(err) || Date.now() >= deadline) {
                  throw err;
                }
                await sleep(200);
              }
            }
          } else {
            stepResult = await bridge.call(step.action, rpcParams, { timeoutMs: rpcTimeoutMs, skipTrace: true });
          }

          // Save screenshot to disk if savePath is specified
          if (step.action === 'screenshot' && rpcParams.savePath && stepResult?.base64) {
            await fs.mkdir(path.dirname(rpcParams.savePath), { recursive: true });
            await fs.writeFile(rpcParams.savePath, Buffer.from(stepResult.base64, 'base64'));
            stepResult = {
              tabId: stepResult.tabId,
              title: stepResult.title,
              url: stepResult.url,
              mimeType: stepResult.mimeType,
              savedTo: rpcParams.savePath
            };
          } else if (step.action === 'screenshot' && stepResult?.base64) {
            stepResult = {
              tabId: stepResult.tabId,
              title: stepResult.title,
              url: stepResult.url,
              mimeType: stepResult.mimeType,
              base64Bytes: stepResult.base64.length
            };
          }
        }

        // Track active tabId across steps
        if (step.action === 'open_tab' || step.action === 'activate_tab') {
          if (typeof stepResult?.tabId === 'number') activeTabId = stepResult.tabId;
        } else if (step.action === 'close_tab') {
          if (stepResult?.tabId === activeTabId) activeTabId = undefined;
        } else if (activeTabId === undefined && typeof stepResult?.tabId === 'number') {
          activeTabId = stepResult.tabId;
        }

        if (renderedWaitAfter) {
          await bridge.call('wait', {
            ...(typeof activeTabId === 'number' ? { tabId: activeTabId } : {}),
            ...renderedWaitAfter
          }, {
            timeoutMs: Math.max(renderedWaitAfter.timeoutMs || 15000, renderedWaitAfter.ms || 0) + 5000,
            skipTrace: true
          });
        }

        break; // success!
      } catch (err) {
        stepErr = err;
        if (attempt < maxRetries) {
          await sleep(retryDelayMs);
        }
      }
    }

    const stepDurationMs = Date.now() - stepStart;

    if (stepErr) {
      const policy = step.onError || defaults.onError || 'stop';
      if (policy === 'skip') {
        stepResults.push({
          index: i,
          id: step.id,
          name: step.name || step.action,
          action: step.action,
          status: 'skipped',
          attempts,
          durationMs: stepDurationMs,
          error: stepErr.message || String(stepErr)
        });
        if (typeof options.onProgress === 'function') {
          options.onProgress({ index: i, total: script.steps.length, status: 'skipped', step });
        }
        continue;
      }

      const breakpointContext = await captureBreakpointContext(bridge, activeTabId);
      return {
        ok: false,
        status: 'failed',
        code: stepErr.code || 'STEP_FAILED',
        scriptId: script.id,
        name: script.name,
        tabId: activeTabId ?? null,
        failedStepIndex: i,
        failedStep: {
          id: step.id,
          name: step.name || step.action,
          action: step.action,
          locators: renderedLocators,
          params: renderedParams
        },
        error: stepErr.message || String(stepErr),
        completedCount: stepResults.length,
        steps: stepResults,
        outputs,
        breakpointContext,
        durationMs: Date.now() - startedAt
      };
    }

    if (step.saveAs) {
      outputs[step.saveAs] = step.extractPath ? getByPath(stepResult, step.extractPath) : stepResult;
    }

    const summary = {
      index: i,
      id: step.id,
      name: step.name || step.action,
      action: step.action,
      status: 'ok',
      attempts,
      durationMs: stepDurationMs
    };
    if (stepResult?.matchedLocator) summary.matchedLocator = stepResult.matchedLocator;
    if (stepResult?.urlChanged) summary.urlChanged = true;
    if (stepResult?.currentUrl) summary.currentUrl = stepResult.currentUrl;
    if (step.saveAs) summary.savedAs = step.saveAs;
    stepResults.push(summary);

    if (typeof options.onProgress === 'function') {
      options.onProgress({ index: i, total: script.steps.length, status: 'ok', step, summary });
    }

    if (stepDelayMs > 0 && i < stopAtStepIndex) {
      await sleep(stepDelayMs);
    }
  }

  return {
    ok: true,
    status: 'completed',
    scriptId: script.id,
    name: script.name,
    version: script.version || 1,
    tabId: activeTabId ?? null,
    totalSteps: stopAtStepIndex - startStepIndex + 1,
    completedCount: stepResults.length,
    outputs,
    steps: stepResults,
    durationMs: Date.now() - startedAt
  };
}
