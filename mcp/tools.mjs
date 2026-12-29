import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const DEFAULT_RPC_TIMEOUT_MS = 30000;
const MAX_RPC_TIMEOUT_MS = 300000;

const rpcTimeoutField = z.number().int().min(1000).max(MAX_RPC_TIMEOUT_MS).optional()
  .describe('Optional RPC timeout in ms (default 30000, max 300000; increase on slow/laggy pages)');

function callWithRpcTimeout(bridge, action, args = {}, fallbackMs = DEFAULT_RPC_TIMEOUT_MS, minFloorMs = 0) {
  const { timeoutMs, ...params } = args || {};
  const resolved = Math.max(minFloorMs, typeof timeoutMs === 'number' ? timeoutMs : fallbackMs);
  return bridge.call(action, params, { timeoutMs: resolved });
}

const targetFields = {
  tabId: z.number().int().optional().describe('Target Chrome tab ID (omit to use currently active tab)'),
  frameId: z.number().int().optional().describe('Target frame ID (auto-inferred when using ref like f0:e5)'),
  ref: z.string().optional().describe('Element ref from browser_snapshot or browser_query, e.g. "f0:e12"'),
  selector: z.string().optional().describe('CSS selector (supports open Shadow DOM piercing and >>> combinator)'),
  xpath: z.string().optional().describe('XPath expression'),
  text: z.string().optional().describe('Visible text or accessible label to locate element dynamically'),
  exact: z.boolean().optional().describe('Exact text match when locating by text'),
  role: z.string().optional().describe('ARIA/HTML role filter when locating by text (e.g. button, link, textbox, option)'),
  tag: z.string().optional().describe('Tag name filter when locating by text'),
  index: z.number().int().min(0).optional().describe('0-based index when multiple elements match'),
  pierceShadow: z.boolean().optional().describe('Traverse open Shadow DOM (default true)'),
  allFrames: z.boolean().optional().describe('Auto-probe child iframes if not found in main frame (default true)')
};

const modifiersSchema = z.object({
  ctrl: z.boolean().optional(),
  shift: z.boolean().optional(),
  alt: z.boolean().optional(),
  meta: z.boolean().optional()
}).optional();

function inferMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.zip': 'application/zip'
  };
  return map[ext] || 'application/octet-stream';
}

function okText(data) {
  return {
    content: [{
      type: 'text',
      text: typeof data === 'string' ? data : JSON.stringify(data, null, 2)
    }]
  };
}

function errText(err) {
  const msg = err && err.message ? err.message : String(err);
  return {
    isError: true,
    content: [{
      type: 'text',
      text: `Error: ${msg}`
    }]
  };
}

async function runTool(fn) {
  try {
    return await fn();
  } catch (err) {
    return errText(err);
  }
}

export function registerBrowserTools(server, bridge) {
  server.tool(
    'browser_status',
    'Check ex-dev local bridge and Chrome extension connection status, plus active tab info.',
    {},
    async () => runTool(async () => {
      const bridgeStatus = await bridge.getStatus();
      let extStatus = null;
      if (bridgeStatus.extensionConnected) {
        try {
          extStatus = await bridge.call('status', {}, { timeoutMs: 5000, waitForExtensionMs: 0 });
        } catch {
          extStatus = null;
        }
      }
      return okText({ bridge: bridgeStatus, extension: extStatus });
    })
  );

  server.tool(
    'browser_list_tabs',
    'List all open Chrome tabs across windows with tabId, title, URL, active state, and status.',
    {
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'list_tabs', args)))
  );

  server.tool(
    'browser_open_tab',
    'Open a new Chrome tab. For silent background automation without stealing desktop focus or switching your main tab, pass active=false or backgroundWindow=true (creates/reuses a dedicated unfocused worker window and disables Memory Saver auto-discard).',
    {
      url: z.string().optional().describe('URL to open (default about:blank)'),
      active: z.boolean().optional().describe('Activate the new tab within its window (default true in main window, false when adding to an existing backgroundWindow)'),
      backgroundWindow: z.boolean().optional().describe('Open in a dedicated unfocused Chrome background worker window so your main browser window and desktop focus are never disturbed (default false)'),
      windowId: z.number().int().optional().describe('Optional explicit Chrome windowId to open the tab in'),
      keepAwake: z.boolean().optional().describe('Set autoDiscardable=false so Chrome Memory Saver does not hibernate this background tab (default true)'),
      waitUntil: z.enum(['complete', 'none']).optional().describe('Wait until tab finishes loading (default complete)'),
      timeoutMs: z.number().int().min(1000).max(MAX_RPC_TIMEOUT_MS).optional().describe('Navigation wait timeout in ms (default 15000, max 300000)')
    },
    async (args) => runTool(async () => okText(await bridge.call('open_tab', args, {
      timeoutMs: (args.timeoutMs || 15000) + 5000
    })))
  );

  server.tool(
    'browser_activate_tab',
    'Switch to and focus a specific Chrome tab by tabId.',
    {
      tabId: z.number().int().describe('Chrome tab ID to activate'),
      focusWindow: z.boolean().optional().describe('Also bring its browser window to foreground (default true)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'activate_tab', args)))
  );

  server.tool(
    'browser_close_tab',
    'Close a Chrome tab by tabId (or the active tab if omitted).',
    {
      tabId: z.number().int().optional().describe('Chrome tab ID to close'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'close_tab', args)))
  );

  server.tool(
    'browser_navigate',
    'Navigate a tab to a URL, reload it, or go back/forward in history.',
    {
      tabId: z.number().int().optional().describe('Target Chrome tab ID (default active tab)'),
      type: z.enum(['url', 'reload', 'back', 'forward']).optional().describe('Navigation action (defaults to url if url is given, else reload)'),
      url: z.string().optional().describe('Target URL when type is url'),
      ignoreCache: z.boolean().optional().describe('Bypass cache when reloading'),
      waitUntil: z.enum(['complete', 'none']).optional().describe('Wait for page load completion (default complete)'),
      timeoutMs: z.number().int().min(1000).max(MAX_RPC_TIMEOUT_MS).optional().describe('Load wait timeout in ms (default 15000, max 300000)')
    },
    async (args) => runTool(async () => okText(await bridge.call('navigate', args, {
      timeoutMs: (args.timeoutMs || 15000) + 5000
    })))
  );

  server.tool(
    'browser_snapshot',
    'Capture a dynamic interactive snapshot of the current page across main frame, iframes, and open Shadow DOM. Returns element refs (e.g. f0:e12), active overlays/modals/dropdowns, DOM iframe summaries, and failedFrames diagnostics (e.g. chrome-error:// frames blocked by CSP frame-ancestors, X-Frame-Options, or net::ERR_* errors).',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Restrict snapshot to a specific frameId'),
      allFrames: z.boolean().optional().describe('Include all accessible iframes (default true)'),
      rootSelector: z.string().optional().describe('Optional CSS selector to scope snapshot to a specific container/modal/table'),
      maxElements: z.number().int().min(10).max(2000).optional().describe('Max interactive elements per frame (default 250)'),
      visibleOnly: z.boolean().optional().describe('Only include visible elements (default true)'),
      pierceShadow: z.boolean().optional().describe('Traverse open Shadow DOM (default true)'),
      includeTextOutline: z.boolean().optional().describe('Also include a compact visible text outline'),
      maxTextChars: z.number().int().optional().describe('Max chars for textOutline (default 4000)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'snapshot', args)))
  );

  server.tool(
    'browser_get_page_data',
    'Extract complete structured data from the page (and iframes/Shadow DOM): paginated full visible text, markdown outline, all forms/controls/options, all tables/grids, links, images, open overlays/popups, and optional paginated raw HTML.',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Restrict extraction to a specific frameId'),
      allFrames: z.boolean().optional().describe('Include accessible iframes (default true)'),
      selector: z.string().optional().describe('Optional CSS selector to scope extraction to a region'),
      sections: z.array(z.enum(['meta', 'text', 'markdown', 'forms', 'tables', 'links', 'images', 'overlays', 'iframes', 'html']))
        .optional()
        .describe('Data sections to include (default: meta, text, forms, tables, links, overlays; iframes auto-included when present)'),
      offset: z.number().int().min(0).optional().describe('Character offset for paginating long text/markdown (default 0)'),
      maxChars: z.number().int().min(500).max(200000).optional().describe('Max chars returned for text/markdown per call (default 20000)'),
      includeHtml: z.boolean().optional().describe('Include raw outerHTML (paginated by htmlOffset/maxHtmlChars)'),
      htmlOffset: z.number().int().min(0).optional().describe('Character offset for raw HTML pagination'),
      maxHtmlChars: z.number().int().min(500).max(300000).optional().describe('Max chars returned for raw HTML (default 30000)'),
      maxTableRows: z.number().int().min(1).max(5000).optional().describe('Max rows per table (default 200)'),
      maxLinks: z.number().int().min(1).max(1000).optional().describe('Max links to return (default 200)'),
      maxImages: z.number().int().min(1).max(500).optional().describe('Max images to return (default 100)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'get_page_data', args)))
  );

  server.tool(
    'browser_query',
    'Dynamically query elements across main frame, iframes, and open Shadow DOM by CSS selector, XPath, text, or ARIA role. Returns fresh element refs, attributes, values, text, and geometry.',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Restrict query to a specific frameId'),
      allFrames: z.boolean().optional().describe('Query across all accessible frames (default true)'),
      selector: z.string().optional().describe('CSS selector (supports >>> shadow piercing)'),
      xpath: z.string().optional().describe('XPath expression'),
      text: z.string().optional().describe('Text or accessible label to search'),
      exact: z.boolean().optional().describe('Exact text match'),
      role: z.string().optional().describe('ARIA/HTML role filter'),
      tag: z.string().optional().describe('Tag name filter'),
      visibleOnly: z.boolean().optional().describe('Only return visible elements (default false)'),
      pierceShadow: z.boolean().optional().describe('Search inside open Shadow DOM (default true)'),
      includeHtml: z.boolean().optional().describe('Include truncated outerHTML for each match'),
      maxResults: z.number().int().min(1).max(500).optional().describe('Max matches per frame (default 50)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'query', args)))
  );

  server.tool(
    'browser_click',
    'Click, double-click, or right-click any element by ref, CSS selector, XPath, visible text, or viewport coordinates (x, y). Reports URL changes and newly opened popups/modals/dropdowns.',
    {
      ...targetFields,
      x: z.number().optional().describe('Viewport X coordinate (when clicking by coordinates)'),
      y: z.number().optional().describe('Viewport Y coordinate (when clicking by coordinates)'),
      button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default left)'),
      clickCount: z.union([z.literal(1), z.literal(2)]).optional().describe('1 for single click, 2 for double click'),
      modifiers: modifiersSchema,
      scrollIntoView: z.boolean().optional().describe('Scroll target into view before clicking (default true)'),
      waitAfterMs: z.number().int().min(0).max(15000).optional().describe('Wait ms after click to detect dynamic popups/navigation (default 120, max 15000)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(
      bridge,
      'click',
      args,
      DEFAULT_RPC_TIMEOUT_MS,
      (args.waitAfterMs || 0) + 5000
    )))
  );

  server.tool(
    'browser_fill',
    'Fill, type character-by-character, or append text into any <input>, <textarea>, or contenteditable element (compatible with React/Vue controlled inputs).',
    {
      ...targetFields,
      value: z.string().describe('Text value to enter'),
      mode: z.enum(['set', 'type', 'append']).optional().describe('set=fast native set (default), type=char-by-char key events for autocomplete, append=keep existing text'),
      clear: z.boolean().optional().describe('Clear existing text before entering value (default true for set/type)'),
      delayMs: z.number().int().min(0).max(200).optional().describe('Per-character delay in ms when mode=type'),
      pressEnter: z.boolean().optional().describe('Press Enter after entering value'),
      blur: z.boolean().optional().describe('Blur element after entering value'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'fill', args)))
  );

  server.tool(
    'browser_select',
    'Select option(s) on BOTH native <select> elements AND dynamic custom dropdowns, searchable comboboxes, cascaders, or popup-pickers (automatically clicks trigger, waits for mounted popup options, and clicks matching option path).',
    {
      ...targetFields,
      optionText: z.string().optional().describe('Option text to pick (works for both native <select> and dynamic custom dropdowns)'),
      optionPath: z.array(z.string()).optional().describe('Ordered multi-level option texts for cascaders or nested menus, e.g. ["广东省", "广州市", "天河区"]'),
      value: z.string().optional().describe('Option value attribute for native <select> (or fallback text)'),
      values: z.array(z.string()).optional().describe('Multiple values for <select multiple>'),
      label: z.string().optional().describe('Alias for optionText'),
      optionIndex: z.number().int().min(0).optional().describe('0-based option index for native <select>'),
      searchText: z.string().optional().describe('Optional filter text to type into searchable custom dropdowns after opening'),
      forceDynamic: z.boolean().optional().describe('Force click-and-pick dynamic popup flow even if a hidden <select> exists inside'),
      timeoutMs: z.number().int().min(500).max(120000).optional().describe('Wait timeout per popup level in ms (default 4000, max 120000)')
    },
    async (args) => runTool(async () => okText(await bridge.call('select', args, {
      timeoutMs: Math.min(360000, Math.max(DEFAULT_RPC_TIMEOUT_MS, ((args.timeoutMs || 4000) * Math.max(1, args.optionPath?.length || 1)) + 5000))
    })))
  );

  server.tool(
    'browser_check',
    'Idempotently check or uncheck a checkbox, radio button, or ARIA switch.',
    {
      ...targetFields,
      checked: z.boolean().optional().describe('Desired checked state (default true)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'check', args)))
  );

  server.tool(
    'browser_hover',
    'Hover mouse pointer over an element or coordinates to reveal tooltips, hover menus, or cascading submenus.',
    {
      ...targetFields,
      x: z.number().optional().describe('Viewport X coordinate'),
      y: z.number().optional().describe('Viewport Y coordinate'),
      scrollIntoView: z.boolean().optional().describe('Scroll into view before hovering (default true)'),
      waitAfterMs: z.number().int().min(0).max(15000).optional().describe('Wait ms after hover to capture revealed overlays (default 150, max 15000)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(
      bridge,
      'hover',
      args,
      DEFAULT_RPC_TIMEOUT_MS,
      (args.waitAfterMs || 0) + 5000
    )))
  );

  server.tool(
    'browser_press_key',
    'Send a keyboard key press (Enter, Escape, Tab, ArrowDown, Backspace, Space, letters, shortcuts) to a target element or the currently focused element.',
    {
      ...targetFields,
      key: z.string().describe('Key name, e.g. "Enter", "Escape", "Tab", "ArrowDown", "Backspace", "a"'),
      modifiers: modifiersSchema,
      waitAfterMs: z.number().int().min(0).max(15000).optional().describe('Wait ms after key press (default 80, max 15000)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(
      bridge,
      'press_key',
      args,
      DEFAULT_RPC_TIMEOUT_MS,
      (args.waitAfterMs || 0) + 5000
    )))
  );

  server.tool(
    'browser_scroll',
    'Scroll the page or a specific scrollable container by direction, pixel delta, top/bottom, or scroll a target element into view.',
    {
      ...targetFields,
      intoView: z.boolean().optional().describe('When true and a target is specified, scroll that target element into view instead of scrolling inside it'),
      direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('Scroll direction (default down)'),
      amount: z.number().min(0.05).max(10).optional().describe('Fraction of viewport/container size to scroll (default 0.75)'),
      deltaX: z.number().optional().describe('Explicit horizontal pixel delta'),
      deltaY: z.number().optional().describe('Explicit vertical pixel delta'),
      position: z.enum(['top', 'bottom']).optional().describe('Jump directly to top or bottom'),
      smooth: z.boolean().optional().describe('Use smooth scrolling (default false)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'scroll', args)))
  );

  server.tool(
    'browser_drag',
    'Drag and drop from a source element/point to a target element/point (dispatches both pointer/mouse and HTML5 DragEvent sequences).',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Target frame ID'),
      sourceRef: z.string().optional().describe('Source element ref'),
      sourceSelector: z.string().optional().describe('Source CSS selector'),
      sourceXpath: z.string().optional().describe('Source XPath'),
      sourceText: z.string().optional().describe('Source element text'),
      fromX: z.number().optional().describe('Source viewport X coordinate'),
      fromY: z.number().optional().describe('Source viewport Y coordinate'),
      targetRef: z.string().optional().describe('Drop target element ref'),
      targetSelector: z.string().optional().describe('Drop target CSS selector'),
      targetXpath: z.string().optional().describe('Drop target XPath'),
      targetText: z.string().optional().describe('Drop target element text'),
      toX: z.number().optional().describe('Drop target viewport X coordinate'),
      toY: z.number().optional().describe('Drop target viewport Y coordinate'),
      steps: z.number().int().min(2).max(20).optional().describe('Intermediate pointer move steps (default 6)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'drag', args)))
  );

  server.tool(
    'browser_upload_file',
    'Attach one or more local files to an <input type="file"> element via DataTransfer without OS file dialog interaction.',
    {
      ...targetFields,
      filePaths: z.array(z.string().min(1)).min(1).describe('Absolute local file paths to attach to the file input'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => {
      const files = [];
      for (const fp of args.filePaths) {
        const buf = await fs.readFile(fp);
        files.push({
          name: path.basename(fp),
          mimeType: inferMimeType(fp),
          base64: buf.toString('base64')
        });
      }
      const { filePaths, timeoutMs, ...rest } = args;
      return okText(await bridge.call('upload_file', { ...rest, files }, {
        timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : DEFAULT_RPC_TIMEOUT_MS,
        traceParams: { ...rest, filePaths }
      }));
    })
  );

  server.tool(
    'browser_wait',
    'Wait dynamically for a CSS selector state, visible/hidden text, URL match, DOM mutation stability, or a fixed delay.',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Target frame ID (default 0)'),
      selector: z.string().optional().describe('CSS selector to wait for'),
      state: z.enum(['visible', 'attached', 'hidden', 'detached']).optional().describe('Target selector/text state (default visible)'),
      text: z.string().optional().describe('Text to wait to appear or disappear'),
      exact: z.boolean().optional().describe('Exact text match'),
      urlContains: z.string().optional().describe('Wait until current URL contains this substring'),
      urlRegex: z.string().optional().describe('Wait until current URL matches this RegExp'),
      domStableMs: z.number().int().min(100).max(30000).optional().describe('Wait until DOM mutations stay quiet for N ms (ideal for SPA loading)'),
      ms: z.number().int().min(0).max(120000).optional().describe('Simple fixed delay in ms (max 120000)'),
      timeoutMs: z.number().int().min(100).max(MAX_RPC_TIMEOUT_MS).optional().describe('Max wait timeout in ms (default 10000, max 300000)')
    },
    async (args) => runTool(async () => okText(await bridge.call('wait', args, {
      timeoutMs: Math.max(args.timeoutMs || 10000, args.ms || 0) + 5000
    })))
  );

  server.tool(
    'browser_screenshot',
    'Capture a screenshot of the visible viewport of the target Chrome tab. Returns an image content block and optionally saves to disk.',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      format: z.enum(['png', 'jpeg']).optional().describe('Image format (default png)'),
      quality: z.number().int().min(1).max(100).optional().describe('JPEG quality 1-100 (only for jpeg)'),
      activateIfNeeded: z.boolean().optional().describe('Activate target tab if it is not currently visible (default true)'),
      savePath: z.string().optional().describe('Optional absolute path to save the screenshot file'),
      timeoutMs: z.number().int().min(1000).max(MAX_RPC_TIMEOUT_MS).optional().describe('Optional RPC timeout in ms (default 15000, max 300000)')
    },
    async (args) => runTool(async () => {
      const { timeoutMs, ...rpcArgs } = args;
      const result = await bridge.call('screenshot', rpcArgs, {
        timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : 15000
      });
      let savedTo = null;
      if (args.savePath) {
        await fs.mkdir(path.dirname(args.savePath), { recursive: true });
        await fs.writeFile(args.savePath, Buffer.from(result.base64, 'base64'));
        savedTo = args.savePath;
      }
      return {
        content: [
          {
            type: 'image',
            data: result.base64,
            mimeType: result.mimeType
          },
          {
            type: 'text',
            text: JSON.stringify({
              tabId: result.tabId,
              title: result.title,
              url: result.url,
              mimeType: result.mimeType,
              savedTo
            }, null, 2)
          }
        ]
      };
    })
  );

  server.tool(
    'browser_storage',
    'Inspect page runtime state (viewport, scroll, active element) or read/write localStorage, sessionStorage, and non-HttpOnly cookies.',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Target frame ID (default 0)'),
      area: z.enum(['state', 'local', 'session', 'cookies']).optional().describe('Target area (default state)'),
      operation: z.enum(['get', 'set', 'remove', 'clear']).optional().describe('Operation for local/session/cookies (default get)'),
      key: z.string().optional().describe('Storage or cookie key'),
      value: z.string().optional().describe('Value when operation=set'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'storage', args)))
  );

  server.tool(
    'browser_console',
    'Read passively buffered console logs (log/info/warn/error/debug), uncaught JS errors / unhandled promise rejections, in-document CSP securitypolicyviolation events, and browser-level webNavigation frame failure diagnostics (CSP frame-ancestors / X-Frame-Options / net::ERR_*) across frames, without attaching chrome.debugger.',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Restrict to a specific frameId'),
      allFrames: z.boolean().optional().describe('Include accessible iframes (default true)'),
      levels: z.array(z.enum(['log', 'info', 'warn', 'error', 'debug', 'pageerror', 'csp', 'browser-error']))
        .optional()
        .describe('Filter by console levels (omit for all; "error" also includes CSP and frame navigation errors, or filter specifically with "csp" / "browser-error")'),
      search: z.string().optional().describe('Case-insensitive substring filter on message text'),
      limit: z.number().int().min(1).max(300).optional().describe('Max most-recent entries to return (default 100)'),
      clear: z.boolean().optional().describe('Clear buffered console logs after reading (default false)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'console', args)))
  );

  server.tool(
    'browser_network',
    'Inspect passively captured network requests without chrome.debugger: apiRequests (fetch/XHR with request & JSON/text response bodies) and browserRequests (all resource types via chrome.webRequest including onHeadersReceived HTTP status/CSP/X-Frame-Options headers even when subsequently aborted by net::ERR_*, plus failedFrames diagnostics).',
    {
      tabId: z.number().int().optional().describe('Target tab ID (default active tab)'),
      frameId: z.number().int().optional().describe('Restrict apiRequests to a specific frameId'),
      allFrames: z.boolean().optional().describe('Include accessible iframes for apiRequests (default true)'),
      source: z.enum(['all', 'api', 'webRequest']).optional().describe('all=both fetch/XHR bodies + webRequest metadata (default), api=fetch/XHR only, webRequest=browser-level requests only'),
      urlContains: z.string().optional().describe('Case-insensitive substring filter on request URL'),
      method: z.string().optional().describe('HTTP method filter, e.g. GET, POST, PUT'),
      statusMin: z.number().int().optional().describe('Minimum HTTP status code filter'),
      statusMax: z.number().int().optional().describe('Maximum HTTP status code filter'),
      failedOnly: z.boolean().optional().describe('Only return failed requests (HTTP >= 400 or network error)'),
      resourceTypes: z.array(z.string()).optional().describe('Filter browserRequests by chrome.webRequest resource type (e.g. xmlhttprequest, script, main_frame, image)'),
      includeBodies: z.boolean().optional().describe('Include requestBody & responseBody for fetch/XHR entries (default true)'),
      maxBodyChars: z.number().int().min(200).max(32768).optional().describe('Max characters per request/response body (default 8000)'),
      limit: z.number().int().min(1).max(200).optional().describe('Max most-recent entries per source (default 50)'),
      clear: z.boolean().optional().describe('Clear buffered network entries after reading (default false)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'network', args)))
  );

  server.tool(
    'browser_dialog',
    'Proactively intercept native JS blocking dialogs (window.alert / window.confirm / window.prompt) via MAIN-world hook without chrome.debugger banners, and inspect captured dialog history (including dialogs from full POST re-renders or auto-closed popup tabs). Call operation="arm" BEFORE clicking a button that triggers alert/confirm/prompt; dialogs already open before arming cannot be dismissed retroactively.',
    {
      operation: z.enum(['arm', 'disarm', 'status', 'history', 'clear'])
        .describe('arm=enable interception policy before triggering dialogs, disarm=restore native browser dialogs, status=inspect active policy and recent count, history=read captured dialog messages/outcomes, clear=clear captured dialog history without disarming'),
      tabId: z.number().int().optional().describe('Target tab ID (default active tab; for history/clear, works even after a popup tab has already closed)'),
      frameId: z.number().int().optional().describe('Restrict to a specific frameId'),
      allFrames: z.boolean().optional().describe('Apply/query across all accessible iframes (default true)'),
      allTabs: z.boolean().optional().describe('For history/clear: read or clear buffered dialog events across all tabs (including recently closed popups)'),
      action: z.enum(['accept', 'dismiss', 'passthrough']).optional().describe('Shorthand alias for defaultAction when operation="arm" (accept=OK/true, dismiss=Cancel/false/null, passthrough=show native dialog)'),
      defaultAction: z.enum(['accept', 'dismiss', 'passthrough']).optional().describe('Fallback action when no rule matches during operation="arm" (default "dismiss")'),
      defaultPromptText: z.string().optional().describe('Default string returned for window.prompt() when accepted'),
      promptText: z.string().optional().describe('Shorthand alias for defaultPromptText'),
      rules: z.array(z.object({
        id: z.string().optional().describe('Optional rule identifier'),
        type: z.enum(['any', 'alert', 'confirm', 'prompt']).optional().describe('Dialog type to match (default "any")'),
        match: z.string().optional().describe('Case-insensitive substring match against dialog message'),
        regex: z.string().optional().describe('Case-insensitive RegExp pattern against dialog message'),
        action: z.enum(['accept', 'dismiss', 'passthrough']).describe('Action to take when matched'),
        promptText: z.string().optional().describe('Prompt return text when action="accept" on window.prompt()'),
        once: z.boolean().optional().describe('Remove this rule automatically after its first match (default false)')
      })).optional().describe('Ordered conditional rules evaluated top-to-bottom before defaultAction'),
      ttlMs: z.number().int().min(1000).max(3600000).optional().describe('Optional auto-disarm TTL in ms for operation="arm"'),
      type: z.enum(['any', 'alert', 'confirm', 'prompt']).optional().describe('Filter history by dialog type'),
      search: z.string().optional().describe('Case-insensitive substring filter on dialog message for operation="history"'),
      limit: z.number().int().min(1).max(100).optional().describe('Max most-recent dialog entries to return (default 50)'),
      clear: z.boolean().optional().describe('For operation="history": clear buffered entries after reading (default false)'),
      timeoutMs: rpcTimeoutField
    },
    async (args) => runTool(async () => okText(await callWithRpcTimeout(bridge, 'dialog', args)))
  );

  // --- Reusable Action Scripts (Playbooks) & Trace Recording ---

  server.tool(
    'browser_script_record',
    'Control or inspect the Bridge action trace recorder. Note: Bridge also passively buffers recent browser actions even before calling start, so you can inspect or compile recent actions at any time.',
    {
      operation: z.enum(['start', 'stop', 'status', 'get_trace', 'clear']).describe('Recording operation'),
      tabId: z.number().int().optional().describe('Optional tabId filter when starting recording or reading trace'),
      source: z.enum(['session', 'rolling']).optional().describe('Trace source for get_trace (default: session if non-empty, else rolling)'),
      onlyOk: z.boolean().optional().describe('Only include successful actions in get_trace'),
      limit: z.number().int().min(1).max(250).optional().describe('Max most-recent trace entries to return'),
      all: z.boolean().optional().describe('For clear: clear both rolling buffer and active session (default true)')
    },
    async (args) => runTool(async () => {
      switch (args.operation) {
        case 'start':
          return okText(await bridge.startTrace({ tabId: args.tabId }));
        case 'stop':
          return okText(await bridge.stopTrace());
        case 'clear':
          return okText(await bridge.clearTrace({ all: args.all }));
        case 'get_trace':
          return okText(await bridge.getTrace({
            source: args.source,
            tabId: args.tabId,
            onlyOk: args.onlyOk,
            limit: args.limit
          }));
        case 'status':
        default: {
          const trace = await bridge.getTrace({ limit: 1 });
          return okText(trace.status);
        }
      }
    })
  );

  const locatorSchema = z.object({
    selector: z.string().optional(),
    xpath: z.string().optional(),
    text: z.string().optional(),
    exact: z.boolean().optional(),
    role: z.string().optional(),
    tag: z.string().optional(),
    index: z.number().int().min(0).optional(),
    pierceShadow: z.boolean().optional(),
    visibleOnly: z.boolean().optional(),
    frameUrlContains: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional()
  });

  const scriptStepSchema = z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    action: z.string().describe('Action name (navigate, open_tab, click, fill, select, check, hover, press_key, scroll, drag, upload_file, wait, get_page_data, query, snapshot, screenshot, storage, console, network, dialog, assert)'),
    locators: z.array(locatorSchema).optional().describe('Ordered fallback locators (CSS / role+text / XPath) tried in priority order'),
    sourceLocators: z.array(locatorSchema).optional().describe('Ordered source locators for drag'),
    targetLocators: z.array(locatorSchema).optional().describe('Ordered target locators for drag'),
    frameUrlContains: z.string().optional().describe('Stable iframe URL substring for child-frame steps'),
    params: z.record(z.any()).optional().describe('Action parameters (supports {{var}} and {{outputs.key}} templates)'),
    autoWaitMs: z.number().int().min(0).max(120000).optional().describe('Auto-wait polling timeout for target element (default 5000ms)'),
    waitBefore: z.record(z.any()).optional().describe('Optional wait condition run before step'),
    waitAfter: z.record(z.any()).optional().describe('Optional wait condition run after step (e.g. { domStableMs: 500 })'),
    retries: z.number().int().min(0).max(5).optional(),
    retryDelayMs: z.number().int().min(0).max(30000).optional(),
    onError: z.enum(['stop', 'skip']).optional(),
    confirm: z.boolean().optional().describe('Pause for human confirmation before running this step unless confirmed=true'),
    saveAs: z.string().optional().describe('Save step output into outputs[saveAs]'),
    extractPath: z.string().optional().describe('Optional dot-path into step result when saveAs is set, e.g. "tables.0.rows" or "text.content"'),
    timeoutMs: z.number().int().min(1000).max(MAX_RPC_TIMEOUT_MS).optional()
  });

  server.tool(
    'browser_script_save',
    'Save or update a reusable browser action script (JSON Playbook) on disk. Either pass explicit steps OR set fromTrace=true to automatically compile the recorded exploration trace into a clean parameterized script (stripping volatile refs, deduplicating edits, redacting passwords, and attaching durable fallback locators).',
    {
      id: z.string().optional().describe('Unique script ID (letters/digits/._-, e.g. "customs-query")'),
      name: z.string().optional().describe('Human-readable script title'),
      description: z.string().optional().describe('What this script automates'),
      fromTrace: z.boolean().optional().describe('Compile directly from recorded/rolling action trace instead of providing steps manually'),
      source: z.enum(['session', 'rolling']).optional().describe('Trace source when fromTrace=true'),
      tabId: z.number().int().optional().describe('Filter trace entries by tabId when fromTrace=true'),
      lastN: z.number().int().min(1).max(250).optional().describe('Only compile last N trace entries when fromTrace=true'),
      includeActions: z.array(z.string()).optional().describe('Explicit action allowlist when compiling from trace'),
      includeObservations: z.boolean().optional().describe('Keep snapshot/query/console/network steps when compiling from trace (default false)'),
      includeDataExtraction: z.boolean().optional().describe('Keep final get_page_data extraction step when compiling from trace (default true)'),
      extractSaveAs: z.string().optional().describe('Output key name for auto-kept get_page_data step (default "pageData")'),
      parameterize: z.record(z.union([
        z.string(),
        z.object({
          name: z.string(),
          type: z.enum(['string', 'number', 'boolean', 'array', 'object']).optional(),
          required: z.boolean().optional(),
          default: z.any().optional(),
          description: z.string().optional(),
          sensitive: z.boolean().optional()
        })
      ])).optional().describe('Map of literal values observed during trace -> input variable name or schema, e.g. {"playwright": "keyword"}'),
      startUrl: z.string().optional().describe('Starting URL used when running with openNewTab=true'),
      allowedOrigins: z.array(z.string()).optional().describe('Origin allowlist (supports exact origin or https://*.example.com); auto-derived when fromTrace=true'),
      restrictOrigins: z.boolean().optional().describe('Set false to disable auto-derived allowedOrigins when fromTrace=true'),
      inputs: z.record(z.any()).optional().describe('Input parameter schema map'),
      defaults: z.object({
        autoWaitMs: z.number().int().min(0).max(120000).optional(),
        stepDelayMs: z.number().int().min(0).max(30000).optional(),
        retries: z.number().int().min(0).max(5).optional(),
        onError: z.enum(['stop', 'skip']).optional()
      }).optional(),
      tags: z.array(z.string()).optional(),
      steps: z.array(scriptStepSchema).optional().describe('Ordered list of durable playbook steps (required when fromTrace is not true)')
    },
    async (args) => runTool(async () => okText(await bridge.saveScript(args)))
  );

  server.tool(
    'browser_script_run',
    'Fast-replay a saved script by scriptId (or an inline script) with zero LLM round-trips per step. Supports {{var}} inputs, automatic target auto-wait + multi-locator fallback, data extraction into outputs, confirmation guardrails, and returns a rich breakpointContext snapshot on failure for hybrid Agent self-healing.',
    {
      scriptId: z.string().optional().describe('Saved script ID to execute'),
      script: z.object({
        id: z.string().optional(),
        name: z.string().optional(),
        startUrl: z.string().optional(),
        allowedOrigins: z.array(z.string()).optional(),
        inputs: z.record(z.any()).optional(),
        defaults: z.record(z.any()).optional(),
        steps: z.array(scriptStepSchema).min(1)
      }).optional().describe('Inline script definition (alternative to scriptId)'),
      inputs: z.record(z.any()).optional().describe('Input parameter values substituted into {{var}} templates'),
      tabId: z.number().int().optional().describe('Existing Chrome tabId to run on (omit to use active tab or openNewTab)'),
      openNewTab: z.boolean().optional().describe('Open a fresh tab at startUrl before running (default false)'),
      backgroundWindow: z.boolean().optional().describe('Run in unfocused background worker window when opening a tab (default false)'),
      confirmed: z.boolean().optional().describe('Set true to authorize steps marked confirm=true'),
      startStepIndex: z.number().int().min(0).optional().describe('Resume execution starting at this 0-based step index'),
      stopAtStepIndex: z.number().int().min(0).optional().describe('Optional inclusive 0-based step index to stop at'),
      dryRun: z.boolean().optional().describe('Validate inputs and preview rendered steps without executing browser actions'),
      defaultAutoWaitMs: z.number().int().min(0).max(120000).optional().describe('Override default auto-wait timeout per targeted step')
    },
    async (args) => runTool(async () => okText(await bridge.runScript(args)))
  );

  server.tool(
    'browser_script_manage',
    'List, inspect, delete, check version history, rollback to a previous version, or export saved browser scripts as standalone zero-dependency Node (.mjs) or Python (.py) scripts.',
    {
      operation: z.enum(['list', 'get', 'delete', 'export', 'history', 'rollback']).describe('Management operation'),
      scriptId: z.string().optional().describe('Target script ID (required for get, delete, export, history, rollback)'),
      version: z.number().int().min(1).optional().describe('Optional target version number for operation="rollback" (defaults to latest archived version)'),
      format: z.enum(['mjs', 'py', 'json']).optional().describe('Export format for operation="export" (default mjs)'),
      savePath: z.string().optional().describe('Optional local file path to write exported code to disk')
    },
    async (args) => runTool(async () => {
      switch (args.operation) {
        case 'list':
          return okText(await bridge.listScripts());
        case 'get':
          if (!args.scriptId) throw new Error('scriptId is required for operation="get"');
          return okText(await bridge.getScript(args.scriptId));
        case 'delete':
          if (!args.scriptId) throw new Error('scriptId is required for operation="delete"');
          return okText(await bridge.deleteScript(args.scriptId));
        case 'history':
          if (!args.scriptId) throw new Error('scriptId is required for operation="history"');
          return okText(await bridge.getScriptHistory(args.scriptId));
        case 'rollback':
          if (!args.scriptId) throw new Error('scriptId is required for operation="rollback"');
          return okText(await bridge.rollbackScript(args.scriptId, args.version));
        case 'export': {
          if (!args.scriptId) throw new Error('scriptId is required for operation="export"');
          const exported = await bridge.exportScript(args.scriptId, args.format || 'mjs');
          let savedTo = null;
          if (args.savePath) {
            await fs.mkdir(path.dirname(args.savePath), { recursive: true });
            await fs.writeFile(args.savePath, exported.code, 'utf8');
            savedTo = args.savePath;
          }
          return okText({ ...exported, savedTo });
        }
        default:
          throw new Error(`Unsupported operation: ${args.operation}`);
      }
    })
  );
}
