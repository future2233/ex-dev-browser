import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { JSDOM } from 'jsdom';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createBridgeServer, ensureBridge, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';
import { createScriptStore, sanitizeScriptId, exportScriptCode } from '../mcp/script-store.mjs';
import { compileTraceToScript } from '../mcp/script-recorder.mjs';
import { renderTemplates, isUrlAllowedByOrigins } from '../mcp/script-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contentScriptSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');
const PINNED_ID = loadDefaultPinnedExtensionId();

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

function createDomEngine(html, url = 'https://app.example.test/form') {
  const dom = new JSDOM(html, { url });
  const fn = new dom.window.Function('globalThis', contentScriptSource);
  fn(dom.window);
  const engine = dom.window.__EX_DEV_CREATE_ENGINE__(dom.window, dom.window.document);
  return { dom, engine };
}

function connectMockExtension(port, { handler, extensionId = PINNED_ID } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: `chrome-extension://${extensionId}` }
    });
    ws.once('open', () => {
      ws.send(JSON.stringify({
        type: 'hello',
        client: 'chrome-extension',
        version: '1.0.0-test',
        extensionId
      }));
      resolve(ws);
    });
    ws.once('error', reject);
    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'rpc' && handler) {
        try {
          const result = await handler(msg.action, msg.params || {});
          ws.send(JSON.stringify({ type: 'rpc_result', id: msg.id, ok: true, result }));
        } catch (err) {
          ws.send(JSON.stringify({
            type: 'rpc_result',
            id: msg.id,
            ok: false,
            error: { message: err.message || String(err), code: err.code || 'TEST_ERR' }
          }));
        }
      }
    });
  });
}

test('content.js buildStableLocators filters dynamic IDs/classes, detects password sensitivity, and supports multi-locator fallback', async () => {
  const { dom, engine } = createDomEngine(`
    <html><body>
      <form id="login-form">
        <label for="el-id-998877">用户名</label>
        <input id="el-id-998877" name="username" class="css-1a2b3c4 active form-field" />
        <label for="pwd-box">登录密码</label>
        <input id="pwd-box" type="password" autocomplete="current-password" />
        <button data-testid="submit-order" class="btn-primary">提交订单</button>
      </form>
      <div id="shadow-host"></div>
      <div id="result"></div>
    </body></html>
  `);

  const doc = dom.window.document;
  const host = doc.getElementById('shadow-host');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<button data-testid="shadow-go">Shadow确认</button>`;
  shadow.querySelector('button').addEventListener('click', () => {
    doc.getElementById('result').textContent = 'SHADOW_CLICKED';
  });

  // 1. Dynamic ID el-id-998877 & Element Plus el-id-1024-196 should NOT be picked as #id
  const userEl = doc.getElementById('el-id-998877');
  const userLocs = engine.buildStableLocators(userEl);
  assert.equal(userLocs.sensitive, false);
  assert.ok(userLocs.locators.length >= 2);
  assert.equal(userLocs.locators[0].selector, 'input[name="username"]');

  // 1b. Element Plus hyphenated dynamic id & dynamic radio name are both filtered out
  const epInput = doc.createElement('input');
  epInput.id = 'el-id-1024-196';
  epInput.name = 'el-id-1024-12';
  epInput.setAttribute('placeholder', 'Pick a date');
  doc.getElementById('login-form').appendChild(epInput);
  const epLocs = engine.buildStableLocators(epInput);
  assert.equal(epLocs.locators[0].selector, 'input[placeholder="Pick a date"]');
  assert.ok(!JSON.stringify(epLocs.locators).includes('el-id-1024'));

  // 2. Password input flagged sensitive: true
  const pwdEl = doc.getElementById('pwd-box');
  const pwdLocs = engine.buildStableLocators(pwdEl);
  assert.equal(pwdLocs.sensitive, true);
  assert.equal(pwdLocs.locators[0].selector, '#pwd-box');

  // 3. Shadow DOM button produces >>> selector and replays cleanly via locators fallback
  const shadowBtn = shadow.querySelector('button');
  const shadowLocs = engine.buildStableLocators(shadowBtn);
  assert.ok(shadowLocs.locators[0].selector.includes('>>>'));

  // 4. resolveTarget / click tries fallback locators in order when primary selector is broken
  const clickRes = await engine.handleAction('click', {
    locators: [
      { selector: '#non-existent-old-id' },
      { selector: shadowLocs.locators[0].selector }
    ],
    waitAfterMs: 0
  });
  assert.equal(clickRes.ok, true);
  assert.equal(doc.getElementById('result').textContent, 'SHADOW_CLICKED');
  assert.equal(clickRes.data.matchedLocator.selector, shadowLocs.locators[0].selector);
});

test('script-store validates IDs, persists scripts atomically, increments versions, and exports standalone .mjs/.py', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-dev-scripts-test-'));
  try {
    assert.throws(() => sanitizeScriptId('../escape'), /Invalid script id/);
    assert.throws(() => sanitizeScriptId('a/b'), /Invalid script id/);

    const store = createScriptStore({ scriptsDir: tmpDir });
    assert.deepEqual(store.listScripts(), []);

    const v1 = store.saveScript({
      id: 'demo-search',
      name: '示例查询',
      allowedOrigins: ['https://example.com'],
      inputs: { keyword: { type: 'string', default: 'hello' } },
      steps: [
        { action: 'navigate', params: { url: 'https://example.com' } },
        { action: 'fill', locators: [{ selector: '#q' }], params: { ref: 'f0:e99', value: '{{keyword}}' } }
      ]
    });
    assert.equal(v1.version, 1);
    assert.equal(v1.steps[1].params.ref, undefined, 'Must strip volatile ref on save');

    const v2 = store.saveScript({ ...v1, description: 'Updated' });
    assert.equal(v2.version, 2);
    assert.equal(store.listScripts().length, 1);

    // History archives v1 before saving v2; rollback restores v1 as v3 and archives v2
    const hist1 = store.getScriptHistory('demo-search');
    assert.equal(hist1.currentVersion, 2);
    assert.equal(hist1.historyCount, 1);
    assert.equal(hist1.history[0].version, 1);

    const rolled = store.rollbackScript('demo-search', 1);
    assert.equal(rolled.rolledBack, true);
    assert.equal(rolled.previousVersion, 2);
    assert.equal(rolled.restoredFromVersion, 1);
    assert.equal(rolled.newVersion, 3);
    assert.equal(rolled.script.description, '');
    assert.equal(rolled.script.rolledBackFromVersion, 1);

    const hist2 = store.getScriptHistory('demo-search');
    assert.equal(hist2.currentVersion, 3);
    assert.deepEqual(hist2.history.map((h) => h.version), [2, 1]);

    const mjs = exportScriptCode(v2, 'mjs', { port: 19366 });
    assert.equal(mjs.filename, 'demo-search.mjs');
    assert.ok(mjs.code.includes('/scripts/run'));
    assert.ok(mjs.code.includes('"demo-search"'));

    const py = exportScriptCode(v2, 'py', { port: 19366 });
    assert.equal(py.filename, 'demo-search.py');
    assert.ok(py.code.includes('urllib.request'));

    const del = store.deleteScript('demo-search');
    assert.equal(del.deleted, true);
    assert.equal(store.listScripts().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('compileTraceToScript strips noise/refs, merges consecutive fills, redacts passwords, and parameterizes values', () => {
  const trace = [
    { action: 'snapshot', ok: true, tabId: 1, params: {}, pageUrl: 'https://portal.test/login' },
    { action: 'click', ok: false, tabId: 1, params: { ref: 'f0:e1' }, error: 'NOT_FOUND' },
    {
      action: 'fill',
      ok: true,
      tabId: 1,
      frameId: 0,
      params: { ref: 'f0:e2', value: 'typo' },
      pageUrl: 'https://portal.test/login',
      targetName: '用户名',
      targetLocators: [{ selector: 'input[name="user"]' }]
    },
    {
      action: 'fill',
      ok: true,
      tabId: 1,
      frameId: 0,
      params: { ref: 'f0:e2', value: 'alice' },
      pageUrl: 'https://portal.test/login',
      targetName: '用户名',
      targetLocators: [{ selector: 'input[name="user"]' }]
    },
    {
      action: 'fill',
      ok: true,
      tabId: 1,
      frameId: 0,
      params: { ref: 'f0:e3', value: '[REDACTED_SENSITIVE]' },
      pageUrl: 'https://portal.test/login',
      targetName: '密码',
      targetLocators: [{ selector: '#pwd' }],
      sensitive: true
    },
    {
      action: 'click',
      ok: true,
      tabId: 1,
      frameId: 0,
      params: { ref: 'f0:e4' },
      pageUrl: 'https://portal.test/dashboard',
      urlChanged: true,
      targetName: '登录',
      targetLocators: [{ text: '登录', exact: true, role: 'button' }]
    },
    {
      action: 'get_page_data',
      ok: true,
      tabId: 1,
      frameId: 0,
      params: { sections: ['tables'], selector: '.summary' },
      pageUrl: 'https://portal.test/dashboard'
    }
  ];

  const compiled = compileTraceToScript(trace, {
    id: 'portal-login-read',
    name: '门户登录并读表',
    parameterize: { alice: 'username' }
  });

  assert.equal(compiled.steps.length, 4);
  assert.deepEqual(compiled.allowedOrigins, ['https://portal.test']);
  // Consecutive fills merged & parameterized
  assert.equal(compiled.steps[0].action, 'fill');
  assert.equal(compiled.steps[0].params.value, '{{username}}');
  assert.equal(compiled.steps[0].params.ref, undefined);
  assert.equal(compiled.steps[0].locators[0].selector, 'input[name="user"]');
  // Password auto-redacted into required sensitive input
  assert.equal(compiled.steps[1].params.value, '{{password}}');
  assert.equal(compiled.inputs.password.sensitive, true);
  assert.equal(compiled.inputs.password.required, true);
  // Click with urlChanged gets post-navigation stability wait
  assert.deepEqual(compiled.steps[2].waitAfter, { domStableMs: 500, timeoutMs: 10000 });
  // Final extraction auto-saved
  assert.equal(compiled.steps[3].saveAs, 'pageData');
});

test('renderTemplates preserves types and isUrlAllowedByOrigins handles exact + wildcard origins', () => {
  const ctx = {
    query: 'customs',
    pathArr: ['广东', '广州'],
    outputs: { first: { id: 42 } }
  };
  assert.deepEqual(renderTemplates('{{pathArr}}', ctx), ['广东', '广州']);
  assert.equal(renderTemplates('https://s.test?q={{query}}&id={{outputs.first.id}}', ctx), 'https://s.test?q=customs&id=42');

  assert.equal(isUrlAllowedByOrigins('https://a.example.com/x', ['https://*.example.com']), true);
  assert.equal(isUrlAllowedByOrigins('https://evil.com/x', ['https://*.example.com']), false);
  assert.equal(isUrlAllowedByOrigins('https://example.com/a', ['https://example.com']), true);
});

test('End-to-end: explore with MCP tools -> compile from trace -> fast replay with new inputs, auto-wait, confirm, breakpoint self-healing, proxy & WS popup API', async () => {
  const port = await pickFreePort();
  const tmpScriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-dev-e2e-scripts-'));
  const tmpUploadFile = path.join(tmpScriptsDir, 'sample.txt');
  fs.writeFileSync(tmpUploadFile, 'hello-upload', 'utf8');

  const mcpEntry = path.resolve(__dirname, '../mcp/index.mjs');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry, '--port', String(port), '--scripts-dir', tmpScriptsDir],
    stderr: 'pipe'
  });
  const client = new Client({ name: 'script-e2e-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  let extWs;
  let proxyClient;

  try {
    const { dom, engine } = createDomEngine(`
      <html>
        <head><title>海关单证演示</title></head>
        <body>
          <input id="bill-no" name="billNo" placeholder="输入提单号" />
          <select id="port-select">
            <option value="gz">广州港</option>
            <option value="sz">深圳港</option>
          </select>
          <input id="urgent-chk" type="checkbox" />
          <input id="attach-file" type="file" />
          <button id="search-btn">查询单证</button>
          <div id="async-container"></div>
          <table id="result-tbl">
            <thead><tr><th>提单号</th><th>口岸</th><th>加急</th></tr></thead>
            <tbody id="result-body"></tbody>
          </table>
        </body>
      </html>
    `, 'https://demo.customs.test/query');

    const doc = dom.window.document;
    // Polyfill minimal DataTransfer for JSDOM <input type="file"> upload verification
    dom.window.DataTransfer = class MockDataTransfer {
      constructor() {
        const list = [];
        this.items = { add: (f) => list.push(f) };
        this.files = list;
      }
    };
    const fileInputEl = doc.getElementById('attach-file');
    let uploadedFiles = [];
    Object.defineProperty(fileInputEl, 'files', {
      configurable: true,
      get: () => uploadedFiles,
      set: (v) => { uploadedFiles = Array.from(v || []); }
    });
    doc.getElementById('search-btn').addEventListener('click', () => {
      const bill = doc.getElementById('bill-no').value;
      const portVal = doc.getElementById('port-select').value;
      const urgent = doc.getElementById('urgent-chk').checked ? 'YES' : 'NO';
      doc.getElementById('result-body').innerHTML = `<tr><td>${bill}</td><td>${portVal}</td><td>${urgent}</td></tr>`;
      // Mount an async detail button after 250ms to verify auto-wait polling during script playback
      doc.getElementById('async-container').innerHTML = '';
      setTimeout(() => {
        const b = doc.createElement('button');
        b.id = 'async-confirm-btn';
        b.textContent = '确认签收';
        b.addEventListener('click', () => {
          b.setAttribute('data-confirmed', 'true');
        });
        doc.getElementById('async-container').appendChild(b);
      }, 250);
    });

    let currentUrl = 'https://demo.customs.test/query';
    extWs = await connectMockExtension(port, {
      handler: async (action, params) => {
        if (action === 'status') {
          return { activeTab: { tabId: 55, title: '海关单证演示', url: currentUrl } };
        }
        if (action === 'list_tabs') {
          return { tabs: [{ tabId: 55, title: '海关单证演示', url: currentUrl, active: true }] };
        }
        if (action === 'navigate') {
          currentUrl = params.url || currentUrl;
          return { tabId: 55, title: '海关单证演示', url: currentUrl, status: 'complete' };
        }
        if (action === 'wait') {
          const res = await engine.handleAction('wait', { ...params, ms: Math.min(params.ms || 0, 50) });
          return { tabId: 55, frameId: 0, ...res.data };
        }
        const res = await engine.handleAction(action, params);
        if (!res.ok) {
          const err = new Error(res.error);
          err.code = res.code;
          throw err;
        }
        return { tabId: 55, frameId: 0, tabUrl: currentUrl, ...res.data };
      }
    });

    // 1. Start recording via MCP tool
    const recStart = JSON.parse((await client.callTool({
      name: 'browser_script_record',
      arguments: { operation: 'start', tabId: 55 }
    })).content[0].text);
    assert.equal(recStart.recording, true);

    // 2. Agent explores dynamically using snapshot + volatile refs!
    const snap = JSON.parse((await client.callTool({ name: 'browser_snapshot', arguments: { tabId: 55 } })).content[0].text);
    const billRef = snap.elements.find((e) => e.selectorHint === '#bill-no').ref;
    const portRef = snap.elements.find((e) => e.selectorHint === '#port-select').ref;
    const chkRef = snap.elements.find((e) => e.selectorHint === '#urgent-chk').ref;
    const searchRef = snap.elements.find((e) => e.selectorHint === '#search-btn').ref;

    await client.callTool({ name: 'browser_fill', arguments: { tabId: 55, ref: billRef, value: 'BILL-001' } });
    await client.callTool({ name: 'browser_select', arguments: { tabId: 55, ref: portRef, optionText: '深圳港' } });
    await client.callTool({ name: 'browser_check', arguments: { tabId: 55, ref: chkRef, checked: true } });
    await client.callTool({ name: 'browser_click', arguments: { tabId: 55, ref: searchRef, waitAfterMs: 0 } });
    await client.callTool({ name: 'browser_get_page_data', arguments: { tabId: 55, sections: ['tables'], selector: '#result-tbl' } });

    const recStop = JSON.parse((await client.callTool({
      name: 'browser_script_record',
      arguments: { operation: 'stop' }
    })).content[0].text);
    assert.equal(recStop.recording, false);
    assert.ok(recStop.sessionEntryCount >= 5);

    // 3. Compile recorded exploration trace into a reusable parameterized script
    const savedRes = JSON.parse((await client.callTool({
      name: 'browser_script_save',
      arguments: {
        fromTrace: true,
        id: 'customs-bill-query',
        name: '提单快速查询',
        parameterize: {
          'BILL-001': { name: 'billNo', description: '提单号' },
          '深圳港': { name: 'portName', description: '口岸名称' }
        },
        extractSaveAs: 'billTable'
      }
    })).content[0].text);
    assert.equal(savedRes.compiledFromTrace, true);
    assert.equal(savedRes.script.id, 'customs-bill-query');
    assert.equal(savedRes.script.steps.length, 5); // snapshot stripped!

    // 4. Fast-replay the saved script with DIFFERENT inputs (zero snapshot, zero ref!)
    const runRes = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: {
        scriptId: 'customs-bill-query',
        tabId: 55,
        inputs: { billNo: 'BILL-999', portName: '广州港' }
      }
    })).content[0].text);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.status, 'completed');
    assert.equal(runRes.completedCount, 5);
    assert.deepEqual(runRes.outputs.billTable.tables[0].rows, [['BILL-999', 'gz', 'YES']]);

    // 5. Verify auto-wait on async-mounted button + confirmation guardrail + upload_file
    const advancedRunPaused = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: {
        tabId: 55,
        script: {
          id: 'async-confirm-flow',
          name: '异步签收与上传',
          allowedOrigins: ['https://demo.customs.test'],
          steps: [
            { action: 'upload_file', locators: [{ selector: '#attach-file' }], params: { filePaths: [tmpUploadFile] } },
            { action: 'click', locators: [{ selector: '#search-btn' }], params: { waitAfterMs: 0 } },
            { action: 'click', locators: [{ selector: '#broken-old-id' }, { selector: '#async-confirm-btn' }], autoWaitMs: 3000, confirm: true, params: { waitAfterMs: 0 } }
          ]
        }
      }
    })).content[0].text);
    assert.equal(advancedRunPaused.ok, false);
    assert.equal(advancedRunPaused.status, 'confirmation_required');
    assert.equal(advancedRunPaused.pausedAtStepIndex, 2);

    // Resume from paused step with confirmed=true (hits async button after 250ms via auto-wait + fallback locator!)
    const advancedRunDone = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: {
        tabId: 55,
        confirmed: true,
        startStepIndex: 2,
        script: {
          id: 'async-confirm-flow',
          name: '异步签收与上传',
          allowedOrigins: ['https://demo.customs.test'],
          steps: [
            { action: 'upload_file', locators: [{ selector: '#attach-file' }], params: { filePaths: [tmpUploadFile] } },
            { action: 'click', locators: [{ selector: '#search-btn' }], params: { waitAfterMs: 0 } },
            { action: 'click', locators: [{ selector: '#broken-old-id' }, { selector: '#async-confirm-btn' }], autoWaitMs: 3000, confirm: true, params: { waitAfterMs: 0 } }
          ]
        }
      }
    })).content[0].text);
    assert.equal(advancedRunDone.ok, true);
    assert.equal(doc.getElementById('async-confirm-btn').getAttribute('data-confirmed'), 'true');
    assert.equal(doc.getElementById('attach-file').files.length, 1);

    // 6. Verify failure returns breakpointContext snapshot for Agent hybrid self-healing
    const failedRun = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: {
        tabId: 55,
        script: {
          id: 'broken-flow',
          name: 'Broken flow',
          steps: [
            { action: 'click', locators: [{ selector: '#does-not-exist' }], autoWaitMs: 250, params: { waitAfterMs: 0 } }
          ]
        }
      }
    })).content[0].text);
    assert.equal(failedRun.ok, false);
    assert.equal(failedRun.status, 'failed');
    assert.equal(failedRun.failedStepIndex, 0);
    assert.ok(failedRun.breakpointContext.elements.length > 0);

    // 7. Verify follower proxy client + WS bridge_request (used by Popup UI) + export
    proxyClient = await ensureBridge({ host: '127.0.0.1', port });
    assert.equal(proxyClient.mode, 'proxy');
    const proxyList = await proxyClient.listScripts();
    assert.equal(proxyList.scripts.length, 1);
    assert.equal(proxyList.scripts[0].id, 'customs-bill-query');

    const wsBridgeRes = await new Promise((resolve, reject) => {
      const reqId = 'popup_req_1';
      const onMsg = (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'bridge_response' && msg.id === reqId) {
          extWs.off('message', onMsg);
          resolve(msg);
        }
      };
      extWs.on('message', onMsg);
      extWs.send(JSON.stringify({ type: 'bridge_request', id: reqId, op: 'list_scripts', payload: {} }));
      setTimeout(() => reject(new Error('WS bridge_request timeout')), 3000);
    });
    assert.equal(wsBridgeRes.ok, true);
    assert.equal(wsBridgeRes.result.scripts[0].id, 'customs-bill-query');

    const exportedMjs = JSON.parse((await client.callTool({
      name: 'browser_script_manage',
      arguments: { operation: 'export', scriptId: 'customs-bill-query', format: 'mjs' }
    })).content[0].text);
    assert.equal(exportedMjs.filename, 'customs-bill-query.mjs');
    assert.ok(exportedMjs.code.includes('customs-bill-query'));

    // 8. End-to-end assert step + Agent autonomous self-healing in-place update + history & rollback
    await client.callTool({
      name: 'browser_script_save',
      arguments: {
        id: 'self-heal-demo',
        name: '自愈演练剧本',
        allowedOrigins: ['https://demo.customs.test'],
        steps: [
          { action: 'fill', locators: [{ selector: '#bill-no' }], params: { value: 'HEAL-001' } },
          { action: 'click', locators: [{ selector: '#wrong-submit-btn' }], autoWaitMs: 200, params: { waitAfterMs: 0 } },
          { action: 'get_page_data', params: { selector: '#result-tbl', sections: ['tables'] }, saveAs: 'tbl' },
          {
            action: 'assert',
            params: {
              urlContains: 'demo.customs.test',
              selectorVisible: '#async-confirm-btn',
              textContains: 'HEAL-001',
              textNotContains: 'ERROR_BANNER',
              outputPath: 'tbl.tables.0.rows',
              minLength: 1,
              contains: 'HEAL-001'
            }
          }
        ]
      }
    });

    // Try-run v1 -> fails at step 1 (#wrong-submit-btn) and returns breakpointContext
    const healFail1 = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: { scriptId: 'self-heal-demo', tabId: 55 }
    })).content[0].text);
    assert.equal(healFail1.ok, false);
    assert.equal(healFail1.failedStepIndex, 1);
    assert.ok(healFail1.breakpointContext.elements.some((e) => e.selectorHint === '#search-btn'));

    // Agent inspects script, fixes broken locator in place -> saves as v2
    const loadedV1 = JSON.parse((await client.callTool({
      name: 'browser_script_manage',
      arguments: { operation: 'get', scriptId: 'self-heal-demo' }
    })).content[0].text);
    loadedV1.steps[1].locators = [{ selector: '#search-btn' }];
    const savedV2 = JSON.parse((await client.callTool({
      name: 'browser_script_save',
      arguments: loadedV1
    })).content[0].text);
    assert.equal(savedV2.script.version, 2);

    // Re-run v2 -> passes all 4 steps including async selectorVisible + outputPath assert!
    const healPass = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: { scriptId: 'self-heal-demo', tabId: 55 }
    })).content[0].text);
    assert.equal(healPass.ok, true);
    assert.equal(healPass.completedCount, 4);

    // Assert failure explicitly triggers ASSERTION_FAILED + breakpointContext
    const badAssert = JSON.parse((await client.callTool({
      name: 'browser_script_run',
      arguments: {
        tabId: 55,
        script: {
          id: 'bad-assert-inline',
          name: '断言失败测试',
          steps: [
            { action: 'assert', autoWaitMs: 250, params: { textContains: 'NEVER_APPEARS_TEXT' } }
          ]
        }
      }
    })).content[0].text);
    assert.equal(badAssert.ok, false);
    assert.equal(badAssert.code, 'ASSERTION_FAILED');
    assert.ok(badAssert.error.includes('NEVER_APPEARS_TEXT'));
    assert.ok(badAssert.breakpointContext.elements.length > 0);

    // Verify history & rollback via MCP tool AND follower proxy client
    const histRes = JSON.parse((await client.callTool({
      name: 'browser_script_manage',
      arguments: { operation: 'history', scriptId: 'self-heal-demo' }
    })).content[0].text);
    assert.equal(histRes.currentVersion, 2);
    assert.equal(histRes.history.length, 1);
    assert.equal(histRes.history[0].version, 1);

    const proxyHist = await proxyClient.getScriptHistory('self-heal-demo');
    assert.equal(proxyHist.currentVersion, 2);

    const rollbackRes = JSON.parse((await client.callTool({
      name: 'browser_script_manage',
      arguments: { operation: 'rollback', scriptId: 'self-heal-demo', version: 1 }
    })).content[0].text);
    assert.equal(rollbackRes.rolledBack, true);
    assert.equal(rollbackRes.newVersion, 3);
    assert.equal(rollbackRes.script.steps[1].locators[0].selector, '#wrong-submit-btn');

    // Roll back again via proxy client to v2 (the fixed version!)
    const proxyRollback = await proxyClient.rollbackScript('self-heal-demo', 2);
    assert.equal(proxyRollback.newVersion, 4);
    assert.equal(proxyRollback.script.steps[1].locators[0].selector, '#search-btn');
  } finally {
    if (proxyClient) await proxyClient.close().catch(() => {});
    if (extWs) extWs.close();
    await client.close().catch(() => {});
    fs.rmSync(tmpScriptsDir, { recursive: true, force: true });
  }
});
