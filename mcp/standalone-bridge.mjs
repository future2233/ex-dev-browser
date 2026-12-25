#!/usr/bin/env node
import { createBridgeServer, DEFAULT_HOST, DEFAULT_PORT } from './bridge.mjs';

const host = process.env.EX_DEV_HOST || DEFAULT_HOST;
const port = Number(process.env.EX_DEV_PORT) || DEFAULT_PORT;
const token = process.env.EX_DEV_TOKEN || '';
const scriptsDir = process.env.EX_DEV_SCRIPTS_DIR || undefined;

const bridge = createBridgeServer({
  host,
  port,
  token,
  scriptsDir,
  logger: (msg) => console.log(msg)
});

await bridge.start();
console.log(`[ex-dev] Standalone bridge running at http://${host}:${port} (WS: ws://${host}:${port}/ws, RPC: POST http://${host}:${port}/rpc)`);

const shutdown = async () => {
  console.log('[ex-dev] Shutting down standalone bridge...');
  await bridge.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
