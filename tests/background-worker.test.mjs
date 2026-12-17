import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createBridgeServer, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_ID = loadDefaultPinnedExtensionId();

function pickPort() {
  return 31000 + Math.floor(Math.random() * 14000);
}

test('background.js supports unfocused backgroundWindow, reuse/recreate on close, and autoDiscardable=false', async () => {
  const port = pickPort();
  const bridge = createBridgeServer({ host: '127.0.0.1', port });
  await bridge.start();

  // Mock Chrome extension APIs in-process
  let nextWinId = 100;
  let nextTabId = 1000;
  const windows = new Map([[1, { id: 1, focused: true, state: 'normal', type: 'normal' }]]);
  const tabs = new Map([[10, { id: 10, windowId: 1, index: 0, active: true, title: 'Main', url: 'https://main.test/', status: 'complete', autoDiscardable: true }]]);
  const windowRemovedListeners = [];
  const runtimeMessageListeners = [];
  const createWindowCalls = [];
  const createTabCalls = [];
  const updateTabCalls = [];

  const prevChrome = globalThis.chrome;
  const prevWS = globalThis.WebSocket;

  // Wrapper so ws client sends Chrome extension Origin matching pinned ID
  class MockExtWebSocket extends WebSocket {
    constructor(url) {
      super(url, { headers: { Origin: `chrome-extension://${PINNED_ID}` } });
    }
  }

  globalThis.WebSocket = MockExtWebSocket;
  globalThis.chrome = {
    runtime: {
      id: PINNED_ID,
      getManifest: () => ({ version: '1.0.0' }),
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
      onCompleted: { addListener: () => {} },
      onErrorOccurred: { addListener: () => {} }
    },
    webNavigation: {
      getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url: 'https://example.test/' }]
    },
    windows: {
      getLastFocused: async () => windows.get(1),
      get: async (id) => {
        const w = windows.get(id);
        if (!w) throw new Error(`Window ${id} not found`);
        return w;
      },
      create: async (opts) => {
        createWindowCalls.push(opts);
        const winId = nextWinId++;
        const tabId = nextTabId++;
        const tab = {
          id: tabId,
          windowId: winId,
          index: 0,
          active: true,
          title: '',
          url: opts.url || 'about:blank',
          status: 'complete',
          autoDiscardable: true
        };
        const win = { id: winId, focused: Boolean(opts.focused), state: opts.state || 'normal', type: opts.type || 'normal', tabs: [tab] };
        windows.set(winId, win);
        tabs.set(tabId, tab);
        return win;
      },
      update: async (id, opts) => {
        const w = windows.get(id);
        if (w && typeof opts.focused === 'boolean') w.focused = opts.focused;
        return w;
      },
      onRemoved: {
        addListener: (fn) => windowRemovedListeners.push(fn)
      }
    },
    tabs: {
      query: async (q = {}) => {
        return Array.from(tabs.values()).filter((t) => {
          if (typeof q.active === 'boolean' && t.active !== q.active) return false;
          if (q.lastFocusedWindow && t.windowId !== 1) return false;
          return true;
        });
      },
      get: async (id) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} not found`);
        return { ...t };
      },
      create: async (opts) => {
        createTabCalls.push(opts);
        const tabId = nextTabId++;
        const winId = typeof opts.windowId === 'number' ? opts.windowId : 1;
        const tab = {
          id: tabId,
          windowId: winId,
          index: tabs.size,
          active: opts.active !== false,
          title: '',
          url: opts.url || 'about:blank',
          status: 'complete',
          autoDiscardable: true
        };
        tabs.set(tabId, tab);
        return { ...tab };
      },
      update: async (id, opts) => {
        updateTabCalls.push({ id, opts });
        const t = tabs.get(id);
        if (!t) throw new Error(`Tab ${id} not found`);
        Object.assign(t, opts);
        return { ...t };
      },
      remove: async (id) => { tabs.delete(id); },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {} }
    }
  };

  try {
    // Load real extension/background.js
    const bgUrl = `${pathToFileURL(path.resolve(__dirname, '../extension/background.js')).href}?t=${Date.now()}`;
    await import(bgUrl);

    // 1. Open first tab in dedicated background worker window
    const t1 = await bridge.call('open_tab', {
      url: 'https://example.test/bg1',
      backgroundWindow: true,
      waitUntil: 'none'
    });
    assert.equal(t1.createdWorkerWindow, true);
    assert.equal(t1.inWorkerWindow, true);
    assert.equal(t1.autoDiscardable, false);
    assert.equal(createWindowCalls.length, 1);
    assert.equal(createWindowCalls[0].focused, false, 'Worker window MUST NOT steal OS focus');
    assert.equal(createWindowCalls[0].state, 'normal', 'Worker window should be normal, not minimized');
    assert.ok(updateTabCalls.some((c) => c.id === t1.tabId && c.opts.autoDiscardable === false));

    // 2. Open second tab in same background worker window -> reuses window & stays active=false
    const t2 = await bridge.call('open_tab', {
      url: 'https://example.test/bg2',
      backgroundWindow: true,
      waitUntil: 'none'
    });
    assert.equal(t2.createdWorkerWindow, false);
    assert.equal(t2.windowId, t1.windowId);
    assert.equal(t2.inWorkerWindow, true);
    assert.equal(t2.autoDiscardable, false);
    assert.equal(createWindowCalls.length, 1, 'Should reuse existing worker window');
    assert.equal(createTabCalls[0].active, false);

    // 3. list_tabs reports workerWindowId, inWorkerWindow, and autoDiscardable=false
    const list = await bridge.call('list_tabs', {});
    assert.equal(list.workerWindowId, t1.windowId);
    const listedT1 = list.tabs.find((x) => x.tabId === t1.tabId);
    assert.equal(listedT1.inWorkerWindow, true);
    assert.equal(listedT1.autoDiscardable, false);

    // 4. Simulate user closing worker window -> workerWindowId resets and next open recreates cleanly
    windows.delete(t1.windowId);
    for (const fn of windowRemovedListeners) fn(t1.windowId);

    const t3 = await bridge.call('open_tab', {
      url: 'https://example.test/bg3',
      backgroundWindow: true,
      waitUntil: 'none'
    });
    assert.equal(t3.createdWorkerWindow, true);
    assert.notEqual(t3.windowId, t1.windowId);
    assert.equal(createWindowCalls.length, 2);

    // 5. Regular silent background tab in main window (active=false) also sets autoDiscardable=false
    const t4 = await bridge.call('open_tab', {
      url: 'https://example.test/bg4',
      active: false,
      waitUntil: 'none'
    });
    assert.equal(t4.windowId, 1);
    assert.equal(t4.inWorkerWindow, false);
    assert.equal(t4.autoDiscardable, false);
  } finally {
    // Gracefully pause background.js so socket & reconnect timers stop cleanly before tearing down mocks
    await new Promise((resolve) => {
      if (runtimeMessageListeners.length === 0) return resolve();
      runtimeMessageListeners[0](
        { __exDevPopup: true, cmd: 'update_config', config: { enabled: false } },
        {},
        () => resolve()
      );
    });
    await bridge.close();
    await new Promise((r) => setTimeout(r, 30));
    globalThis.chrome = prevChrome;
    globalThis.WebSocket = prevWS;
  }
});
