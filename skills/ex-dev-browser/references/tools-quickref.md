# Ex-Dev Browser 28 MCP Tools & HTTP `/rpc` `/scripts` Quick Reference

## 1. All 28 MCP Tools (`ex-dev-browser`)

> **Dynamic `timeoutMs`**: All tools (except `browser_status`) accept an optional `timeoutMs` (`1000`–`300000` ms; default `30000` ms for standard RPCs, `15000` ms for navigation/screenshot, `10000` ms for `browser_wait`, `4000` ms per level up to `120000` ms for `browser_select`) so agents can dynamically widen timeouts on slow/laggy pages. Default RPC timeout can also be overridden globally via `EX_DEV_RPC_TIMEOUT_MS`.

| Category | MCP Tool Name | HTTP `/rpc` `action` | Key Parameters |
| :--- | :--- | :--- | :--- |
| **Session & Tabs** | `browser_status` | `status` | *(none)* — returns bridge mode, `extensionConnected`, `manifestVersion` (`2`/`3`), `activeTab`, `likelyOccluded` |
| | `browser_list_tabs` | `list_tabs` | *(none)* — lists all windows & tabs (`tabId`, `windowId`, `active`, `inWorkerWindow`, `autoDiscardable`) |
| | `browser_open_tab` | `open_tab` | `url`, `active`, `backgroundWindow`, `windowId`, `keepAwake`, `waitUntil` (`complete`/`none`), `timeoutMs` |
| | `browser_activate_tab` | `activate_tab` | `tabId`, `focusWindow` |
| | `browser_close_tab` | `close_tab` | `tabId` |
| | `browser_navigate` | `navigate` | `tabId`, `type` (`url`/`reload`/`back`/`forward`), `url`, `ignoreCache`, `waitUntil`, `timeoutMs` |
| **Perception & Data** | `browser_snapshot` | `snapshot` | `tabId`, `frameId`, `allFrames`, `rootSelector`, `maxElements`, `visibleOnly`, `pierceShadow`, `includeTextOutline` — also returns `iframes` & `failedFrames` diagnostics |
| | `browser_get_page_data` | `get_page_data` | `tabId`, `selector`, `sections` (`meta`/`text`/`markdown`/`forms`/`tables`/`links`/`images`/`overlays`/`iframes`/`html`), `offset`, `maxChars`, `includeHtml`, `htmlOffset`, `maxHtmlChars` |
| | `browser_query` | `query` | `tabId`, `selector` (supports `>>>`), `xpath`, `text`, `exact`, `role`, `tag`, `visibleOnly`, `pierceShadow`, `includeHtml`, `maxResults` |
| | `browser_screenshot` | `screenshot` | `tabId`, `format` (`png`/`jpeg`), `quality`, `activateIfNeeded`, `savePath` |
| | `browser_storage` | `storage` | `tabId`, `area` (`state`/`local`/`session`/`cookies`), `operation` (`get`/`set`/`remove`/`clear`), `key`, `value` |
| **Observability** | `browser_console` | `console` | `tabId`, `frameId`, `allFrames`, `levels` (`log`/`info`/`warn`/`error`/`debug`/`pageerror`/`csp`/`browser-error`), `search`, `limit`, `clear` |
| | `browser_network` | `network` | `tabId`, `source` (`all`/`api`/`webRequest`), `urlContains`, `method`, `statusMin`, `statusMax`, `failedOnly`, `resourceTypes`, `includeBodies`, `maxBodyChars`, `limit`, `clear` |
| | `browser_dialog` | `dialog` | `operation` (`arm`/`disarm`/`status`/`history`/`clear`), `tabId`, `allTabs`, `action`/`defaultAction` (`accept`/`dismiss`/`passthrough`), `defaultPromptText`, `rules` (`type`/`match`/`regex`/`action`/`promptText`/`once`), `ttlMs`, `type`, `search`, `limit`, `clear` |
| **Interaction** | `browser_click` | `click` | `ref`/`selector`/`xpath`/`text`/`x,y`, `button`, `clickCount`, `modifiers`, `scrollIntoView`, `waitAfterMs` |
| | `browser_fill` | `fill` | target + `value`, `mode` (`set`/`type`/`append`), `clear`, `delayMs`, `pressEnter`, `blur` |
| | `browser_select` | `select` | target + `optionText`/`optionPath`/`value`/`values`/`optionIndex`, `searchText`, `forceDynamic`, `timeoutMs` |
| | `browser_check` | `check` | target + `checked` (`true`/`false`) |
| | `browser_hover` | `hover` | target or `x,y`, `scrollIntoView`, `waitAfterMs` |
| | `browser_press_key` | `press_key` | optional target + `key`, `modifiers`, `waitAfterMs` |
| | `browser_scroll` | `scroll` | optional target + `intoView`, `direction`, `amount`, `deltaX`, `deltaY`, `position` (`top`/`bottom`), `smooth` |
| | `browser_drag` | `drag` | `sourceRef`/`sourceSelector`/`fromX,fromY` + `targetRef`/`targetSelector`/`toX,toY`, `steps` |
| | `browser_upload_file` | `upload_file` | target + `filePaths` (MCP reads local files and sends base64 payload to extension) |
| | `browser_wait` | `wait` | `tabId`, `selector`, `state`, `text`, `exact`, `urlContains`, `urlRegex`, `domStableMs`, `ms`, `timeoutMs` |
| **Scripts & Replay** | `browser_script_record` | `GET /trace` / `POST /trace/*` | `operation` (`start`/`stop`/`status`/`get_trace`/`clear`), `tabId`, `source`, `onlyOk`, `limit` |
| | `browser_script_save` | `POST /scripts` | `id`, `name`, `fromTrace` (`true` auto-compiles trace with durable `locators` & password redaction), `parameterize`, `steps` (supports `assert`), `inputs`, `allowedOrigins`; overwriting archives prior version to `.history/` |
| | `browser_script_run` | `POST /scripts/:id/run` | `scriptId` or inline `script`, `inputs`, `tabId`, `openNewTab`, `backgroundWindow`, `confirmed`, `startStepIndex`, `dryRun` (returns `breakpointContext` on failure/`ASSERTION_FAILED`) |
| | `browser_script_manage` | `GET/POST/DELETE /scripts*` | `operation` (`list`/`get`/`delete`/`history`/`rollback`/`export`), `scriptId`, `version`, `format` (`mjs`/`py`/`json`), `savePath` |

## 2. Three Harness Integration Transports

1. **MCP stdio (default — Antigravity / Claude Code / Codex / Cursor)**
   - Command: `node <deploy-dir>/mcp-server/index.mjs --port 19366`
   - Automatically acts as Host or Follower proxy if multiple Harness processes share port `19366`.
2. **MCP Streamable HTTP (for HTTP-only Harnesses such as `haiguan-agent-template`)**
   - Command: `node <deploy-dir>/mcp-server/http-server.mjs --port 19366 --mcp-port 19367`
   - Endpoint: `POST http://127.0.0.1:19367/mcp` (health check: `GET http://127.0.0.1:19367/health`).
3. **Direct HTTP JSON `/rpc` (custom Python / Node / Shell Harnesses)**
   - Bridge health: `GET http://127.0.0.1:19366/health`
   - Execute any action: `POST http://127.0.0.1:19366/rpc` with JSON `{ "action": "snapshot", "params": { "tabId": 12 } }`.
