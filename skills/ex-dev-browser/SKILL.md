---
name: ex-dev-browser
description: >-
  Operate live authenticated web pages and intranet systems via the ex-dev-browser MCP server
  (compatible with both Google Chrome 116+ MV3 and QiAnXin QaxBrowser Chrome 80/90/102 MV2)
  without CDP debugging ports. Use for dynamic DOM/iframe/Shadow DOM reading, form filling,
  custom dropdowns/cascaders, file uploads, screenshots, and passive console/network inspection.
---

# Ex-Dev Browser Operations (`ex-dev-browser`)

Use `ex-dev-browser` to inspect and operate live tabs in the user's running browser (Google Chrome 116+ MV3 or QiAnXin可信浏览器 Chrome 80/90/102 MV2) through the local `127.0.0.1:19366` bridge, with zero `--remote-debugging-port` flags and zero `chrome.debugger` banners.

Full parameter reference for all 28 tools and HTTP `/rpc` & `/scripts` equivalents: [references/tools-quickref.md](./references/tools-quickref.md).

## 1. Pre-flight & Connection Verification

1. **Always check connectivity first**: call `browser_status` and `browser_list_tabs`.
   - Confirm `bridge.extensionConnected === true` and inspect `extension.manifestVersion` (`3` = Chrome 116+ MV3, `2` = QiAnXin / Chrome 80+ MV2).
   - If not connected: tell the user to open `chrome://extensions/` (Chrome) or `se://extensions/` (QiAnXin), confirm **Ex-Dev Bridge** is enabled and shows green `ON`, and ensure only one browser is actively connected to port `19366` (or configure an alternate port).
2. **Reuse existing logged-in tabs**: pick the matching `tabId` from `browser_list_tabs` whenever the target site is already open.
3. **Avoid stealing desktop focus**: when opening a new page for automated lookup, pass `browser_open_tab({ url, backgroundWindow: true, keepAwake: true })`. This reuses a dedicated unfocused worker window and sets `autoDiscardable: false`.
4. **Watch Windows Window Occlusion**: check `visibilityState` and `likelyOccluded` returned by `browser_status`, `browser_snapshot`, or `browser_get_page_data`.
   - Standard DOM reads/clicks work even when occluded, because `browser_wait` and `waitAfterMs` run inside the extension background runtime rather than throttled page timers.
   - Canvas / WebGL / `requestAnimationFrame`-driven pages (e.g. online docs, complex virtual lists) and `browser_screenshot` pause when 100% covered or minimized. If `likelyOccluded: true` stalls rendering, call `browser_activate_tab({ tabId, focusWindow: true })` or ask the user to expose/unminimize the window (or start browser with `--disable-backgrounding-occluded-windows`).

## 2. Dynamic Perception & Full Data Extraction

Prefer structured, targeted reads over dumping raw HTML:

1. **`browser_snapshot`** — Primary action-planning call.
   - Scans main document, accessible child `iframe`s, and open Shadow DOM.
   - Returns cross-frame refs (`f0:e12`, `f3:e4`) and hoists open dialogs/dropdowns/menus to `overlays`.
   - Narrow noisy pages with `rootSelector` (e.g., a modal or form panel) or `includeTextOutline: true`.
2. **`browser_get_page_data`** — Complete structured extraction.
   - Choose only needed `sections` (`meta`, `text`, `markdown`, `forms`, `tables`, `links`, `images`, `overlays`, `html`) and scope with `selector` when inspecting a specific card/table/panel.
   - When `hasMore: true`, paginate cleanly using `offset: nextOffset` until complete—never truncate silently.
3. **`browser_query`** — Surgical cross-frame lookup by CSS (supports `>>>` to pierce open Shadow DOM), `xpath`, `text` + `exact`, `role`, or `tag`. Returns fresh `ref`s ready for interaction.

## 3. Interaction Playbook

Always locate targets by fresh `ref` from `browser_snapshot` / `browser_query`, or by stable CSS / XPath / text+role:

- **Clicking (`browser_click`)**: supports `left`/`right`/`middle`, `clickCount: 2`, `modifiers`, and viewport `(x, y)`. Inspect returned `urlChanged` and `newOverlays` immediately after clicking.
- **Text input (`browser_fill`)**:
  - `mode: "set"` (default): fast React/Vue controlled-input compatible setter.
  - `mode: "type"`: character-by-character keyboard events for search/autocomplete boxes.
  - `mode: "append"` or `clear: false`: preserve existing text (critical for rich `contenteditable` editors).
- **Dropdowns & Cascaders (`browser_select`)**:
  - Works on BOTH native `<select>` (`optionText` / `value` / `optionIndex`) AND custom UI library dropdowns (Element Plus, Ant Design, searchable comboboxes, multi-level cascaders via `optionPath: ["一级", "二级", "三级"]` + optional `searchText`).
  - Pass `forceDynamic: true` if a custom widget hides a dummy `<select>` underneath.
- **Checkboxes / Switches (`browser_check`)**: idempotent `checked: true | false`.
- **Hover menus (`browser_hover`)**: triggers hover tooltips/submenus and reports newly visible overlays.
- **Keyboard, Scroll, Drag, Upload**:
  - `browser_press_key` (`Enter`, `Escape`, `Tab`, arrow keys, shortcuts with `modifiers`).
  - `browser_scroll` (`intoView: true` on target, or container `direction` / `position: "top" | "bottom"`).
  - `browser_drag` (dispatches Pointer/Mouse interpolation + HTML5 `DragEvent`).
  - `browser_upload_file` (`filePaths`: attaches local files via `DataTransfer` directly to `<input type="file">`, no OS file picker).
- **Deterministic Waiting (`browser_wait`) & Dynamic Timeouts (`timeoutMs`)**:
  - Prefer condition waits over blind sleeps: `selector` + `state` (`visible`/`attached`/`hidden`/`detached`), `text`, `urlContains`/`urlRegex`, or `domStableMs` (ideal after SPA tab switches or search queries), configurable up to `timeoutMs: 300000` (5 min).
  - Every observation and interaction tool (`browser_click`, `browser_fill`, `browser_snapshot`, `browser_get_page_data`, `browser_query`, `browser_screenshot`, etc.) defaults to `30000` ms (`15000` ms for navigation/screenshot) and accepts an optional `timeoutMs` (up to `300000` ms) so you can raise the RPC timeout dynamically on slow/heavy intranet queries without modifying code.

## 4. Zero-CDP Console, Network & Frame-Error Observability

- **`browser_console`**: reads passively buffered `log`/`info`/`warn`/`error`/`debug`, uncaught `pageerror`/unhandled promise rejections, in-document `securitypolicyviolation` CSP violations, and browser-level `webNavigation` frame failure diagnostics (`source: "webNavigation"`, e.g. `CSP frame-ancestors`, `X-Frame-Options`, `net::ERR_*`) across frames (never triggers object getters).
- **`browser_network`**: dual-source passive capture:
  - `apiRequests` (`source="api"` or `"all"`): `fetch` / `XHR` request & JSON/text response bodies (automatically skips `text/event-stream` SSE so streaming apps are never blocked).
  - `browserRequests` (`source="webRequest"` or `"all"`): browser-level status codes, `onHeadersReceived` response headers (preserving `Content-Security-Policy` / `X-Frame-Options` even when aborted by `net::ERR_BLOCKED_BY_RESPONSE`), `parentFrameId`, and `failedFrames` diagnostics via `chrome.webRequest` + `chrome.webNavigation`.
- **Failed / `chrome-error://` Iframes**: when an `iframe` commits `chrome-error://chromewebdata/` (which content scripts cannot enter), `browser_snapshot`, `browser_get_page_data`, `browser_console`, and `browser_network` automatically surface it in `failedFrames` with the intended URL, full ancestor chain, HTTP status, security headers, `net::ERR_*` error code, and deterministic root-cause `diagnosis` (including nested `frame-ancestors` / `X-Frame-Options` ancestor violations). If the tab was already broken before extension load, reload once via `browser_navigate({ type: "reload" })` to capture live headers.
- **Native JS Dialog Interception (`browser_dialog`, zero-CDP)**:
  - Before clicking a button or submitting a form that may trigger blocking `window.alert()`, `window.confirm()`, or `window.prompt()` (including legacy ASP.NET/WebForms full-page POST re-renders like `AddAccredit.aspx`), call `browser_dialog({ operation: "arm", tabId, defaultAction: "dismiss", rules: [{ type: "confirm", match: "服务范围", action: "dismiss" }] })`.
  - Policy is persisted synchronously in `sessionStorage` (surviving same-origin POST reloads and popups) and re-synced across cross-origin navigations by `background.js`; on MV2 (QiAnXin), an inline early guard runs synchronously at `document_start` before page `<script>` tags execute.
  - Intercepted dialog text/outcomes are returned directly in `browser_click` / `browser_press_key` (`interceptedDialogs`) and remain readable via `browser_dialog({ operation: "history", tabId })` (or `allTabs: true`) even if the popup window immediately calls `window.close()`.
  - Call `browser_dialog({ operation: "disarm", tabId })` when done to restore normal native dialogs. Note: `browser_dialog` must be armed **before** the dialog opens; dialogs already blocking a tab cannot be dismissed retroactively without CDP.
- **MV2 (QiAnXin Browser) Nuance**:
  - On MV2, `page-hook.js` is injected via `page-hook-loader.js` into the page's MAIN world. If a target site enforces an ultra-strict `script-src` CSP that blocks extension `<script src>` tags, `hookActive` may remain `false`; in that case, use `browser_network({ source: "webRequest" })` for HTTP diagnostics—all DOM reading, interaction, and screenshot tools remain 100% unaffected.
  - Already-open tabs before extension load receive on-demand injection on first `browser_console` / `browser_network` call (capturing events emitted thereafter).

## 5. QiAnXin Browser & Restricted Pages Guardrails

- Internal browser URLs (`chrome://`, `se://`, `qax://`, `360se://`, `chrome-extension://`, `edge://`, `devtools://`) cannot be scripted and are intentionally rejected.
- If the user runs **both** Google Chrome and QiAnXin Browser simultaneously, the local bridge keeps one active extension WebSocket per port. Either pause the unused browser's extension toggle in its popup, or run a second bridge/MCP instance on another port (e.g., `--port 19368`) and match that port in the extension's options page.

## 6. Reusable Action Scripts (Try-First, Assert, Self-Heal & Versioned Replay)

When a multi-step browser workflow is repeatable, prefer running and evolving a declarative JSON Playbook so routine executions finish in one tool call (or via HTTP / Popup UI / exported `.mjs`/`.py`) with zero per-step LLM assembly:

1. **Try Existing Script First**:
   - Call `browser_script_manage({ operation: "list" })` first; if a matching script exists, try running it immediately via `browser_script_run({ scriptId, inputs, openNewTab: true })` before falling back to manual step-by-step exploration.
2. **Explore, Record & Compile**:
   - Bridge passively buffers recent RPC calls (with durable fallback CSS/`role+text`/XPath `locators` captured automatically by `content.js`), OR call `browser_script_record({ operation: "start", tabId })` before exploring to isolate a clean session.
   - Call `browser_script_save({ fromTrace: true, id: "my-flow", name: "My Workflow", parameterize: { "demo-query": "keyword" } })` — automatically strips transient `ref`s, deduplicates consecutive edits, redacts password inputs into `{{password}}`, attaches durable fallback `locators`, and derives `allowedOrigins`.
   - Add explicit `assert` steps at key milestones or the end of the workflow (`textContains`, `textNotContains`, `selectorVisible`, `selectorHidden`, `urlContains`, `consoleContains`, or `outputPath` + `notEmpty`/`contains`/`minLength`/`equals`) so unexpected business outcomes fail explicitly instead of silently passing.
3. **Autonomous Self-Healing Loop (Try → Diagnose → Update In-Place → Re-Verify)**:
   - After compiling a new script OR running an existing one, verify both `ok === true` and expected `outputs`.
   - If a step fails (`status: "failed"`, including `NOT_FOUND` or `ASSERTION_FAILED`) OR `outputs` do not match expectations:
     1. Inspect `failedStepIndex`, `error`, `outputs`, and the automatic `breakpointContext` (current URL, overlays, compact snapshot); run targeted `browser_query` / `browser_snapshot` / `browser_console` on the live `tabId` if extra detail is needed.
     2. Fetch the script via `browser_script_manage({ operation: "get", scriptId })`, fix the broken `steps` / `locators` / waits / `assert` conditions, and update it in place using `browser_script_save` with the **same `id`** (auto-increments `version` and automatically archives the previous version under `.history/`).
     3. Validate the fix (either resuming with `tabId` + `startStepIndex: failedStepIndex`, then doing a clean full re-run with `openNewTab: true` to confirm end-to-end stability).
   - Cap autonomous self-healing at **2–3 repair rounds** per task to avoid infinite retry loops; if still failing, report the exact failing step and diagnosis to the user.
4. **Version History, Rollback & Standalone Export (`browser_script_manage`)**:
   - Every overwrite automatically keeps up to 10 prior snapshots in `.history/<scriptId>/`.
   - Inspect prior versions with `browser_script_manage({ operation: "history", scriptId })`, or revert a regressed edit with `browser_script_manage({ operation: "rollback", scriptId, version })`.
   - Export standalone zero-dependency Node/Python scripts via `browser_script_manage({ operation: "export", scriptId, format: "mjs" | "py", savePath })`.

## 7. Safety & Human-in-the-Loop Discipline

1. **Confirm before destructive or external write actions**: before submitting official forms, deleting records, sending messages/outreach, or changing production settings, summarize the intended changes and get explicit user approval unless already authorized.
2. **Verify real side effects**: after any write/click action, confirm the updated DOM (`browser_get_page_data` / `browser_query`), API response (`browser_network`), or visual result (`browser_screenshot`).
