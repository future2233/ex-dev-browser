import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pageHookSource = fs.readFileSync(path.resolve(__dirname, '../extension/page-hook.js'), 'utf8');
const contentSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');

function mountHookedPage(url = 'https://app.test/dashboard') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url,
    pretendToBeVisual: true,
    runScripts: 'outside-only'
  });
  const { window } = dom;

  // Provide lightweight mock fetch & XHR before installing hook
  let nextFetchHandler = async () => ({
    status: 200,
    statusText: 'OK',
    ok: true,
    headers: new Map([['content-type', 'application/json']]),
    clone() {
      return { text: async () => '{"ok":true}' };
    }
  });

  window.fetch = (input, init) => nextFetchHandler(input, init);
  // Prevent JSDOM XHR from making real outbound DNS/network calls in unit tests
  window.XMLHttpRequest.prototype.send = function noopSend() {};

  const installFn = new window.Function('globalThis', pageHookSource);
  installFn(window);

  const contentFn = new window.Function('globalThis', contentSource);
  contentFn(window);
  const engine = window.__EX_DEV_CREATE_ENGINE__(window, window.document);

  return {
    dom,
    window,
    document: window.document,
    engine,
    setFetchHandler(fn) { nextFetchHandler = fn; }
  };
}

test('page-hook captures console levels, pageerror, filters/clears, and NEVER invokes getters on logged objects', async () => {
  const { window, document, engine } = mountHookedPage();

  let domGetterCalled = false;
  const trapDiv = document.createElement('div');
  Object.defineProperty(trapDiv, 'id', {
    get() {
      domGetterCalled = true;
      return 'trap';
    }
  });

  let objGetterCalled = false;
  const trapObj = {};
  Object.defineProperty(trapObj, 'secret', {
    enumerable: true,
    get() {
      objGetterCalled = true;
      return 'boom';
    }
  });

  window.console.log('hello world', trapDiv, trapObj);
  window.console.warn('deprecated api');
  window.console.error('save failed', new Error('Network down'));

  assert.equal(domGetterCalled, false, 'Must NOT trigger getter on logged DOM element');
  assert.equal(objGetterCalled, false, 'Must NOT trigger getter on logged object property');

  // Fire pageerror event
  const errEvent = new window.ErrorEvent('error', {
    message: 'Uncaught ReferenceError: foo is not defined',
    filename: 'app.js',
    lineno: 42,
    colno: 7
  });
  window.dispatchEvent(errEvent);

  const allRes = await engine.handleAction('console', {});
  assert.equal(allRes.ok, true);
  assert.equal(allRes.data.hookActive, true);
  assert.equal(allRes.data.entries.length, 4);
  assert.ok(allRes.data.entries[0].text.includes('hello world'));
  assert.ok(allRes.data.entries[0].text.includes('[object HTMLDivElement]'));
  assert.ok(allRes.data.entries[0].text.includes('secret: [Getter]'));

  const onlyErrors = await engine.handleAction('console', { levels: ['error', 'pageerror'] });
  assert.equal(onlyErrors.data.entries.length, 2);

  const searched = await engine.handleAction('console', { search: 'deprecated' });
  assert.equal(searched.data.entries.length, 1);
  assert.equal(searched.data.entries[0].level, 'warn');

  // Clear buffer
  await engine.handleAction('console', { clear: true });
  const afterClear = await engine.handleAction('console', {});
  assert.equal(afterClear.data.entries.length, 0);
});

test('page-hook captures fetch JSON bodies, failed requests, skips SSE streams, and captures XHR', async () => {
  const { window, engine, setFetchHandler } = mountHookedPage();

  // 1. Successful JSON POST fetch
  setFetchHandler(async () => ({
    status: 200,
    statusText: 'OK',
    ok: true,
    headers: [['content-type', 'application/json; charset=utf-8']],
    clone() {
      return { text: async () => '{"items":[{"id":1,"title":"Agent Architect"}]}' };
    }
  }));

  await window.fetch('/api/jobs/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: 'Agent' })
  });

  // 2. Failed 500 fetch
  setFetchHandler(async () => ({
    status: 500,
    statusText: 'Internal Server Error',
    ok: false,
    headers: [['content-type', 'application/json']],
    clone() {
      return { text: async () => '{"error":"db timeout"}' };
    }
  }));
  await window.fetch('/api/broken');

  // 3. SSE stream must NOT be cloned/consumed
  let sseCloned = false;
  setFetchHandler(async () => ({
    status: 200,
    statusText: 'OK',
    ok: true,
    headers: [['content-type', 'text/event-stream']],
    clone() {
      sseCloned = true;
      return { text: async () => 'data: infinite' };
    }
  }));
  await window.fetch('/api/chat/stream');
  assert.equal(sseCloned, false, 'Must NEVER clone/consume text/event-stream responses');

  // Let cloned promise microtasks flush
  await new Promise((r) => setTimeout(r, 20));

  const allNet = await engine.handleAction('network', { includeBodies: true });
  assert.equal(allNet.ok, true);
  assert.equal(allNet.data.hookActive, true);
  assert.equal(allNet.data.entries.length, 3);

  const searchReq = allNet.data.entries.find((e) => e.url.includes('/api/jobs/search'));
  assert.ok(searchReq);
  assert.equal(searchReq.method, 'POST');
  assert.equal(searchReq.status, 200);
  assert.ok(searchReq.requestBody.includes('"q":"Agent"'));
  assert.ok(searchReq.responseBody.includes('Agent Architect'));

  const sseReq = allNet.data.entries.find((e) => e.url.includes('/api/chat/stream'));
  assert.equal(sseReq.responseBody, null);
  assert.ok(sseReq.responseBodySkippedReason.includes('non-text-or-stream'));

  const failedOnly = await engine.handleAction('network', { failedOnly: true });
  assert.equal(failedOnly.data.entries.length, 1);
  assert.equal(failedOnly.data.entries[0].status, 500);
  assert.ok(failedOnly.data.entries[0].responseBody.includes('db timeout'));

  // 4. Verify XMLHttpRequest wrapper captures method, headers, body, and JSON response
  const xhr = new window.XMLHttpRequest();
  xhr.open('POST', '/api/xhr-check');
  xhr.setRequestHeader('X-Test', '123');
  // Stub response properties & trigger load event in JSDOM
  Object.defineProperty(xhr, 'status', { value: 200, configurable: true });
  Object.defineProperty(xhr, 'statusText', { value: 'OK', configurable: true });
  Object.defineProperty(xhr, 'responseText', { value: '{"xhrOk":true}', configurable: true });
  xhr.getAllResponseHeaders = () => 'content-type: application/json\r\nx-powered-by: test';
  xhr.send('{"ping":1}');
  xhr.dispatchEvent(new window.Event('load'));

  const xhrRes = await engine.handleAction('network', { urlContains: '/api/xhr-check' });
  assert.equal(xhrRes.data.entries.length, 1);
  assert.equal(xhrRes.data.entries[0].kind, 'xhr');
  assert.equal(xhrRes.data.entries[0].requestHeaders['x-test'], '123');
  assert.equal(xhrRes.data.entries[0].requestBody, '{"ping":1}');
  assert.equal(xhrRes.data.entries[0].responseBody, '{"xhrOk":true}');
});

test('page-hook captures in-document securitypolicyviolation CSP events and supports levels=["csp"]', async () => {
  const { window, document, engine } = mountHookedPage();

  const ev = new window.Event('securitypolicyviolation', { bubbles: true });
  Object.defineProperties(ev, {
    violatedDirective: { value: 'script-src' },
    effectiveDirective: { value: 'script-src-elem' },
    blockedURI: { value: 'https://evil.example/inject.js' },
    originalPolicy: { value: "default-src 'self'; script-src 'self'" },
    disposition: { value: 'enforce' },
    statusCode: { value: 200 },
    sourceFile: { value: 'https://app.test/dashboard' },
    lineNumber: { value: 18 },
    columnNumber: { value: 4 }
  });
  document.dispatchEvent(ev);

  // Duplicate firing within 300ms is deduplicated
  const dup = new window.Event('securitypolicyviolation', { bubbles: true });
  Object.defineProperties(dup, {
    violatedDirective: { value: 'script-src' },
    effectiveDirective: { value: 'script-src-elem' },
    blockedURI: { value: 'https://evil.example/inject.js' },
    disposition: { value: 'enforce' },
    sourceFile: { value: 'https://app.test/dashboard' },
    lineNumber: { value: 18 }
  });
  document.dispatchEvent(dup);

  const cspOnly = await engine.handleAction('console', { levels: ['csp'] });
  assert.equal(cspOnly.ok, true);
  assert.equal(cspOnly.data.entries.length, 1);
  assert.equal(cspOnly.data.entries[0].level, 'error');
  assert.equal(cspOnly.data.entries[0].source, 'securitypolicyviolation');
  assert.equal(cspOnly.data.entries[0].csp.effectiveDirective, 'script-src-elem');
  assert.equal(cspOnly.data.entries[0].csp.blockedURI, 'https://evil.example/inject.js');

  const viaErrorLevel = await engine.handleAction('console', { levels: ['error'] });
  assert.equal(viaErrorLevel.data.entries.length, 1);
});
