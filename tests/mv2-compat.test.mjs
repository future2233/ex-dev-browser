import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { JSDOM } from 'jsdom';
import { createBridgeServer, loadDefaultPinnedExtensionId } from '../mcp/bridge.mjs';
import { packExtension, packAllExtensions, verifyCrx3Buffer, validateExtensionDir } from '../scripts/pack-crx.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED_ID = loadDefaultPinnedExtensionId();
const contentScriptSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');
const pageHookSource = fs.readFileSync(path.resolve(__dirname, '../extension/page-hook.js'), 'utf8');
const pageHookLoaderSource = fs.readFileSync(path.resolve(__dirname, '../extension-mv2/page-hook-loader.js'), 'utf8');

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

test('page-hook-loader.js injects MAIN-world script idempotently even before document.head exists', () => {
  const dom = new JSDOM('<html><body></body></html>', { url: 'https://intranet.test/app' });
  const loaderFn = new dom.window.Function('globalThis', pageHookLoaderSource);
  loaderFn(dom.window);

  // Simulate document_start where head may be absent
  if (dom.window.document.head) {
    dom.window.document.head.remove();
  }
  assert.equal(dom.window.document.head, null);

  const mockRuntime = {
    getURL: (rel) => `chrome-extension://${PINNED_ID}/${rel}`
  };

  const first = dom.window.__EX_DEV_INJECT_PAGE_HOOK__(dom.window, dom.window.document, mockRuntime);
  assert.equal(first, true);
  const scripts = dom.window.document.querySelectorAll('script[data-ex-dev-page-hook="1"]');
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, `chrome-extension://${PINNED_ID}/page-hook.js`);
  assert.equal(scripts[0].async, false);

  // Second invocation is idempotent
  const second = dom.window.__EX_DEV_INJECT_PAGE_HOOK__(dom.window, dom.window.document, mockRuntime);
  assert.equal(second, true);
  assert.equal(dom.window.document.querySelectorAll('script[data-ex-dev-page-hook="1"]').length, 1);

  // Script tag cleans itself up after load
  scripts[0].dispatchEvent(new dom.window.Event('load'));
  assert.equal(dom.window.document.querySelectorAll('script[data-ex-dev-page-hook="1"]').length, 0);
});

test('packExtension(mv2) and packAllExtensions build valid MV2 & MV3 bundles with identical extensionId', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-dev-mv2-pack-test-'));
  const tmpKey = path.join(tmpOut, 'shared.pem');

  try {
    const { mv3, mv2 } = packAllExtensions({ outDir: tmpOut, keyPath: tmpKey, syncPinned: false });
    assert.equal(mv3.manifestVersion, 3);
    assert.equal(mv2.manifestVersion, 2);
    assert.equal(mv2.extensionId, mv3.extensionId, 'MV2 and MV3 must share identical extension ID');

    assert.equal(fs.existsSync(mv2.crxPath), true);
    assert.equal(fs.existsSync(mv2.zipPath), true);
    assert.equal(fs.existsSync(path.join(mv2.unpackedDir, 'page-hook-loader.js')), true);
    assert.equal(fs.existsSync(path.join(mv3.unpackedDir, 'page-hook-loader.js')), false, 'MV3 unpacked dir must stay clean');

    const mv2Manifest = validateExtensionDir(mv2.unpackedDir);
    assert.equal(mv2Manifest.manifest_version, 2);
    assert.equal(mv2Manifest.minimum_chrome_version, '80');
    assert.equal(mv2Manifest.key, mv2.publicKeyBase64);
    assert.equal(mv2Manifest.background.persistent, true);
    assert.deepEqual(mv2Manifest.background.scripts, ['background.js']);
    assert.equal(mv2Manifest.browser_action.default_popup, 'popup.html');
    assert.equal(typeof mv2Manifest.content_security_policy, 'string');
    assert.ok(mv2Manifest.permissions.includes('<all_urls>'));
    assert.ok(!mv2Manifest.permissions.includes('scripting'));
    assert.equal(mv2Manifest.host_permissions, undefined);
    assert.deepEqual(mv2Manifest.web_accessible_resources, ['page-hook.js']);
    assert.ok(mv2Manifest.content_scripts.every((cs) => cs.world === undefined));

    const verified = verifyCrx3Buffer(fs.readFileSync(mv2.crxPath));
    assert.equal(verified.valid, true);
    assert.equal(verified.extensionId, mv2.extensionId);

    // Verify in-place sync preserves root directory inode for MV2 unpacked loading
    const statBefore = fs.statSync(mv2.unpackedDir);
    const staleFile = path.join(mv2.unpackedDir, 'stale-mv2.tmp');
    fs.writeFileSync(staleFile, 'stale', 'utf8');

    const repacked = packExtension({ target: 'mv2', outDir: tmpOut, keyPath: tmpKey, syncPinned: false });
    assert.equal(repacked.extensionId, mv2.extensionId);
    assert.equal(fs.existsSync(staleFile), false);
    assert.equal(fs.statSync(repacked.unpackedDir).ino, statBefore.ino);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('background.js works in strict Chrome 80/90/102 MV2 callback-only runtime (no chrome.action, no chrome.scripting, no Promises)', async () => {
  const port = await pickFreePort();
  const bridge = createBridgeServer({ host: '127.0.0.1', port });
  await bridge.start();

  const dom = new JSDOM(`
    <html>
      <head><title>QAX Intranet Portal</title></head>
      <body>
        <h1>海关内网工单系统</h1>
        <input id="ticket-no" value="" />
        <button id="submit-btn">提交</button>
        <div id="result"></div>
      </body>
    </html>
  `, { url: 'https://qax.intranet.test/ticket', pretendToBeVisual: true, runScripts: 'outside-only' });

  const contentFn = new dom.window.Function('globalThis', contentScriptSource);
  contentFn(dom.window);
  const contentEngine = dom.window.__EX_DEV_CREATE_ENGINE__(dom.window, dom.window.document);

  dom.window.document.getElementById('submit-btn').addEventListener('click', () => {
    const val = dom.window.document.getElementById('ticket-no').value;
    dom.window.document.getElementById('result').textContent = `OK:${val}`;
    dom.window.console.warn('qax_mv2_submitted', val);
  });

  // Strict MV2 callback-only mock: returns undefined on all async APIs & sets chrome.runtime.lastError on failure
  let nextTabId = 200;
  let contentInjected = false;
  let hookInjected = false;
  const badgeHistory = [];
  const alarmCalls = [];
  const executeScriptCalls = [];
  const runtimeMessageListeners = [];
  const windows = new Map([[1, { id: 1, focused: true, state: 'normal', type: 'normal' }]]);
  const tabs = new Map([
    [20, { id: 20, windowId: 1, index: 0, active: true, title: 'QAX Intranet Portal', url: 'https://qax.intranet.test/ticket', status: 'complete', autoDiscardable: true }],
    [21, { id: 21, windowId: 1, index: 1, active: false, title: 'QAX Extensions', url: 'se://extensions/', status: 'complete', autoDiscardable: true }]
  ]);

  const prevChrome = globalThis.chrome;
  const prevWS = globalThis.WebSocket;

  function invokeCb(cb, value, errMsg = null) {
    setTimeout(() => {
      if (errMsg) {
        globalThis.chrome.runtime.lastError = { message: errMsg };
        try { cb(undefined); } finally { globalThis.chrome.runtime.lastError = null; }
      } else {
        globalThis.chrome.runtime.lastError = null;
        cb(value);
      }
    }, 0);
  }

  class MockExtWebSocket extends WebSocket {
    constructor(url) {
      super(url, { headers: { Origin: `chrome-extension://${PINNED_ID}` } });
    }
  }

  globalThis.WebSocket = MockExtWebSocket;
  globalThis.chrome = {
    runtime: {
      id: PINNED_ID,
      lastError: null,
      getManifest: () => ({ version: '1.0.0', manifest_version: 2 }),
      onMessage: { addListener: (fnCb) => runtimeMessageListeners.push(fnCb) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} }
    },
    storage: {
      local: {
        get: (_key, cb) => {
          assert.equal(typeof cb, 'function', 'MV2 storage.local.get must pass callback');
          invokeCb(cb, { exDevConfig: { host: '127.0.0.1', port, token: '', enabled: true } });
        },
        set: (_items, cb) => {
          assert.equal(typeof cb, 'function', 'MV2 storage.local.set must pass callback');
          invokeCb(cb, undefined);
        }
      }
    },
    // MV2 ONLY: browserAction (NO chrome.action!)
    browserAction: {
      setBadgeText: (arg) => badgeHistory.push(arg.text),
      setBadgeBackgroundColor: () => {}
    },
    alarms: {
      create: (name, info) => alarmCalls.push({ name, info }),
      onAlarm: { addListener: () => {} }
    },
    webRequest: {
      onBeforeRequest: { addListener: () => {} },
      onCompleted: { addListener: () => {} },
      onErrorOccurred: { addListener: () => {} }
    },
    webNavigation: {
      getAllFrames: (_details, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 webNavigation.getAllFrames must pass callback');
        invokeCb(cb, [{ frameId: 0, parentFrameId: -1, url: 'https://qax.intranet.test/ticket' }]);
      }
    },
    windows: {
      getLastFocused: (cb) => {
        assert.equal(typeof cb, 'function', 'MV2 windows.getLastFocused must pass callback');
        invokeCb(cb, windows.get(1));
      },
      get: (id, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 windows.get must pass callback');
        const w = windows.get(id);
        invokeCb(cb, w, w ? null : `Window ${id} not found`);
      },
      create: (opts, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 windows.create must pass callback');
        const win = { id: 99, focused: Boolean(opts.focused), state: 'normal', type: 'normal', tabs: [] };
        windows.set(99, win);
        invokeCb(cb, win);
      },
      update: (id, opts, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 windows.update must pass callback');
        const w = windows.get(id);
        if (w && typeof opts.focused === 'boolean') w.focused = opts.focused;
        invokeCb(cb, w);
      },
      onRemoved: { addListener: () => {} }
    },
    // MV2 ONLY: tabs.executeScript (NO chrome.scripting!)
    tabs: {
      query: (q, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.query must pass callback');
        const list = Array.from(tabs.values()).filter((t) => {
          if (typeof q.active === 'boolean' && t.active !== q.active) return false;
          if (q.lastFocusedWindow && t.windowId !== 1) return false;
          return true;
        });
        invokeCb(cb, list);
      },
      get: (id, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.get must pass callback');
        const t = tabs.get(id);
        invokeCb(cb, t ? { ...t } : undefined, t ? null : `Tab ${id} not found`);
      },
      create: (opts, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.create must pass callback');
        const tabId = nextTabId++;
        const tab = {
          id: tabId,
          windowId: opts.windowId || 1,
          index: tabs.size,
          active: opts.active !== false,
          title: '',
          url: opts.url || 'about:blank',
          status: 'complete',
          autoDiscardable: true
        };
        tabs.set(tabId, tab);
        invokeCb(cb, { ...tab });
      },
      update: (id, opts, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.update must pass callback');
        const t = tabs.get(id);
        if (!t) return invokeCb(cb, undefined, `Tab ${id} not found`);
        Object.assign(t, opts);
        invokeCb(cb, { ...t });
      },
      remove: (id, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.remove must pass callback');
        tabs.delete(id);
        invokeCb(cb, undefined);
      },
      captureVisibleTab: (_winId, _opts, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.captureVisibleTab must pass callback');
        invokeCb(cb, 'data:image/png;base64,iVBORw0KGgo=');
      },
      executeScript: (tabId, details, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.executeScript must pass callback');
        executeScriptCalls.push({ tabId, details });
        if (details.file === 'content.js') {
          contentInjected = true;
        }
        if (details.file === 'page-hook-loader.js') {
          hookInjected = true;
          const hookFn = new dom.window.Function('globalThis', pageHookSource);
          hookFn(dom.window);
          dom.window.__EX_DEV_INSTALL_PAGE_HOOK__(dom.window, dom.window.document);
        }
        invokeCb(cb, [null]);
      },
      sendMessage: (_tabId, payload, _opts, cb) => {
        assert.equal(typeof cb, 'function', 'MV2 tabs.sendMessage must pass callback');
        if (!contentInjected) {
          return invokeCb(cb, undefined, 'Could not establish connection. Receiving end does not exist.');
        }
        Promise.resolve(contentEngine.handleAction(payload.action, payload.params || {}))
          .then((res) => invokeCb(cb, res))
          .catch((err) => invokeCb(cb, undefined, err.message));
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {} }
    }
  };

  try {
    const bgUrl = `${pathToFileURL(path.resolve(__dirname, '../extension/background.js')).href}?mv2=${Date.now()}`;
    await import(bgUrl);

    // 1. Watchdog alarm uses >= 1 min on MV2 (Chrome <120 safe)
    assert.ok(alarmCalls.length >= 1);
    assert.ok(alarmCalls[0].info.periodInMinutes >= 1, 'MV2 alarm period must be >= 1 min');

    // 2. Status connects via callback-only APIs & reports manifestVersion: 2
    const status = await bridge.call('status', {});
    assert.equal(status.manifestVersion, 2);
    assert.equal(status.connectionState, 'connected');
    assert.ok(badgeHistory.includes('ON'), 'browserAction badge should switch to ON');

    // 3. First snapshot auto-injects content.js via MV2 tabs.executeScript
    const snap = await bridge.call('snapshot', { tabId: 20 });
    assert.equal(contentInjected, true);
    assert.ok(executeScriptCalls.some((c) => c.details.file === 'content.js' && c.details.frameId === 0));
    const inputEl = snap.elements.find((e) => e.selectorHint === '#ticket-no');
    const btnEl = snap.elements.find((e) => e.selectorHint === '#submit-btn');
    assert.ok(inputEl && btnEl);

    // 4. Console auto-injects page-hook-loader.js via MV2 tabs.executeScript
    const firstConsole = await bridge.call('console', { tabId: 20 });
    assert.equal(hookInjected, true);
    assert.equal(firstConsole.hookNewlyInjected, true);
    assert.ok(executeScriptCalls.some((c) => c.details.file === 'page-hook-loader.js'));

    // 5. Fill + Click + Console capture round-trip in MV2
    await bridge.call('fill', { tabId: 20, ref: inputEl.ref, value: 'HG-2026-001' });
    await bridge.call('click', { tabId: 20, ref: btnEl.ref, waitAfterMs: 20 });
    const pageData = await bridge.call('get_page_data', { tabId: 20, sections: ['text'] });
    assert.ok(pageData.text.content.includes('OK:HG-2026-001'));

    const logs = await bridge.call('console', { tabId: 20, levels: ['warn'] });
    assert.equal(logs.entries.length, 1);
    assert.ok(logs.entries[0].text.includes('qax_mv2_submitted'));

    // 6. QiAnXin internal scheme se://extensions/ is cleanly rejected as restricted
    await assert.rejects(
      () => bridge.call('snapshot', { tabId: 21 }),
      /restricted/i
    );

    // 7. Screenshot works via MV2 callback
    const shot = await bridge.call('screenshot', { tabId: 20 });
    assert.equal(shot.mimeType, 'image/png');
    assert.equal(shot.base64, 'iVBORw0KGgo=');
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
