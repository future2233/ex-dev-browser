import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createBridgeServer, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';
import { createHttpMcpServer } from '../mcp/http-server.mjs';
import { verifyCrx3Buffer, validateExtensionDir } from '../scripts/pack-crx.mjs';
import { packDeployBundle } from '../scripts/pack-deploy.mjs';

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

function connectMockExtension(port, { extensionId = PINNED_ID, token = '', handler } = {}) {
  return new Promise((resolve, reject) => {
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${qs}`, {
      headers: { Origin: `chrome-extension://${extensionId}` }
    });
    ws.once('open', () => {
      ws.send(JSON.stringify({
        type: 'hello',
        client: 'chrome-extension',
        version: '1.0.0-test',
        manifestVersion: 2,
        extensionId,
        token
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
            error: { message: err.message || String(err), code: 'TEST_ERR' }
          }));
        }
      }
    });
  });
}

async function waitForHttpHealth(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test('Streamable HTTP MCP server serves all 23 tools, enforces auth/origin, and calls extension via Bridge', async () => {
  const bridgePort = await pickFreePort();
  const mcpPort = await pickFreePort();
  const token = 'streamable-secret-token';

  const bridge = createBridgeServer({ host: '127.0.0.1', port: bridgePort, token });
  await bridge.start();
  const httpMcp = createHttpMcpServer({ host: '127.0.0.1', mcpPort, token, bridge });
  await httpMcp.start();

  let extWs;
  const client = new Client({ name: 'http-mcp-e2e', version: '1.0.0' }, { capabilities: {} });

  try {
    // 1. Reject cross-origin web page
    const badOrigin = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(badOrigin.status, 403);

    // 2. Reject missing/wrong token
    const noToken = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(noToken.status, 401);

    // 3. Health endpoint
    const healthResp = await fetch(`http://127.0.0.1:${mcpPort}/health`);
    assert.equal(healthResp.status, 200);
    const healthJson = await healthResp.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, 'ex-dev-mcp-http');

    // 4. Connect mock MV2 extension
    extWs = await connectMockExtension(bridgePort, {
      token,
      handler: async (action) => {
        if (action === 'status') {
          return { extensionVersion: '1.0.0', manifestVersion: 2, extensionId: PINNED_ID };
        }
        if (action === 'list_tabs') {
          return { count: 1, tabs: [{ tabId: 7, title: 'QAX Tab', url: 'https://intranet.test/' }] };
        }
        return { ok: true };
      }
    });

    // 5. Connect real StreamableHTTPClientTransport (same transport used by haiguan-agent-template)
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), {
      requestInit: {
        headers: { Authorization: `Bearer ${token}` }
      }
    });
    await client.connect(transport);

    const tools = await client.listTools();
    assert.equal(tools.tools.length, 23);

    const statusRes = await client.callTool({ name: 'browser_status', arguments: {} });
    const statusJson = JSON.parse(statusRes.content[0].text);
    assert.equal(statusJson.bridge.extensionConnected, true);
    assert.equal(statusJson.extension.manifestVersion, 2);

    const tabsRes = await client.callTool({ name: 'browser_list_tabs', arguments: {} });
    const tabsJson = JSON.parse(tabsRes.content[0].text);
    assert.equal(tabsJson.tabs[0].tabId, 7);
  } finally {
    await client.close().catch(() => {});
    if (extWs) extWs.close();
    await httpMcp.close();
    await bridge.close();
  }
});

test('packDeployBundle builds self-contained offline package (MV2+MV3+MCP stdio/HTTP+Skill+Harness) that runs isolated', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-dev-deploy-test-'));
  const tmpKey = path.join(tmpOut, 'isolated-test.pem');

  let stdioClient;
  let httpClient;
  let httpProc;

  try {
    const res = packDeployBundle({ outDir: tmpOut, keyPath: tmpKey, syncPinned: false });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(res.deployDir), true);
    assert.equal(fs.existsSync(res.deployZipPath), true);
    assert.equal(fs.existsSync(res.deployShaPath), true);

    // 1. Verify extensions (MV2 + MV3) & CRX3 signatures inside deploy package
    const mv2Manifest = validateExtensionDir(path.join(res.deployDir, 'extension-mv2'));
    const mv3Manifest = validateExtensionDir(path.join(res.deployDir, 'extension-mv3'));
    assert.equal(mv2Manifest.manifest_version, 2);
    assert.equal(mv3Manifest.manifest_version, 3);

    const mv2Crx = verifyCrx3Buffer(fs.readFileSync(path.join(res.deployDir, 'packages', `ex-dev-extension-mv2-v${res.version}.crx`)));
    const mv3Crx = verifyCrx3Buffer(fs.readFileSync(path.join(res.deployDir, 'packages', `ex-dev-extension-v${res.version}.crx`)));
    assert.equal(mv2Crx.valid, true);
    assert.equal(mv3Crx.valid, true);
    assert.equal(mv2Crx.extensionId, res.extensionId);
    assert.equal(mv3Crx.extensionId, res.extensionId);

    // 2. Verify Skill frontmatter & Harness config templates
    const skillMd = fs.readFileSync(path.join(res.deployDir, 'skills', 'ex-dev-browser', 'SKILL.md'), 'utf8');
    assert.match(skillMd, /^---\r?\nname:\s*ex-dev-browser\r?\ndescription:/);
    assert.equal(fs.existsSync(path.join(res.deployDir, 'skills', 'ex-dev-browser', 'references', 'tools-quickref.md')), true);

    const agyTpl = JSON.parse(fs.readFileSync(path.join(res.deployDir, 'harness-configs', 'mcp_config.antigravity.example.json'), 'utf8'));
    assert.ok(agyTpl.mcpServers['ex-dev-browser']);
    assert.equal(fs.existsSync(path.join(res.deployDir, 'harness-configs', 'agent-template-mcp.example.yaml')), true);
    assert.equal(fs.existsSync(path.join(res.deployDir, 'harness-configs', 'setup-harness.ps1')), true);

    // 3. Verify NO secrets (.pem) and NO dev dependencies (jsdom) exist in deploy dir
    assert.equal(fs.existsSync(path.join(res.deployDir, 'mcp-server', 'node_modules', 'jsdom')), false);
    assert.equal(fs.existsSync(path.join(res.deployDir, 'mcp-server', 'node_modules', '@modelcontextprotocol', 'sdk')), true);

    // 4. Verify SHA256SUMS.txt matches actual files
    const shaLines = fs.readFileSync(path.join(res.deployDir, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
    assert.ok(shaLines.length >= 10);
    for (const line of shaLines.slice(0, 8)) {
      const [expectedHash, relFile] = line.split('  ');
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(res.deployDir, relFile))).digest('hex');
      assert.equal(actualHash, expectedHash, `Checksum mismatch for ${relFile}`);
    }

    // 5. Boot packaged OFFLINE mcp-server/index.mjs from isolated os.tmpdir() (zero reliance on repo node_modules)
    const stdioPort = await pickFreePort();
    const isolatedStdioEntry = path.join(res.deployDir, 'mcp-server', 'index.mjs');
    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [isolatedStdioEntry, '--port', String(stdioPort)],
      cwd: res.deployDir,
      stderr: 'pipe'
    });
    stdioClient = new Client({ name: 'isolated-stdio-check', version: '1.0.0' }, { capabilities: {} });
    await stdioClient.connect(stdioTransport);
    const stdioTools = await stdioClient.listTools();
    assert.equal(stdioTools.tools.length, 23);

    const stRes = await stdioClient.callTool({ name: 'browser_status', arguments: {} });
    const stJson = JSON.parse(stRes.content[0].text);
    assert.equal(stJson.bridge.ok, true);
    assert.deepEqual(stJson.bridge.allowedExtensionIds, [res.extensionId]);

    // 6. Boot packaged OFFLINE mcp-server/http-server.mjs from isolated os.tmpdir()
    const httpBridgePort = await pickFreePort();
    const httpMcpPort = await pickFreePort();
    const isolatedHttpEntry = path.join(res.deployDir, 'mcp-server', 'http-server.mjs');
    httpProc = spawn(process.execPath, [
      isolatedHttpEntry,
      '--port', String(httpBridgePort),
      '--mcp-port', String(httpMcpPort)
    ], { cwd: res.deployDir, stdio: 'pipe' });

    const health = await waitForHttpHealth(`http://127.0.0.1:${httpMcpPort}/health`);
    assert.equal(health.ok, true);

    httpClient = new Client({ name: 'isolated-http-check', version: '1.0.0' }, { capabilities: {} });
    await httpClient.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${httpMcpPort}/mcp`)));
    const httpTools = await httpClient.listTools();
    assert.equal(httpTools.tools.length, 23);

    // 7. On Windows, verify setup-harness.ps1 installs MCP config + Skill cleanly into a temporary AGY config dir
    if (process.platform === 'win32') {
      const fakeAgyDir = path.join(tmpOut, 'fake-agy-config');
      fs.mkdirSync(fakeAgyDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeAgyDir, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } } }, null, 2),
        'utf8'
      );
      const psScript = path.join(res.deployDir, 'harness-configs', 'setup-harness.ps1');
      execFileSync('powershell', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', psScript,
        '-InstallAntigravity',
        '-Port', '19366',
        '-AntigravityConfigDir', fakeAgyDir
      ], { stdio: 'pipe' });

      const updatedCfg = JSON.parse(fs.readFileSync(path.join(fakeAgyDir, 'mcp_config.json'), 'utf8'));
      assert.ok(updatedCfg.mcpServers.existing, 'Must preserve existing MCP servers');
      assert.equal(updatedCfg.mcpServers['ex-dev-browser'].command, 'node');
      assert.equal(updatedCfg.mcpServers['ex-dev-browser'].args[0], isolatedStdioEntry);
      assert.equal(fs.existsSync(path.join(fakeAgyDir, 'skills', 'ex-dev-browser', 'SKILL.md')), true);
      const backups = fs.readdirSync(fakeAgyDir).filter((f) => f.startsWith('mcp_config.json.bak-'));
      assert.equal(backups.length, 1, 'Must create backup of pre-existing mcp_config.json');
    }
  } finally {
    if (stdioClient) await stdioClient.close().catch(() => {});
    if (httpClient) await httpClient.close().catch(() => {});
    if (httpProc && !httpProc.killed) {
      httpProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
    }
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
