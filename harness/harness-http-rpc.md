# 非 MCP 自定义 Harness 接入指南（HTTP `/rpc` 与 Streamable HTTP `/mcp`）

除 Antigravity / Claude Code / Codex / Cursor 的标准 **MCP stdio**（`mcp-server/index.mjs`）外，本部署包同时提供两种 HTTP 接入方式：

## 方式 A：Streamable HTTP MCP（推荐用于 `haiguan-agent-template` 等 HTTP MCP Harness）

1. 启动本地 Streamable HTTP MCP 服务（自动复用或拉起 `127.0.0.1:19366` 浏览器 Bridge）：

```bash
node ./mcp-server/http-server.mjs --port 19366 --mcp-port 19367
```

2. 健康检查：

```bash
curl http://127.0.0.1:19367/health
```

3. 在 Harness MCP 配置中填写 `transport: http`、`url: http://127.0.0.1:19367/mcp`（参考同目录 `agent-template-mcp.example.yaml`）。
   - 如配置了共享口令 `EX_DEV_TOKEN`，请求头传 `Authorization: Bearer <token>` 或 `x-ex-dev-token: <token>`。

---

## 方式 B：直接 HTTP JSON `/rpc`（Python / Node / PowerShell 自定义编排）

1. 若已有 MCP 客户端运行，则 `127.0.0.1:19366` 已就绪；否则单独启动常驻 Bridge：

```bash
node ./mcp-server/standalone-bridge.mjs
```

2. 查询连通状态（确认 `extensionConnected: true`）：

```bash
curl http://127.0.0.1:19366/health
```

3. 直接调用任意浏览器动作（`action` 列表见 `skills/ex-dev-browser/references/tools-quickref.md`）：

```bash
curl -X POST http://127.0.0.1:19366/rpc \
  -H "Content-Type: application/json" \
  -d '{"action":"snapshot","params":{"allFrames":true}}'
```

```powershell
# PowerShell 5.1 示例
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:19366/rpc" `
  -ContentType "application/json" `
  -Body '{"action":"list_tabs","params":{}}'
```
