import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { JSDOM } from 'jsdom';
import { createBridgeServer, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_ID = loadDefaultPinnedExtensionId();
const contentScriptSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');

function pickPort() {
  return 31000 + Math.floor(Math.random() * 14000);
}

test('background.js supports unfocused backgroundWindow, anti-discard, unthrottled SW waits, and occlusion diagnostics', async () => {
  const port = pickPort();
  const bridge = createBridgeServer({ host: '127.0.0.1', port });
  await bridge.start();

  // Real JSDOM + content.js engine to exercise full background.js <-> content.js round-trips
  const dom = new JSDOM(`
    <html>
      <head><title>Occluded Canvas App</title></head>
      <body>
        <div id="existing-dlg" role="dialog"><h3>已存在弹窗</h3></div>
        <button id="open-async">异步弹窗</button>
      </body>
    </html>
  `, { url: 'https://main.test/doc', pretendToBeVisual: true, runScripts: 'outside-only' });
  Object.defineProperty(dom.window.document, 'visibilityState', {
    value: 'hidden',
    configurable: true
  });
  const fn = new dom.window.Function('globalThis', contentScriptSource);
  fn(dom.window);
  const contentEngine = dom.window.__EX_DEV_CREATE_ENGINE__(dom.window, dom.window.document);

  dom.window.document.getElementById('open-async').addEventListener('click', () => {
    setTimeout(() => {
      const modal = dom.window.document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.innerHTML = '<h3>新弹出审阅框</h3><button>确认</button>';
      dom.window.document.body.appendChild(modal);
    }, 30);
  });

  // Mock Chrome extension APIs in-process
  let nextWinId = 100;
  let nextTabId = 1000;
  const windows = new Map([[1, { id: 1, focused: false, state: 'normal', type: 'normal' }]]);
  const tabs = new Map([[10, { id: 10, windowId: 1, index: 0, active: true, title: 'Occluded Canvas App', url: 'https://main.test/doc', status: 'complete', autoDiscardable: true }]]);
  const windowRemovedListeners = [];
  const runtimeMessageListeners = [];
  const createWindowCalls = [];
  const createTabCalls = [];
  const updateTabCalls = [];
  const sendMessageCalls = [];
  let transientWaitFailures = 0;

  const prevChrome = globalThis.chrome;
  const prevWS = globalThis.WebSocket;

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
      onMessage: { addListener: (fnCb) => runtimeMessageListeners.push(fnCb) },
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
      getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url: 'https://main.test/doc' }]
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
        addListener: (fnCb) => windowRemovedListeners.push(fnCb)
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
      sendMessage: async (tabId, payload) => {
        sendMessageCalls.push({ tabId, action: payload.action, params: payload.params });
        if (payload.action === '__check_wait_condition' && transientWaitFailures > 0) {
          transientWaitFailures -= 1;
          throw new Error('Frame transitioned during navigation');
        }
        return await contentEngine.handleAction(payload.action, payload.params || {});
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {} }
    }
  };

  try {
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

    // 4. Closing worker window resets workerWindowId and recreates cleanly
    windows.delete(t1.windowId);
    for (const fnCb of windowRemovedListeners) fnCb(t1.windowId);

    const t3 = await bridge.call('open_tab', {
      url: 'https://example.test/bg3',
      backgroundWindow: true,
      waitUntil: 'none'
    });
    assert.equal(t3.createdWorkerWindow, true);
    assert.notEqual(t3.windowId, t1.windowId);

    // 5. Occlusion diagnostics in snapshot & status
    const snap = await bridge.call('snapshot', { tabId: 10 });
    assert.equal(snap.visibilityState, 'hidden');
    assert.equal(snap.windowState, 'normal');
    assert.equal(snap.likelyOccluded, true);
    assert.ok(snap.occlusionHint.includes('--disable-backgrounding-occluded-windows'));

    const status = await bridge.call('status', {});
    assert.equal(status.activeTab.visibilityState, 'hidden');
    assert.equal(status.activeTab.likelyOccluded, true);

    // 6. Click waitAfterMs runs in Service Worker (forwards waitAfterMs=0 to content.js) and detects ONLY new overlay
    const beforeSendCount = sendMessageCalls.length;
    const clickRes = await bridge.call('click', { tabId: 10, selector: '#open-async', waitAfterMs: 80 });
    assert.equal(clickRes.clicked, true);
    const clickCall = sendMessageCalls.slice(beforeSendCount).find((c) => c.action === 'click');
    assert.equal(clickCall.params.waitAfterMs, 0, 'content.js must NOT run throttled page-side sleep');
    assert.equal(clickRes.newOverlays.length, 1, 'Should detect ONLY newly mounted overlay, excluding pre-existing dialog');
    assert.equal(clickRes.newOverlays[0].title, '新弹出审阅框');

    // 7. Pure delay wait runs directly in Service Worker (0 page round-trips)
    const beforeDelayCount = sendMessageCalls.length;
    const delayRes = await bridge.call('wait', { tabId: 10, ms: 60 });
    assert.equal(delayRes.timerSource, 'service-worker');
    assert.equal(sendMessageCalls.length, beforeDelayCount, 'Pure ms wait should not call content.js');

    // 8. Selector wait polls from Service Worker and recovers from transient navigation error
    transientWaitFailures = 1;
    setTimeout(() => {
      const late = dom.window.document.createElement('div');
      late.id = 'late-banner';
      late.textContent = '已就绪';
      dom.window.document.body.appendChild(late);
    }, 100);
    const selWait = await bridge.call('wait', { tabId: 10, selector: '#late-banner', timeoutMs: 2000 });
    assert.equal(selWait.matched, true);
    assert.equal(selWait.timerSource, 'service-worker');

    // 9. DOM stability wait runs polling in Service Worker
    const stableWait = await bridge.call('wait', { tabId: 10, domStableMs: 100, timeoutMs: 2000 });
    assert.equal(stableWait.stable, true);
    assert.equal(stableWait.timerSource, 'service-worker');
  } finally {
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
