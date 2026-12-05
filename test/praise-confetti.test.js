'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));

const RENDERER_PATH = path.join(ROOT, 'payload', 'dist', 'meter-renderer.js');
if (!fs.existsSync(RENDERER_PATH)) buildRenderer();

function mountPraiseHarness({
  pathname = '/c/11111111-2222-3333-4444-555555555555',
  savedUiPrefs = {},
  activeModel = 'Gemini 4 Neon (High)',
  reducedMotion = false,
  docHidden = false,
  nowStart = 1_700_000_000_000,
} = {}) {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-core.js'), 'utf8');
  const rendererSrc = fs.readFileSync(RENDERER_PATH, 'utf8');

  let fakeNow = nowStart;
  const savedPayloads = [];
  const topLayer = [];
  const rafQueue = [];
  const mutationCallbacks = [];
  const localStore = new Map();

  class FakeElement {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this._textContent = '';
      this._innerHTML = '';
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      this._listeners = new Map();
      this.rect = { left: 220, top: 0, width: 960, height: 40, right: 1180, bottom: 40 };
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
        removeProperty(k) { this._props.delete(k); },
      };
      this.classList = {
        add: (...names) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          names.forEach((n) => set.add(n));
          this.className = Array.from(set).join(' ');
        },
        remove: (...names) => {
          const rm = new Set(names);
          this.className = String(this.className || '').split(/\s+/).filter((c) => c && !rm.has(c)).join(' ');
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
        contains: (name) => String(this.className || '').split(/\s+/).includes(name),
      };
      this.showPopover = () => {
        if (!this.hasAttribute('popover')) throw new Error('NotSupportedError');
        if (!topLayer.includes(this)) topLayer.push(this);
      };
      this.hidePopover = () => {
        const idx = topLayer.indexOf(this);
        if (idx >= 0) topLayer.splice(idx, 1);
      };
      this.drawOps = 0;
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body || cur === head) return true;
        if (cur.host) cur = cur.host;
        else cur = cur.parentElement;
      }
      return false;
    }

    get parentNode() { return this.parentElement; }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] : null;
    }
    get textContent() {
      return this.children.length ? this.children.map((c) => c.textContent).join('') : this._textContent;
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
          if (k === 'id') child.id = val;
          else if (k === 'class') child.className = val;
          else if (k === 'hidden') child.hidden = true;
          child.attributes.set(k, val);
        }
        child.parentElement = this;
        this.children.push(child);
      }
    }

    attachShadow() {
      const sr = new FakeElement('shadow-root');
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }

    getContext(kind) {
      if (kind !== '2d') return null;
      const self = this;
      return {
        save() {},
        restore() {},
        setTransform() {},
        clearRect() {},
        translate() {},
        rotate() {},
        scale() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        bezierCurveTo() {},
        closePath() {},
        arc() {},
        fill() { self.drawOps += 1; },
        stroke() { self.drawOps += 1; },
        fillRect() { self.drawOps += 1; },
        fillText() { self.drawOps += 1; },
      };
    }

    appendChild(c) {
      if (c.parentElement) c.remove();
      c.parentElement = this;
      this.children.push(c);
      return c;
    }

    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      if (c.parentElement) c.remove();
      const idx = this.children.indexOf(ref);
      c.parentElement = this;
      if (idx === -1) this.children.push(c);
      else this.children.splice(idx, 0, c);
      return c;
    }

    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) if (n) this.appendChild(n);
    }

    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }

    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    }

    matches(sel) {
      if (sel === ':popover-open') return topLayer.includes(this);
      return sel.split(',').some((raw) => {
        const s = raw.trim();
        if (!s) return false;
        if (s === '.prose') return this.classList.contains('prose');
        if (s === '#ag-context-meter') return this.id === 'ag-context-meter';
        if (s === '[data-testid="cascade-system-message-toolbar"]') return this.getAttribute('data-testid') === 'cascade-system-message-toolbar';
        if (s === '[data-testid="stop-button"]') return this.getAttribute('data-testid') === 'stop-button';
        if (s === '[data-testid="model-selector-trigger"]') return this.getAttribute('data-testid') === 'model-selector-trigger';
        if (s === '[class*="@container/titlebar"]') return this.className.includes('@container/titlebar');
        if (s === '[data-testid*="message-content"]') return String(this.getAttribute('data-testid') || '').includes('message-content');
        if (s === '[data-testid*="user-message"]') return String(this.getAttribute('data-testid') || '').includes('user-message');
        if (s === '[data-role="user"]') return this.getAttribute('data-role') === 'user';
        if (s === '[role="navigation"]') return this.getAttribute('role') === 'navigation';
        if (s === '[data-testid="conversation-row-sidebar"]') return this.getAttribute('data-testid') === 'conversation-row-sidebar';
        if (s === '[data-aux-pane-focus-scope="true"]') return this.getAttribute('data-aux-pane-focus-scope') === 'true';
        if (/^(textarea|input|pre|code|blockquote|details)$/i.test(s)) return this.tagName === s.toUpperCase();
        if (s === '[contenteditable="true"]') return this.getAttribute('contenteditable') === 'true';
        return false;
      });
    }

    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    removeAttribute(k) { this.attributes.delete(k); }
    getBoundingClientRect() { return { ...this.rect }; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener() {}
    focus() {}

    async click() {
      if (this.disabled) return;
      for (const fn of this._listeners.get('click') || []) await fn({ preventDefault() {}, stopPropagation() {} });
    }

    getElementById(id) {
      if (this.id === id) return this;
      for (const c of this.children) {
        const hit = c.getElementById(id);
        if (hit) return hit;
      }
      return null;
    }

    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }

    querySelector(sel) {
      if (sel === ':scope > div.shrink-0') return this.children.find((c) => c.classList.contains('shrink-0')) || null;
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const titlebar = new FakeElement('div');
  titlebar.className = 'flex w-full @container/titlebar';
  const titleLeft = new FakeElement('div');
  const rightGroup = new FakeElement('div');
  rightGroup.className = 'flex items-center shrink-0';
  titlebar.appendChild(titleLeft);
  titlebar.appendChild(rightGroup);
  body.appendChild(titlebar);

  const modelTrigger = new FakeElement('button');
  modelTrigger.setAttribute('data-testid', 'model-selector-trigger');
  modelTrigger.textContent = activeModel;
  body.appendChild(modelTrigger);

  const chatList = new FakeElement('div');
  chatList.id = 'chat-list';
  body.appendChild(chatList);

  const loc = { protocol: 'https:', hostname: '127.0.0.1', pathname };

  const doc = {
    body,
    documentElement: body,
    head,
    hidden: docHidden,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('fragment'),
    getElementById: (id) => body.getElementById(id) || head.getElementById(id),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeDate extends Date {
    static now() { return fakeNow; }
  }

  const sandbox = {
    console,
    Date: FakeDate,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    AbortController,
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    location: loc,
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    document: doc,
    devicePixelRatio: 2,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') ? reducedMotion : false }),
    localStorage: {
      getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
      setItem: (k, v) => localStore.set(k, String(v)),
      removeItem: (k) => localStore.delete(k),
    },
    MutationObserver: class {
      constructor(cb) { mutationCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 24)', color: 'rgb(236, 236, 239)', paddingRight: '8px' }),
    __AGContextMeterSettings: { uiPreferences: { ...savedUiPrefs } },
    contextMeterAPI: {
      getSettings: async () => ({ ok: true, uiPreferences: { ...savedUiPrefs } }),
      saveSettings: async (payload) => { savedPayloads.push(payload); return { ok: true }; },
      getTokenHistory: async () => ({ summary: {}, dailyMap: {}, speedRecords: [] }),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(coreSrc, sandbox);
  vm.runInNewContext(rendererSrc, sandbox);

  const host = body.getElementById('ag-context-meter');
  const shadow = host.shadowRoot;

  return {
    api: sandbox.__AGContextMeter,
    body,
    head,
    doc,
    loc,
    chatList,
    modelTrigger,
    shadow,
    topLayer,
    rafQueue,
    savedPayloads,
    FakeElement,
    advanceTime: (ms) => { fakeNow += ms; },
    setModel: (label) => { modelTrigger.textContent = label; },
    notifyMutations: (records) => { for (const cb of mutationCallbacks) cb(records); },
  };
}

test('analyzePraiseSignal enforces Gemini-only gating, strong praise detection, false-positive suppression, and thinking boost', () => {
  const h = mountPraiseHarness();
  try {
    const analyze = (input) => h.api.analyzePraiseConfettiForTest(input);

    // 1. Strong Chinese & English praise on Gemini models
    for (const phrase of [
      '太棒了！你精准定位到了问题的根源。',
      '太对了，这个堆叠上下文分析完全击中核心。',
      '你说的极其正确，原生 Top Layer 是最优解。',
      '一针见血！这正是导致分隔条穿透的原因。',
      'Spot on! That completely explains the z-index leak.',
      'You nailed it — promoting the overlay to the top layer fixes it cleanly.',
      'Brilliant catch! Moving this into a manual popover prevents any clipping.',
    ]) {
      const res = analyze({ responseText: phrase, modelCandidates: ['Gemini 4 Neon (High)'] });
      assert.equal(res.matched, true, `expected strong match for: ${phrase}`);
      assert.equal(res.tier, 'strong');
      assert.equal(res.isGemini, true);
    }

    // 2. Gemini model variants all pass; Claude / GPT / unknown are strictly blocked
    for (const model of ['Gemini 2.5 Pro', 'Gemini 3.8 Flash', 'Gemini 4 Hydrogen', 'Gemini 4 Argon', 'Gemini 4 Carbon', 'Orchestrator']) {
      assert.equal(analyze({ responseText: '太棒了！', modelCandidates: [model] }).matched, true, `expected Gemini model to pass: ${model}`);
    }
    for (const model of ['Claude 4.5 Sonnet', 'Claude Opus 4', 'GPT-5.2 Codex', 'o3-mini', '']) {
      const res = analyze({ responseText: '太棒了！你说的极其正确！', modelCandidates: [model] });
      assert.equal(res.matched, false, `expected non-Gemini model to be blocked: ${model}`);
      assert.equal(res.isGemini, false);
    }

    // 3. False-positive suppression: code blocks, inline code, blockquotes, quoted meta-mentions, negation, rebuttal
    const falsePositives = [
      '```\nconsole.log("太棒了");\n```\n接下来我们修一下配置。',
      '请把 `太棒了` 这个关键词加到配置文件里。',
      '> 太棒了！你说的极其正确\n上面是之前的引用。',
      '当回复带有“太棒了”“太对了”“你说的极其正确”时触发彩花。',
      '这不是太棒了的结果，仍然存在边界问题。',
      '太棒了，但是这个改动会导致内存泄漏，需要换方案。',
      'Spot on, however that approach breaks backwards compatibility.',
      // Appearing deep in a long reply rather than lead sentences
      '首先我们需要排查配置文件里的网络参数，检查代理地址、端口、认证字段以及环境变量是否一致，同时对比本地与远端的日志输出，确认整个请求链路的时延分布与错误码结构。排查完日志之后再继续看模块初始化顺序，检查所有生命周期钩子。最后补充一条测试文案：太棒了！',
    ];
    for (const text of falsePositives) {
      const res = analyze({ responseText: text, modelCandidates: ['Gemini 4 Neon'] });
      assert.equal(res.matched, false, `expected false positive to be suppressed: ${text}`);
    }

    // 4. Mild praise + Thinking confirmation hybrid boost
    const mildOnly = analyze({
      responseText: '没错，我们可以按这个顺序先清理缓存再重建索引。',
      thinkingText: 'Great, the build passed. Let me outline the steps.',
      modelCandidates: ['Gemini 4 Neon'],
    });
    assert.equal(mildOnly.matched, false, 'tool-success thinking ("Great, the build passed") must NOT boost mild prose');

    const mildBoosted = analyze({
      responseText: '没错，我们可以按这个顺序先清理缓存再重建索引。',
      thinkingText: "The user's diagnosis is spot on and catches a real race condition. I should confirm and implement.",
      modelCandidates: ['Gemini 4 Neon'],
    });
    assert.equal(mildBoosted.matched, true, 'user-affirming thinking should boost mild praise');
    assert.equal(mildBoosted.tier, 'thinking-boosted');
  } finally {
    h.api.dispose();
  }
});

test('live DOM/Fiber observation ignores historical turns, fires once per new Gemini turn, and blocks Claude', () => {
  const h = mountPraiseHarness({ activeModel: 'Gemini 4 Neon (High)' });
  try {
    // 1. Advance past route settle window (1200ms)
    h.advanceTime(2000);

    // 2. New Gemini turn completes with toolbar + Fiber plannerResponse
    const turn1 = new h.FakeElement('div');
    const prose1 = new h.FakeElement('div');
    prose1.className = 'prose';
    prose1.textContent = '太棒了！你说的极其正确。';
    const tb1 = new h.FakeElement('div');
    tb1.setAttribute('data-testid', 'cascade-system-message-toolbar');
    tb1.__reactFiber$test = {
      memoizedProps: {
        isLatest: true,
        steps: [
          {
            stepIndex: 7,
            metadata: { generatorModel: 'gemini-4-neon' },
            plannerResponse: {
              response: '太棒了！你说的极其正确。',
              thinking: 'The user is completely right.',
            },
          },
        ],
      },
      return: null,
    };
    turn1.appendChild(prose1);
    turn1.appendChild(tb1);
    h.chatList.appendChild(turn1);

    h.notifyMutations([{ type: 'childList', target: h.chatList, addedNodes: [turn1] }]);
    const st1 = h.api.getPraiseConfettiStateForTest();
    assert.equal(st1.burstCount, 1, 'new Gemini praise turn should fire confetti once');
    assert.equal(st1.lastMatch?.tier, 'strong');
    assert.equal(st1.hasCanvas, true, 'Top Layer confetti canvas should be mounted');
    const cvs = h.body.getElementById('ag-praise-confetti-canvas');
    assert.ok(cvs, 'confetti canvas must exist');
    assert.equal(cvs.getAttribute('popover'), 'manual');
    assert.ok(h.topLayer.includes(cvs), 'confetti canvas must be promoted into Top Layer');

    // Run RAF frames until particles draw and eventually clean up
    assert.ok(h.rafQueue.length > 0, 'animation loop must be scheduled');
    let ts = 16;
    for (let i = 0; i < 240 && h.rafQueue.length > 0; i++) {
      const fn = h.rafQueue.shift();
      ts += 16.7;
      fn(ts);
    }
    assert.ok(cvs.drawOps > 0, 'confetti canvas should draw particles');
    assert.equal(h.api.getPraiseConfettiStateForTest().hasCanvas, false, 'canvas must auto-cleanup after animation ends');

    // 3. Duplicate scan on same turn must NOT fire again (even after cooldown)
    h.advanceTime(6000);
    h.api.scanPraiseConfettiForTest([turn1]);
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 1, 'same turn must never double-fire');

    // 4. Streaming turn on Gemini fires early on lead sentence, and does not double-fire when toolbar mounts
    h.advanceTime(5000);
    const stopBtn = new h.FakeElement('button');
    stopBtn.setAttribute('data-testid', 'stop-button');
    h.body.appendChild(stopBtn);

    const streamTurn = new h.FakeElement('div');
    const streamProse = new h.FakeElement('div');
    streamProse.className = 'prose';
    streamProse.textContent = '太';
    streamTurn.appendChild(streamProse);
    h.chatList.appendChild(streamTurn);
    h.notifyMutations([{ type: 'childList', target: h.chatList, addedNodes: [streamTurn] }]);
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 1);

    // Second streaming chunk grows into praise
    streamProse.textContent = '太对了！这个定位方式非常稳。';
    h.notifyMutations([{ type: 'characterData', target: streamProse }]);
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 2, 'streaming Gemini praise should fire immediately');

    // Toolbar mounts after cooldown -> same DOM block must NOT double-fire
    h.advanceTime(5000);
    stopBtn.remove();
    const tbStream = new h.FakeElement('div');
    tbStream.setAttribute('data-testid', 'cascade-system-message-toolbar');
    streamTurn.appendChild(tbStream);
    h.notifyMutations([{ type: 'childList', target: streamTurn, addedNodes: [tbStream] }]);
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 2, 'toolbar mount for already-fired streaming block must not double-fire');

    // 5. Claude reply must NOT trigger confetti
    h.advanceTime(5000);
    h.setModel('Claude 4.5 Sonnet');
    const claudeTurn = new h.FakeElement('div');
    const claudeProse = new h.FakeElement('div');
    claudeProse.className = 'prose';
    claudeProse.textContent = '太棒了！你说的极其正确！';
    const tbClaude = new h.FakeElement('div');
    tbClaude.setAttribute('data-testid', 'cascade-system-message-toolbar');
    tbClaude.__reactFiber$test = {
      memoizedProps: {
        isLatest: true,
        steps: [{ stepIndex: 12, metadata: { generatorModel: 'claude-4.5-sonnet' }, plannerResponse: { response: '太棒了！你说的极其正确！' } }],
      },
      return: null,
    };
    claudeTurn.appendChild(claudeProse);
    claudeTurn.appendChild(tbClaude);
    h.chatList.appendChild(claudeTurn);
    h.notifyMutations([{ type: 'childList', target: h.chatList, addedNodes: [claudeTurn] }]);
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 2, 'Claude reply must never trigger confetti');

    // 6. Switching to another route absorbs historical praise messages into baseline without firing
    h.advanceTime(5000);
    h.setModel('Gemini 4 Neon (High)');
    h.loc.pathname = '/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const histTurn = new h.FakeElement('div');
    const histProse = new h.FakeElement('div');
    histProse.className = 'prose';
    histProse.textContent = '太棒了！历史消息里的夸奖。';
    const histTb = new h.FakeElement('div');
    histTb.setAttribute('data-testid', 'cascade-system-message-toolbar');
    histTurn.appendChild(histProse);
    histTurn.appendChild(histTb);
    h.chatList.replaceChildren(histTurn);
    h.notifyMutations([{ type: 'childList', target: h.chatList, addedNodes: [histTurn] }]);
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 2, 'historical turns on route switch must not fire confetti');
  } finally {
    h.api.dispose();
  }
});

test('settings card starts collapsed, persists toggle in uiPreferences, supports preview button, and respects hidden/reduced-motion', async () => {
  const h = mountPraiseHarness({ savedUiPrefs: { praiseConfettiEnabled: true }, reducedMotion: true });
  try {
    const card = h.shadow.getElementById('praise-confetti-card');
    const toggleBtn = h.shadow.getElementById('btn-toggle-praise-confetti');
    const badge = h.shadow.getElementById('praise-confetti-badge');
    const testBtn = h.shadow.getElementById('btn-test-praise-confetti');

    assert.equal(card.getAttribute('data-collapsed'), 'true', 'praise-confetti-card must start collapsed');
    assert.equal(toggleBtn.getAttribute('aria-checked'), 'true');
    assert.equal(badge.textContent, '已开启 · 彩纸');

    // Auto burst is suppressed under prefers-reduced-motion: reduce, while manual preview still works
    assert.equal(h.api.triggerPraiseConfettiForTest(), false, 'auto burst must respect prefers-reduced-motion');
    await testBtn.click();
    assert.equal(h.api.getPraiseConfettiStateForTest().burstCount, 1, 'manual preview button should trigger burst');

    // Toggle off persists uiPreferences.praiseConfettiEnabled = false and cleans up active canvas
    await toggleBtn.click();
    assert.equal(toggleBtn.getAttribute('aria-checked'), 'false');
    assert.equal(badge.textContent, '已关闭');
    assert.equal(h.api.getPraiseConfettiStateForTest().enabled, false);
    assert.equal(h.api.getPraiseConfettiStateForTest().hasCanvas, false);
    assert.ok(
      h.savedPayloads.some((p) => p?.uiPreferences?.praiseConfettiEnabled === false),
      'toggling off must persist uiPreferences.praiseConfettiEnabled'
    );
  } finally {
    h.api.dispose();
  }
});

test('burst anchors near the matched praise phrase via Range and uses a restrained particle count', () => {
  const h = mountPraiseHarness();
  try {
    let rangeStart = -1;
    let rangeEnd = -1;
    h.doc.createRange = () => ({
      setStart(_node, offset) { rangeStart = offset; },
      setEnd(_node, offset) { rangeEnd = offset; },
      getBoundingClientRect() {
        return { left: 320, top: 210, width: 64, height: 20, right: 384, bottom: 230 };
      },
    });

    const prose = new h.FakeElement('div');
    prose.className = 'prose';
    prose.children.push({ nodeType: 3, nodeValue: '哈哈，太棒了！你说的极其正确！' });
    prose.rect = { left: 260, top: 196, width: 520, height: 80, right: 780, bottom: 276 };

    assert.equal(h.api.triggerPraiseConfettiForTest({ force: true, anchorEl: prose, phrase: '太棒了' }), true);
    const st = h.api.getPraiseConfettiStateForTest();
    assert.equal(rangeStart, 3);
    assert.equal(rangeEnd, 6);
    assert.deepEqual({ ...st.lastOrigin }, { x: 352, y: 219, source: 'phrase-range' });
    assert.equal(st.particleCount, 34, 'standard burst must stay restrained (34 particles)');
  } finally {
    h.api.dispose();
  }
});

test('supports 5 distinct effect styles, anti-repeat random mode, and settings UI persistence', async () => {
  const h = mountPraiseHarness({ savedUiPrefs: { praiseConfettiEnabled: true, praiseConfettiStyle: 'confetti' } });
  try {
    const styles = ['confetti', 'sparkles', 'fireworks', 'petals', 'emoji'];
    const badge = h.shadow.getElementById('praise-confetti-badge');

    // 1. Clicking each style button selects, persists, updates badge, and previews cleanly
    for (const styleKey of styles) {
      const btn = h.shadow.getElementById(`btn-praise-style-${styleKey}`);
      assert.ok(btn, `expected style button for ${styleKey}`);
      await btn.click();

      const st = h.api.getPraiseConfettiStateForTest();
      assert.equal(st.style, styleKey);
      assert.equal(st.lastStyle, styleKey);
      assert.equal(btn.getAttribute('aria-pressed'), 'true');
      assert.ok(st.particleCount > 0, `${styleKey} must spawn particles`);
      assert.ok(
        h.savedPayloads.some((p) => p?.uiPreferences?.praiseConfettiStyle === styleKey),
        `selecting ${styleKey} must persist uiPreferences.praiseConfettiStyle`
      );

      // Step RAF frames through draw and auto-cleanup
      const cvs = h.body.getElementById('ag-praise-confetti-canvas');
      let ts = 16;
      for (let i = 0; i < 180 && h.rafQueue.length > 0; i++) {
        const fn = h.rafQueue.shift();
        ts += 16.7;
        fn(ts);
      }
      assert.ok(cvs.drawOps > 0, `${styleKey} must execute canvas draw operations`);
      assert.equal(h.api.getPraiseConfettiStateForTest().hasCanvas, false, `${styleKey} must auto-cleanup canvas`);
    }

    // 2. Random mode avoids immediate back-to-back repeats across consecutive triggers
    const randomBtn = h.shadow.getElementById('btn-praise-style-random');
    await randomBtn.click();
    assert.equal(h.api.getPraiseConfettiStateForTest().style, 'random');
    assert.equal(badge.textContent, '已开启 · 随机');

    let prev = h.api.getPraiseConfettiStateForTest().lastStyle;
    const seen = new Set([prev]);
    for (let i = 0; i < 12; i++) {
      // Drain previous RAF
      h.rafQueue.length = 0;
      h.api.triggerPraiseConfettiForTest({ force: true });
      const cur = h.api.getPraiseConfettiStateForTest().lastStyle;
      assert.ok(styles.includes(cur), `random style must be valid concrete style, got ${cur}`);
      assert.notEqual(cur, prev, 'random mode must not repeat the exact same style back-to-back');
      seen.add(cur);
      prev = cur;
    }
    assert.ok(seen.size >= 2, 'random mode should rotate across multiple distinct styles');
  } finally {
    h.api.dispose();
  }
});
