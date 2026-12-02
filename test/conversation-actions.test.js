'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));
const {
  getPluginSettings,
  savePluginSettings
} = require(path.join(ROOT, 'payload', 'dist', 'meter-collector.js'));

function createConvActionsDomHarness() {
  const mutationObservers = [];

  function notifyObservers(mutation) {
    for (const obs of mutationObservers) {
      if (!obs.active) continue;
      if (mutation.type === 'attributes' && obs.options?.attributes) {
        if (obs.options.attributeFilter && !obs.options.attributeFilter.includes(mutation.attributeName)) {
          continue;
        }
        obs.cb([mutation], obs);
      } else if (mutation.type === 'childList' && obs.options?.childList !== false) {
        obs.cb([mutation], obs);
      }
    }
  }

  function matchesSingleSelector(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    const raw = sel.trim();
    if (!raw) return false;

    // 简单支持空格分隔的后代选择器（如 "div[role=\"navigation\"] [data-cascade-id]"）
    const tokens = raw.split(/\s+/).filter(Boolean);
    if (tokens.length > 1) {
      if (!matchesSingleSelector(el, tokens[tokens.length - 1])) return false;
      let cur = el.parentElement;
      let idx = tokens.length - 2;
      while (cur && idx >= 0) {
        if (matchesSingleSelector(cur, tokens[idx])) idx--;
        cur = cur.parentElement;
      }
      return idx < 0;
    }

    let rest = tokens[0];
    const tagMatch = rest.match(/^([a-zA-Z0-9-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      if (rest[0] === '#') {
        const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:(\*?=)"([^"]*)")?\]/);
        if (!m) return false;
        const attrName = m[1];
        const op = m[2];
        const attrVal = m[3];
        const actual = el.getAttribute(attrName);
        if (!op) {
          if (!el.hasAttribute(attrName)) return false;
        } else if (op === '*=') {
          if (actual == null || !String(actual).includes(attrVal)) return false;
        } else if (actual !== attrVal) {
          return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return String(selector || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .some(part => matchesSingleSelector(el, part));
  }

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this.className = '';
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this.shadowRoot = null;
      this.rect = { left: 0, top: 0, width: 220, height: 28, right: 220, bottom: 28 };
      this._listeners = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
        removeProperty(k) { this._props.delete(k); },
        cssText: ''
      };
      this.classList = {
        add: (...cls) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const c of cls) if (c) set.add(c);
          this.className = [...set].join(' ');
        },
        remove: (...cls) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(' ');
        },
        toggle: (c, force) => {
          const has = this.classList.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(c);
          else this.classList.remove(c);
          return next;
        },
        contains: (c) => String(this.className || '').split(/\s+/).includes(c)
      };
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement || cur === doc.head) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get textContent() {
      if (this.children.length) {
        const parts = [];
        if (this._textContent) parts.push(this._textContent);
        for (const c of this.children) parts.push(c.textContent);
        return parts.join('');
      }
      return this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this.children = [];
      const stripped = this._innerHTML.replace(/<style\b[\s\S]*?<\/style>/gi, '');
      const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(stripped)) !== null) {
        const child = new FakeElement(m[1]);
        const attrStr = m[2] || '';
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrStr)) !== null) {
          const k = am[1];
          const val = am[2] ?? '';
          child.setAttribute(k, val);
          if (k === 'hidden') child.hidden = true;
        }
        child.parentElement = this;
        child.parentNode = this;
        this.children.push(child);
      }
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('shadow-root');
      return this.shadowRoot;
    }
    getBoundingClientRect() { return this.rect; }
    focus() {}
    blur() {}
    setAttribute(k, v) {
      const val = String(v);
      const prev = this.getAttribute(k);
      this.attributes.set(k, val);
      if (k === 'id') this.id = val;
      if (k === 'class') this.className = val;
      if (k === 'hidden') this.hidden = true;
      if (prev !== val && this.isConnected) {
        notifyObservers({ type: 'attributes', target: this, attributeName: k });
      }
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      if (k === 'class' && this.className) return this.className;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      if (k === 'id' && this.id) return true;
      if (k === 'class' && this.className) return true;
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      const had = this.hasAttribute(k);
      this.attributes.delete(k);
      if (k === 'hidden') this.hidden = false;
      if (had && this.isConnected) {
        notifyObservers({ type: 'attributes', target: this, attributeName: k });
      }
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.remove();
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      notifyObservers({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentElement) child.remove();
      const idx = this.children.indexOf(ref);
      child.parentElement = this;
      child.parentNode = this;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      notifyObservers({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) parent.children.splice(idx, 1);
      this.parentElement = null;
      this.parentNode = null;
      notifyObservers({ type: 'childList', target: parent, addedNodes: [], removedNodes: [this] });
    }
    replaceChildren(...nodes) {
      const prev = [...this.children];
      for (const c of prev) {
        c.parentElement = null;
        c.parentNode = null;
      }
      this.children = [];
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentElement) n.remove();
        n.parentElement = this;
        n.parentNode = this;
        this.children.push(n);
      }
      notifyObservers({ type: 'childList', target: this, addedNodes: [...this.children], removedNodes: prev });
    }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getElementById(id) {
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.id === id) return ch;
          const hit = walk(ch);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    click() {
      const e = { type: 'click', target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of [...(this._listeners.get('click') || [])]) fn(e);
      return e;
    }
  }

  const doc = {
    head: new FakeElement('head'),
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    hidden: false,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => doc.head.getElementById(id) || doc.body.getElementById(id),
    querySelector: (sel) => doc.body.querySelector(sel) || doc.head.querySelector(sel),
    querySelectorAll: (sel) => [...doc.body.querySelectorAll(sel), ...doc.head.querySelectorAll(sel)],
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  doc.documentElement.children = [doc.head, doc.body];
  doc.head.parentElement = doc.documentElement;
  doc.body.parentElement = doc.documentElement;

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.active = false;
      this.options = null;
      mutationObservers.push(this);
    }
    observe(_target, options) {
      this.active = true;
      this.options = options || { childList: true };
    }
    disconnect() {
      this.active = false;
    }
  }

  return { doc, FakeElement, FakeMutationObserver };
}

function makeSvgButton(doc, attrs = {}, svgAttrs = {}) {
  const btn = doc.createElement('button');
  for (const [k, v] of Object.entries(attrs)) {
    btn.setAttribute(k, v);
  }
  const svg = doc.createElement('svg');
  for (const [k, v] of Object.entries(svgAttrs)) {
    svg.setAttribute(k, v);
  }
  btn.appendChild(svg);
  return btn;
}

function makeIconFontButton(doc, iconName, attrs = {}) {
  const btn = doc.createElement('button');
  for (const [k, v] of Object.entries(attrs)) {
    btn.setAttribute(k, v);
  }
  const span = doc.createElement('span');
  span.className = 'material-symbols-outlined';
  span.textContent = iconName;
  btn.appendChild(span);
  return btn;
}

function mountRendererWithHost({
  initialSettings = null,
  localStorageInit = {},
  saveSettingsImpl = null,
  getSettingsImpl = null
} = {}) {
  const rendererPath = path.join(ROOT, 'payload', 'dist', 'meter-renderer.js');
  if (!fs.existsSync(rendererPath)) buildRenderer();
  const code = fs.readFileSync(rendererPath, 'utf8');
  const { doc, FakeMutationObserver } = createConvActionsDomHarness();

  const lsMap = new Map(Object.entries(localStorageInit));
  const localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
    removeItem: (k) => { lsMap.delete(k); }
  };

  const savedPayloads = [];
  const contextMeterAPI = {
    getSettings: async (opts) => {
      if (typeof getSettingsImpl === 'function') return await getSettingsImpl(opts);
      return initialSettings || { ok: true, uiPreferences: {} };
    },
    saveSettings: async (payload) => {
      savedPayloads.push(payload);
      if (typeof saveSettingsImpl === 'function') return await saveSettingsImpl(payload);
      return { ok: true };
    },
    getTokenHistory: async () => ({ ok: false }),
    getModulesStatus: async () => ({ ok: false }),
    getCliUnlockStatus: async () => ({ ok: false }),
    getHakimiUpgradeStatus: async () => ({ ok: false }),
    getHakimiIconStatus: async () => ({ ok: false }),
    getAccountsStatus: async () => ({ ok: false })
  };

  // 构建主会话标题栏与右侧操作按钮（归档 / 置顶 / 更多 / 取消归档）
  const titlebar = doc.createElement('div');
  titlebar.className = 'flex items-center justify-between @container/titlebar';
  const titleLeft = doc.createElement('div');
  const titleTextBtn = doc.createElement('button');
  titleTextBtn.textContent = 'Archive'; // 故意将标题命名为 Archive，校验不会误伤
  titleTextBtn.setAttribute('title', 'Archive');
  titleLeft.appendChild(titleTextBtn);
  titlebar.appendChild(titleLeft);

  const rightGroup = doc.createElement('div');
  rightGroup.className = 'flex items-center shrink-0';
  rightGroup.setAttribute('data-testid', 'pane-titlebar-toolbar');
  const titlebarArchiveBtn = makeSvgButton(doc, { 'aria-label': 'Archive conversation (⌥⌘A)' });
  const titlebarPinBtn = makeSvgButton(doc, { 'aria-label': 'Pin conversation' });
  const titlebarMoreBtn = makeSvgButton(doc, { 'aria-label': 'More actions' });
  rightGroup.appendChild(titlebarArchiveBtn);
  rightGroup.appendChild(titlebarPinBtn);
  rightGroup.appendChild(titlebarMoreBtn);
  titlebar.appendChild(rightGroup);
  doc.body.appendChild(titlebar);

  // 构建左侧边栏会话行（含中文化标签与 Material Symbols 图标）
  const nav = doc.createElement('div');
  nav.setAttribute('role', 'navigation');
  const sidebarFilterBtn = makeSvgButton(doc, { 'aria-label': 'Only Archived' });
  nav.appendChild(sidebarFilterBtn);

  const sidebarRow = doc.createElement('div');
  sidebarRow.setAttribute('role', 'button');
  sidebarRow.setAttribute('data-testid', 'conversation-row-sidebar');
  sidebarRow.setAttribute('data-cascade-id', '11111111-1111-1111-1111-111111111111');
  sidebarRow.setAttribute('aria-label', 'Archive'); // 故意模拟标题叫 Archive 的会话行
  const sidebarArchiveBtn = makeIconFontButton(doc, 'archive', { 'aria-label': '归档会话' });
  const sidebarPinBtn = makeIconFontButton(doc, 'keep_off', { 'aria-label': '取消置顶' });
  const sidebarMoreBtn = makeIconFontButton(doc, 'more_vert', { 'aria-label': '更多选项' });
  sidebarRow.appendChild(sidebarArchiveBtn);
  sidebarRow.appendChild(sidebarPinBtn);
  sidebarRow.appendChild(sidebarMoreBtn);
  nav.appendChild(sidebarRow);
  doc.body.appendChild(nav);

  // 构建「⋮」弹出菜单（菜单中的归档与置顶绝不能被隐藏）
  const popupMenu = doc.createElement('div');
  popupMenu.setAttribute('role', 'menu');
  const menuArchiveItem = makeSvgButton(doc, { role: 'menuitem', 'aria-label': 'Archive conversation' });
  const menuPinItem = makeSvgButton(doc, { role: 'menuitem', 'aria-label': 'Pin conversation' });
  popupMenu.appendChild(menuArchiveItem);
  popupMenu.appendChild(menuPinItem);
  doc.body.appendChild(popupMenu);

  const timers = [];
  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Promise,
    URL,
    AbortController,
    document: doc,
    location: {
      protocol: 'https:',
      hostname: '127.0.0.1',
      pathname: '/c/11111111-1111-1111-1111-111111111111',
      href: 'https://127.0.0.1/c/11111111-1111-1111-1111-111111111111'
    },
    localStorage,
    MutationObserver: FakeMutationObserver,
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms }); return id; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 24)', paddingRight: '0px' }),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) })
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.contextMeterAPI = contextMeterAPI;
  if (initialSettings) {
    sandbox.__AGContextMeterSettings = initialSettings;
  }

  vm.runInNewContext(code, sandbox, { filename: 'meter-renderer.js' });
  const meter = sandbox.__AGContextMeter;
  const host = doc.getElementById('ag-context-meter');
  const shadow = host.shadowRoot;

  return {
    sandbox,
    doc,
    meter,
    host,
    shadow,
    localStorage,
    savedPayloads,
    elements: {
      titlebar,
      rightGroup,
      titleTextBtn,
      titlebarArchiveBtn,
      titlebarPinBtn,
      titlebarMoreBtn,
      nav,
      sidebarFilterBtn,
      sidebarRow,
      sidebarArchiveBtn,
      sidebarPinBtn,
      sidebarMoreBtn,
      menuArchiveItem,
      menuPinItem
    }
  };
}

test('conversation action buttons default to shown and toggle independently via settings switches', async () => {
  const ctx = mountRendererWithHost();
  const { meter, shadow, savedPayloads, localStorage, elements } = ctx;
  try {
    const archiveSwitch = shadow.getElementById('btn-toggle-archive-visibility');
    const pinSwitch = shadow.getElementById('btn-toggle-pin-visibility');
    const badge = shadow.getElementById('conv-actions-badge');

    assert.ok(archiveSwitch, 'Archive visibility switch must exist in settings tab');
    assert.ok(pinSwitch, 'Pin visibility switch must exist in settings tab');
    assert.deepEqual({ ...meter.getConvActionPrefsForTest() }, { showArchiveButton: true, showPinButton: true });
    assert.equal(archiveSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(pinSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(badge.textContent, '全部显示');
    assert.equal(elements.titlebarArchiveBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.titlebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), null);

    // 1. 仅关闭「显示归档按钮」
    archiveSwitch.click();
    assert.deepEqual({ ...meter.getConvActionPrefsForTest() }, { showArchiveButton: false, showPinButton: true });
    assert.equal(archiveSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(pinSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(badge.textContent, '已隐藏归档');

    // 顶栏与侧边栏归档按钮均隐藏，置顶与更多按钮保持可见
    assert.equal(elements.titlebarArchiveBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');
    assert.equal(elements.sidebarArchiveBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');
    assert.equal(elements.titlebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.sidebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.titlebarMoreBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.sidebarMoreBtn.getAttribute('data-hakimi-conv-action-hidden'), null);

    // 标题按钮、会话行本身、过滤器、以及「⋮」菜单项绝不受影响
    assert.equal(elements.titleTextBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.sidebarRow.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.sidebarFilterBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.menuArchiveItem.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.menuPinItem.getAttribute('data-hakimi-conv-action-hidden'), null);

    // 样式表已注入，配置已持久化
    const styleEl = ctx.doc.getElementById('ag-conv-actions-style');
    assert.ok(styleEl && styleEl.textContent.includes('data-hakimi-conv-action-hidden="true"'));
    assert.deepEqual(JSON.parse(localStorage.getItem('ag_conv_action_buttons_v1')), {
      showArchiveButton: false,
      showPinButton: true
    });
    assert.deepEqual(JSON.parse(JSON.stringify(savedPayloads.at(-1))), {
      uiPreferences: { showArchiveButton: false, showPinButton: true }
    });

    // 2. 再关闭「显示置顶按钮」
    pinSwitch.click();
    assert.deepEqual({ ...meter.getConvActionPrefsForTest() }, { showArchiveButton: false, showPinButton: false });
    assert.equal(badge.textContent, '已隐藏 2 项');
    assert.equal(elements.titlebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');
    assert.equal(elements.sidebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');

    // 3. 切换面板语言为英文，徽章文案同步更新
    await meter.setPanelLanguage('en', { persist: false });
    assert.equal(badge.textContent, '2 Hidden');

    // 4. 重新打开归档，仅保留置顶隐藏
    archiveSwitch.click();
    assert.equal(badge.textContent, 'Pin Hidden');
    assert.equal(elements.titlebarArchiveBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.sidebarArchiveBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.titlebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');
    assert.equal(elements.sidebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');

    // 5. 全部重新打开，所有隐藏标记清除
    pinSwitch.click();
    assert.equal(badge.textContent, 'All Shown');
    assert.equal(elements.titlebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(elements.sidebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
  } finally {
    meter.dispose();
  }
});

test('classifier supports testid, i18n labels, icon fonts, Lucide SVG, React Fiber tooltip, and protects non-targets', () => {
  const ctx = mountRendererWithHost();
  const { doc, meter, elements } = ctx;
  try {
    // 1. data-testid 识别与排除
    const testIdArchive = makeSvgButton(doc, { 'data-testid': 'archive-conversation-button' });
    const testIdPin = makeSvgButton(doc, { 'data-testid': 'pane-pin-btn' });
    const testIdUnarchive = makeSvgButton(doc, { 'data-testid': 'unarchive-conversation-button' });
    const testIdPinTab = makeSvgButton(doc, { 'data-testid': 'pin-tab-button' });
    assert.equal(meter.classifyConvActionButtonForTest(testIdArchive), 'archive');
    assert.equal(meter.classifyConvActionButtonForTest(testIdPin), 'pin');
    assert.equal(meter.classifyConvActionButtonForTest(testIdUnarchive), null);
    assert.equal(meter.classifyConvActionButtonForTest(testIdPinTab), null);

    // 2. 纯 Lucide SVG / Material Symbols / aria-hidden 图标字体（无 aria-label）
    const lucideArchive = makeSvgButton(doc, {}, { class: 'w-4 h-4 lucide lucide-archive' });
    const lucidePin = makeSvgButton(doc, {}, { class: 'lucide lucide-pin-off' });
    const matKeep = makeIconFontButton(doc, 'keep');
    const matUnarchive = makeIconFontButton(doc, 'unarchive');
    const ariaHiddenArchive = doc.createElement('button');
    ariaHiddenArchive.setAttribute('aria-label', 'Archive');
    const ariaHiddenSpan = doc.createElement('span');
    ariaHiddenSpan.setAttribute('aria-hidden', 'true');
    ariaHiddenSpan.textContent = 'archive';
    ariaHiddenArchive.appendChild(ariaHiddenSpan);
    assert.equal(meter.classifyConvActionButtonForTest(lucideArchive), 'archive');
    assert.equal(meter.classifyConvActionButtonForTest(lucidePin), 'pin');
    assert.equal(meter.classifyConvActionButtonForTest(matKeep), 'pin');
    assert.equal(meter.classifyConvActionButtonForTest(matUnarchive), null);
    assert.equal(meter.classifyConvActionButtonForTest(ariaHiddenArchive), 'archive');

    // 3. 已归档会话的「取消归档」即使图标未切换也不能被隐藏
    const unarchiveLabeled = makeIconFontButton(doc, 'archive', { 'aria-label': '取消归档' });
    assert.equal(meter.classifyConvActionButtonForTest(unarchiveLabeled), null);

    // 4. React Fiber Tooltip 兜底（含 content prop 与 Radix Tooltip children）
    const fiberArchive = makeSvgButton(doc);
    fiberArchive.__reactFiber$mock = {
      stateNode: fiberArchive,
      return: {
        stateNode: null,
        memoizedProps: { content: 'Archive this conversation' },
        return: { stateNode: elements.rightGroup, memoizedProps: { title: 'Pin' } }
      }
    };
    assert.equal(meter.classifyConvActionButtonForTest(fiberArchive), 'archive');

    const radixPin = makeSvgButton(doc);
    radixPin.__reactFiber$mock = {
      stateNode: radixPin,
      return: {
        stateNode: null,
        memoizedProps: {
          children: [
            { props: { asChild: true } },
            { props: { children: 'Pin conversation (⇧⌘P)' } }
          ]
        }
      }
    };
    assert.equal(meter.classifyConvActionButtonForTest(radixPin), 'pin');

    // 5. 父容器带多个按钮时 Fiber 向上遍历必须停止，避免把「更多」按钮误判为父级标题
    const fiberMore = makeSvgButton(doc);
    elements.rightGroup.appendChild(fiberMore);
    fiberMore.__reactFiber$mock = {
      stateNode: fiberMore,
      return: {
        stateNode: elements.rightGroup,
        memoizedProps: { label: 'Archive' }
      }
    };
    assert.equal(meter.classifyConvActionButtonForTest(fiberMore), null);

    // 6. 带可见文本的非图标按钮（如会话标题 "Pin"）绝不匹配
    const textOnlyBtn = doc.createElement('button');
    textOnlyBtn.textContent = 'Pin';
    textOnlyBtn.setAttribute('title', 'Pin');
    assert.equal(meter.classifyConvActionButtonForTest(textOnlyBtn), null);

    // 7. 聊天消息工具栏内的按钮绝不匹配
    const msgToolbar = doc.createElement('div');
    msgToolbar.setAttribute('data-testid', 'cascade-system-message-toolbar');
    const msgBtn = makeSvgButton(doc, { 'aria-label': 'Archive' });
    msgToolbar.appendChild(msgBtn);
    doc.body.appendChild(msgToolbar);
    assert.equal(meter.classifyConvActionButtonForTest(msgBtn), null);
  } finally {
    meter.dispose();
  }
});

test('MutationObserver immediately hides dynamically mounted hover buttons, split-pane titlebars, and Pin->Unpin transitions', () => {
  const ctx = mountRendererWithHost();
  const { doc, meter, elements } = ctx;
  try {
    meter.setConvActionPrefsForTest({ showArchiveButton: false, showPinButton: false });

    // 1. 模拟悬停侧边栏行时动态插入的新归档按钮
    const hoverRow = doc.createElement('div');
    hoverRow.setAttribute('data-testid', 'conversation-row-sidebar');
    hoverRow.setAttribute('data-cascade-id', '22222222-2222-2222-2222-222222222222');
    elements.nav.appendChild(hoverRow);

    const dynamicArchive = makeSvgButton(doc, { 'aria-label': 'Archive' });
    hoverRow.appendChild(dynamicArchive);
    assert.equal(dynamicArchive.getAttribute('data-hakimi-conv-action-hidden'), 'true');

    // 2. 模拟分屏打开第二个对话窗格的标题栏
    const splitTitlebar = doc.createElement('div');
    splitTitlebar.className = 'flex @container/titlebar';
    const splitArchive = makeSvgButton(doc, { 'aria-label': '归档此会话' });
    const splitPin = makeSvgButton(doc, { 'aria-label': 'Pin' });
    splitTitlebar.appendChild(splitArchive);
    splitTitlebar.appendChild(splitPin);
    doc.body.appendChild(splitTitlebar);
    assert.equal(splitArchive.getAttribute('data-hakimi-conv-action-hidden'), 'true');
    assert.equal(splitPin.getAttribute('data-hakimi-conv-action-hidden'), 'true');

    // 3. 模拟 Pin 按钮状态从 Pin -> Unpin 属性变化后保持隐藏
    splitPin.setAttribute('aria-label', 'Unpin conversation');
    assert.equal(splitPin.getAttribute('data-hakimi-conv-action-hidden'), 'true');

    // 4. 模拟归档按钮变为 Unarchive（打开已归档会话）后自动解除隐藏
    splitArchive.setAttribute('aria-label', 'Unarchive conversation');
    assert.equal(splitArchive.getAttribute('data-hakimi-conv-action-hidden'), null);

    // 5. dispose 彻底清理样式表与所有标记属性
    meter.dispose();
    assert.equal(doc.getElementById('ag-conv-actions-style'), null);
    assert.equal(dynamicArchive.getAttribute('data-hakimi-conv-action-hidden'), null);
    assert.equal(dynamicArchive.getAttribute('data-hakimi-conv-action'), null);
    assert.equal(splitPin.getAttribute('data-hakimi-conv-action-hidden'), null);
  } finally {
    try { meter.dispose(); } catch {}
  }
});

test('showArchiveButton and showPinButton persist across savePluginSettings / getPluginSettings and hydrate on restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-conv-actions-persist-'));
  try {
    // 1. 通过真实 collector 落盘
    const saveRes = savePluginSettings(
      { uiPreferences: { showArchiveButton: false, showPinButton: true } },
      tmpDir
    );
    assert.equal(saveRes.ok, true);

    const loaded = getPluginSettings({ agDir: tmpDir });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.uiPreferences.showArchiveButton, false);
    assert.equal(loaded.uiPreferences.showPinButton, true);

    // 2. 模拟新启动窗口通过 restoreSettingsFromHost 恢复配置
    const ctx = mountRendererWithHost({
      getSettingsImpl: async () => getPluginSettings({ agDir: tmpDir }),
      saveSettingsImpl: async (payload) => savePluginSettings(payload, tmpDir)
    });
    try {
      await ctx.meter.restoreSettingsForTest();
      assert.deepEqual({ ...ctx.meter.getConvActionPrefsForTest() }, {
        showArchiveButton: false,
        showPinButton: true
      });
      assert.equal(ctx.elements.titlebarArchiveBtn.getAttribute('data-hakimi-conv-action-hidden'), 'true');
      assert.equal(ctx.elements.titlebarPinBtn.getAttribute('data-hakimi-conv-action-hidden'), null);
      assert.equal(ctx.shadow.getElementById('btn-toggle-archive-visibility').getAttribute('aria-checked'), 'false');
      assert.equal(ctx.shadow.getElementById('btn-toggle-pin-visibility').getAttribute('aria-checked'), 'true');
    } finally {
      ctx.meter.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
