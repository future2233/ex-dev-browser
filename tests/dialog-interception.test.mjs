import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { JSDOM } from 'jsdom';
import { createBridgeServer, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_ID = loadDefaultPinnedExtensionId();
const pageHookSource = fs.readFileSync(path.resolve(__dirname, '../extension/page-hook.js'), 'utf8');
const dialogRelaySource = fs.readFileSync(path.resolve(__dirname, '../extension/dialog-relay.js'), 'utf8');
const contentSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');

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

test('End-to-end zero-CDP dialog interception: arm -> click triggers confirm + window.close() -> click returns interceptedDialogs & history works on closed tab', async () => {
  const port = await pickFreePort();
  const bridge = createBridgeServer({ host: '127.0.0.1', port });
  await bridge.start();

  const dom = new JSDOM(`
    <html>
      <head><title>组织机构人员选择</title></head>
      <body>
        <button id="save-btn">保存授权</button>
        <div id="status">ready</div>
      </body>
    </html>
  `, { url: 'http://h4a.intranet.test/AddAccredit.aspx', pretendToBeVisual: true, runScripts: 'outside-only' });

  const nativeBlocked = [];
  dom.window.alert = (m) => nativeBlocked.push(['alert', m]);
  dom.window.confirm = (m) => { nativeBlocked.push(['confirm', m]); return true; };
  dom.window.prompt = (m) => { nativeBlocked.push(['prompt', m]); return 'native'; };

  // Install real page-hook.js + content.js
  new dom.window.Function('globalThis', pageHookSource)(dom.window);
  new dom.window.Function('globalThis', contentSource)(dom.window);
  const contentEngine = dom.window.__EX_DEV_CREATE_ENGINE__(dom.window, dom.window.document);

  const tabId = 53;
  const tabRemovedListeners = [];
  const runtimeMessageListeners = [];
  const webNavCommittedListeners = [];
  const tabs = new Map([
    [tabId, { id: tabId, windowId: 54, index: 0, active: true, title: '组织机构人员选择', url: 'http://h4a.intranet.test/AddAccredit.aspx', status: 'complete', autoDiscardable: true }]
  ]);
  const windows = new Map([[54, { id: 54, focused: true, state: 'normal', type: 'normal' }]]);

  // Attach real dialog-relay.js wired to background.js chrome.runtime.onMessage
  new dom.window.Function('globalThis', dialogRelaySource)(dom.window);
  dom.window.__EX_DEV_ATTACH_DIALOG_RELAY__(dom.window, dom.window.document, {
    sendMessage: (msg) => {
      for (const listener of runtimeMessageListeners) {
        listener(msg, { tab: { id: tabId }, frameId: 0 }, () => {});
      }
    }
  });

  // Wire Save button to simulate H4A AddAccredit.aspx: confirm("是否启用服务范围设置？") -> returns false -> window.close()!
  dom.window.document.getElementById('save-btn').addEventListener('click', () => {
    const enableScope = dom.window.confirm('是否启用服务范围设置？');
    dom.window.document.getElementById('status').textContent = enableScope ? 'scope-enabled' : 'saved-and-closing';
    if (!enableScope) {
      tabs.delete(tabId);
      for (const fn of tabRemovedListeners) fn(tabId);
    }
  });

  // Also test cross-origin tab re-sync via webNavigation.onCommitted
  const crossOriginTabId = 55;
  const domCross = new JSDOM('<html><body><button id="go">Go</button></body></html>', {
    url: 'http://other.intranet.test/next',
    pretendToBeVisual: true,
    runScripts: 'outside-only'
  });
  domCross.window.confirm = () => true;
  new domCross.window.Function('globalThis', pageHookSource)(domCross.window);
  new domCross.window.Function('globalThis', contentSource)(domCross.window);
  const crossEngine = domCross.window.__EX_DEV_CREATE_ENGINE__(domCross.window, domCross.window.document);
  tabs.set(crossOriginTabId, {
    id: crossOriginTabId,
    windowId: 54,
    index: 1,
    active: false,
    title: 'Cross Origin',
    url: 'http://other.intranet.test/next',
    status: 'complete',
    autoDiscardable: true
  });

  const prevChrome = globalThis.chrome;
  const prevWS = globalThis.WebSocket;

  class MockExtWebSocket extends WebSocket {
    constructor(url) {
      super(url, { headers: { Origin: `chrome-extension://${PINNED_ID}` } });
      this.on('error', () => {});
    }
  }

  globalThis.WebSocket = MockExtWebSocket;
  globalThis.chrome = {
    runtime: {
      id: PINNED_ID,
      getManifest: () => ({ version: '1.1.0', manifest_version: 3 }),
      onMessage: { addListener: (fn) => runtimeMessageListeners.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} }
    },
    storage: {
      local: {
        get: async () => ({ exDevConfig: { host: '127.0.0.1', port, token: '', enabled: true } }),
        set: async () => {}
      }
    },
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {}
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: () => {} }
    },
    webRequest: {
      onBeforeRequest: { addListener: () => {} },
      onHeadersReceived: { addListener: () => {} },
      onCompleted: { addListener: () => {} },
      onErrorOccurred: { addListener: () => {} }
    },
    webNavigation: {
      onBeforeNavigate: { addListener: () => {} },
      onCommitted: { addListener: (fn) => webNavCommittedListeners.push(fn) },
      onErrorOccurred: { addListener: () => {} },
      getAllFrames: async ({ tabId: tid }) => {
        const t = tabs.get(tid);
        if (!t) return [];
        return [{ frameId: 0, parentFrameId: -1, url: t.url }];
      }
    },
    windows: {
      getLastFocused: async () => windows.get(54),
      get: async (id) => windows.get(id),
      onRemoved: { addListener: () => {} }
    },
    tabs: {
      query: async () => Array.from(tabs.values()),
      get: async (id) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} not found`);
        return t;
      },
      update: async (id, patch) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} not found`);
        Object.assign(t, patch);
        return t;
      },
      sendMessage: async (tid, msg) => {
        if (!tabs.has(tid)) throw new Error(`No tab with id: ${tid}`);
        if (tid === tabId) return await contentEngine.handleAction(msg.action, msg.params || {});
        if (tid === crossOriginTabId) return await crossEngine.handleAction(msg.action, msg.params || {});
        throw new Error(`Unexpected tab ${tid}`);
      },
      onRemoved: { addListener: (fn) => tabRemovedListeners.push(fn) },
      onUpdated: { addListener: () => {} }
    },
    scripting: {
      executeScript: async () => {}
    }
  };

  try {
    const bgUrl = `${pathToFileURL(path.resolve(__dirname, '../extension/background.js')).href}?dialog_e2e=${Date.now()}`;
    await import(bgUrl);

    const deadline = Date.now() + 4000;
    while (!bridge.getStatus().extensionConnected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(bridge.getStatus().extensionConnected, true);

    // 1. Arm dialog policy on H4A popup tab 53 BEFORE clicking Save
    const armRes = await bridge.call('dialog', {
      tabId,
      operation: 'arm',
      defaultAction: 'accept',
      rules: [
        { id: 'h4a-scope', type: 'confirm', match: '是否启用服务范围设置', action: 'dismiss' }
      ]
    });
    assert.equal(armRes.operation, 'arm');
    assert.equal(armRes.policy.enabled, true);
    assert.equal(armRes.policy.rules[0].id, 'h4a-scope');

    // 2. Click Save -> triggers confirm() -> returns false -> tab 53 closes automatically!
    const clickRes = await bridge.call('click', {
      tabId,
      selector: '#save-btn',
      waitAfterMs: 30
    });
    assert.equal(nativeBlocked.length, 0, 'Native confirm must never block');
    assert.equal(clickRes.tabClosed, true, 'Click should report tabClosed when confirm->window.close() fires');
    assert.ok(Array.isArray(clickRes.interceptedDialogs) && clickRes.interceptedDialogs.length === 1);
    assert.equal(clickRes.interceptedDialogs[0].type, 'confirm');
    assert.equal(clickRes.interceptedDialogs[0].message, '是否启用服务范围设置？');
    assert.equal(clickRes.interceptedDialogs[0].action, 'dismiss');
    assert.equal(clickRes.interceptedDialogs[0].returnValue, false);
    assert.equal(clickRes.interceptedDialogs[0].matchedRuleId, 'h4a-scope');

    // 3. Even though tab 53 is ALREADY CLOSED, dialog history by tabId AND allTabs still succeeds!
    const closedHistory = await bridge.call('dialog', { tabId, operation: 'history' });
    assert.equal(closedHistory.tabClosed, true);
    assert.equal(closedHistory.entries.length, 1);
    assert.equal(closedHistory.entries[0].message, '是否启用服务范围设置？');

    const allHistory = await bridge.call('dialog', { operation: 'history', allTabs: true });
    assert.equal(allHistory.allTabs, true);
    assert.equal(allHistory.entries.length, 1);

    // 4. Verify webNavigation.onCommitted re-syncs armed tab policy onto a new origin document
    await bridge.call('dialog', { tabId: crossOriginTabId, operation: 'arm', action: 'dismiss' });
    // Clear sessionStorage in crossEngine to simulate cross-origin navigation where sessionStorage is empty
    domCross.window.sessionStorage.clear();
    await crossEngine.handleAction('dialog', { operation: 'disarm' });
    assert.equal(domCross.window.confirm('before commit'), true);

    for (const fn of webNavCommittedListeners) {
      fn({ tabId: crossOriginTabId, frameId: 0, parentFrameId: -1, url: 'http://other.intranet.test/next' });
    }
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(domCross.window.confirm('after cross-origin commit'), false);

    // 5. Clear history keeps policy armed; disarm turns it off
    const cleared = await bridge.call('dialog', { tabId: crossOriginTabId, operation: 'clear' });
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.policy.enabled, true);

    const disarmed = await bridge.call('dialog', { tabId: crossOriginTabId, operation: 'disarm' });
    assert.equal(disarmed.policy.enabled, false);
    assert.equal(domCross.window.confirm('manual after disarm'), true);
  } finally {
    if (runtimeMessageListeners.length > 0) {
      await new Promise((resolve) => {
        runtimeMessageListeners[0](
          { __exDevPopup: true, cmd: 'update_config', config: { enabled: false } },
          {},
          () => resolve()
        );
      });
    }
    await bridge.close();
    globalThis.chrome = prevChrome;
    globalThis.WebSocket = prevWS;
  }
});
