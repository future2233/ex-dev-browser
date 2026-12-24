(function initExDevPageHook(globalScope) {
  function installPageHook(win, doc) {
    const HOOK_KEY = Symbol.for('ex-dev.pageHook.v1');
    if (win[HOOK_KEY]) {
      return win[HOOK_KEY];
    }

    const MAX_CONSOLE_ENTRIES = 300;
    const MAX_NETWORK_ENTRIES = 200;
    const MAX_REQ_BODY_CHARS = 8192;
    const MAX_RES_BODY_CHARS = 32768;
    const MAX_CLONE_CONTENT_LENGTH = 512 * 1024;

    const consoleLogs = [];
    const networkLogs = [];
    let consoleSeq = 0;
    let networkSeq = 0;
    const installedAt = Date.now();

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
      queryNetwork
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
