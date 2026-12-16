import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contentScriptSource = fs.readFileSync(path.resolve(__dirname, '../extension/content.js'), 'utf8');

function mountPage(html, url = 'https://example.test/app') {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const { window } = dom;
  const fn = new window.Function('globalThis', contentScriptSource);
  fn(window);
  const engine = window.__EX_DEV_CREATE_ENGINE__(window, window.document);
  return { dom, window, document: window.document, engine };
}

test('snapshot + query + shadow DOM + ref reuse', () => {
  const { document, engine } = mountPage(`
    <!doctype html>
    <html>
      <head><title>Dynamic App</title></head>
      <body>
        <h1>控制面板</h1>
        <label for="user-input">用户名</label>
        <input id="user-input" name="username" placeholder="请输入用户名" />
        <button id="submit-btn">提交</button>
        <div id="shadow-host"></div>
      </body>
    </html>
  `);

  const host = document.getElementById('shadow-host');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<button id="shadow-btn">影子按钮</button><input id="shadow-in" placeholder="Shadow输入" />`;

  const snap = engine.snapshot({ includeTextOutline: true });
  assert.equal(snap.ok, true);
  assert.equal(snap.data.title, 'Dynamic App');

  const inputEl = snap.data.elements.find((e) => e.selectorHint === '#user-input');
  assert.ok(inputEl, 'should capture regular input');
  assert.equal(inputEl.name, '用户名');

  const shadowBtn = snap.data.elements.find((e) => e.selectorHint === '#shadow-btn');
  assert.ok(shadowBtn, 'should pierce open Shadow DOM');
  assert.equal(shadowBtn.inShadowDom, true);
  assert.equal(shadowBtn.name, '影子按钮');

  // Re-running query should keep same ref for connected elements
  const q1 = engine.query({ selector: '#shadow-host >>> #shadow-btn' });
  assert.equal(q1.ok, true);
  assert.equal(q1.data.totalMatched, 1);
  assert.equal(q1.data.matches[0].ref, shadowBtn.ref);

  // XPath and text queries
  const qXpath = engine.query({ xpath: '//button[@id="submit-btn"]' });
  assert.equal(qXpath.data.totalMatched, 1);

  const qText = engine.query({ text: '影子按钮', exact: true });
  assert.equal(qText.data.totalMatched, 1);
});

test('get_page_data extracts full paginated text, markdown, forms, tables, links, overlays, and html', () => {
  const longParagraph = 'A'.repeat(1200);
  const { engine } = mountPage(`
    <html>
      <head>
        <title>数据全量页</title>
        <meta name="description" content="测试描述" />
      </head>
      <body>
        <h2>数据列表</h2>
        <p>${longParagraph}</p>
        <form>
          <label for="city">城市</label>
          <select id="city" name="city">
            <option value="gz" selected>广州</option>
            <option value="sz">深圳</option>
          </select>
        </form>
        <table>
          <caption>岗位清单</caption>
          <thead><tr><th>公司</th><th>岗位</th></tr></thead>
          <tbody>
            <tr><td>示例科技</td><td>Agent 架构师</td></tr>
            <tr><td>云数智</td><td>大模型研发</td></tr>
          </tbody>
        </table>
        <a href="https://example.test/detail/1">查看详情</a>
        <div role="dialog" aria-modal="true">
          <h3>确认弹窗</h3>
          <button>知道了</button>
        </div>
      </body>
    </html>
  `);

  const page1 = engine.getPageData({
    sections: ['meta', 'text', 'markdown', 'forms', 'tables', 'links', 'overlays', 'html'],
    offset: 0,
    maxChars: 600,
    includeHtml: true,
    maxHtmlChars: 500
  });
  assert.equal(page1.ok, true);
  assert.equal(page1.data.meta.description, '测试描述');
  assert.equal(page1.data.text.hasMore, true);
  assert.equal(page1.data.text.returnedChars, 600);
  assert.equal(page1.data.forms.length, 1);
  assert.equal(page1.data.forms[0].options.length, 2);
  assert.equal(page1.data.tables.length, 1);
  assert.deepEqual(Array.from(page1.data.tables[0].headers), ['公司', '岗位']);
  assert.equal(page1.data.tables[0].rows.length, 2);
  assert.equal(page1.data.links[0].text, '查看详情');
  assert.equal(page1.data.overlays.length, 1);
  assert.equal(page1.data.overlays[0].title, '确认弹窗');
  assert.equal(page1.data.html.hasMore, true);

  // Pagination continues cleanly to end
  const page2 = engine.getPageData({
    sections: ['text'],
    offset: page1.data.text.nextOffset,
    maxChars: 5000
  });
  assert.equal(page2.ok, true);
  assert.equal(page2.data.text.hasMore, false);
  assert.equal(page1.data.text.returnedChars + page2.data.text.returnedChars, page1.data.text.totalChars);
});

test('fill (set/type/append/contenteditable), click (left/dblclick/right + newOverlays), check, hover, pressKey, scroll, drag, wait, storage', async () => {
  const { window, document, engine } = mountPage(`
    <html>
      <body>
        <div class="el-input-wrap"><input id="kw" value="old" /></div>
        <div id="rich" contenteditable="true">init</div>
        <input id="agree" type="checkbox" />
        <div id="sw" role="switch" aria-checked="false">开关</div>
        <button id="open-modal">打开弹窗</button>
        <div id="hover-trigger">悬停菜单</div>
        <div id="drag-src" draggable="true">源</div>
        <div id="drag-dst">目标</div>
        <div id="scroll-box" style="height:100px;overflow:auto;"></div>
      </body>
    </html>
  `);

  // Track events
  const events = [];
  const kw = document.getElementById('kw');
  kw.addEventListener('input', () => events.push('input:' + kw.value));
  kw.addEventListener('change', () => events.push('change:' + kw.value));

  // Fill via wrapper div (auto-finds inner input)
  const rSet = await engine.fill({ selector: '.el-input-wrap', value: 'Agent开发' });
  assert.equal(rSet.ok, true);
  assert.equal(kw.value, 'Agent开发');
  assert.ok(events.includes('input:Agent开发'));

  // Type char-by-char
  const rType = await engine.fill({ selector: '#kw', value: 'AI', mode: 'type', delayMs: 1 });
  assert.equal(rType.ok, true);
  assert.equal(kw.value, 'AI');

  // Append
  const rAppend = await engine.fill({ selector: '#kw', value: '底座', mode: 'append' });
  assert.equal(rAppend.ok, true);
  assert.equal(kw.value, 'AI底座');

  // Contenteditable
  const rRich = await engine.fill({ selector: '#rich', value: '富文本内容' });
  assert.equal(rRich.ok, true);
  assert.equal(document.getElementById('rich').textContent, '富文本内容');

  // Click opens dynamic modal -> reported in newOverlays
  document.getElementById('open-modal').addEventListener('click', () => {
    const dlg = document.createElement('div');
    dlg.setAttribute('role', 'dialog');
    dlg.innerHTML = '<h3>动态弹窗</h3><button id="ok-btn">确定</button>';
    document.body.appendChild(dlg);
  });
  const rClick = await engine.click({ text: '打开弹窗', waitAfterMs: 10 });
  assert.equal(rClick.ok, true);
  assert.equal(rClick.data.newOverlays.length, 1);
  assert.equal(rClick.data.newOverlays[0].title, '动态弹窗');

  // Double-click and right-click
  let dblCount = 0;
  let ctxCount = 0;
  const okBtn = document.getElementById('ok-btn');
  okBtn.addEventListener('dblclick', () => { dblCount += 1; });
  okBtn.addEventListener('contextmenu', () => { ctxCount += 1; });
  await engine.click({ selector: '#ok-btn', clickCount: 2, waitAfterMs: 0 });
  await engine.click({ selector: '#ok-btn', button: 'right', waitAfterMs: 0 });
  assert.equal(dblCount, 1);
  assert.equal(ctxCount, 1);

  // Check native checkbox (idempotent)
  const c1 = await engine.check({ selector: '#agree', checked: true });
  assert.equal(c1.data.checked, true);
  assert.equal(c1.data.changed, true);
  const c2 = await engine.check({ selector: '#agree', checked: true });
  assert.equal(c2.data.changed, false);

  // Check ARIA switch
  const sw = document.getElementById('sw');
  sw.addEventListener('click', () => {
    const cur = sw.getAttribute('aria-checked') === 'true';
    sw.setAttribute('aria-checked', String(!cur));
  });
  const s1 = await engine.check({ selector: '#sw', checked: true });
  assert.equal(s1.data.checked, true);

  // Hover reveals tooltip
  document.getElementById('hover-trigger').addEventListener('mouseenter', () => {
    const tip = document.createElement('div');
    tip.setAttribute('role', 'tooltip');
    tip.textContent = '悬停提示内容';
    document.body.appendChild(tip);
  });
  const hRes = await engine.hover({ selector: '#hover-trigger', waitAfterMs: 10 });
  assert.equal(hRes.ok, true);
  assert.equal(hRes.data.newOverlays.length, 1);

  // Press key
  let lastKey = '';
  kw.addEventListener('keydown', (e) => { lastKey = `${e.ctrlKey ? 'Ctrl+' : ''}${e.key}`; });
  const kRes = await engine.pressKey({ selector: '#kw', key: 'Enter', modifiers: { ctrl: true }, waitAfterMs: 0 });
  assert.equal(kRes.ok, true);
  assert.equal(lastKey, 'Ctrl+Enter');

  // Scroll container
  const box = document.getElementById('scroll-box');
  Object.defineProperty(box, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(box, 'clientHeight', { value: 200, configurable: true });
  const sc1 = await engine.scroll({ selector: '#scroll-box', deltaY: 300 });
  assert.equal(sc1.ok, true);
  assert.equal(sc1.data.scrollTop, 300);
  const sc2 = await engine.scroll({ selector: '#scroll-box', position: 'bottom' });
  assert.equal(sc2.data.scrollTop, 1000);

  // Drag and drop
  const dragEvents = [];
  document.getElementById('drag-src').addEventListener('dragstart', () => dragEvents.push('dragstart'));
  document.getElementById('drag-dst').addEventListener('drop', () => dragEvents.push('drop'));
  const dRes = await engine.drag({ sourceSelector: '#drag-src', targetSelector: '#drag-dst', steps: 2 });
  assert.equal(dRes.ok, true);
  assert.deepEqual(dragEvents, ['dragstart', 'drop']);

  // Dynamic wait (async element appears + domStableMs)
  setTimeout(() => {
    const badge = document.createElement('span');
    badge.id = 'late-node';
    badge.textContent = '加载完成';
    document.body.appendChild(badge);
  }, 60);
  const wRes = await engine.wait({ selector: '#late-node', text: '加载完成', timeoutMs: 2000 });
  assert.equal(wRes.ok, true);

  const stableRes = await engine.wait({ domStableMs: 120, timeoutMs: 2000 });
  assert.equal(stableRes.ok, true);
  assert.equal(stableRes.data.stable, true);

  // Storage
  const stSet = engine.storage({ area: 'local', operation: 'set', key: 'theme', value: 'dark' });
  assert.equal(stSet.ok, true);
  const stGet = engine.storage({ area: 'local', operation: 'get', key: 'theme' });
  assert.equal(stGet.data.value, 'dark');
  const stState = engine.storage({ area: 'state' });
  assert.equal(stState.data.localStorageKeysCount, 1);
  assert.ok(window.localStorage.getItem('theme') === 'dark');
});

test('select handles native <select> AND dynamic async custom dropdown / multi-level cascader', async () => {
  const { document, engine } = mountPage(`
    <html>
      <body>
        <select id="native-sel">
          <option value="a">选项A</option>
          <option value="b">选项B</option>
        </select>
        <div id="custom-cascader" role="combobox" tabindex="0">请选择地区</div>
      </body>
    </html>
  `);

  // Native select
  const nRes = await engine.select({ selector: '#native-sel', optionText: '选项B' });
  assert.equal(nRes.ok, true);
  assert.equal(nRes.data.mode, 'native-select');
  assert.equal(document.getElementById('native-sel').value, 'b');

  // Dynamic async 2-level cascader portal
  const trigger = document.getElementById('custom-cascader');
  trigger.addEventListener('click', () => {
    setTimeout(() => {
      const popup = document.createElement('div');
      popup.className = 'el-cascader__dropdown';
      popup.setAttribute('role', 'listbox');
      popup.innerHTML = `<ul class="lvl1"><li role="option" class="el-cascader-node">广东省</li><li role="option" class="el-cascader-node">浙江省</li></ul>`;
      document.body.appendChild(popup);

      popup.querySelector('.lvl1 li').addEventListener('click', () => {
        setTimeout(() => {
          const lvl2 = document.createElement('ul');
          lvl2.className = 'lvl2';
          lvl2.innerHTML = `<li role="option" class="el-cascader-node">广州市</li><li role="option" class="el-cascader-node">深圳市</li>`;
          popup.appendChild(lvl2);
          lvl2.querySelector('li').addEventListener('click', () => {
            trigger.textContent = '广东省 / 广州市';
            popup.remove();
          });
        }, 40);
      });
    }, 40);
  });

  const dynRes = await engine.select({
    selector: '#custom-cascader',
    optionPath: ['广东省', '广州市'],
    timeoutMs: 2000
  });
  assert.equal(dynRes.ok, true);
  assert.equal(dynRes.data.mode, 'dynamic-popup');
  assert.equal(dynRes.data.pickedSteps.length, 2);
  assert.equal(trigger.textContent, '广东省 / 广州市');
});
