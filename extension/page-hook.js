(function initExDevPageHook(globalScope) {
  function installPageHook(win, doc) {
    const HOOK_KEY = Symbol.for('ex-dev.pageHook.v1');
    const DIALOG_ORIGINALS_KEY = Symbol.for('ex-dev.dialogOriginals.v1');
    const DIALOG_POLICY_STORAGE_KEY = '__ex_dev_dialog_policy_v1__';
    const DIALOG_HISTORY_STORAGE_KEY = '__ex_dev_dialog_history_v1__';
    if (win[HOOK_KEY]) {
      return win[HOOK_KEY];
    }

    const MAX_CONSOLE_ENTRIES = 300;
    const MAX_NETWORK_ENTRIES = 200;
    const MAX_DIALOG_ENTRIES = 100;
    const MAX_STORAGE_DIALOG_ENTRIES = 50;
    const MAX_REQ_BODY_CHARS = 8192;
    const MAX_RES_BODY_CHARS = 32768;
    const MAX_CLONE_CONTENT_LENGTH = 512 * 1024;

    const consoleLogs = [];
    const networkLogs = [];
    const dialogLogs = [];
    const dialogEventIds = new Set();
    let consoleSeq = 0;
    let networkSeq = 0;
    let dialogSeq = 0;
    const installedAt = Date.now();
    const frameInstanceId = `${installedAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    function truncate(str, max) {
      const s = String(str ?? '');
      return s.length > max ? `${s.slice(0, max)}…[truncated ${s.length - max} chars]` : s;
    }

    // Safely serialize console args without triggering custom getters on DOM/exotic objects
    function safeSerialize(val, depth = 0, seen = null) {
      if (val === null) return 'null';
      if (val === undefined) return 'undefined';
      const t = typeof val;
      if (t === 'string') return truncate(val, 1000);
      if (t === 'number' || t === 'boolean' || t === 'bigint') return String(val);
      if (t === 'symbol') return String(val);
      if (t === 'function') return `[Function ${val.name || 'anonymous'}]`;

      if (val instanceof Error) {
        return truncate(val.stack || `${val.name}: ${val.message}`, 1500);
      }
      if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
      }
      if (val instanceof RegExp) {
        return String(val);
      }

      // Avoid probing getters on DOM nodes (prevents touching anti-DevTools probe objects)
      try {
        const tagStr = Object.prototype.toString.call(val);
        if (/^\[object (HTML|SVG|Document|Window|Node|Text|Comment|ShadowRoot)/.test(tagStr)) {
          return tagStr;
        }
      } catch {
        return '[Object]';
      }

      if (depth >= 2) {
        return Array.isArray(val) ? `[Array(${val.length})]` : '[Object]';
      }

      const visited = seen || new WeakSet();
      if (visited.has(val)) return '[Circular]';
      visited.add(val);

      if (Array.isArray(val)) {
        const items = val.slice(0, 20).map((item) => safeSerialize(item, depth + 1, visited));
        if (val.length > 20) items.push(`...(+${val.length - 20})`);
        return `[${items.join(', ')}]`;
      }

      try {
        const keys = Object.keys(val).slice(0, 20);
        const parts = [];
        for (const k of keys) {
          const desc = Object.getOwnPropertyDescriptor(val, k);
          if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
            parts.push(`${k}: [Getter]`);
          } else {
            parts.push(`${k}: ${safeSerialize(desc.value, depth + 1, visited)}`);
          }
        }
        const totalKeys = Object.keys(val).length;
        if (totalKeys > 20) parts.push(`...(+${totalKeys - 20})`);
        return `{${parts.join(', ')}}`;
      } catch {
        return '[Object]';
      }
    }

    function pushConsole(level, text, extra = {}) {
      consoleSeq += 1;
      consoleLogs.push({
        id: consoleSeq,
        ts: Date.now(),
        level,
        text: truncate(text, 2000),
        url: win.location?.href || '',
        ...extra
      });
      if (consoleLogs.length > MAX_CONSOLE_ENTRIES) {
        consoleLogs.splice(0, consoleLogs.length - MAX_CONSOLE_ENTRIES);
      }
    }

    function pushNetwork(entry) {
      networkLogs.push(entry);
      if (networkLogs.length > MAX_NETWORK_ENTRIES) {
        networkLogs.splice(0, networkLogs.length - MAX_NETWORK_ENTRIES);
      }
    }

    function isReadableContentType(contentType) {
      if (!contentType) return true; // many APIs omit content-type on small text/json
      const ct = String(contentType).toLowerCase();
      if (ct.includes('text/event-stream')) return false; // NEVER consume SSE streams
      return /(application\/json|\+json|text\/|application\/xml|\+xml|application\/javascript|application\/x-www-form-urlencoded|graphql)/i.test(ct);
    }

    function serializeBody(body, maxLen = MAX_REQ_BODY_CHARS) {
      if (body == null) return null;
      if (typeof body === 'string') return truncate(body, maxLen);
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        return truncate(body.toString(), maxLen);
      }
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        const pairs = [];
        try {
          for (const [k, v] of body.entries()) {
            const valStr = typeof v === 'string' ? truncate(v, 200) : `[File ${v?.name || 'blob'}]`;
            pairs.push(`${k}=${valStr}`);
            if (pairs.length >= 40) break;
          }
        } catch {
          return '[FormData]';
        }
        return truncate(pairs.join('&'), maxLen);
      }
      if (typeof Blob !== 'undefined' && body instanceof Blob) {
        return `[Blob size=${body.size} type=${body.type || 'unknown'}]`;
      }
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        return `[Binary bytes=${body.byteLength}]`;
      }
      try {
        return truncate(JSON.stringify(body), maxLen);
      } catch {
        return '[Unserializable Body]';
      }
    }

    function headersToObject(headersInit) {
      const out = {};
      if (!headersInit) return out;
      try {
        if (typeof Headers !== 'undefined' && headersInit instanceof Headers) {
          headersInit.forEach((v, k) => { out[k.toLowerCase()] = truncate(v, 400); });
        } else if (Array.isArray(headersInit)) {
          for (const pair of headersInit) {
            if (Array.isArray(pair) && pair.length >= 2) {
              out[String(pair[0]).toLowerCase()] = truncate(pair[1], 400);
            }
          }
        } else if (typeof headersInit === 'object') {
          for (const [k, v] of Object.entries(headersInit)) {
            out[k.toLowerCase()] = truncate(v, 400);
          }
        }
      } catch {
        // ignore
      }
      return out;
    }

    function parseRawHeaders(raw) {
      const out = {};
      if (!raw) return out;
      for (const line of String(raw).split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim().toLowerCase();
          const v = line.slice(idx + 1).trim();
          out[k] = truncate(v, 400);
        }
      }
      return out;
    }

    function resolveUrl(inputUrl) {
      try {
        return new URL(String(inputUrl), win.location?.href || 'http://localhost').href;
      } catch {
        return String(inputUrl || '');
      }
    }

    // 1. Wrap console methods passively
    if (win.console) {
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const orig = win.console[level];
        if (typeof orig !== 'function') continue;
        try {
          win.console[level] = function exDevWrappedConsole(...args) {
            try {
              const serialized = args.map((a) => safeSerialize(a, 0)).join(' ');
              pushConsole(level, serialized);
            } catch {
              // never break caller
            }
            return orig.apply(this, args);
          };
        } catch {
          // ignore read-only console
        }
      }
    }

    // 2. Capture uncaught errors & unhandled promise rejections
    win.addEventListener('error', (event) => {
      try {
        if (event && event.message) {
          pushConsole('pageerror', event.message, {
            source: event.filename || '',
            line: event.lineno || 0,
            column: event.colno || 0,
            stack: event.error?.stack ? truncate(event.error.stack, 1500) : undefined
          });
        }
      } catch {
        // ignore
      }
    }, true);

    win.addEventListener('unhandledrejection', (event) => {
      try {
        const reason = event ? event.reason : 'Unknown rejection';
        pushConsole('pageerror', `UnhandledPromiseRejection: ${safeSerialize(reason, 0)}`);
      } catch {
        // ignore
      }
    });

    // 2b. Capture in-document CSP violations (securitypolicyviolation & ReportingObserver)
    const recentCspKeys = new Map();
    function pushCspViolation(info) {
      const directive = info.effectiveDirective || info.violatedDirective || 'unknown';
      const blocked = info.blockedURI || '(inline/eval)';
      const disposition = info.disposition || 'enforce';
      const dedupKey = `${directive}|${blocked}|${disposition}|${info.sourceFile || ''}|${info.line || 0}`;
      const now = Date.now();
      const prevTs = recentCspKeys.get(dedupKey);
      if (prevTs && now - prevTs < 300) return;
      recentCspKeys.set(dedupKey, now);
      if (recentCspKeys.size > 100) {
        for (const [k, ts] of recentCspKeys.entries()) {
          if (now - ts > 2000) recentCspKeys.delete(k);
        }
      }

      const msg = `CSP violation (${disposition}): directive "${directive}" blocked "${blocked}"`;
      pushConsole(disposition === 'report' ? 'warn' : 'error', msg, {
        source: info.source || 'securitypolicyviolation',
        category: 'csp-violation',
        csp: {
          violatedDirective: info.violatedDirective || '',
          effectiveDirective: info.effectiveDirective || '',
          blockedURI: info.blockedURI || '',
          originalPolicy: truncate(info.originalPolicy || '', 800),
          disposition,
          statusCode: info.statusCode || 0,
          sourceFile: info.sourceFile || '',
          line: info.line || 0,
          column: info.column || 0
        }
      });
    }

    const cspEventTarget = doc || win;
    if (cspEventTarget && typeof cspEventTarget.addEventListener === 'function') {
      cspEventTarget.addEventListener('securitypolicyviolation', (event) => {
        try {
          if (!event) return;
          pushCspViolation({
            source: 'securitypolicyviolation',
            violatedDirective: event.violatedDirective || '',
            effectiveDirective: event.effectiveDirective || '',
            blockedURI: event.blockedURI || '',
            originalPolicy: event.originalPolicy || '',
            disposition: event.disposition || 'enforce',
            statusCode: event.statusCode || 0,
            sourceFile: event.sourceFile || '',
            line: event.lineNumber || 0,
            column: event.columnNumber || 0
          });
        } catch {
          // ignore
        }
      }, true);
    }

    if (typeof win.ReportingObserver === 'function') {
      try {
        const observer = new win.ReportingObserver((reports) => {
          try {
            for (const report of reports || []) {
              if (!report) continue;
              const body = report.body || {};
              if (report.type === 'csp-violation') {
                pushCspViolation({
                  source: 'ReportingObserver',
                  violatedDirective: body.effectiveDirective || '',
                  effectiveDirective: body.effectiveDirective || '',
                  blockedURI: body.blockedURL || body.blockedURI || '',
                  originalPolicy: body.originalPolicy || '',
                  disposition: body.disposition || 'enforce',
                  statusCode: body.statusCode || 0,
                  sourceFile: body.sourceFile || '',
                  line: body.lineNumber || 0,
                  column: body.columnNumber || 0
                });
              } else if (report.type === 'intervention' && body.message) {
                pushConsole('warn', `Browser intervention: ${truncate(body.message, 1000)}`, {
                  source: 'ReportingObserver',
                  category: 'intervention'
                });
              }
            }
          } catch {
            // ignore
          }
        }, { types: ['csp-violation', 'intervention'], buffered: true });
        observer.observe();
      } catch {
        // Older Chrome (80/90) may not support csp-violation in ReportingObserver; silently skip
      }
    }

    // 3. Wrap window.fetch passively
    if (typeof win.fetch === 'function') {
      const origFetch = win.fetch.bind(win);
      try {
        win.fetch = function exDevWrappedFetch(input, init = {}) {
          const startedAt = Date.now();
          let rawUrl = '';
          let method = 'GET';
          let reqHeaders = {};
          let reqBody = null;

          try {
            if (typeof input === 'string' || input instanceof URL) {
              rawUrl = String(input);
            } else if (input && typeof input === 'object') {
              rawUrl = input.url || '';
              if (input.method) method = String(input.method).toUpperCase();
              if (input.headers) reqHeaders = headersToObject(input.headers);
            }
            if (init && typeof init === 'object') {
              if (init.method) method = String(init.method).toUpperCase();
              if (init.headers) reqHeaders = { ...reqHeaders, ...headersToObject(init.headers) };
              if (init.body !== undefined) reqBody = serializeBody(init.body, MAX_REQ_BODY_CHARS);
            }
          } catch {
            // ignore inspection errors
          }

          networkSeq += 1;
          const entry = {
            id: networkSeq,
            kind: 'fetch',
            method,
            url: resolveUrl(rawUrl),
            startedAt,
            durationMs: null,
            status: null,
            statusText: '',
            ok: null,
            requestHeaders: reqHeaders,
            requestBody: reqBody,
            responseHeaders: {},
            responseBody: null,
            responseBodySkippedReason: null,
            error: null
          };
          pushNetwork(entry);

          const promise = origFetch(input, init);
          promise.then((response) => {
            entry.durationMs = Date.now() - startedAt;
            entry.status = response.status;
            entry.statusText = response.statusText || '';
            entry.ok = response.ok;
            entry.responseHeaders = headersToObject(response.headers);

            const ct = entry.responseHeaders['content-type'] || '';
            const cl = Number(entry.responseHeaders['content-length'] || 0);
            if (!isReadableContentType(ct)) {
              entry.responseBodySkippedReason = `non-text-or-stream (${ct || 'unknown'})`;
              return;
            }
            if (cl > MAX_CLONE_CONTENT_LENGTH) {
              entry.responseBodySkippedReason = `too-large (${cl} bytes)`;
              return;
            }
            try {
              const cloned = response.clone();
              cloned.text().then((txt) => {
                entry.responseBody = truncate(txt, MAX_RES_BODY_CHARS);
              }).catch(() => {
                entry.responseBodySkippedReason = 'body-unreadable';
              });
            } catch {
              entry.responseBodySkippedReason = 'clone-unavailable';
            }
          }, (err) => {
            entry.durationMs = Date.now() - startedAt;
            entry.ok = false;
            entry.error = truncate(err && err.message ? err.message : String(err), 500);
          });

          return promise;
        };
      } catch {
        // ignore frozen window.fetch
      }
    }

    // 4. Wrap XMLHttpRequest passively
    if (win.XMLHttpRequest && win.XMLHttpRequest.prototype) {
      const proto = win.XMLHttpRequest.prototype;
      const origOpen = proto.open;
      const origSetHeader = proto.setRequestHeader;
      const origSend = proto.send;
      const xhrMeta = new WeakMap();

      proto.open = function exDevXhrOpen(method, url, ...rest) {
        try {
          xhrMeta.set(this, {
            method: String(method || 'GET').toUpperCase(),
            url: resolveUrl(url),
            requestHeaders: {}
          });
        } catch {
          // ignore
        }
        return origOpen.call(this, method, url, ...rest);
      };

      proto.setRequestHeader = function exDevXhrSetHeader(name, value) {
        try {
          const meta = xhrMeta.get(this);
          if (meta) meta.requestHeaders[String(name).toLowerCase()] = truncate(value, 400);
        } catch {
          // ignore
        }
        return origSetHeader.call(this, name, value);
      };

      proto.send = function exDevXhrSend(body) {
        try {
          const meta = xhrMeta.get(this) || { method: 'GET', url: '', requestHeaders: {} };
          const startedAt = Date.now();
          networkSeq += 1;
          const entry = {
            id: networkSeq,
            kind: 'xhr',
            method: meta.method,
            url: meta.url,
            startedAt,
            durationMs: null,
            status: null,
            statusText: '',
            ok: null,
            requestHeaders: { ...meta.requestHeaders },
            requestBody: serializeBody(body, MAX_REQ_BODY_CHARS),
            responseHeaders: {},
            responseBody: null,
            responseBodySkippedReason: null,
            error: null
          };
          pushNetwork(entry);

          const finalize = (errLabel) => {
            entry.durationMs = Date.now() - startedAt;
            entry.status = this.status || 0;
            entry.statusText = this.statusText || '';
            entry.ok = entry.status >= 200 && entry.status < 400 && !errLabel;
            if (errLabel) entry.error = errLabel;
            try {
              entry.responseHeaders = parseRawHeaders(this.getAllResponseHeaders());
            } catch {
              // ignore
            }
            const ct = entry.responseHeaders['content-type'] || '';
            if (!isReadableContentType(ct)) {
              entry.responseBodySkippedReason = `non-text-or-stream (${ct || 'unknown'})`;
              return;
            }
            try {
              if (!this.responseType || this.responseType === 'text') {
                entry.responseBody = truncate(this.responseText || '', MAX_RES_BODY_CHARS);
              } else if (this.responseType === 'json') {
                entry.responseBody = truncate(JSON.stringify(this.response), MAX_RES_BODY_CHARS);
              } else {
                entry.responseBodySkippedReason = `responseType=${this.responseType}`;
              }
            } catch {
              entry.responseBodySkippedReason = 'response-unreadable';
            }
          };

          this.addEventListener('load', () => finalize(null), { once: true });
          this.addEventListener('error', () => finalize('network-error'), { once: true });
          this.addEventListener('timeout', () => finalize('timeout'), { once: true });
          this.addEventListener('abort', () => finalize('aborted'), { once: true });
        } catch {
          // ignore
        }
        return origSend.call(this, body);
      };
    }

    // 5. Native Dialog (alert / confirm / prompt) policy-driven interception (zero-CDP)
    const DEFAULT_DIALOG_POLICY = {
      enabled: false,
      defaultAction: 'dismiss',
      defaultPromptText: '',
      expiresAt: null,
      rules: []
    };
    let memoryDialogPolicy = { ...DEFAULT_DIALOG_POLICY, rules: [] };

    function safeSessionGet(key) {
      try {
        return win.sessionStorage ? win.sessionStorage.getItem(key) : null;
      } catch {
        return null;
      }
    }

    function safeSessionSet(key, val) {
      try {
        if (win.sessionStorage) {
          win.sessionStorage.setItem(key, val);
          return true;
        }
      } catch {
        // sandboxed / about:blank / quota exceeded
      }
      return false;
    }

    function safeSessionRemove(key) {
      try {
        if (win.sessionStorage) {
          win.sessionStorage.removeItem(key);
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    }

    function normalizeDialogAction(raw, fallback = 'dismiss') {
      const val = String(raw || '').toLowerCase();
      if (val === 'accept' || val === 'ok' || val === 'confirm' || val === 'yes' || val === 'true') return 'accept';
      if (val === 'dismiss' || val === 'cancel' || val === 'no' || val === 'false') return 'dismiss';
      if (val === 'passthrough' || val === 'native') return 'passthrough';
      return fallback;
    }

    function normalizeDialogPolicy(raw) {
      const src = raw && typeof raw === 'object' ? raw : {};
      const enabled = Boolean(src.enabled);
      const defaultAction = normalizeDialogAction(src.defaultAction ?? src.action, 'dismiss');
      const defaultPromptText = src.defaultPromptText !== undefined && src.defaultPromptText !== null
        ? String(src.defaultPromptText)
        : (src.promptText !== undefined && src.promptText !== null ? String(src.promptText) : '');
      let expiresAt = null;
      if (typeof src.expiresAt === 'number' && Number.isFinite(src.expiresAt) && src.expiresAt > 0) {
        expiresAt = src.expiresAt;
      } else if (typeof src.ttlMs === 'number' && Number.isFinite(src.ttlMs) && src.ttlMs > 0) {
        expiresAt = Date.now() + Math.min(3600000, Math.max(1000, Math.round(src.ttlMs)));
      }
      const rules = [];
      if (Array.isArray(src.rules)) {
        for (let i = 0; i < src.rules.length && i < 50; i += 1) {
          const r = src.rules[i];
          if (!r || typeof r !== 'object') continue;
          const rType = ['alert', 'confirm', 'prompt', 'any'].includes(String(r.type || 'any').toLowerCase())
            ? String(r.type || 'any').toLowerCase()
            : 'any';
          rules.push({
            id: r.id ? String(r.id) : `rule_${i + 1}`,
            type: rType,
            match: r.match !== undefined && r.match !== null ? String(r.match) : '',
            regex: r.regex !== undefined && r.regex !== null ? String(r.regex) : '',
            action: normalizeDialogAction(r.action, defaultAction),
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

    function readDialogPolicy() {
      const raw = safeSessionGet(DIALOG_POLICY_STORAGE_KEY);
      let policy = memoryDialogPolicy;
      if (raw) {
        try {
          policy = normalizeDialogPolicy(JSON.parse(raw));
          memoryDialogPolicy = policy;
        } catch {
          // keep memory fallback
        }
      }
      if (policy.enabled && policy.expiresAt && Date.now() > policy.expiresAt) {
        policy = { ...DEFAULT_DIALOG_POLICY, rules: [] };
        memoryDialogPolicy = policy;
        safeSessionRemove(DIALOG_POLICY_STORAGE_KEY);
      }
      return policy;
    }

    function writeDialogPolicy(nextPolicy) {
      const normalized = normalizeDialogPolicy(nextPolicy);
      memoryDialogPolicy = normalized;
      if (normalized.enabled) {
        safeSessionSet(DIALOG_POLICY_STORAGE_KEY, JSON.stringify(normalized));
      } else {
        safeSessionRemove(DIALOG_POLICY_STORAGE_KEY);
      }
      return normalized;
    }

    function loadPersistedDialogHistory() {
      const raw = safeSessionGet(DIALOG_HISTORY_STORAGE_KEY);
      if (!raw) return;
      try {
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return;
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const eid = item.eventId || `${item.ts || 0}_${item.type || ''}_${item.message || ''}`;
          if (dialogEventIds.has(eid)) continue;
          dialogEventIds.add(eid);
          dialogLogs.push({ ...item, eventId: eid });
        }
        if (dialogLogs.length > MAX_DIALOG_ENTRIES) {
          dialogLogs.splice(0, dialogLogs.length - MAX_DIALOG_ENTRIES);
        }
      } catch {
        // ignore malformed storage
      }
    }

    function persistDialogHistory() {
      const tail = dialogLogs.length > MAX_STORAGE_DIALOG_ENTRIES
        ? dialogLogs.slice(dialogLogs.length - MAX_STORAGE_DIALOG_ENTRIES)
        : dialogLogs;
      safeSessionSet(DIALOG_HISTORY_STORAGE_KEY, JSON.stringify(tail));
    }

    function emitDialogEvent(entry) {
      try {
        const target = doc || win;
        const CustomEventCtor = win.CustomEvent || globalScope.CustomEvent;
        if (target && CustomEventCtor) {
          target.dispatchEvent(new CustomEventCtor('__ex_dev_dialog_event__', {
            detail: JSON.stringify(entry)
          }));
        }
      } catch {
        // never break caller
      }
    }

    function recordDialogEntry(entry) {
      dialogSeq += 1;
      const full = {
        id: dialogSeq,
        eventId: entry.eventId || `${frameInstanceId}_d${dialogSeq}`,
        ts: entry.ts || Date.now(),
        type: entry.type,
        message: truncate(entry.message, 2000),
        defaultValue: entry.defaultValue !== undefined ? truncate(entry.defaultValue, 1000) : undefined,
        intercepted: Boolean(entry.intercepted),
        action: entry.action,
        returnValue: entry.returnValue,
        matchedRuleId: entry.matchedRuleId || null,
        url: win.location?.href || ''
      };
      if (!dialogEventIds.has(full.eventId)) {
        dialogEventIds.add(full.eventId);
        dialogLogs.push(full);
        if (dialogLogs.length > MAX_DIALOG_ENTRIES) {
          dialogLogs.splice(0, dialogLogs.length - MAX_DIALOG_ENTRIES);
        }
        persistDialogHistory();
      }
      emitDialogEvent(full);
      return full;
    }

    function matchDialogRule(rule, dialogType, messageStr) {
      if (rule.type && rule.type !== 'any' && rule.type !== dialogType) return false;
      if (rule.match && !messageStr.toLowerCase().includes(rule.match.toLowerCase())) return false;
      if (rule.regex) {
        try {
          const re = new RegExp(rule.regex, 'i');
          if (!re.test(messageStr)) return false;
        } catch {
          return false;
        }
      }
      return true;
    }

    function evaluateDialogPolicy(dialogType, messageStr) {
      const policy = readDialogPolicy();
      if (!policy.enabled) {
        return { action: 'passthrough', promptText: undefined, matchedRuleId: null };
      }
      for (let i = 0; i < policy.rules.length; i += 1) {
        const rule = policy.rules[i];
        if (matchDialogRule(rule, dialogType, messageStr)) {
          if (rule.once) {
            const nextRules = policy.rules.slice();
            nextRules.splice(i, 1);
            writeDialogPolicy({ ...policy, rules: nextRules });
          }
          return {
            action: rule.action,
            promptText: rule.promptText !== undefined ? rule.promptText : policy.defaultPromptText,
            matchedRuleId: rule.id || `rule_${i + 1}`
          };
        }
      }
      return {
        action: policy.defaultAction,
        promptText: policy.defaultPromptText,
        matchedRuleId: null
      };
    }

    loadPersistedDialogHistory();

    // Preserve real native dialog functions (even if MV2 inline early-guard already wrapped them)
    let origDialogs = win[DIALOG_ORIGINALS_KEY];
    if (!origDialogs || typeof origDialogs !== 'object') {
      origDialogs = {
        alert: typeof win.alert === 'function' ? win.alert.bind(win) : null,
        confirm: typeof win.confirm === 'function' ? win.confirm.bind(win) : null,
        prompt: typeof win.prompt === 'function' ? win.prompt.bind(win) : null
      };
      try {
        Object.defineProperty(win, DIALOG_ORIGINALS_KEY, {
          value: origDialogs,
          enumerable: false,
          configurable: false,
          writable: false
        });
      } catch {
        win[DIALOG_ORIGINALS_KEY] = origDialogs;
      }
    }

    if (typeof origDialogs.alert === 'function') {
      try {
        win.alert = function exDevWrappedAlert(message = '') {
          const msgStr = message === undefined ? '' : String(message);
          const decision = evaluateDialogPolicy('alert', msgStr);
          if (decision.action !== 'passthrough') {
            recordDialogEntry({
              type: 'alert',
              message: msgStr,
              intercepted: true,
              action: decision.action,
              returnValue: null,
              matchedRuleId: decision.matchedRuleId
            });
            return undefined;
          }
          const ret = origDialogs.alert(message);
          recordDialogEntry({
            type: 'alert',
            message: msgStr,
            intercepted: false,
            action: 'passthrough',
            returnValue: null,
            matchedRuleId: decision.matchedRuleId
          });
          return ret;
        };
      } catch {
        // ignore read-only window.alert
      }
    }

    if (typeof origDialogs.confirm === 'function') {
      try {
        win.confirm = function exDevWrappedConfirm(message = '') {
          const msgStr = message === undefined ? '' : String(message);
          const decision = evaluateDialogPolicy('confirm', msgStr);
          if (decision.action !== 'passthrough') {
            const ret = decision.action === 'accept';
            recordDialogEntry({
              type: 'confirm',
              message: msgStr,
              intercepted: true,
              action: decision.action,
              returnValue: ret,
              matchedRuleId: decision.matchedRuleId
            });
            return ret;
          }
          const ret = Boolean(origDialogs.confirm(message));
          recordDialogEntry({
            type: 'confirm',
            message: msgStr,
            intercepted: false,
            action: ret ? 'accept' : 'dismiss',
            returnValue: ret,
            matchedRuleId: decision.matchedRuleId
          });
          return ret;
        };
      } catch {
        // ignore read-only window.confirm
      }
    }

    if (typeof origDialogs.prompt === 'function') {
      try {
        win.prompt = function exDevWrappedPrompt(message = '', defaultValue = '') {
          const msgStr = message === undefined ? '' : String(message);
          const defStr = defaultValue === undefined ? '' : String(defaultValue);
          const decision = evaluateDialogPolicy('prompt', msgStr);
          if (decision.action !== 'passthrough') {
            const ret = decision.action === 'accept'
              ? (decision.promptText !== undefined && decision.promptText !== '' ? String(decision.promptText) : defStr)
              : null;
            recordDialogEntry({
              type: 'prompt',
              message: msgStr,
              defaultValue: defStr,
              intercepted: true,
              action: decision.action,
              returnValue: ret,
              matchedRuleId: decision.matchedRuleId
            });
            return ret;
          }
          const ret = origDialogs.prompt(message, defaultValue);
          recordDialogEntry({
            type: 'prompt',
            message: msgStr,
            defaultValue: defStr,
            intercepted: false,
            action: ret === null ? 'dismiss' : 'accept',
            returnValue: ret,
            matchedRuleId: decision.matchedRuleId
          });
          return ret;
        };
      } catch {
        // ignore read-only window.prompt
      }
    }

    function queryDialogs(params = {}) {
      loadPersistedDialogHistory();
      const typeFilter = params.type && params.type !== 'any' ? String(params.type).toLowerCase() : '';
      const search = params.search ? String(params.search).toLowerCase() : '';
      const limit = Math.min(MAX_DIALOG_ENTRIES, Math.max(1, Number(params.limit) || 50));

      let items = dialogLogs.filter((item) => {
        if (typeFilter && item.type !== typeFilter) return false;
        if (search && !String(item.message || '').toLowerCase().includes(search)) return false;
        return true;
      });
      const totalMatched = items.length;
      if (items.length > limit) {
        items = items.slice(items.length - limit);
      }

      if (params.clear) {
        dialogLogs.length = 0;
        dialogEventIds.clear();
        safeSessionRemove(DIALOG_HISTORY_STORAGE_KEY);
      }

      return {
        hookInstalledAt: installedAt,
        policy: readDialogPolicy(),
        totalBuffered: dialogLogs.length,
        totalMatched,
        entries: items
      };
    }

    function clearDialogHistory() {
      dialogLogs.length = 0;
      dialogEventIds.clear();
      safeSessionRemove(DIALOG_HISTORY_STORAGE_KEY);
      return {
        cleared: true,
        policy: readDialogPolicy()
      };
    }

    function queryConsole(params = {}) {
      const levels = Array.isArray(params.levels) && params.levels.length > 0
        ? new Set(params.levels.map((l) => String(l).toLowerCase()))
        : null;
      const search = params.search ? String(params.search).toLowerCase() : '';
      const limit = Math.min(300, Math.max(1, Number(params.limit) || 100));

      let items = consoleLogs.filter((item) => {
        if (levels) {
          const isCsp = item.category === 'csp-violation' || item.source === 'securitypolicyviolation';
          const levelMatched = levels.has(item.level) || (isCsp && (levels.has('csp') || levels.has('security')));
          if (!levelMatched) return false;
        }
        if (search && !item.text.toLowerCase().includes(search)) return false;
        return true;
      });
      const totalMatched = items.length;
      if (items.length > limit) {
        items = items.slice(items.length - limit);
      }

      if (params.clear) {
        consoleLogs.length = 0;
      }

      return {
        hookInstalledAt: installedAt,
        totalBuffered: consoleLogs.length,
        totalMatched,
        entries: items
      };
    }

    function queryNetwork(params = {}) {
      const urlContains = params.urlContains ? String(params.urlContains).toLowerCase() : '';
      const method = params.method ? String(params.method).toUpperCase() : '';
      const statusMin = typeof params.statusMin === 'number' ? params.statusMin : null;
      const statusMax = typeof params.statusMax === 'number' ? params.statusMax : null;
      const failedOnly = Boolean(params.failedOnly);
      const includeBodies = params.includeBodies !== false;
      const maxBodyChars = Math.min(MAX_RES_BODY_CHARS, Math.max(200, Number(params.maxBodyChars) || 8000));
      const limit = Math.min(200, Math.max(1, Number(params.limit) || 50));

      let items = networkLogs.filter((item) => {
        if (urlContains && !item.url.toLowerCase().includes(urlContains)) return false;
        if (method && item.method !== method) return false;
        if (statusMin !== null && (item.status === null || item.status < statusMin)) return false;
        if (statusMax !== null && (item.status === null || item.status > statusMax)) return false;
        if (failedOnly && !(item.error || (item.status !== null && item.status >= 400))) return false;
        return true;
      });

      const totalMatched = items.length;
      if (items.length > limit) {
        items = items.slice(items.length - limit);
      }

      const serialized = items.map((item) => {
        const copy = {
          id: item.id,
          kind: item.kind,
          method: item.method,
          url: item.url,
          startedAt: item.startedAt,
          durationMs: item.durationMs,
          status: item.status,
          statusText: item.statusText,
          ok: item.ok,
          error: item.error,
          requestHeaders: item.requestHeaders,
          responseHeaders: item.responseHeaders
        };
        if (includeBodies) {
          copy.requestBody = item.requestBody !== null ? truncate(item.requestBody, maxBodyChars) : null;
          copy.responseBody = item.responseBody !== null ? truncate(item.responseBody, maxBodyChars) : null;
          if (item.responseBodySkippedReason) copy.responseBodySkippedReason = item.responseBodySkippedReason;
        }
        return copy;
      });

      if (params.clear) {
        networkLogs.length = 0;
      }

      return {
        hookInstalledAt: installedAt,
        totalBuffered: networkLogs.length,
        totalMatched,
        entries: serialized
      };
    }

    // Bridge CustomEvent for Isolated World content.js (JSON string detail avoids cross-world wrapper issues)
    const targetNode = doc || win;
    targetNode.addEventListener('__ex_dev_hook_req__', (ev) => {
      let detail = ev && ev.detail;
      if (typeof detail === 'string') {
        try { detail = JSON.parse(detail); } catch { return; }
      }
      if (!detail || !detail.reqId || !detail.op) return;
      let payload;
      try {
        if (detail.op === 'get_console') payload = { ok: true, data: queryConsole(detail.params || {}) };
        else if (detail.op === 'get_network') payload = { ok: true, data: queryNetwork(detail.params || {}) };
        else if (detail.op === 'get_dialog') payload = { ok: true, data: queryDialogs(detail.params || {}) };
        else if (detail.op === 'set_dialog_policy') payload = { ok: true, data: { hookInstalledAt: installedAt, policy: writeDialogPolicy(detail.params || {}) } };
        else if (detail.op === 'clear_dialog_policy') payload = { ok: true, data: { hookInstalledAt: installedAt, policy: writeDialogPolicy({ enabled: false }) } };
        else if (detail.op === 'clear_dialog_history') payload = { ok: true, data: clearDialogHistory() };
        else payload = { ok: false, error: `Unknown hook op: ${detail.op}` };
      } catch (err) {
        payload = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      const CustomEventCtor = win.CustomEvent || globalScope.CustomEvent;
      targetNode.dispatchEvent(new CustomEventCtor('__ex_dev_hook_res__', {
        detail: JSON.stringify({ reqId: detail.reqId, ...payload })
      }));
    });

    const api = {
      installedAt,
      queryConsole,
      queryNetwork,
      queryDialogs,
      getDialogPolicy: readDialogPolicy,
      setDialogPolicy: writeDialogPolicy,
      clearDialogHistory
    };

    Object.defineProperty(win, HOOK_KEY, {
      value: api,
      enumerable: false,
      configurable: false,
      writable: false
    });
    return api;
  }

  globalScope.__EX_DEV_INSTALL_PAGE_HOOK__ = installPageHook;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    installPageHook(window, document);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
