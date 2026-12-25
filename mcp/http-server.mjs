#!/usr/bin/env node
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ensureBridge, DEFAULT_HOST, DEFAULT_PORT } from './bridge.mjs';
import { registerBrowserTools } from './tools.mjs';

export const DEFAULT_MCP_HTTP_PORT = 19367;

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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
        resolve(text ? JSON.parse(text) : undefined);
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function extractRequestToken(req, urlObj) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const headerToken = req.headers['x-ex-dev-token'];
  if (typeof headerToken === 'string' && headerToken) {
    return headerToken.trim();
  }
  return urlObj.searchParams.get('token') || '';
}

export function createHttpMcpServer(options = {}) {
  const host = options.host || DEFAULT_HOST;
  const mcpPort = typeof options.mcpPort === 'number' ? options.mcpPort : DEFAULT_MCP_HTTP_PORT;
  const token = options.token || '';
  const bridge = options.bridge;
  const logger = options.logger || (() => {});

  if (!bridge) {
    throw new Error('createHttpMcpServer requires an initialized bridge instance');
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${host}:${mcpPort || 80}`);

    // Block cross-origin browser pages (prevent CSRF/DNS-rebinding browser access)
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
      return;
    }

    if (req.method === 'GET' && urlObj.pathname === '/health') {
      try {
        const bridgeStatus = await bridge.getStatus();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          service: 'ex-dev-mcp-http',
          version: '1.0.0',
          mcpEndpoint: `http://${host}:${server.address()?.port ?? mcpPort}/mcp`,
          bridge: bridgeStatus
        }));
      } catch (err) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    if (urlObj.pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found. Use POST /mcp or GET /health.' }));
      return;
    }

    if (token) {
      const supplied = extractRequestToken(req, urlObj);
      if (!safeEqual(supplied, token)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized: invalid token' }));
        return;
      }
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST /mcp (stateless Streamable HTTP).' },
        id: null
      }));
      return;
    }

    let parsedBody;
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32700, message: err.message || 'Parse error' },
        id: null
      }));
      return;
    }

    const mcpServer = new McpServer({
      name: 'ex-dev-browser',
      version: '1.0.0'
    });
    registerBrowserTools(mcpServer, bridge);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      logger(`[ex-dev] Streamable HTTP MCP error: ${err?.message || err}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: err?.message || 'Internal server error' },
          id: null
        }));
      }
    }
  });
  server.requestTimeout = 0;

  async function start() {
    return await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(mcpPort, host, () => {
        server.removeListener('error', onError);
        const actualPort = server.address()?.port ?? mcpPort;
        logger(`[ex-dev] Streamable HTTP MCP listening on http://${host}:${actualPort}/mcp (health: /health)`);
        resolve({ host, port: actualPort });
      });
    });
  }

  async function close() {
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, start, close };
}

function parseArgs(argv) {
  const out = {
    host: process.env.EX_DEV_HOST || DEFAULT_HOST,
    port: Number(process.env.EX_DEV_PORT) || DEFAULT_PORT,
    mcpPort: Number(process.env.EX_DEV_MCP_PORT) || DEFAULT_MCP_HTTP_PORT,
    token: process.env.EX_DEV_TOKEN || '',
    scriptsDir: process.env.EX_DEV_SCRIPTS_DIR || undefined
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) out.port = Number(arg.slice('--port='.length));
    else if (arg === '--mcp-port' && argv[i + 1]) out.mcpPort = Number(argv[++i]);
    else if (arg.startsWith('--mcp-port=')) out.mcpPort = Number(arg.slice('--mcp-port='.length));
    else if (arg === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (arg.startsWith('--host=')) out.host = arg.slice('--host='.length);
    else if (arg === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (arg.startsWith('--token=')) out.token = arg.slice('--token='.length);
    else if (arg === '--scripts-dir' && argv[i + 1]) out.scriptsDir = argv[++i];
    else if (arg.startsWith('--scripts-dir=')) out.scriptsDir = arg.slice('--scripts-dir='.length);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const log = (msg) => process.stderr.write(`${msg}\n`);

  const bridge = await ensureBridge({
    host: opts.host,
    port: opts.port,
    token: opts.token,
    scriptsDir: opts.scriptsDir,
    logger: log
  });

  const httpMcp = createHttpMcpServer({
    host: opts.host,
    mcpPort: opts.mcpPort,
    token: opts.token,
    bridge,
    logger: log
  });

  await httpMcp.start();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await httpMcp.close(); } catch { /* ignore */ }
    try { await bridge.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
