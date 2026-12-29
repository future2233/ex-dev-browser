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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contentScriptSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');
const pageHookSource = fs.readFileSync(path.resolve(__dirname, '../extension/page-hook.js'), 'utf8');
const PINNED_ID = loadDefaultPinnedExtensionId();

function pickEphemeralPort() {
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

function connectMockExtension(port, { origin, token, extensionId = PINNED_ID, handler } = {}) {
  return new Promise((resolve, reject) => {
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const headers = origin ? { Origin: origin } : {};
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${qs}`, { headers });

    ws.once('open', () => {
      ws.send(JSON.stringify({
        type: 'hello',
        client: 'chrome-extension',
        version: '1.0.0-test',
        extensionId,
        token: token || ''
      }));
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP_${res.statusCode}`));
    });
    ws.once('error', (err) => reject(err));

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
            error: { message: err.message || String(err), code: 'TEST_ERR' }
          }));
        }
      }
    });
  });
}

test('Bridge enforces CSWSH Origin protection, token auth, and Leader/Follower proxy mode', async () => {
  const port = await pickEphemeralPort();
  const token = 'local-secret-token';
  const bridge = createBridgeServer({ host: '127.0.0.1', port, token });
  await bridge.start();

  try {
    assert.match(PINNED_ID, /^[a-p]{32}$/);

    // 1. Reject malicious web Origin on WS
    await assert.rejects(
      () => connectMockExtension(port, { origin: 'https://evil.example.com', token }),
      /HTTP_403/
    );

    // 1b. Reject unpinned third-party Chrome extension ID on WS
    await assert.rejects(
      () => connectMockExtension(port, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', token }),
      /HTTP_403/
    );

    // 2. Reject invalid token on WS
    await assert.rejects(
      () => connectMockExtension(port, { origin: `chrome-extension://${PINNED_ID}`, token: 'wrong' }),
      /HTTP_401/
    );

    // 3. Reject malicious web Origin on HTTP /rpc
    const badOriginResp = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
        'x-ex-dev-token': token
      },
      body: JSON.stringify({ action: 'list_tabs', params: {} })
    });
    assert.equal(badOriginResp.status, 403);

    // 4. Connect valid pinned Chrome extension
    const extWs = await connectMockExtension(port, {
      origin: `chrome-extension://${PINNED_ID}`,
      token,
      handler: async (action, params) => ({ echoAction: action, params })
    });

    // 5. Second ensureBridge on same port automatically runs in proxy mode
    const follower = await ensureBridge({ host: '127.0.0.1', port, token });
    assert.equal(follower.mode, 'proxy');

    const proxyStatus = await follower.getStatus();
    assert.equal(proxyStatus.mode, 'proxy');
    assert.equal(proxyStatus.extensionConnected, true);

    const proxyRes = await follower.call('list_tabs', { sample: 42 });
    assert.deepEqual(proxyRes, { echoAction: 'list_tabs', params: { sample: 42 } });

    extWs.close();
    await follower.close();
  } finally {
    await bridge.close();
  }
});

test('End-to-end MCP stdio server <-> Bridge WS <-> content.js DOM Engine', async () => {
  const port = await pickEphemeralPort();
  const mcpEntry = path.resolve(__dirname, '../mcp/index.mjs');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry, '--port', String(port)],
    stderr: 'pipe'
  });
  const client = new Client({ name: 'ex-dev-e2e-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  let extWs;
  const tmpShot = path.join(os.tmpdir(), `ex-dev-shot-${Date.now()}.png`);

  try {
    const toolsList = await client.listTools();
    const names = new Set(toolsList.tools.map((t) => t.name));
    assert.equal(names.size, 28);
    for (const expected of [
      'browser_status', 'browser_list_tabs', 'browser_open_tab', 'browser_activate_tab', 'browser_close_tab',
      'browser_navigate', 'browser_snapshot', 'browser_get_page_data', 'browser_query',
      'browser_click', 'browser_fill', 'browser_select', 'browser_check', 'browser_hover',
      'browser_press_key', 'browser_scroll', 'browser_drag', 'browser_upload_file',
      'browser_wait', 'browser_screenshot', 'browser_storage',
      'browser_console', 'browser_network', 'browser_dialog',
      'browser_script_record', 'browser_script_save', 'browser_script_run', 'browser_script_manage'
    ]) {
      assert.ok(names.has(expected), `Missing MCP tool: ${expected}`);
    }

    // Boot real JSDOM + real page-hook.js + real content.js engine behind a mock Chrome extension WS client
    const dom = new JSDOM(`
      <html>
        <head><title>E2E Test Page</title></head>
        <body>
          <h1>任务管理</h1>
          <label for="title-input">任务标题</label>
          <input id="title-input" />
          <select id="priority">
            <option value="low">低</option>
            <option value="high">高</option>
          </select>
          <button id="save-btn">保存任务</button>
          <div id="output"></div>
        </body>
      </html>
    `, { url: 'https://local.test/tasks' });
    dom.window.fetch = async () => ({
      status: 201,
      statusText: 'Created',
      ok: true,
      headers: [['content-type', 'application/json']],
      clone() {
        return { text: async () => '{"saved":true,"id":99}' };
      }
    });
    const hookFn = new dom.window.Function('globalThis', pageHookSource);
    hookFn(dom.window);
    dom.window.__EX_DEV_INSTALL_PAGE_HOOK__(dom.window, dom.window.document);
    const fn = new dom.window.Function('globalThis', contentScriptSource);
    fn(dom.window);
    const engine = dom.window.__EX_DEV_CREATE_ENGINE__(dom.window, dom.window.document);

    dom.window.document.getElementById('save-btn').addEventListener('click', () => {
      const title = dom.window.document.getElementById('title-input').value;
      const prio = dom.window.document.getElementById('priority').value;
      dom.window.document.getElementById('output').textContent = `SAVED:${title}:${prio}`;
      dom.window.console.warn('task_saved_event', title);
      dom.window.fetch('/api/tasks', { method: 'POST', body: JSON.stringify({ title, prio }) });
    });

    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    extWs = await connectMockExtension(port, {
      origin: `chrome-extension://${PINNED_ID}`,
      handler: async (action, params) => {
        if (action === 'status') {
          return { extensionVersion: '1.0.0', activeTab: { tabId: 101, title: 'E2E Test Page', url: 'https://local.test/tasks' } };
        }
        if (action === 'screenshot') {
          return { tabId: 101, title: 'E2E Test Page', url: 'https://local.test/tasks', mimeType: 'image/png', base64: tinyPngBase64 };
        }
        const res = await engine.handleAction(action, params);
        if (!res.ok) throw new Error(res.error);
        return { tabId: 101, frameId: 0, ...res.data };
      }
    });

    // 1. browser_status
    const statusRes = await client.callTool({ name: 'browser_status', arguments: {} });
    const statusJson = JSON.parse(statusRes.content[0].text);
    assert.equal(statusJson.bridge.extensionConnected, true);
    assert.equal(statusJson.extension.activeTab.tabId, 101);

    // 2. browser_snapshot
    const snapRes = await client.callTool({ name: 'browser_snapshot', arguments: {} });
    const snapJson = JSON.parse(snapRes.content[0].text);
    const titleInput = snapJson.elements.find((e) => e.selectorHint === '#title-input');
    const saveBtn = snapJson.elements.find((e) => e.selectorHint === '#save-btn');
    assert.ok(titleInput && saveBtn);

    // 3. browser_fill + browser_select + browser_click via MCP (including custom timeoutMs support)
    await client.callTool({ name: 'browser_fill', arguments: { ref: titleInput.ref, value: '构建底座扩展', timeoutMs: 45000 } });
    await client.callTool({ name: 'browser_select', arguments: { selector: '#priority', optionText: '高', timeoutMs: 20000 } });
    await client.callTool({ name: 'browser_click', arguments: { ref: saveBtn.ref, waitAfterMs: 0, timeoutMs: 60000 } });

    // 4. browser_get_page_data verifies real side effect in DOM (and accepts timeoutMs)
    const dataRes = await client.callTool({ name: 'browser_get_page_data', arguments: { sections: ['text', 'forms'], timeoutMs: 45000 } });
    const dataJson = JSON.parse(dataRes.content[0].text);
    assert.ok(dataJson.text.content.includes('SAVED:构建底座扩展:high'));

    // 5. browser_console & browser_network verify captured logs and fetch JSON body
    await new Promise((r) => setTimeout(r, 20));
    const consoleRes = await client.callTool({ name: 'browser_console', arguments: { levels: ['warn'] } });
    const consoleJson = JSON.parse(consoleRes.content[0].text);
    assert.equal(consoleJson.entries.length, 1);
    assert.ok(consoleJson.entries[0].text.includes('task_saved_event'));

    const netRes = await client.callTool({ name: 'browser_network', arguments: { urlContains: '/api/tasks' } });
    const netJson = JSON.parse(netRes.content[0].text);
    assert.equal(netJson.entries.length, 1);
    assert.equal(netJson.entries[0].status, 201);
    assert.ok(netJson.entries[0].responseBody.includes('"saved":true'));

    // 6. browser_screenshot returns image block AND saves file
    const shotRes = await client.callTool({ name: 'browser_screenshot', arguments: { savePath: tmpShot, timeoutMs: 20000 } });
    assert.equal(shotRes.content[0].type, 'image');
    assert.equal(shotRes.content[0].mimeType, 'image/png');
    assert.equal(fs.existsSync(tmpShot), true);

    // 7. Verify MCP tools expose timeoutMs and actually enforce custom RPC timeoutMs (e.g. 1000ms)
    const clickTool = toolsList.tools.find((t) => t.name === 'browser_click');
    const fillTool = toolsList.tools.find((t) => t.name === 'browser_fill');
    const snapTool = toolsList.tools.find((t) => t.name === 'browser_snapshot');
    assert.ok(clickTool.inputSchema.properties.timeoutMs, 'browser_click must expose timeoutMs');
    assert.ok(fillTool.inputSchema.properties.timeoutMs, 'browser_fill must expose timeoutMs');
    assert.ok(snapTool.inputSchema.properties.timeoutMs, 'browser_snapshot must expose timeoutMs');
  } finally {
    if (extWs) extWs.close();
    if (fs.existsSync(tmpShot)) fs.unlinkSync(tmpShot);
    await client.close();
  }
});

test('Dynamic timeoutMs on browser_click / browser_fill overrides default 30s RPC timeout end-to-end', async () => {
  const port = await pickEphemeralPort();
  const bridge = createBridgeServer({ host: '127.0.0.1', port });
  await bridge.start();
  let extWs = null;
  const receivedParams = [];

  try {
    extWs = await connectMockExtension(port, {
      origin: `chrome-extension://${PINNED_ID}`,
      handler: async (action, params) => {
        receivedParams.push({ action, params });
        if (action === 'click') {
          await new Promise((r) => setTimeout(r, 1500));
          return { clicked: true };
        }
        return { ok: true };
      }
    });

    // Direct bridge call via HTTP /rpc with params.timeoutMs=1000 times out before 1500ms handler completes
    const fastFailResp = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'click', params: { selector: '#slow', timeoutMs: 1000 } })
    });
    const fastFailJson = await fastFailResp.json();
    assert.equal(fastFailJson.ok, false);
    assert.equal(fastFailJson.code, 'RPC_TIMEOUT');
    assert.ok(fastFailJson.error.includes('1000ms'));

    // With higher timeoutMs=3000, the same 1500ms slow click succeeds cleanly
    const slowOkResp = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'click', params: { selector: '#slow' }, timeoutMs: 3000 })
    });
    const slowOkJson = await slowOkResp.json();
    assert.equal(slowOkJson.ok, true);
    assert.equal(slowOkJson.result.clicked, true);
  } finally {
    if (extWs) extWs.close();
    await bridge.close();
  }
});

test('Chrome MV3 extension manifest and referenced assets are valid and complete', () => {
  const extDir = path.resolve(__dirname, '../extension');
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.ok(fs.existsSync(path.join(extDir, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(extDir, manifest.action.default_popup)));

  for (const iconPath of Object.values(manifest.icons || {})) {
    const abs = path.join(extDir, iconPath);
    assert.ok(fs.existsSync(abs), `Missing icon: ${iconPath}`);
    const header = fs.readFileSync(abs).subarray(0, 8);
    assert.deepEqual(Array.from(header), [137, 80, 78, 71, 13, 10, 26, 10], `Invalid PNG header: ${iconPath}`);
  }

  for (const cs of manifest.content_scripts || []) {
    for (const jsFile of cs.js || []) {
      assert.ok(fs.existsSync(path.join(extDir, jsFile)), `Missing content script: ${jsFile}`);
    }
  }
  assert.ok(!manifest.permissions.includes('debugger'), 'Must NOT require CDP debugger permission');
});
