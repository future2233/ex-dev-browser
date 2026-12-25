#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureBridge, DEFAULT_HOST, DEFAULT_PORT } from './bridge.mjs';
import { registerBrowserTools } from './tools.mjs';

function parseArgs(argv) {
  const out = {
    host: process.env.EX_DEV_HOST || DEFAULT_HOST,
    port: Number(process.env.EX_DEV_PORT) || DEFAULT_PORT,
    token: process.env.EX_DEV_TOKEN || '',
    scriptsDir: process.env.EX_DEV_SCRIPTS_DIR || undefined
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      out.port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      out.port = Number(arg.slice('--port='.length));
    } else if (arg === '--host' && argv[i + 1]) {
      out.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      out.host = arg.slice('--host='.length);
    } else if (arg === '--token' && argv[i + 1]) {
      out.token = argv[++i];
    } else if (arg.startsWith('--token=')) {
      out.token = arg.slice('--token='.length);
    } else if (arg === '--scripts-dir' && argv[i + 1]) {
      out.scriptsDir = argv[++i];
    } else if (arg.startsWith('--scripts-dir=')) {
      out.scriptsDir = arg.slice('--scripts-dir='.length);
    }
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));
const log = (msg) => process.stderr.write(`${msg}\n`);

async function main() {
  const bridge = await ensureBridge({
    host: opts.host,
    port: opts.port,
    token: opts.token,
    scriptsDir: opts.scriptsDir,
    logger: log
  });

  const server = new McpServer({
    name: 'ex-dev-browser',
    version: '1.1.0'
  });

  registerBrowserTools(server, bridge);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`[ex-dev] MCP stdio server ready (bridge mode=${bridge.mode}, endpoint=http://${opts.host}:${opts.port})`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await server.close(); } catch { /* ignore */ }
    try { await bridge.close(); } catch { /* ignore */ }
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('close', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[ex-dev] Fatal startup error: ${err?.stack || err}\n`);
  process.exit(1);
});
