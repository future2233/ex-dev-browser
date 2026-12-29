(function initExDevContentScript(globalScope) {
  function createExDevEngine(win, doc) {
    let refCounter = 0;
    const refToEl = new Map();
    const elToRef = new WeakMap();
    const stabilityWatchers = new Map();

    function normalizeText(str) {
      return String(str || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    }

    function truncateText(str, max = 200) {
      const s = String(str || '');
      return s.length > max ? s.slice(0, max) + '…' : s;
    }

    function stripFramePrefix(ref) {
      if (typeof ref !== 'string') return '';
      return ref.trim().replace(/^f\d+:/i, '');
    }

    function pruneRefsIfNeeded() {
      if (refToEl.size < 4000) return;
      for (const [key, el] of refToEl.entries()) {
        if (!el || !el.isConnected) {
          refToEl.delete(key);
        }
      }
    }

    function registerElement(el) {
      if (!el || el.nodeType !== 1) return null;
      const existing = elToRef.get(el);
      if (existing && refToEl.get(existing) === el) {
        return existing;
      }
      pruneRefsIfNeeded();
      refCounter += 1;
      const ref = `e${refCounter}`;
      refToEl.set(ref, el);
      elToRef.set(el, ref);
      return ref;
    }

    function getElementByRef(rawRef) {
      const localRef = stripFramePrefix(rawRef);
      if (!localRef) return null;
      const el = refToEl.get(localRef);
      if (!el || !el.isConnected) {
        if (el) refToEl.delete(localRef);
        return null;
      }
      return el;
    }

    function hasLayoutEngine() {
      try {
        const docRect = doc.documentElement?.getBoundingClientRect?.();
        const bodyRect = doc.body?.getBoundingClientRect?.();
        return Boolean((docRect && (docRect.width > 0 || docRect.height > 0))
          || (bodyRect && (bodyRect.width > 0 || bodyRect.height > 0)));
      } catch {
        return false;
      }
    }

    function getComputedStyleSafe(el) {
      try {
        return win.getComputedStyle(el);
      } catch {
        return null;
      }
    }

    function isElementVisible(el) {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      const tag = el.tagName ? el.tagName.toUpperCase() : '';
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK' || tag === 'HEAD' || tag === 'TEMPLATE') {
        return false;
      }
      if (el.hidden) return false;

      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 60) {
        if (cur.hidden) return false;
        const style = getComputedStyleSafe(cur);
        if (style) {
          if (style.display === 'none') return false;
          if (cur === el && (style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
          if (style.opacity === '0') return false;
        }
        const parent = cur.parentElement;
        if (parent) {
          cur = parent;
        } else {
          const root = cur.getRootNode ? cur.getRootNode() : null;
          cur = root && root.host ? root.host : null;
        }
        depth += 1;
      }

      if (hasLayoutEngine()) {
        const style = getComputedStyleSafe(el);
        if (style && style.display === 'contents') return true;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) {
          return false;
        }
      }
      return true;
    }

    function getRectInfo(el) {
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
      const vw = win.innerWidth || doc.documentElement?.clientWidth || 1280;
      const vh = win.innerHeight || doc.documentElement?.clientHeight || 800;
      const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
      return {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        inViewport
      };
    }

    function isInShadowDom(el) {
      const root = el.getRootNode ? el.getRootNode() : null;
      return Boolean(root && root.host);
    }

    function walkElements(rootNode, visitor, options = {}) {
      const pierceShadow = options.pierceShadow !== false;
      const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH']);
      const includeSvg = options.includeSvg === true;

      function visit(node) {
        if (!node) return;
        const children = node.children ? Array.from(node.children) : [];
        for (const el of children) {
          const tag = el.tagName ? el.tagName.toUpperCase() : '';
          if (!includeSvg && skipTags.has(tag)) continue;
          const keepGoing = visitor(el);
          if (keepGoing === false) continue;
          if (pierceShadow && el.shadowRoot) {
            visit(el.shadowRoot);
          }
          visit(el);
        }
      }

      if (rootNode && rootNode.nodeType === 1) {
        if (visitor(rootNode) !== false) {
          if (pierceShadow && rootNode.shadowRoot) {
            visit(rootNode.shadowRoot);
          }
          visit(rootNode);
        }
      } else {
        visit(rootNode || doc.documentElement);
      }
    }

    function deepQuerySelectorAll(selector, rootNode = doc, pierceShadow = true) {
      const results = [];
      const seen = new Set();
      const add = (el) => {
        if (el && el.nodeType === 1 && !seen.has(el)) {
          seen.add(el);
          results.push(el);
        }
      };

      // Support explicit shadow-piercing combinator `>>>`
      if (selector.includes('>>>')) {
        const parts = selector.split('>>>').map((s) => s.trim()).filter(Boolean);
        let currentRoots = [rootNode];
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          const next = [];
          for (const r of currentRoots) {
            const searchRoot = r.shadowRoot || r;
            try {
              const found = searchRoot.querySelectorAll(part);
              for (const el of found) next.push(el);
            } catch {
              // ignore invalid partial selector
            }
          }
          currentRoots = next;
        }
        for (const el of currentRoots) add(el);
        return results;
      }

      function searchIn(container) {
        if (!container || typeof container.querySelectorAll !== 'function') return;
        try {
          const matched = container.querySelectorAll(selector);
          for (const el of matched) add(el);
        } catch (err) {
          throw new Error(`Invalid CSS selector "${selector}": ${err.message}`);
        }
        if (!pierceShadow) return;
        const all = container.querySelectorAll('*');
        for (const el of all) {
          if (el.shadowRoot) {
            searchIn(el.shadowRoot);
          }
        }
      }

      searchIn(rootNode);
      return results;
    }

    function queryXPath(xpath, rootNode = doc) {
      const results = [];
      try {
        const XPathResultCtor = win.XPathResult || globalScope.XPathResult;
        const snapshotType = XPathResultCtor ? XPathResultCtor.ORDERED_NODE_SNAPSHOT_TYPE : 7;
        const snap = doc.evaluate(xpath, rootNode, null, snapshotType, null);
        for (let i = 0; i < snap.snapshotLength; i++) {
          const node = snap.snapshotItem(i);
          if (node && node.nodeType === 1) results.push(node);
        }
      } catch (err) {
        throw new Error(`Invalid XPath "${xpath}": ${err.message}`);
      }
      return results;
    }

    function deepElementFromPoint(x, y) {
      if (typeof doc.elementFromPoint !== 'function') return null;
      let el = doc.elementFromPoint(x, y);
      let guard = 0;
      while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function' && guard < 15) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
        guard += 1;
      }
      return el;
    }

    function getAccessibleName(el) {
      if (!el || el.nodeType !== 1) return '';
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel && normalizeText(ariaLabel)) return normalizeText(ariaLabel);

      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const root = el.getRootNode ? el.getRootNode() : doc;
        const parts = labelledBy.split(/\s+/).map((id) => {
          const refEl = (root.getElementById ? root.getElementById(id) : null) || doc.getElementById(id);
          return refEl ? normalizeText(refEl.textContent) : '';
        }).filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }

      const tag = el.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (el.labels && el.labels.length > 0) {
          const txt = Array.from(el.labels).map((l) => normalizeText(l.textContent)).filter(Boolean).join(' ');
          if (txt) return txt;
        }
        if (el.id) {
          try {
            const lbl = doc.querySelector(`label[for="${CSS.escape ? CSS.escape(el.id) : el.id}"]`);
            if (lbl && normalizeText(lbl.textContent)) return normalizeText(lbl.textContent);
          } catch {
            // ignore
          }
        }
        const formItem = el.closest?.('.el-form-item, .ant-form-item, .form-group, .field, tr');
        if (formItem) {
          const itemLabel = formItem.querySelector('.el-form-item__label, .ant-form-item-label, label, th');
          if (itemLabel && itemLabel !== el && !itemLabel.contains(el)) {
            const txt = normalizeText(itemLabel.textContent);
            if (txt) return txt;
          }
        }
        const placeholder = el.getAttribute('placeholder');
        if (placeholder && normalizeText(placeholder)) return normalizeText(placeholder);
        const nameAttr = el.getAttribute('name');
        if (nameAttr && normalizeText(nameAttr)) return normalizeText(nameAttr);
      }

      const title = el.getAttribute('title');
      if (title && normalizeText(title)) return normalizeText(title);
      const alt = el.getAttribute('alt');
      if (alt && normalizeText(alt)) return normalizeText(alt);

      if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase()) && el.value) {
        return normalizeText(el.value);
      }

      const text = normalizeText(el.innerText || el.textContent);
      return truncateText(text, 160);
    }

    function getEffectiveRole(el) {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit.toLowerCase();
      const tag = el.tagName.toUpperCase();
      if (tag === 'A' && el.hasAttribute('href')) return 'link';
      if (tag === 'BUTTON') return 'button';
      if (tag === 'SELECT') return 'combobox';
      if (tag === 'TEXTAREA') return 'textbox';
      if (tag === 'DIALOG') return 'dialog';
      if (tag === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
        if (t === 'range') return 'slider';
        if (t === 'file') return 'file';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') return 'textbox';
      if (/^H[1-6]$/.test(tag)) return 'heading';
      return tag.toLowerCase();
    }

    function isInteractiveElement(el) {
      const tag = el.tagName.toUpperCase();
      if (['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS'].includes(tag)) {
        if (tag === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') return false;
        return true;
      }
      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') return true;
      const role = (el.getAttribute('role') || '').toLowerCase();
      if ([
        'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
        'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
        'menuitemradio', 'slider', 'spinbutton', 'treeitem', 'gridcell', 'row'
      ].includes(role)) {
        return true;
      }
      if (el.hasAttribute('onclick') || el.hasAttribute('data-action') || el.hasAttribute('data-select-toggle')) {
        return true;
      }
      const tabIndex = el.getAttribute('tabindex');
      if (tabIndex !== null && tabIndex !== '-1') return true;
      const cls = typeof el.className === 'string' ? el.className : '';
      if (/\b(el-select|ant-select|el-cascader|ant-cascader|el-switch|ant-switch|el-checkbox|ant-checkbox|el-radio|ant-radio|el-tabs__item|ant-tabs-tab|el-dropdown|ant-dropdown-trigger|select-trigger|dropdown-toggle)\b/.test(cls)) {
        return true;
      }
      const style = getComputedStyleSafe(el);
      if (style && style.cursor === 'pointer') {
        const text = normalizeText(el.textContent);
        if (text.length > 0 && text.length <= 120 && el.children.length <= 4) {
          return true;
        }
      }
      return false;
    }

    function escapeCssAttrValue(str) {
      return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
    }

    function escapeCssIdent(str) {
      if (win.CSS && typeof win.CSS.escape === 'function') {
        return win.CSS.escape(str);
      }
      return String(str || '').replace(/([^\w-])/g, '\\$1');
    }

    function isLikelyDynamicId(id) {
      if (!id || typeof id !== 'string') return true;
      if (id.length > 64) return true;
      if (/^:r[0-9a-z]+:$/i.test(id)) return true; // React useId
      if (/^(el-id[-_]?|ant[-_]|rc_select_|mui[-_]|headlessui[-_]|radix[-_]|downshift[-_]|ember|react-select[-_])\d/i.test(id)) return true;
      if (/^\d+$/.test(id)) return true;
      if (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return true; // UUID
      if (/\d{5,}/.test(id)) return true; // long numeric nonce
      return false;
    }

    function isStableClassName(cls) {
      if (!cls || cls.length > 48) return false;
      if (/^(active|open|show|focus|focused|hover|hovered|selected|checked|disabled|loading|visible|hidden|is-|has-|ng-dirty|ng-touched|ng-valid|ng-invalid|ng-pristine|ng-untouched)/i.test(cls)) {
        return false;
      }
      if (/^(css|sc|jss|makeStyles|emotion|styled)-[a-z0-9_-]{4,}$/i.test(cls)) return false;
      if (/^_[a-z0-9]{5,}$/i.test(cls)) return false;
      if (/[\[\]:\/!]/.test(cls)) return false; // Tailwind arbitrary/variant classes
      if (/[a-f0-9]{7,}/i.test(cls) && !/^[a-z-]+$/i.test(cls)) return false;
      return /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(cls);
    }

    function isSensitiveInput(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName ? el.tagName.toUpperCase() : '';
      if (tag === 'INPUT') {
        const type = (el.type || '').toLowerCase();
        if (type === 'password') return true;
      }
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      if (/\b(current-password|new-password|one-time-code|cc-number|cc-csc)\b/.test(ac)) return true;
      const hint = `${el.id || ''} ${el.getAttribute('name') || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
      if (/(^|[_\-\s])(password|passwd|pwd|passcode|secret|cvv|pin)($|[_\-\s])/.test(hint)) return true;
      return false;
    }

    function matchesUniquelyInRoot(selector, el, rootNode) {
      if (!selector || !el || !rootNode || typeof rootNode.querySelectorAll !== 'function') return false;
      try {
        const hits = rootNode.querySelectorAll(selector);
        return hits.length === 1 && hits[0] === el;
      } catch {
        return false;
      }
    }

    function buildSingleRootCssSelector(el, rootNode) {
      if (!el || el.nodeType !== 1) return '';
      const tag = el.tagName.toLowerCase();

      // 1. Stable unique ID
      if (el.id && !isLikelyDynamicId(el.id)) {
        const idSel = `#${escapeCssIdent(el.id)}`;
        if (matchesUniquelyInRoot(idSel, el, rootNode)) return idSel;
      }

      // 2. High-signal stable attributes
      const stableAttrs = ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label', 'placeholder', 'title'];
      for (const attr of stableAttrs) {
        const val = el.getAttribute(attr);
        if (!val || val.length > 80) continue;
        if (attr === 'name' && isLikelyDynamicId(val)) continue;
        const sel = `${tag}[${attr}="${escapeCssAttrValue(val)}"]`;
        if (matchesUniquelyInRoot(sel, el, rootNode)) return sel;
      }

      if (tag === 'a') {
        const rawHref = el.getAttribute('href');
        if (rawHref && rawHref.length > 1 && rawHref.length <= 120 && !/^javascript:/i.test(rawHref)) {
          const sel = `a[href="${escapeCssAttrValue(rawHref)}"]`;
          if (matchesUniquelyInRoot(sel, el, rootNode)) return sel;
        }
      }

      if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase();
        const name = el.getAttribute('name');
        if (name && !isLikelyDynamicId(name)) {
          const sel = `input[type="${escapeCssAttrValue(t)}"][name="${escapeCssAttrValue(name)}"]`;
          if (matchesUniquelyInRoot(sel, el, rootNode)) return sel;
        }
      }

      // 3. Stable class combo
      const stableClasses = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(isStableClassName).slice(0, 3)
        : [];
      if (stableClasses.length > 0) {
        const clsSel = `${tag}.${stableClasses.map(escapeCssIdent).join('.')}`;
        if (matchesUniquelyInRoot(clsSel, el, rootNode)) return clsSel;
      }

      // 4. Concise ancestor-anchored CSS path (up to 5 levels)
      const segments = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 5) {
        const cTag = cur.tagName.toLowerCase();
        if (cur !== el && cur.id && !isLikelyDynamicId(cur.id)) {
          const anchor = `#${escapeCssIdent(cur.id)}`;
          if (matchesUniquelyInRoot(anchor, cur, rootNode)) {
            segments.unshift(anchor);
            const candidate = segments.join(' > ');
            if (matchesUniquelyInRoot(candidate, el, rootNode)) return candidate;
            break;
          }
        }
        const testId = cur.getAttribute('data-testid') || cur.getAttribute('data-test');
        if (cur !== el && testId && testId.length <= 60) {
          const anchor = `${cTag}[data-testid="${escapeCssAttrValue(testId)}"]`;
          if (matchesUniquelyInRoot(anchor, cur, rootNode)) {
            segments.unshift(anchor);
            const candidate = segments.join(' > ');
            if (matchesUniquelyInRoot(candidate, el, rootNode)) return candidate;
            break;
          }
        }

        let seg = cTag;
        const cName = cur.getAttribute('name');
        const cRole = cur.getAttribute('role');
        if (cName && cName.length <= 60 && !isLikelyDynamicId(cName)) {
          seg += `[name="${escapeCssAttrValue(cName)}"]`;
        } else if (cRole && ['dialog', 'main', 'navigation', 'form', 'tablist', 'listbox'].includes(cRole)) {
          seg += `[role="${escapeCssAttrValue(cRole)}"]`;
        } else {
          const cls = typeof cur.className === 'string'
            ? cur.className.trim().split(/\s+/).filter(isStableClassName).slice(0, 2)
            : [];
          if (cls.length > 0) {
            seg += `.${cls.map(escapeCssIdent).join('.')}`;
          }
        }

        const parent = cur.parentElement;
        if (parent) {
          const sameTagSiblings = Array.from(parent.children).filter((s) => s.tagName === cur.tagName);
          if (sameTagSiblings.length > 1) {
            const idx = sameTagSiblings.indexOf(cur) + 1;
            seg += `:nth-of-type(${idx})`;
          }
        }
        segments.unshift(seg);

        const candidate = segments.join(' > ');
        if (matchesUniquelyInRoot(candidate, el, rootNode)) return candidate;

        if (cTag === 'body' || cTag === 'html') break;
        cur = parent;
        depth += 1;
      }

      return segments.join(' > ');
    }

    function buildUniqueCssSelector(el) {
      if (!el || el.nodeType !== 1) return '';
      const chain = [];
      let cur = el;
      let guard = 0;
      while (cur && guard < 10) {
        const root = cur.getRootNode ? cur.getRootNode() : doc;
        const seg = buildSingleRootCssSelector(cur, root && typeof root.querySelectorAll === 'function' ? root : doc);
        if (!seg) break;
        chain.unshift(seg);
        if (root && root.host) {
          cur = root.host;
          guard += 1;
        } else {
          break;
        }
      }
      return chain.join(' >>> ');
    }

    function quoteXPathLiteral(str) {
      const s = String(str || '');
      if (!s.includes('"')) return `"${s}"`;
      if (!s.includes("'")) return `'${s}'`;
      const parts = s.split('"').map((p) => `"${p}"`);
      return `concat(${parts.join(', \'"\', ')})`;
    }

    function buildRelativeXPath(el) {
      if (!el || el.nodeType !== 1 || isInShadowDom(el)) return '';
      const tag = el.tagName.toLowerCase();
      if (el.id && !isLikelyDynamicId(el.id)) {
        const xp = `//*[@id=${quoteXPathLiteral(el.id)}]`;
        if (queryXPath(xp, doc).length === 1) return xp;
      }
      for (const attr of ['data-testid', 'data-test', 'name', 'aria-label', 'placeholder']) {
        const val = el.getAttribute(attr);
        if (!val || val.length > 80) continue;
        if (attr === 'name' && isLikelyDynamicId(val)) continue;
        const xp = `//${tag}[@${attr}=${quoteXPathLiteral(val)}]`;
        try {
          const hits = queryXPath(xp, doc);
          if (hits.length === 1 && hits[0] === el) return xp;
        } catch { /* ignore */ }
      }
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 6) {
        const cTag = cur.tagName.toLowerCase();
        if (cur !== el && cur.id && !isLikelyDynamicId(cur.id)) {
          parts.unshift(`//*[@id=${quoteXPathLiteral(cur.id)}]`);
          return parts.join('/');
        }
        const parent = cur.parentElement;
        if (!parent || cTag === 'body' || cTag === 'html') {
          parts.unshift(`//${cTag}`);
          break;
        }
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        const pos = sameTag.length > 1 ? `[${sameTag.indexOf(cur) + 1}]` : '';
        parts.unshift(`${cTag}${pos}`);
        cur = parent;
        depth += 1;
      }
      if (parts.length === 0) return '';
      return parts[0].startsWith('//') ? parts.join('/') : `//${parts.join('/')}`;
    }

    function buildStableLocators(el) {
      if (!el || el.nodeType !== 1) return { locators: [], sensitive: false };
      const locators = [];
      const seenKey = new Set();
      const add = (loc) => {
        if (!loc || typeof loc !== 'object') return;
        const k = JSON.stringify(loc);
        if (seenKey.has(k)) return;
        seenKey.add(k);
        locators.push(loc);
      };

      const cssSel = buildUniqueCssSelector(el);
      if (cssSel) {
        try {
          const hits = deepQuerySelectorAll(cssSel, doc, true);
          const visHits = hits.filter((e) => isElementVisible(e));
          const pool = visHits.length > 0 ? visHits : hits;
          const idx = pool.indexOf(el);
          if (idx === 0) {
            add({ selector: cssSel });
          } else if (idx > 0 && idx < 10) {
            add({ selector: cssSel, index: idx });
          }
        } catch {
          // ignore
        }
      }

      const tag = el.tagName.toLowerCase();
      const role = getEffectiveRole(el);
      const name = getAccessibleName(el);
      if (name && name.length >= 1 && name.length <= 80) {
        try {
          const textMatches = findByText(name, {
            exact: true,
            role,
            tag,
            visibleOnly: true,
            pierceShadow: true
          });
          const idx = textMatches.indexOf(el);
          if (idx === 0) {
            add({ text: name, exact: true, role, tag });
          } else if (idx > 0 && idx < 5) {
            add({ text: name, exact: true, role, tag, index: idx });
          } else if (textMatches.length === 0) {
            // Try without tag filter (e.g. wrapper/label association)
            const loose = findByText(name, { exact: true, role, visibleOnly: true, pierceShadow: true });
            const lIdx = loose.indexOf(el);
            if (lIdx === 0) {
              add({ text: name, exact: true, role });
            } else if (lIdx > 0 && lIdx < 5) {
              add({ text: name, exact: true, role, index: lIdx });
            }
          }
        } catch {
          // ignore
        }
      }

      const xp = buildRelativeXPath(el);
      if (xp) {
        try {
          const xpHits = queryXPath(xp, doc);
          const visHits = xpHits.filter((e) => isElementVisible(e));
          const pool = visHits.length > 0 ? visHits : xpHits;
          const idx = pool.indexOf(el);
          if (idx === 0) {
            add({ xpath: xp });
          } else if (idx > 0 && idx < 10) {
            add({ xpath: xp, index: idx });
          }
        } catch {
          // ignore
        }
      }

      return {
        locators: locators.slice(0, 4),
        sensitive: isSensitiveInput(el)
      };
    }

    function describeActionTarget(el, includeRect = false) {
      const info = describeElement(el, includeRect);
      const { locators, sensitive } = buildStableLocators(el);
      if (locators.length > 0) info.locators = locators;
      if (sensitive) info.sensitive = true;
      return info;
    }

    function buildSelectorHint(el) {
      if (!el || el.nodeType !== 1) return '';
      if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id)) {
        return `#${el.id}`;
      }
      const tag = el.tagName.toLowerCase();
      const testId = el.getAttribute('data-testid') || el.getAttribute('data-test');
      if (testId) return `${tag}[data-testid="${testId}"]`;
      const name = el.getAttribute('name');
      if (name) return `${tag}[name="${name}"]`;
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter((c) => c && !/^(active|open|show|focus|hover|selected)$/.test(c)).slice(0, 2)
        : [];
      return cls.length > 0 ? `${tag}.${cls.join('.')}` : tag;
    }

    function getElementValue(el) {
      const tag = el.tagName.toUpperCase();
      if (tag === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'password') return el.value ? `[${el.value.length} chars]` : '';
        return el.value ?? '';
      }
      if (tag === 'TEXTAREA') return el.value ?? '';
      if (tag === 'SELECT') {
        const selected = Array.from(el.selectedOptions || []).map((o) => normalizeText(o.textContent));
        return selected.length > 1 ? selected.join(', ') : (el.value ?? '');
      }
      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
        return normalizeText(el.innerText || el.textContent);
      }
      return undefined;
    }

    function describeElement(el, includeRect = true) {
      const ref = registerElement(el);
      const tag = el.tagName.toLowerCase();
      const role = getEffectiveRole(el);
      const info = {
        ref,
        tag,
        role,
        name: getAccessibleName(el)
      };

      if (tag === 'input') info.type = (el.type || 'text').toLowerCase();
      const val = getElementValue(el);
      if (val !== undefined && val !== '') info.value = truncateText(val, 200);
      if (tag === 'select') {
        info.selectedText = Array.from(el.selectedOptions || []).map((o) => normalizeText(o.textContent)).join(', ');
      }
      if (typeof el.checked === 'boolean' && (tag === 'input' && ['checkbox', 'radio'].includes(info.type))) {
        info.checked = el.checked;
      } else if (el.hasAttribute('aria-checked')) {
        info.checked = el.getAttribute('aria-checked') === 'true';
      }
      if (el.hasAttribute('aria-expanded')) info.expanded = el.getAttribute('aria-expanded') === 'true';
      if (el.hasAttribute('aria-selected')) info.selected = el.getAttribute('aria-selected') === 'true';
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') info.disabled = true;
      if (el.readOnly || el.getAttribute('aria-readonly') === 'true') info.readonly = true;
      if (el.required || el.getAttribute('aria-required') === 'true') info.required = true;
      if (tag === 'a' && el.href) info.href = el.href;
      if (isInShadowDom(el)) info.inShadowDom = true;
      info.selectorHint = buildSelectorHint(el);
      if (includeRect) info.rect = getRectInfo(el);
      return info;
    }

    function detectOverlays() {
      const candidates = [];
      const seen = new Set();
      const overlaySelector = [
        'dialog[open]',
        '[role="dialog"]',
        '[role="alertdialog"]',
        '[role="listbox"]',
        '[role="menu"]',
        '[role="tooltip"]',
        '[aria-modal="true"]',
        '.el-dialog',
        '.el-drawer',
        '.el-select-dropdown',
        '.el-cascader__dropdown',
        '.el-popper',
        '.el-dropdown-menu',
        '.ant-modal',
        '.ant-drawer',
        '.ant-select-dropdown',
        '.ant-cascader-menus',
        '.ant-dropdown',
        '.ant-popover',
        '.MuiDialog-root',
        '.MuiPopover-root',
        '.v-overlay__content',
        '[data-radix-popper-content-wrapper]'
      ].join(',');

      for (const el of deepQuerySelectorAll(overlaySelector, doc, true)) {
        if (seen.has(el) || !isElementVisible(el)) continue;
        seen.add(el);
        candidates.push(el);
      }

      // Also detect generic visible floating overlays (fixed/absolute with high z-index)
      walkElements(doc.body || doc.documentElement, (el) => {
        if (seen.has(el) || !isElementVisible(el)) return;
        const style = getComputedStyleSafe(el);
        if (!style) return;
        if (style.position === 'fixed' || style.position === 'absolute') {
          const z = parseInt(style.zIndex, 10);
          if (!Number.isNaN(z) && z >= 100) {
            const text = normalizeText(el.textContent);
            if (text.length > 0 && text.length < 15000) {
              const hasControls = el.querySelector('button, a, input, [role="option"], [role="menuitem"], li');
              if (hasControls) {
                seen.add(el);
                candidates.push(el);
              }
            }
          }
        }
      });

      // Keep top-level distinct overlays (skip an overlay if strictly inside another candidate of same kind)
      const filtered = candidates.filter((el) => {
        return !candidates.some((other) => other !== el && other.contains(el) && other.getAttribute('role') === el.getAttribute('role'));
      });

      return filtered.slice(0, 20).map((el) => {
        const ref = registerElement(el);
        const role = (el.getAttribute('role') || el.tagName.toLowerCase()).toLowerCase();
        const heading = el.querySelector('h1, h2, h3, .el-dialog__title, .ant-modal-title, .el-drawer__header, .ant-drawer-title');
        const optionNodes = Array.from(el.querySelectorAll(
          '[role="option"], [role="menuitem"], li, .el-select-dropdown__item, .ant-select-item-option, .el-cascader-node, .ant-cascader-menu-item'
        )).filter((n) => isElementVisible(n));

        const interactiveRefs = [];
        walkElements(el, (child) => {
          if (interactiveRefs.length >= 40) return false;
          if (child !== el && isInteractiveElement(child) && isElementVisible(child)) {
            interactiveRefs.push(registerElement(child));
          }
        });

        return {
          ref,
          kind: role,
          selectorHint: buildSelectorHint(el),
          title: heading ? normalizeText(heading.textContent) : '',
          text: truncateText(normalizeText(el.innerText || el.textContent), 600),
          options: optionNodes.slice(0, 50).map((opt) => ({
            ref: registerElement(opt),
            text: normalizeText(opt.innerText || opt.textContent),
            selected: opt.getAttribute('aria-selected') === 'true' || /\b(selected|is-selected|ant-select-item-option-selected)\b/.test(opt.className || '')
          })),
          interactiveRefs
        };
      });
    }

    function extractReadableText(rootEl) {
      const blocks = [];
      const blockTags = new Set([
        'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV',
        'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TR', 'DT', 'DD', 'BLOCKQUOTE', 'PRE', 'BR', 'HR'
      ]);
      const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD']);

      function traverse(node) {
        if (!node) return;
        if (node.nodeType === 3) {
          const txt = normalizeText(node.nodeValue);
          if (txt) blocks.push(txt);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.tagName.toUpperCase();
        if (skipTags.has(tag) || !isElementVisible(node)) return;

        const isBlock = blockTags.has(tag);
        if (isBlock && blocks.length > 0 && blocks[blocks.length - 1] !== '\n') {
          blocks.push('\n');
        }
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          const val = getElementValue(node);
          if (val) blocks.push(val);
        } else if (tag === 'SELECT') {
          const sel = Array.from(node.selectedOptions || []).map((o) => normalizeText(o.textContent)).filter(Boolean).join(', ');
          if (sel) blocks.push(sel);
        } else {
          if (node.shadowRoot) {
            for (const child of Array.from(node.shadowRoot.childNodes)) traverse(child);
          }
          for (const child of Array.from(node.childNodes)) traverse(child);
        }
        if (isBlock && blocks.length > 0 && blocks[blocks.length - 1] !== '\n') {
          blocks.push('\n');
        }
      }

      traverse(rootEl || doc.body || doc.documentElement);
      return blocks
        .join(' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    function extractMarkdownOutline(rootEl) {
      const lines = [];
      const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD']);

      function walk(el) {
        if (!el || el.nodeType !== 1) return;
        const tag = el.tagName.toUpperCase();
        if (skipTags.has(tag) || !isElementVisible(el)) return;

        if (/^H([1-6])$/.test(tag)) {
          const level = Number(tag[1]);
          const txt = normalizeText(el.innerText || el.textContent);
          if (txt) lines.push(`${'#'.repeat(level)} ${txt}`);
          return;
        }
        if (tag === 'TABLE') {
          const parsed = parseHtmlTable(el, 50);
          if (parsed.headers.length > 0) {
            lines.push('| ' + parsed.headers.join(' | ') + ' |');
            lines.push('| ' + parsed.headers.map(() => '---').join(' | ') + ' |');
          }
          for (const row of parsed.rows) {
            lines.push('| ' + row.join(' | ') + ' |');
          }
          return;
        }
        if (tag === 'LI') {
          const txt = normalizeText(el.innerText || el.textContent);
          if (txt) lines.push(`- ${txt}`);
          return;
        }
        if (tag === 'P' || tag === 'BLOCKQUOTE') {
          const txt = normalizeText(el.innerText || el.textContent);
          if (txt) lines.push(tag === 'BLOCKQUOTE' ? `> ${txt}` : txt);
          return;
        }
        if (tag === 'A' && el.href) {
          const txt = normalizeText(el.innerText || el.textContent);
          if (txt) lines.push(`[${txt}](${el.href})`);
          return;
        }

        if (el.shadowRoot) {
          for (const c of Array.from(el.shadowRoot.children)) walk(c);
        }
        for (const c of Array.from(el.children)) walk(c);
      }

      walk(rootEl || doc.body || doc.documentElement);
      return lines.join('\n');
    }

    function parseHtmlTable(tableEl, maxRows = 200) {
      const captionEl = tableEl.querySelector('caption');
      const caption = captionEl ? normalizeText(captionEl.textContent) : '';
      let headers = [];
      const theadRows = Array.from(tableEl.querySelectorAll('thead tr'));
      if (theadRows.length > 0) {
        headers = Array.from(theadRows[theadRows.length - 1].querySelectorAll('th, td'))
          .map((c) => normalizeText(c.innerText || c.textContent));
      }

      const bodyRows = Array.from(tableEl.querySelectorAll('tbody tr'));
      const rawRows = bodyRows.length > 0 ? bodyRows : Array.from(tableEl.querySelectorAll('tr'));
      const rows = [];
      for (const tr of rawRows) {
        if (theadRows.includes(tr)) continue;
        const cells = Array.from(tr.querySelectorAll('th, td')).map((c) => normalizeText(c.innerText || c.textContent));
        if (cells.length === 0) continue;
        if (headers.length === 0 && tr.querySelectorAll('th').length === cells.length) {
          headers = cells;
          continue;
        }
        if (rows.length < maxRows) rows.push(cells);
      }

      return {
        ref: registerElement(tableEl),
        caption,
        headers,
        rows,
        totalRows: Math.max(rows.length, rawRows.length - theadRows.length),
        truncated: rawRows.length - theadRows.length > maxRows
      };
    }

    function extractTables(rootEl, maxRows = 200) {
      const tables = [];
      const tableEls = [];
      if (rootEl && rootEl.nodeType === 1 && rootEl.tagName?.toUpperCase() === 'TABLE') {
        tableEls.push(rootEl);
      }
      for (const t of deepQuerySelectorAll('table', rootEl, true)) {
        if (!tableEls.includes(t)) tableEls.push(t);
      }
      for (const t of tableEls) {
        if (!isElementVisible(t)) continue;
        const parsed = parseHtmlTable(t, maxRows);
        if (parsed.headers.length > 0 || parsed.rows.length > 0) {
          tables.push(parsed);
        }
      }
      const gridEls = [];
      if (rootEl && rootEl.nodeType === 1 && ['table', 'grid'].includes((rootEl.getAttribute?.('role') || '').toLowerCase())) {
        gridEls.push(rootEl);
      }
      for (const g of deepQuerySelectorAll('[role="table"], [role="grid"]', rootEl, true)) {
        if (!gridEls.includes(g)) gridEls.push(g);
      }
      for (const grid of gridEls) {
        if (grid.tagName.toUpperCase() === 'TABLE' || !isElementVisible(grid)) continue;
        const headers = Array.from(grid.querySelectorAll('[role="columnheader"]')).map((c) => normalizeText(c.textContent));
        const rowEls = Array.from(grid.querySelectorAll('[role="row"]'));
        const rows = [];
        for (const r of rowEls) {
          const cells = Array.from(r.querySelectorAll('[role="cell"], [role="gridcell"]')).map((c) => normalizeText(c.textContent));
          if (cells.length > 0 && rows.length < maxRows) rows.push(cells);
        }
        if (headers.length > 0 || rows.length > 0) {
          tables.push({
            ref: registerElement(grid),
            caption: grid.getAttribute('aria-label') || '',
            headers,
            rows,
            totalRows: rows.length,
            truncated: false
          });
        }
      }
      return tables;
    }

    function extractForms(rootEl) {
      const controls = [];
      const controlSelector = 'input, textarea, select, [contenteditable="true"], [role="combobox"], [role="checkbox"], [role="switch"], [role="radio"], [role="slider"]';
      for (const el of deepQuerySelectorAll(controlSelector, rootEl, true)) {
        if (el.tagName.toUpperCase() === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') continue;
        if (!isElementVisible(el)) continue;
        const item = describeElement(el, false);
        item.id = el.id || undefined;
        item.nameAttr = el.getAttribute('name') || undefined;
        item.placeholder = el.getAttribute('placeholder') || undefined;
        if (el.tagName.toUpperCase() === 'SELECT') {
          item.multiple = Boolean(el.multiple);
          item.options = Array.from(el.options || []).map((opt, idx) => ({
            index: idx,
            value: opt.value,
            text: normalizeText(opt.textContent),
            selected: opt.selected,
            disabled: opt.disabled
          }));
        }
        controls.push(item);
      }
      return controls;
    }

    function extractIframes(rootEl, maxIframes = 50) {
      const iframes = [];
      for (const el of deepQuerySelectorAll('iframe', rootEl, true)) {
        if (iframes.length >= maxIframes) break;
        const item = {
          ref: registerElement(el),
          id: el.id || '',
          name: el.getAttribute('name') || '',
          title: el.getAttribute('title') || '',
          src: el.getAttribute('src') || '',
          resolvedSrc: el.src || '',
          visible: isElementVisible(el),
          rect: getRectInfo(el)
        };
        const sandbox = el.getAttribute('sandbox');
        if (sandbox !== null) item.sandbox = sandbox;
        const allow = el.getAttribute('allow');
        if (allow) item.allow = truncateText(allow, 200);
        iframes.push(item);
      }
      return iframes;
    }

    function snapshot(params = {}) {
      const maxElements = Math.min(2000, Math.max(10, Number(params.maxElements) || 250));
      const visibleOnly = params.visibleOnly !== false;
      const rootEl = params.rootSelector
        ? (deepQuerySelectorAll(params.rootSelector, doc, true)[0] || null)
        : (doc.body || doc.documentElement);

      if (params.rootSelector && !rootEl) {
        return { ok: false, code: 'NOT_FOUND', error: `rootSelector not found: ${params.rootSelector}` };
      }

      const elements = [];
      let totalInteractive = 0;

      walkElements(rootEl, (el) => {
        if (visibleOnly && !isElementVisible(el)) return;
        const interactive = isInteractiveElement(el);
        const tag = el.tagName.toUpperCase();
        const isHeading = /^H[1-6]$/.test(tag);
        if (!interactive && !isHeading) return;
        totalInteractive += 1;
        if (elements.length < maxElements) {
          elements.push(describeElement(el, true));
        }
      }, { pierceShadow: params.pierceShadow !== false });

      const activeEl = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
      const overlays = detectOverlays();
      const iframes = extractIframes(rootEl);
      const scrollEl = doc.scrollingElement || doc.documentElement || doc.body;

      const data = {
        url: win.location?.href || '',
        title: doc.title || '',
        readyState: doc.readyState || '',
        visibilityState: doc.visibilityState || 'unknown',
        hasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
        viewport: {
          width: win.innerWidth || 0,
          height: win.innerHeight || 0
        },
        scroll: {
          x: Math.round(win.scrollX || scrollEl?.scrollLeft || 0),
          y: Math.round(win.scrollY || scrollEl?.scrollTop || 0),
          scrollWidth: Math.round(scrollEl?.scrollWidth || 0),
          scrollHeight: Math.round(scrollEl?.scrollHeight || 0)
        },
        activeElementRef: activeEl ? registerElement(activeEl) : null,
        overlays,
        elementCount: elements.length,
        totalInteractive,
        truncated: totalInteractive > elements.length,
        elements
      };

      if (iframes.length > 0) {
        data.iframes = iframes;
      }

      if (params.includeTextOutline) {
        data.textOutline = truncateText(extractReadableText(rootEl), Number(params.maxTextChars) || 4000);
      }

      return { ok: true, data };
    }

    function getPageData(params = {}) {
      const rootEl = params.selector
        ? (deepQuerySelectorAll(params.selector, doc, true)[0] || null)
        : (doc.body || doc.documentElement);

      if (params.selector && !rootEl) {
        return { ok: false, code: 'NOT_FOUND', error: `Selector not found: ${params.selector}` };
      }

      const requested = Array.isArray(params.sections) && params.sections.length > 0
        ? new Set(params.sections)
        : new Set(['meta', 'text', 'forms', 'tables', 'links', 'overlays']);

      const offset = Math.max(0, Number(params.offset) || 0);
      const maxChars = Math.min(200000, Math.max(500, Number(params.maxChars) || 20000));
      const data = {
        url: win.location?.href || '',
        title: doc.title || ''
      };

      if (requested.has('meta')) {
        const desc = doc.querySelector('meta[name="description"]')?.getAttribute('content') || '';
        const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
        const scrollEl = doc.scrollingElement || doc.documentElement || doc.body;
        data.meta = {
          readyState: doc.readyState || '',
          visibilityState: doc.visibilityState || 'unknown',
          hasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
          lang: doc.documentElement?.lang || '',
          description: desc,
          canonical,
          viewport: { width: win.innerWidth || 0, height: win.innerHeight || 0 },
          scroll: {
            x: Math.round(win.scrollX || scrollEl?.scrollLeft || 0),
            y: Math.round(win.scrollY || scrollEl?.scrollTop || 0),
            scrollWidth: Math.round(scrollEl?.scrollWidth || 0),
            scrollHeight: Math.round(scrollEl?.scrollHeight || 0)
          }
        };
      }

      if (requested.has('text')) {
        const fullText = extractReadableText(rootEl);
        const slice = fullText.slice(offset, offset + maxChars);
        data.text = {
          content: slice,
          offset,
          returnedChars: slice.length,
          totalChars: fullText.length,
          hasMore: offset + slice.length < fullText.length,
          nextOffset: offset + slice.length < fullText.length ? offset + slice.length : null
        };
      }

      if (requested.has('markdown')) {
        const md = extractMarkdownOutline(rootEl);
        const slice = md.slice(offset, offset + maxChars);
        data.markdown = {
          content: slice,
          offset,
          returnedChars: slice.length,
          totalChars: md.length,
          hasMore: offset + slice.length < md.length,
          nextOffset: offset + slice.length < md.length ? offset + slice.length : null
        };
      }

      if (requested.has('forms')) {
        data.forms = extractForms(rootEl);
      }

      if (requested.has('tables')) {
        data.tables = extractTables(rootEl, Number(params.maxTableRows) || 200);
      }

      if (requested.has('links')) {
        const maxLinks = Math.min(1000, Number(params.maxLinks) || 200);
        const links = [];
        const seenHref = new Set();
        for (const a of deepQuerySelectorAll('a[href]', rootEl, true)) {
          if (links.length >= maxLinks) break;
          if (!isElementVisible(a)) continue;
          const text = normalizeText(a.innerText || a.textContent || a.getAttribute('aria-label'));
          const key = `${a.href}::${text}`;
          if (seenHref.has(key)) continue;
          seenHref.add(key);
          links.push({ ref: registerElement(a), text: truncateText(text, 120), href: a.href });
        }
        data.links = links;
      }

      if (requested.has('images')) {
        const maxImages = Math.min(500, Number(params.maxImages) || 100);
        const images = [];
        for (const img of deepQuerySelectorAll('img', rootEl, true)) {
          if (images.length >= maxImages) break;
          if (!isElementVisible(img)) continue;
          images.push({
            alt: img.alt || '',
            src: img.currentSrc || img.src || '',
            width: img.naturalWidth || img.width || 0,
            height: img.naturalHeight || img.height || 0
          });
        }
        data.images = images;
      }

      if (requested.has('overlays')) {
        data.overlays = detectOverlays();
      }

      if (requested.has('iframes')) {
        data.iframes = extractIframes(rootEl);
      } else if (requested.has('meta')) {
        const iframes = extractIframes(rootEl);
        if (iframes.length > 0) data.iframes = iframes;
      }

      if (params.includeHtml || requested.has('html')) {
        const htmlOffset = Math.max(0, Number(params.htmlOffset) || 0);
        const maxHtmlChars = Math.min(300000, Math.max(500, Number(params.maxHtmlChars) || 30000));
        const rawHtml = rootEl ? rootEl.outerHTML : '';
        const slice = rawHtml.slice(htmlOffset, htmlOffset + maxHtmlChars);
        data.html = {
          content: slice,
          offset: htmlOffset,
          returnedChars: slice.length,
          totalChars: rawHtml.length,
          hasMore: htmlOffset + slice.length < rawHtml.length,
          nextOffset: htmlOffset + slice.length < rawHtml.length ? htmlOffset + slice.length : null
        };
      }

      return { ok: true, data };
    }

    function findByText(text, options = {}) {
      const target = normalizeText(text);
      if (!target) return [];
      const exact = Boolean(options.exact);
      const roleFilter = options.role ? options.role.toLowerCase() : null;
      const tagFilter = options.tag ? options.tag.toUpperCase() : null;
      const visibleOnly = options.visibleOnly !== false;
      const root = options.root || doc.body || doc.documentElement;
      const matches = [];

      walkElements(root, (el) => {
        if (visibleOnly && !isElementVisible(el)) return;
        if (tagFilter && el.tagName.toUpperCase() !== tagFilter) return;
        if (roleFilter && getEffectiveRole(el) !== roleFilter) return;

        const ownName = getAccessibleName(el);
        const rawText = normalizeText(el.innerText || el.textContent);
        const hit = exact
          ? (ownName === target || rawText === target)
          : (ownName.toLowerCase().includes(target.toLowerCase()) || rawText.toLowerCase().includes(target.toLowerCase()));
        if (hit) matches.push(el);
      }, { pierceShadow: options.pierceShadow !== false });

      // Prefer deepest matching leaf/interactive elements over outer wrapper containers
      const leafMatches = matches.filter((el) => !matches.some((other) => other !== el && el.contains(other)));
      const ordered = leafMatches.length > 0 ? leafMatches : matches;
      ordered.sort((a, b) => {
        const ia = isInteractiveElement(a) ? 0 : 1;
        const ib = isInteractiveElement(b) ? 0 : 1;
        if (ia !== ib) return ia - ib;
        return normalizeText(a.textContent).length - normalizeText(b.textContent).length;
      });
      return ordered;
    }

    function resolveTarget(params = {}, prefix = '') {
      const key = (name) => prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name;
      const locatorsKey = prefix ? `${prefix}Locators` : 'locators';
      const candidateLocators = Array.isArray(params[locatorsKey]) ? params[locatorsKey] : null;
      const ref = params[key('ref')];
      const selector = params[key('selector')];
      const xpath = params[key('xpath')];
      const text = params[key('text')];
      const index = Number(params[key('index')]) || 0;
      const visibleOnly = params.visibleOnly !== false;
      const pierceShadow = params.pierceShadow !== false;

      if (candidateLocators && candidateLocators.length > 0 && !ref && !selector && !xpath && !text) {
        const errors = [];
        for (const loc of candidateLocators) {
          if (!loc || typeof loc !== 'object') continue;
          const merged = {
            visibleOnly,
            pierceShadow,
            ...loc
          };
          const attempt = resolveTarget(merged, '');
          if (attempt.ok) {
            return { ...attempt, matchedLocator: loc };
          }
          if (attempt.error) errors.push(attempt.error);
        }
        return {
          ok: false,
          code: 'NOT_FOUND',
          error: `None of ${candidateLocators.length} locators matched (${errors.slice(0, 3).join('; ')})`
        };
      }

      if (ref) {
        const el = getElementByRef(ref);
        if (!el) {
          return { ok: false, code: 'STALE_REF', error: `Element ref "${ref}" not found or detached. Run browser_snapshot again.` };
        }
        return { ok: true, element: el };
      }

      if (selector) {
        const list = deepQuerySelectorAll(selector, doc, pierceShadow);
        const filtered = visibleOnly ? list.filter((e) => isElementVisible(e)) : list;
        const pool = filtered.length > 0 ? filtered : list;
        const el = pool[index];
        if (!el) {
          return { ok: false, code: 'NOT_FOUND', error: `No element matched selector: ${selector}` };
        }
        return { ok: true, element: el };
      }

      if (xpath) {
        const list = queryXPath(xpath, doc);
        const filtered = visibleOnly ? list.filter((e) => isElementVisible(e)) : list;
        const pool = filtered.length > 0 ? filtered : list;
        const el = pool[index];
        if (!el) {
          return { ok: false, code: 'NOT_FOUND', error: `No element matched XPath: ${xpath}` };
        }
        return { ok: true, element: el };
      }

      if (text) {
        const list = findByText(text, {
          exact: Boolean(params.exact),
          role: params.role,
          tag: params.tag,
          visibleOnly,
          pierceShadow
        });
        const el = list[index];
        if (!el) {
          return { ok: false, code: 'NOT_FOUND', error: `No element matched text: "${text}"` };
        }
        return { ok: true, element: el };
      }

      const xKey = prefix === 'target' ? 'toX' : (prefix === 'source' ? 'fromX' : 'x');
      const yKey = prefix === 'target' ? 'toY' : (prefix === 'source' ? 'fromY' : 'y');
      if (typeof params[xKey] === 'number' && typeof params[yKey] === 'number') {
        const el = deepElementFromPoint(params[xKey], params[yKey]);
        if (!el) {
          return { ok: false, code: 'NOT_FOUND', error: `No element at point (${params[xKey]}, ${params[yKey]})` };
        }
        return { ok: true, element: el, point: { x: params[xKey], y: params[yKey] } };
      }

      return { ok: false, code: 'INVALID_TARGET', error: 'Specify one of: ref, selector, xpath, text, or x/y coordinates.' };
    }

    function query(params = {}) {
      const maxResults = Math.min(500, Math.max(1, Number(params.maxResults) || 50));
      const visibleOnly = params.visibleOnly === true;
      const pierceShadow = params.pierceShadow !== false;
      let list = [];

      if (params.selector) {
        list = deepQuerySelectorAll(params.selector, doc, pierceShadow);
      } else if (params.xpath) {
        list = queryXPath(params.xpath, doc);
      } else if (params.text) {
        list = findByText(params.text, {
          exact: Boolean(params.exact),
          role: params.role,
          tag: params.tag,
          visibleOnly,
          pierceShadow
        });
      } else if (params.role) {
        walkElements(doc.body || doc.documentElement, (el) => {
          if (getEffectiveRole(el) === params.role.toLowerCase()) list.push(el);
        }, { pierceShadow });
      } else {
        return { ok: false, code: 'INVALID_PARAMS', error: 'query requires selector, xpath, text, or role' };
      }

      if (visibleOnly) {
        list = list.filter((e) => isElementVisible(e));
      }

      const includeHtml = Boolean(params.includeHtml);
      const matches = list.slice(0, maxResults).map((el) => {
        const attrs = {};
        for (const a of Array.from(el.attributes || [])) {
          attrs[a.name] = truncateText(a.value, 200);
        }
        const item = {
          ...describeElement(el, true),
          visible: isElementVisible(el),
          text: truncateText(normalizeText(el.innerText || el.textContent), 300),
          attributes: attrs
        };
        if (includeHtml) {
          item.outerHTML = truncateText(el.outerHTML || '', 1500);
        }
        return item;
      });

      return { ok: true, data: { totalMatched: list.length, matches } };
    }

    function sleep(ms) {
      return new Promise((r) => setTimeout(r, ms));
    }

    function getElementCenter(el, explicitPoint) {
      if (explicitPoint) return explicitPoint;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2)
      };
    }

    function dispatchPointerAndMouse(el, type, opts = {}) {
      const MouseEventCtor = win.MouseEvent || globalScope.MouseEvent;
      const PointerEventCtor = win.PointerEvent || MouseEventCtor;
      const isPointer = type.startsWith('pointer');
      const Ctor = isPointer ? PointerEventCtor : MouseEventCtor;
      const init = {
        bubbles: !['mouseenter', 'mouseleave', 'pointerenter', 'pointerleave'].includes(type),
        cancelable: true,
        composed: true,
        view: win,
        clientX: opts.x ?? 0,
        clientY: opts.y ?? 0,
        button: opts.button ?? 0,
        buttons: opts.buttons ?? (opts.button === 2 ? 2 : 1),
        detail: opts.detail ?? 1,
        ctrlKey: Boolean(opts.ctrl),
        shiftKey: Boolean(opts.shift),
        altKey: Boolean(opts.alt),
        metaKey: Boolean(opts.meta)
      };
      if (isPointer) {
        init.pointerId = 1;
        init.pointerType = 'mouse';
        init.isPrimary = true;
      }
      el.dispatchEvent(new Ctor(type, init));
    }

    function performClickOnElement(el, options = {}) {
      if (options.scrollIntoView !== false && typeof el.scrollIntoView === 'function') {
        try {
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        } catch {
          el.scrollIntoView();
        }
      }

      const pt = getElementCenter(el, options.point);
      const btnMap = { left: 0, middle: 1, right: 2 };
      const buttonCode = btnMap[options.button || 'left'] ?? 0;
      const clickCount = options.clickCount === 2 ? 2 : 1;
      const mod = options.modifiers || {};
      const base = {
        x: pt.x,
        y: pt.y,
        button: buttonCode,
        ctrl: mod.ctrl,
        shift: mod.shift,
        alt: mod.alt,
        meta: mod.meta
      };

      dispatchPointerAndMouse(el, 'pointerover', { ...base, buttons: 0 });
      dispatchPointerAndMouse(el, 'mouseover', { ...base, buttons: 0 });
      dispatchPointerAndMouse(el, 'pointerenter', { ...base, buttons: 0 });
      dispatchPointerAndMouse(el, 'mouseenter', { ...base, buttons: 0 });
      dispatchPointerAndMouse(el, 'pointermove', { ...base, buttons: 0 });
      dispatchPointerAndMouse(el, 'mousemove', { ...base, buttons: 0 });

      if (buttonCode === 2) {
        dispatchPointerAndMouse(el, 'pointerdown', { ...base, buttons: 2 });
        dispatchPointerAndMouse(el, 'mousedown', { ...base, buttons: 2 });
        dispatchPointerAndMouse(el, 'pointerup', { ...base, buttons: 0 });
        dispatchPointerAndMouse(el, 'mouseup', { ...base, buttons: 0 });
        dispatchPointerAndMouse(el, 'contextmenu', { ...base, buttons: 0 });
        return pt;
      }

      const hasModifiers = Boolean(mod.ctrl || mod.shift || mod.alt || mod.meta);
      for (let i = 1; i <= clickCount; i++) {
        dispatchPointerAndMouse(el, 'pointerdown', { ...base, detail: i, buttons: 1 });
        dispatchPointerAndMouse(el, 'mousedown', { ...base, detail: i, buttons: 1 });
        if (i === 1 && typeof el.focus === 'function') {
          try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
        dispatchPointerAndMouse(el, 'pointerup', { ...base, detail: i, buttons: 0 });
        dispatchPointerAndMouse(el, 'mouseup', { ...base, detail: i, buttons: 0 });
        if (buttonCode === 0 && clickCount === 1 && !hasModifiers && typeof el.click === 'function') {
          el.click();
        } else {
          dispatchPointerAndMouse(el, 'click', { ...base, detail: i, buttons: 0 });
        }
      }
      if (clickCount === 2) {
        dispatchPointerAndMouse(el, 'dblclick', { ...base, detail: 2, buttons: 0 });
      }
      return pt;
    }

    async function click(params = {}) {
      const resolved = resolveTarget(params);
      if (!resolved.ok) return resolved;

      const beforeUrl = win.location?.href || '';
      const beforeOverlayRefs = Array.from(new Set(detectOverlays().map((o) => o.ref)));
      const beforeOverlaySet = new Set(beforeOverlayRefs);

      const pt = performClickOnElement(resolved.element, {
        button: params.button,
        clickCount: params.clickCount,
        modifiers: params.modifiers,
        scrollIntoView: params.scrollIntoView,
        point: resolved.point
      });

      const waitAfterMs = typeof params.waitAfterMs === 'number' ? Math.min(15000, Math.max(0, params.waitAfterMs)) : 120;
      if (waitAfterMs > 0) await sleep(waitAfterMs);

      const currentUrl = win.location?.href || '';
      const afterOverlays = detectOverlays();
      const newOverlays = afterOverlays.filter((o) => !beforeOverlaySet.has(o.ref));

      const data = {
        clicked: true,
        point: pt,
        target: describeActionTarget(resolved.element, false),
        urlChanged: currentUrl !== beforeUrl,
        currentUrl,
        newOverlays
      };
      if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
      if (params._returnBeforeState) {
        data._beforeUrl = beforeUrl;
        data._beforeOverlayRefs = beforeOverlayRefs;
      }
      return { ok: true, data };
    }

    function setNativeValue(el, value) {
      const tag = el.tagName.toUpperCase();
      const proto = tag === 'TEXTAREA'
        ? win.HTMLTextAreaElement?.prototype
        : tag === 'INPUT'
          ? win.HTMLInputElement?.prototype
          : null;
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      const lastValue = el.value;
      if (descriptor && typeof descriptor.set === 'function') {
        descriptor.set.call(el, value);
      } else {
        el.value = value;
      }
      // Notify React controlled input value tracker if present
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(lastValue);
      }
    }

    function findEditableTarget(el) {
      if (!el) return null;
      const tag = el.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
        return el;
      }
      const nested = el.querySelector('input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), [contenteditable="true"]');
      return nested || el;
    }

    function dispatchKeySequence(el, key, modifiers = {}) {
      const KeyboardEventCtor = win.KeyboardEvent || globalScope.KeyboardEvent;
      const keyMap = {
        Enter: { code: 'Enter', keyCode: 13 },
        Escape: { code: 'Escape', keyCode: 27 },
        Tab: { code: 'Tab', keyCode: 9 },
        Backspace: { code: 'Backspace', keyCode: 8 },
        Delete: { code: 'Delete', keyCode: 46 },
        Space: { code: 'Space', keyCode: 32, key: ' ' },
        ' ': { code: 'Space', keyCode: 32, key: ' ' },
        ArrowUp: { code: 'ArrowUp', keyCode: 38 },
        ArrowDown: { code: 'ArrowDown', keyCode: 40 },
        ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
        ArrowRight: { code: 'ArrowRight', keyCode: 39 },
        Home: { code: 'Home', keyCode: 36 },
        End: { code: 'End', keyCode: 35 },
        PageUp: { code: 'PageUp', keyCode: 33 },
        PageDown: { code: 'PageDown', keyCode: 34 }
      };
      const mapped = keyMap[key] || {
        code: key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key,
        keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
        key
      };
      const init = {
        key: mapped.key || key,
        code: mapped.code,
        keyCode: mapped.keyCode,
        which: mapped.keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        ctrlKey: Boolean(modifiers.ctrl),
        shiftKey: Boolean(modifiers.shift),
        altKey: Boolean(modifiers.alt),
        metaKey: Boolean(modifiers.meta)
      };

      const downEv = new KeyboardEventCtor('keydown', init);
      const notPrevented = el.dispatchEvent(downEv);
      if (key.length === 1 || key === 'Enter' || key === 'Space') {
        el.dispatchEvent(new KeyboardEventCtor('keypress', init));
      }
      el.dispatchEvent(new KeyboardEventCtor('keyup', init));
      return notPrevented;
    }

    async function fill(params = {}) {
      const resolved = resolveTarget(params);
      if (!resolved.ok) return resolved;

      const el = findEditableTarget(resolved.element);
      const tag = el.tagName.toUpperCase();
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable || el.getAttribute('contenteditable') === 'true';
      if (!isEditable) {
        return { ok: false, code: 'NOT_EDITABLE', error: `Target element <${tag.toLowerCase()}> is not editable` };
      }

      const mode = params.mode || 'set'; // 'set' | 'type' | 'append'
      const text = String(params.value ?? '');
      const clear = params.clear !== false && mode !== 'append';
      const delayMs = Math.min(200, Math.max(0, Number(params.delayMs) || (mode === 'type' ? 20 : 0)));

      if (typeof el.scrollIntoView === 'function') {
        try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch { /* ignore */ }
      }
      if (typeof el.focus === 'function') el.focus();

      const EventCtor = win.Event || globalScope.Event;
      const InputEventCtor = win.InputEvent || EventCtor;

      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
        const nextText = clear ? text : ((el.innerText || el.textContent || '') + text);
        el.textContent = nextText;
        el.dispatchEvent(new InputEventCtor('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
        el.dispatchEvent(new EventCtor('change', { bubbles: true }));
      } else if (mode === 'type') {
        let current = clear ? '' : (el.value || '');
        if (clear) {
          setNativeValue(el, '');
          el.dispatchEvent(new InputEventCtor('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
        }
        for (const ch of text) {
          dispatchKeySequence(el, ch);
          current += ch;
          setNativeValue(el, current);
          el.dispatchEvent(new InputEventCtor('input', { bubbles: true, composed: true, data: ch, inputType: 'insertText' }));
          if (delayMs > 0) await sleep(delayMs);
        }
        el.dispatchEvent(new EventCtor('change', { bubbles: true }));
      } else {
        const nextVal = clear ? text : ((el.value || '') + text);
        setNativeValue(el, nextVal);
        el.dispatchEvent(new InputEventCtor('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
        el.dispatchEvent(new EventCtor('change', { bubbles: true }));
      }

      if (params.pressEnter) {
        const notPrevented = dispatchKeySequence(el, 'Enter');
        if (notPrevented && el.form && typeof el.form.requestSubmit === 'function') {
          try { el.form.requestSubmit(); } catch { /* ignore */ }
        }
      }
      if (params.blur && typeof el.blur === 'function') {
        el.blur();
      }

      const data = {
        filled: true,
        mode,
        target: describeActionTarget(el, false),
        value: getElementValue(el),
        currentUrl: win.location?.href || ''
      };
      if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
      return { ok: true, data };
    }

    function findDropdownOptionInDOM(optionText, exact, preferredContainers = []) {
      const target = normalizeText(optionText).toLowerCase();
      const optionSelector = [
        '[role="option"]',
        '[role="menuitem"]',
        '[role="treeitem"]',
        '.el-select-dropdown__item',
        '.ant-select-item-option',
        '.el-cascader-node',
        '.ant-cascader-menu-item',
        '.el-dropdown-menu__item',
        '.ant-dropdown-menu-item',
        'li'
      ].join(',');

      const searchIn = (containers) => {
        const hits = [];
        for (const container of containers) {
          if (!container || !isElementVisible(container)) continue;
          const nodes = deepQuerySelectorAll(optionSelector, container, true);
          for (const node of nodes) {
            if (!isElementVisible(node)) continue;
            if (node.getAttribute('aria-disabled') === 'true' || /\b(is-disabled|ant-select-item-option-disabled)\b/.test(node.className || '')) {
              continue;
            }
            const txt = normalizeText(node.innerText || node.textContent).toLowerCase();
            if (!txt) continue;
            const matched = exact ? txt === target : txt.includes(target);
            if (matched) hits.push(node);
          }
        }
        hits.sort((a, b) => {
          const ta = normalizeText(a.textContent).toLowerCase();
          const tb = normalizeText(b.textContent).toLowerCase();
          const ea = ta === target ? 0 : 1;
          const eb = tb === target ? 0 : 1;
          if (ea !== eb) return ea - eb;
          return ta.length - tb.length;
        });
        return hits[0] || null;
      };

      if (preferredContainers.length > 0) {
        const hit = searchIn(preferredContainers);
        if (hit) return hit;
      }

      // Fallback: search all visible overlays, then full document
      const overlays = detectOverlays().map((o) => getElementByRef(o.ref)).filter(Boolean);
      const overlayHit = searchIn(overlays);
      if (overlayHit) return overlayHit;

      return searchIn([doc.body || doc.documentElement]);
    }

    async function select(params = {}) {
      const resolved = resolveTarget(params);
      if (!resolved.ok) return resolved;

      const el = resolved.element;
      const EventCtor = win.Event || globalScope.Event;

      // Path 1: Native <select>
      const nativeSelect = el.tagName.toUpperCase() === 'SELECT'
        ? el
        : (el.querySelector && el.querySelector('select'));
      const hasCustomPath = Array.isArray(params.optionPath) && params.optionPath.length > 0;

      if (nativeSelect && !hasCustomPath && !params.forceDynamic) {
        const options = Array.from(nativeSelect.options || []);
        const wantValues = Array.isArray(params.values)
          ? params.values.map(String)
          : (params.value !== undefined ? [String(params.value)] : []);
        const wantLabels = Array.isArray(params.labels)
          ? params.labels.map(normalizeText)
          : (params.optionText !== undefined ? [normalizeText(params.optionText)] : (params.label !== undefined ? [normalizeText(params.label)] : []));
        const wantIndex = typeof params.optionIndex === 'number' ? params.optionIndex : null;

        let matchedOptions = [];
        if (wantIndex !== null && options[wantIndex]) {
          matchedOptions = [options[wantIndex]];
        } else if (wantValues.length > 0) {
          matchedOptions = options.filter((o) => wantValues.includes(o.value));
        } else if (wantLabels.length > 0) {
          const exact = Boolean(params.exact);
          matchedOptions = options.filter((o) => {
            const txt = normalizeText(o.textContent).toLowerCase();
            return wantLabels.some((lbl) => exact ? txt === lbl.toLowerCase() : txt.includes(lbl.toLowerCase()));
          });
        }

        if (matchedOptions.length === 0) {
          return {
            ok: false,
            code: 'OPTION_NOT_FOUND',
            error: `No matching option in <select>. Available: ${options.map((o) => `${o.value} (${normalizeText(o.textContent)})`).slice(0, 20).join(', ')}`
          };
        }

        if (nativeSelect.multiple) {
          for (const opt of options) opt.selected = matchedOptions.includes(opt);
        } else {
          nativeSelect.value = matchedOptions[0].value;
          matchedOptions[0].selected = true;
        }
        nativeSelect.dispatchEvent(new EventCtor('input', { bubbles: true }));
        nativeSelect.dispatchEvent(new EventCtor('change', { bubbles: true }));

        const data = {
          selected: true,
          mode: 'native-select',
          target: describeActionTarget(nativeSelect, false),
          selectedValues: matchedOptions.map((o) => o.value),
          selectedLabels: matchedOptions.map((o) => normalizeText(o.textContent)),
          currentUrl: win.location?.href || ''
        };
        if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
        return { ok: true, data };
      }

      // Path 2: Dynamic custom dropdown / combobox / cascader / popup-picker
      const stepsToPick = hasCustomPath
        ? params.optionPath
        : (params.optionText !== undefined
          ? [String(params.optionText)]
          : (params.label !== undefined
            ? [String(params.label)]
            : (params.value !== undefined ? [String(params.value)] : [])));

      if (stepsToPick.length === 0) {
        return { ok: false, code: 'INVALID_PARAMS', error: 'select requires optionText, optionPath, value, label, or optionIndex' };
      }

      const timeoutMs = Math.min(120000, Math.max(500, Number(params.timeoutMs) || 4000));
      const beforeOverlayRefs = new Set(detectOverlays().map((o) => o.ref));

      performClickOnElement(el, { scrollIntoView: true });
      await sleep(100);

      // Optional search text for filterable comboboxes/selects
      if (params.searchText) {
        const searchInput = (el.tagName.toUpperCase() === 'INPUT' ? el : null)
          || el.querySelector?.('input:not([type="hidden"]):not([readonly])')
          || (doc.activeElement && doc.activeElement.tagName?.toUpperCase() === 'INPUT' ? doc.activeElement : null);
        if (searchInput) {
          setNativeValue(searchInput, String(params.searchText));
          searchInput.dispatchEvent(new EventCtor('input', { bubbles: true }));
          await sleep(150);
        }
      }

      const pickedSteps = [];
      for (const stepText of stepsToPick) {
        const deadline = Date.now() + timeoutMs;
        let optionEl = null;

        while (Date.now() < deadline) {
          const currentOverlays = detectOverlays();
          const newOverlayEls = currentOverlays
            .filter((o) => !beforeOverlayRefs.has(o.ref))
            .map((o) => getElementByRef(o.ref))
            .filter(Boolean);

          optionEl = findDropdownOptionInDOM(stepText, Boolean(params.exact), newOverlayEls);
          if (optionEl) break;
          await sleep(80);
        }

        if (!optionEl) {
          return {
            ok: false,
            code: 'OPTION_NOT_FOUND',
            error: `Dynamic option "${stepText}" did not appear within ${timeoutMs}ms`,
            data: { pickedSteps, openOverlays: detectOverlays() }
          };
        }

        performClickOnElement(optionEl, { scrollIntoView: true });
        pickedSteps.push({
          requested: stepText,
          clickedText: normalizeText(optionEl.innerText || optionEl.textContent),
          ref: registerElement(optionEl)
        });
        await sleep(120);
      }

      const data = {
        selected: true,
        mode: 'dynamic-popup',
        target: describeActionTarget(el, false),
        pickedSteps,
        currentText: normalizeText(el.innerText || el.textContent || getElementValue(el)),
        openOverlays: detectOverlays(),
        currentUrl: win.location?.href || ''
      };
      if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
      return { ok: true, data };
    }

    async function check(params = {}) {
      const resolved = resolveTarget(params);
      if (!resolved.ok) return resolved;

      const desired = params.checked !== false;
      let el = resolved.element;
      const nativeCheck = el.tagName.toUpperCase() === 'INPUT' && ['checkbox', 'radio'].includes((el.type || '').toLowerCase())
        ? el
        : el.querySelector?.('input[type="checkbox"], input[type="radio"]');

      if (nativeCheck) {
        const wrapperEl = resolved.element;
        const hiddenNative = wrapperEl !== nativeCheck && !isElementVisible(nativeCheck);
        el = nativeCheck;
        const current = Boolean(el.checked);
        if (current !== desired) {
          if (hiddenNative) {
            performClickOnElement(wrapperEl, { scrollIntoView: true });
            await sleep(40);
          }
          if (Boolean(el.checked) !== desired) {
            performClickOnElement(el, { scrollIntoView: true });
          }
          if (Boolean(el.checked) !== desired) {
            el.checked = desired;
            const EventCtor = win.Event || globalScope.Event;
            el.dispatchEvent(new EventCtor('input', { bubbles: true }));
            el.dispatchEvent(new EventCtor('change', { bubbles: true }));
          }
        }
        const locatorEl = hiddenNative ? wrapperEl : el;
        const data = {
          changed: current !== Boolean(el.checked),
          checked: Boolean(el.checked),
          target: describeActionTarget(locatorEl, false),
          currentUrl: win.location?.href || ''
        };
        if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
        return { ok: true, data };
      }

      // ARIA switch/checkbox/radio
      const currentAria = el.getAttribute('aria-checked') === 'true'
        || /\b(is-checked|ant-switch-checked|ant-checkbox-checked)\b/.test(el.className || '');
      if (currentAria !== desired) {
        performClickOnElement(el, { scrollIntoView: true });
        await sleep(80);
      }
      const afterAria = el.getAttribute('aria-checked') === 'true'
        || /\b(is-checked|ant-switch-checked|ant-checkbox-checked)\b/.test(el.className || '');
      const data = {
        changed: currentAria !== afterAria,
        checked: afterAria,
        target: describeActionTarget(el, false),
        currentUrl: win.location?.href || ''
      };
      if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
      return { ok: true, data };
    }

    async function hover(params = {}) {
      const resolved = resolveTarget(params);
      if (!resolved.ok) return resolved;

      const el = resolved.element;
      if (params.scrollIntoView !== false && typeof el.scrollIntoView === 'function') {
        try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch { /* ignore */ }
      }
      const beforeOverlayRefs = Array.from(new Set(detectOverlays().map((o) => o.ref)));
      const beforeOverlaySet = new Set(beforeOverlayRefs);
      const pt = getElementCenter(el, resolved.point);

      dispatchPointerAndMouse(el, 'pointerover', { x: pt.x, y: pt.y, buttons: 0 });
      dispatchPointerAndMouse(el, 'mouseover', { x: pt.x, y: pt.y, buttons: 0 });
      dispatchPointerAndMouse(el, 'pointerenter', { x: pt.x, y: pt.y, buttons: 0 });
      dispatchPointerAndMouse(el, 'mouseenter', { x: pt.x, y: pt.y, buttons: 0 });
      dispatchPointerAndMouse(el, 'pointermove', { x: pt.x, y: pt.y, buttons: 0 });
      dispatchPointerAndMouse(el, 'mousemove', { x: pt.x, y: pt.y, buttons: 0 });

      const waitAfterMs = typeof params.waitAfterMs === 'number' ? Math.min(15000, Math.max(0, params.waitAfterMs)) : 150;
      if (waitAfterMs > 0) await sleep(waitAfterMs);

      const newOverlays = detectOverlays().filter((o) => !beforeOverlaySet.has(o.ref));
      const data = {
        hovered: true,
        point: pt,
        target: describeActionTarget(el, false),
        newOverlays,
        currentUrl: win.location?.href || ''
      };
      if (resolved.matchedLocator) data.matchedLocator = resolved.matchedLocator;
      if (params._returnBeforeState) {
        data._beforeOverlayRefs = beforeOverlayRefs;
      }
      return { ok: true, data };
    }

    async function pressKey(params = {}) {
      if (!params.key) {
        return { ok: false, code: 'INVALID_PARAMS', error: 'pressKey requires key' };
      }
      let target = doc.activeElement || doc.body || doc.documentElement;
      let explicitTarget = null;
      let matchedLocator = null;
      if (params.ref || params.selector || params.xpath || params.text || (Array.isArray(params.locators) && params.locators.length > 0)) {
        const resolved = resolveTarget(params);
        if (!resolved.ok) return resolved;
        target = resolved.element;
        explicitTarget = target;
        matchedLocator = resolved.matchedLocator || null;
        if (typeof target.focus === 'function') target.focus();
      }

      const notPrevented = dispatchKeySequence(target, params.key, params.modifiers || {});
      if (notPrevented && params.key === 'Tab') {
        const focusables = deepQuerySelectorAll(
          'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          doc,
          true
        ).filter((e) => isElementVisible(e));
        const idx = focusables.indexOf(target);
        if (focusables.length > 0) {
          const nextIdx = params.modifiers?.shift
            ? (idx <= 0 ? focusables.length - 1 : idx - 1)
            : (idx + 1) % focusables.length;
          focusables[nextIdx]?.focus?.();
        }
      }

      const waitAfterMs = typeof params.waitAfterMs === 'number' ? Math.min(15000, Math.max(0, params.waitAfterMs)) : 80;
      if (waitAfterMs > 0) await sleep(waitAfterMs);

      const data = {
        pressed: params.key,
        modifiers: params.modifiers || {},
        activeElementRef: doc.activeElement && doc.activeElement !== doc.body ? registerElement(doc.activeElement) : null,
        currentUrl: win.location?.href || ''
      };
      if (explicitTarget) data.target = describeActionTarget(explicitTarget, false);
      if (matchedLocator) data.matchedLocator = matchedLocator;
      return { ok: true, data };
    }

    async function scroll(params = {}) {
      let container = null;
      if (params.ref || params.selector || params.xpath || params.text || (Array.isArray(params.locators) && params.locators.length > 0)) {
        const resolved = resolveTarget(params);
        if (!resolved.ok) return resolved;
        if (params.intoView) {
          resolved.element.scrollIntoView?.({ behavior: params.smooth ? 'smooth' : 'instant', block: params.block || 'center', inline: 'nearest' });
          const waitAfterMs = typeof params.waitAfterMs === 'number' ? Math.min(3000, Math.max(0, params.waitAfterMs)) : 0;
          if (waitAfterMs > 0) await sleep(waitAfterMs);
          return {
            ok: true,
            data: {
              scrolledIntoView: true,
              target: describeActionTarget(resolved.element, true)
            }
          };
        }
        container = resolved.element;
      }

      const behavior = params.smooth ? 'smooth' : 'instant';
      const scroller = container || doc.scrollingElement || doc.documentElement || doc.body;
      const vh = container ? (container.clientHeight || 400) : (win.innerHeight || 800);
      const vw = container ? (container.clientWidth || 600) : (win.innerWidth || 1280);
      const factor = typeof params.amount === 'number' ? params.amount : 0.75;

      let targetLeft = scroller.scrollLeft || 0;
      let targetTop = scroller.scrollTop || 0;

      if (params.position === 'top') {
        targetTop = 0;
      } else if (params.position === 'bottom') {
        targetTop = scroller.scrollHeight || 0;
      } else if (typeof params.deltaX === 'number' || typeof params.deltaY === 'number') {
        targetLeft += Number(params.deltaX) || 0;
        targetTop += Number(params.deltaY) || 0;
      } else if (params.direction) {
        const d = params.direction.toLowerCase();
        if (d === 'down') targetTop += Math.round(vh * factor);
        else if (d === 'up') targetTop -= Math.round(vh * factor);
        else if (d === 'right') targetLeft += Math.round(vw * factor);
        else if (d === 'left') targetLeft -= Math.round(vw * factor);
      } else {
        targetTop += Math.round(vh * factor);
      }

      targetTop = Math.max(0, targetTop);
      targetLeft = Math.max(0, targetLeft);

      if (container) {
        if (typeof container.scrollTo === 'function') {
          container.scrollTo({ left: targetLeft, top: targetTop, behavior });
        } else {
          container.scrollLeft = targetLeft;
          container.scrollTop = targetTop;
        }
      } else if (typeof win.scrollTo === 'function') {
        win.scrollTo({ left: targetLeft, top: targetTop, behavior });
      } else {
        scroller.scrollLeft = targetLeft;
        scroller.scrollTop = targetTop;
      }

      const waitAfterMs = typeof params.waitAfterMs === 'number' ? Math.min(3000, Math.max(0, params.waitAfterMs)) : 0;
      if (waitAfterMs > 0) await sleep(waitAfterMs);
      const scrollTop = Math.round(container ? container.scrollTop : (win.scrollY ?? scroller.scrollTop ?? 0));
      const scrollLeft = Math.round(container ? container.scrollLeft : (win.scrollX ?? scroller.scrollLeft ?? 0));
      const scrollHeight = Math.round(scroller.scrollHeight || 0);
      const clientHeight = Math.round(container ? container.clientHeight : (win.innerHeight || scroller.clientHeight || 0));

      return {
        ok: true,
        data: {
          scrollTop,
          scrollLeft,
          scrollHeight,
          clientHeight,
          atTop: scrollTop <= 1,
          atBottom: scrollHeight > 0 ? (scrollTop + clientHeight >= scrollHeight - 2) : false
        }
      };
    }

    async function drag(params = {}) {
      const hasSourcePrefix = Boolean(
        params.sourceRef || params.sourceSelector || params.sourceXpath || params.sourceText
        || (Array.isArray(params.sourceLocators) && params.sourceLocators.length > 0)
        || typeof params.fromX === 'number'
      );
      const sourceRes = resolveTarget(params, hasSourcePrefix ? 'source' : '');
      if (!sourceRes.ok) return sourceRes;

      const targetRes = resolveTarget(params, 'target');
      if (!targetRes.ok) return targetRes;

      const src = sourceRes.element;
      const dst = targetRes.element;
      const fromPt = getElementCenter(src, sourceRes.point);
      const toPt = getElementCenter(dst, targetRes.point);
      const steps = Math.min(20, Math.max(2, Number(params.steps) || 6));

      let dt = null;
      try {
        const DataTransferCtor = win.DataTransfer || globalScope.DataTransfer;
        if (DataTransferCtor) dt = new DataTransferCtor();
      } catch {
        dt = null;
      }

      dispatchPointerAndMouse(src, 'pointerdown', { x: fromPt.x, y: fromPt.y, buttons: 1 });
      dispatchPointerAndMouse(src, 'mousedown', { x: fromPt.x, y: fromPt.y, buttons: 1 });

      const DragEventCtor = win.DragEvent || win.Event || globalScope.Event;
      const fireDrag = (el, type, pt) => {
        try {
          const ev = new DragEventCtor(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: pt.x,
            clientY: pt.y,
            dataTransfer: dt
          });
          if (dt && !ev.dataTransfer) {
            try { Object.defineProperty(ev, 'dataTransfer', { value: dt }); } catch { /* ignore */ }
          }
          el.dispatchEvent(ev);
        } catch {
          // ignore
        }
      };

      fireDrag(src, 'dragstart', fromPt);

      for (let i = 1; i <= steps; i++) {
        const x = Math.round(fromPt.x + ((toPt.x - fromPt.x) * i) / steps);
        const y = Math.round(fromPt.y + ((toPt.y - fromPt.y) * i) / steps);
        const moveTarget = i === steps ? dst : (deepElementFromPoint(x, y) || dst);
        dispatchPointerAndMouse(moveTarget, 'pointermove', { x, y, buttons: 1 });
        dispatchPointerAndMouse(moveTarget, 'mousemove', { x, y, buttons: 1 });
        if (i === 1) fireDrag(dst, 'dragenter', { x, y });
        fireDrag(dst, 'dragover', { x, y });
        await sleep(20);
      }

      fireDrag(dst, 'drop', toPt);
      dispatchPointerAndMouse(dst, 'pointerup', { x: toPt.x, y: toPt.y, buttons: 0 });
      dispatchPointerAndMouse(dst, 'mouseup', { x: toPt.x, y: toPt.y, buttons: 0 });
      fireDrag(src, 'dragend', toPt);

      return {
        ok: true,
        data: {
          dragged: true,
          from: { ...fromPt, ref: registerElement(src), ...buildStableLocators(src) },
          to: { ...toPt, ref: registerElement(dst), ...buildStableLocators(dst) },
          currentUrl: win.location?.href || ''
        }
      };
    }

    function base64ToUint8Array(base64) {
      const binary = win.atob ? win.atob(base64) : Buffer.from(base64, 'base64').toString('binary');
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }

    async function uploadFile(params = {}) {
      const resolved = resolveTarget({ ...params, visibleOnly: false });
      if (!resolved.ok) return resolved;

      const el = resolved.element.tagName.toUpperCase() === 'INPUT' && (resolved.element.type || '').toLowerCase() === 'file'
        ? resolved.element
        : resolved.element.querySelector?.('input[type="file"]');

      if (!el) {
        return { ok: false, code: 'NOT_FILE_INPUT', error: 'Target element is not or does not contain an <input type="file">' };
      }

      const files = Array.isArray(params.files) ? params.files : [];
      if (files.length === 0) {
        return { ok: false, code: 'INVALID_PARAMS', error: 'uploadFile requires non-empty files array' };
      }

      const DataTransferCtor = win.DataTransfer || globalScope.DataTransfer;
      const FileCtor = win.File || globalScope.File;
      if (!DataTransferCtor || !FileCtor) {
        return { ok: false, code: 'UNSUPPORTED', error: 'DataTransfer/File API unavailable in this environment' };
      }

      const dt = new DataTransferCtor();
      for (const f of files) {
        const bytes = base64ToUint8Array(f.base64 || '');
        const fileObj = new FileCtor([bytes], f.name || 'upload.bin', {
          type: f.mimeType || 'application/octet-stream',
          lastModified: Date.now()
        });
        dt.items.add(fileObj);
      }
      el.files = dt.files;

      const EventCtor = win.Event || globalScope.Event;
      el.dispatchEvent(new EventCtor('input', { bubbles: true }));
      el.dispatchEvent(new EventCtor('change', { bubbles: true }));

      return {
        ok: true,
        data: {
          uploaded: true,
          fileCount: el.files.length,
          fileNames: Array.from(el.files).map((f) => f.name),
          target: describeActionTarget(el, false),
          currentUrl: win.location?.href || ''
        }
      };
    }

    async function wait(params = {}) {
      const timeoutMs = Math.min(300000, Math.max(100, Number(params.timeoutMs) || 10000));
      const start = Date.now();

      if (typeof params.ms === 'number' && !params.selector && !params.text && !params.urlContains && !params.urlRegex && !params.domStableMs) {
        const delay = Math.min(120000, Math.max(0, params.ms));
        await sleep(delay);
        return { ok: true, data: { waitedMs: delay, condition: 'ms' } };
      }

      if (params.domStableMs) {
        const quietMs = Math.min(10000, Math.max(100, Number(params.domStableMs)));
        return await new Promise((resolve) => {
          let lastMutation = Date.now();
          const MutationObserverCtor = win.MutationObserver || globalScope.MutationObserver;
          const observer = MutationObserverCtor
            ? new MutationObserverCtor(() => { lastMutation = Date.now(); })
            : null;
          if (observer && (doc.body || doc.documentElement)) {
            observer.observe(doc.body || doc.documentElement, {
              childList: true,
              subtree: true,
              attributes: true,
              characterData: true
            });
          }
          const interval = setInterval(() => {
            const now = Date.now();
            if (now - lastMutation >= quietMs) {
              clearInterval(interval);
              observer?.disconnect();
              resolve({ ok: true, data: { stable: true, waitedMs: now - start, condition: 'domStableMs' } });
            } else if (now - start >= timeoutMs) {
              clearInterval(interval);
              observer?.disconnect();
              resolve({ ok: false, code: 'TIMEOUT', error: `DOM did not stabilize for ${quietMs}ms within ${timeoutMs}ms` });
            }
          }, 50);
        });
      }

      const state = params.state || 'visible';
      const urlRegex = params.urlRegex ? new RegExp(params.urlRegex) : null;

      while (Date.now() - start <= timeoutMs) {
        if (checkWaitConditionSync(params, state, urlRegex)) {
          return {
            ok: true,
            data: {
              matched: true,
              waitedMs: Date.now() - start,
              url: win.location?.href || ''
            }
          };
        }
        await sleep(100);
      }

      return { ok: false, code: 'TIMEOUT', error: `Wait condition timed out after ${timeoutMs}ms` };
    }

    function checkWaitConditionSync(params = {}, stateArg = null, urlRegexArg = null) {
      const state = stateArg || params.state || 'visible';
      const urlRegex = urlRegexArg || (params.urlRegex ? new RegExp(params.urlRegex) : null);
      let matched = true;

      if (params.selector) {
        const nodes = deepQuerySelectorAll(params.selector, doc, params.pierceShadow !== false);
        const visibleNodes = nodes.filter((n) => isElementVisible(n));
        if (state === 'visible') matched = visibleNodes.length > 0;
        else if (state === 'attached') matched = nodes.length > 0;
        else if (state === 'hidden') matched = visibleNodes.length === 0;
        else if (state === 'detached') matched = nodes.length === 0;
      }

      if (matched && params.text) {
        const found = findByText(params.text, { exact: Boolean(params.exact), visibleOnly: true });
        matched = state === 'hidden' || state === 'detached' ? found.length === 0 : found.length > 0;
      }

      if (matched && params.urlContains) {
        matched = (win.location?.href || '').includes(params.urlContains);
      }

      if (matched && urlRegex) {
        matched = urlRegex.test(win.location?.href || '');
      }

      return matched;
    }

    function startDomStabilityWatcher(params = {}) {
      const watchId = params.watchId || `sw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const entry = { lastMutationAt: Date.now(), mutationCount: 0, observer: null };
      const MutationObserverCtor = win.MutationObserver || globalScope.MutationObserver;
      if (MutationObserverCtor && (doc.body || doc.documentElement)) {
        const observer = new MutationObserverCtor(() => {
          entry.lastMutationAt = Date.now();
          entry.mutationCount += 1;
        });
        observer.observe(doc.body || doc.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true
        });
        entry.observer = observer;
      }
      stabilityWatchers.set(watchId, entry);
      return { ok: true, data: { watchId, startedAt: entry.lastMutationAt } };
    }

    function checkDomStabilityWatcher(params = {}) {
      const entry = stabilityWatchers.get(params.watchId);
      if (!entry) {
        return { ok: false, code: 'NOT_FOUND', error: `Unknown stability watcher: ${params.watchId}` };
      }
      const now = Date.now();
      return {
        ok: true,
        data: {
          quietMs: now - entry.lastMutationAt,
          mutationCount: entry.mutationCount
        }
      };
    }

    function stopDomStabilityWatcher(params = {}) {
      const entry = stabilityWatchers.get(params.watchId);
      if (entry) {
        try { entry.observer?.disconnect(); } catch { /* ignore */ }
        stabilityWatchers.delete(params.watchId);
      }
      return { ok: true, data: { stopped: true } };
    }

    function storage(params = {}) {
      const area = params.area || 'state'; // 'state' | 'local' | 'session' | 'cookies'
      const op = params.operation || 'get'; // 'get' | 'set' | 'remove' | 'clear'

      if (area === 'state') {
        const scrollEl = doc.scrollingElement || doc.documentElement || doc.body;
        let localCount = 0;
        let sessionCount = 0;
        try { localCount = win.localStorage?.length || 0; } catch { /* ignore */ }
        try { sessionCount = win.sessionStorage?.length || 0; } catch { /* ignore */ }
        return {
          ok: true,
          data: {
            url: win.location?.href || '',
            origin: win.location?.origin || '',
            title: doc.title || '',
            readyState: doc.readyState || '',
            visibilityState: doc.visibilityState || 'unknown',
            hasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false,
            viewport: { width: win.innerWidth || 0, height: win.innerHeight || 0 },
            scroll: {
              x: Math.round(win.scrollX || scrollEl?.scrollLeft || 0),
              y: Math.round(win.scrollY || scrollEl?.scrollTop || 0),
              scrollWidth: Math.round(scrollEl?.scrollWidth || 0),
              scrollHeight: Math.round(scrollEl?.scrollHeight || 0)
            },
            activeElement: doc.activeElement && doc.activeElement !== doc.body ? describeElement(doc.activeElement, false) : null,
            localStorageKeysCount: localCount,
            sessionStorageKeysCount: sessionCount,
            hasCookies: Boolean(doc.cookie)
          }
        };
      }

      if (area === 'cookies') {
        if (op === 'set') {
          if (!params.key) return { ok: false, code: 'INVALID_PARAMS', error: 'cookies set requires key' };
          doc.cookie = `${encodeURIComponent(params.key)}=${encodeURIComponent(String(params.value ?? ''))}; path=/`;
          return { ok: true, data: { set: true, key: params.key } };
        }
        const pairs = (doc.cookie || '').split(';').map((s) => s.trim()).filter(Boolean);
        const map = {};
        for (const p of pairs) {
          const idx = p.indexOf('=');
          if (idx > 0) map[p.slice(0, idx)] = p.slice(idx + 1);
        }
        return { ok: true, data: { cookies: params.key ? { [params.key]: map[params.key] ?? null } : map } };
      }

      const store = area === 'session' ? win.sessionStorage : win.localStorage;
      if (!store) {
        return { ok: false, code: 'UNAVAILABLE', error: `${area}Storage unavailable` };
      }

      if (op === 'get') {
        if (params.key) {
          return { ok: true, data: { area, key: params.key, value: store.getItem(params.key) } };
        }
        const entries = {};
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k !== null) entries[k] = truncateText(store.getItem(k), 1000);
        }
        return { ok: true, data: { area, count: store.length, entries } };
      }
      if (op === 'set') {
        if (!params.key) return { ok: false, code: 'INVALID_PARAMS', error: 'storage set requires key' };
        store.setItem(params.key, String(params.value ?? ''));
        return { ok: true, data: { area, set: true, key: params.key } };
      }
      if (op === 'remove') {
        if (!params.key) return { ok: false, code: 'INVALID_PARAMS', error: 'storage remove requires key' };
        store.removeItem(params.key);
        return { ok: true, data: { area, removed: true, key: params.key } };
      }
      if (op === 'clear') {
        store.clear();
        return { ok: true, data: { area, cleared: true } };
      }
      return { ok: false, code: 'INVALID_PARAMS', error: `Unsupported storage operation: ${op}` };
    }

    function queryPageHook(op, params = {}) {
      const targetNode = doc || win;
      const CustomEventCtor = win.CustomEvent || globalScope.CustomEvent;
      if (!targetNode || !CustomEventCtor) {
        return { ok: false, code: 'HOOK_UNAVAILABLE', error: 'CustomEvent unavailable' };
      }

      const reqId = `exdev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      let response = null;
      const onRes = (ev) => {
        let d = ev && ev.detail;
        if (typeof d === 'string') {
          try { d = JSON.parse(d); } catch { return; }
        }
        if (d && d.reqId === reqId) {
          response = d;
        }
      };

      targetNode.addEventListener('__ex_dev_hook_res__', onRes);
      try {
        targetNode.dispatchEvent(new CustomEventCtor('__ex_dev_hook_req__', {
          detail: JSON.stringify({ reqId, op, params })
        }));
      } finally {
        targetNode.removeEventListener('__ex_dev_hook_res__', onRes);
      }

      if (!response) {
        return {
          ok: true,
          data: {
            hookActive: false,
            entries: [],
            totalMatched: 0,
            totalBuffered: 0
          }
        };
      }
      if (!response.ok) {
        return { ok: false, code: 'HOOK_ERROR', error: response.error || 'Page hook error' };
      }
      return {
        ok: true,
        data: {
          hookActive: true,
          ...response.data
        }
      };
    }

    async function handleAction(action, params = {}) {
      switch (action) {
        case '__ping':
          return {
            ok: true,
            data: {
              ready: true,
              url: win.location?.href || '',
              visibilityState: doc.visibilityState || 'unknown',
              hasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : false
            }
          };
        case '__get_overlays':
          return {
            ok: true,
            data: {
              url: win.location?.href || '',
              visibilityState: doc.visibilityState || 'unknown',
              activeElementRef: doc.activeElement && doc.activeElement !== doc.body ? registerElement(doc.activeElement) : null,
              overlays: detectOverlays()
            }
          };
        case '__check_wait_condition':
          return {
            ok: true,
            data: {
              matched: checkWaitConditionSync(params),
              url: win.location?.href || '',
              visibilityState: doc.visibilityState || 'unknown'
            }
          };
        case '__dom_stability_start':
          return startDomStabilityWatcher(params);
        case '__dom_stability_check':
          return checkDomStabilityWatcher(params);
        case '__dom_stability_stop':
          return stopDomStabilityWatcher(params);
        case 'console':
          return queryPageHook('get_console', params);
        case 'network':
          return queryPageHook('get_network', params);
        case 'dialog': {
          const op = String(params.operation || 'status').toLowerCase();
          if (op === 'arm' || op === 'set') {
            return queryPageHook('set_dialog_policy', { ...params, enabled: true });
          }
          if (op === 'disarm') {
            return queryPageHook('clear_dialog_policy', {});
          }
          if (op === 'clear') {
            return queryPageHook('clear_dialog_history', {});
          }
          return queryPageHook('get_dialog', params);
        }
        case 'snapshot':
          return snapshot(params);
        case 'get_page_data':
          return getPageData(params);
        case 'query':
          return query(params);
        case 'click':
          return await click(params);
        case 'fill':
          return await fill(params);
        case 'select':
          return await select(params);
        case 'check':
          return await check(params);
        case 'hover':
          return await hover(params);
        case 'press_key':
          return await pressKey(params);
        case 'scroll':
          return await scroll(params);
        case 'drag':
          return await drag(params);
        case 'upload_file':
          return await uploadFile(params);
        case 'wait':
          return await wait(params);
        case 'storage':
          return storage(params);
        default:
          return { ok: false, code: 'UNKNOWN_ACTION', error: `Unknown content action: ${action}` };
      }
    }

    return {
      handleAction,
      snapshot,
      getPageData,
      query,
      click,
      fill,
      select,
      check,
      hover,
      pressKey,
      scroll,
      drag,
      uploadFile,
      wait,
      storage,
      queryPageHook,
      detectOverlays,
      buildStableLocators,
      registerElement,
      getElementByRef
    };
  }

  // Export factory for automated Node/JSDOM tests
  globalScope.__EX_DEV_CREATE_ENGINE__ = createExDevEngine;

  // Register listener inside real Chrome content script runtime (idempotent)
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage && typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (!window.__EX_DEV_CONTENT_READY__) {
      window.__EX_DEV_CONTENT_READY__ = true;
      const engine = createExDevEngine(window, document);
      window.__EX_DEV_ENGINE__ = engine;

      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || !message.__exDev) return;
        Promise.resolve()
          .then(() => engine.handleAction(message.action, message.params || {}))
          .then((result) => sendResponse(result))
          .catch((err) => sendResponse({
            ok: false,
            code: 'CONTENT_ERROR',
            error: err && err.message ? err.message : String(err)
          }));
        return true;
      });
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
