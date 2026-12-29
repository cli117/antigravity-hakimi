'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const deepLink = require(path.join(ROOT, 'payload', 'dist', 'hakimi-deep-link.js'));
const meterMain = require(path.join(ROOT, 'payload', 'dist', 'meter-main.js'));
const {
  TAGS,
  generateMeterPreloadCode,
  injectMainDeepLinkSource,
  cleanMainDeepLinkSource,
  injectMainNetworkSource,
  cleanMainNetworkSource,
} = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'payload', 'dist', 'hakimi-asar-packer.js'));
const { buildRenderer } = require(path.join(ROOT, 'scripts', 'build-renderer.js'));

const UUID_A = '90b540a8-bbdb-405e-a10d-52ac46786595';
const UUID_B = '11111111-2222-3333-4444-555555555555';
const UUID_SQ = '22222222-3333-4444-5555-666666666666';
const UUID_SUB = '33333333-4444-5555-6666-777777777777';

test('parseConversationDeepLink accepts supported antigravity conversation URLs and rejects invalid or official ones', () => {
  assert.deepEqual(deepLink.parseConversationDeepLink(`antigravity://c/${UUID_A}`), {
    cascadeId: UUID_A,
    rawUrl: `antigravity://c/${UUID_A}`,
  });
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity://conversation/${UUID_A.toUpperCase()}/`),
    {
      cascadeId: UUID_A,
      rawUrl: `antigravity://conversation/${UUID_A.toUpperCase()}/`,
    }
  );
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity-insiders://conversations/${UUID_B}`),
    {
      cascadeId: UUID_B,
      rawUrl: `antigravity-insiders://conversations/${UUID_B}`,
    }
  );
  // Explicit Side Question query variants
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity://c/${UUID_A}?sideQuestion=${UUID_SQ.toUpperCase()}`),
    {
      cascadeId: UUID_A,
      sideQuestionId: UUID_SQ,
      rawUrl: `antigravity://c/${UUID_A}?sideQuestion=${UUID_SQ.toUpperCase()}`,
    }
  );
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity://conversation/${UUID_A}?side_question=${UUID_SQ}`),
    {
      cascadeId: UUID_A,
      sideQuestionId: UUID_SQ,
      rawUrl: `antigravity://conversation/${UUID_A}?side_question=${UUID_SQ}`,
    }
  );
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity://c/${UUID_A}?tab=side_question__${UUID_SQ}`),
    {
      cascadeId: UUID_A,
      sideQuestionId: UUID_SQ,
      rawUrl: `antigravity://c/${UUID_A}?tab=side_question__${UUID_SQ}`,
    }
  );
  // Non-side-question tab and self-referential sideQuestion stay clean main conversation links
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity://c/${UUID_A}?tab=overview`),
    {
      cascadeId: UUID_A,
      rawUrl: `antigravity://c/${UUID_A}?tab=overview`,
    }
  );
  assert.deepEqual(
    deepLink.parseConversationDeepLink(`antigravity://c/${UUID_A}?sideQuestion=${UUID_A}`),
    {
      cascadeId: UUID_A,
      rawUrl: `antigravity://c/${UUID_A}?sideQuestion=${UUID_A}`,
    }
  );

  // Official hosts & empty host (which collides with official LZd) must be ignored
  for (const ignored of [
    '',
    null,
    `https://c/${UUID_A}`,
    `antigravity:///c/${UUID_A}`,
    `antigravity://open?prompt=hi`,
    `antigravity://teleport/ai_studio?blob_id=1&signature=2`,
    `antigravity://oauth-success`,
    `antigravity://plugins/foo`,
    `antigravity://customizations/marketplaces/m/plugins/p`,
    `antigravity://c/not-a-uuid`,
    `antigravity://c/${UUID_A}/extra`,
    `antigravity://c/${UUID_A}?sideQuestion=not-a-uuid`,
    `antigravity://c/${UUID_A}?side_question=`,
    `antigravity://c/${UUID_A}?tab=side_question__bad`,
    `antigravity://user@c/${UUID_A}`,
    `antigravity://c:8080/${UUID_A}`,
    `antigravity://c/../../etc/passwd`,
  ]) {
    assert.equal(deepLink.parseConversationDeepLink(ignored), null, `expected null for ${String(ignored)}`);
  }
});

test('PAYLOAD_FILES, preload bridge, and dist/main.js startup injection wire hakimi-deep-link idempotently', () => {
  assert.ok(PAYLOAD_FILES.includes('hakimi-deep-link.js'));

  const preloadCode = generateMeterPreloadCode();
  assert.ok(preloadCode.includes('getPendingConversationDeepLink'));
  assert.ok(preloadCode.includes('ackConversationDeepLink'));
  assert.ok(preloadCode.includes('onConversationDeepLink'));
  assert.ok(preloadCode.includes('context-meter:deep-link-pending'));
  assert.ok(preloadCode.includes('context-meter:deep-link-ack'));
  assert.ok(preloadCode.includes('context-meter:open-conversation'));

  const original = '"use strict";\nconsole.log("entry");\n';
  const injected = injectMainNetworkSource(injectMainDeepLinkSource(original, './hakimi-deep-link'), './hakimi-network');
  assert.ok(injected.includes(TAGS.DEEP_LINK_INIT_START));
  assert.ok(injected.includes(TAGS.DEEP_LINK_INIT_END));
  assert.ok(injected.indexOf(TAGS.NETWORK_INIT_START) < injected.indexOf(TAGS.DEEP_LINK_INIT_START));
  assert.equal(
    injectMainNetworkSource(injectMainDeepLinkSource(injected, './hakimi-deep-link'), './hakimi-network'),
    injected,
    're-injecting must be idempotent'
  );
  assert.equal(cleanMainNetworkSource(cleanMainDeepLinkSource(injected)), original);

  // Fail-open when require throws
  const logs = [];
  const ctx = {
    require: () => { throw new Error('boom'); },
    console: { warn: (...a) => logs.push(a.join(' ')) },
    ranOriginal: false,
  };
  vm.runInNewContext(
    injectMainDeepLinkSource('"use strict";\nranOriginal = true;\n', './hakimi-deep-link'),
    ctx
  );
  assert.equal(ctx.ranOriginal, true);
  assert.ok(logs.some((m) => m.includes('[HakimiDeepLink]')));
});

test('initializeDeepLink captures cold-start argv, open-url, second-instance and supports peek/ack/TTL', () => {
  deepLink.resetDeepLinkStateForTest();
  let nowMs = 10000;
  const fakeApp = new EventEmitter();
  let appReady = false;
  fakeApp.isReady = () => appReady;
  let focusStealCalls = 0;
  fakeApp.focus = (opts) => { if (opts?.steal) focusStealCalls++; };

  const scheduled = [];
  const ok = deepLink.initializeDeepLink({
    force: true,
    argv: ['/Applications/哈基米.app/Contents/MacOS/Antigravity', `antigravity://conversation/${UUID_A}`],
    electron: { app: fakeApp },
    now: () => nowMs,
    schedule: (fn) => scheduled.push(fn),
  });
  assert.equal(ok, true);
  assert.equal(scheduled.length, 0, 'cold-start argv should stay queued without premature dispatch');
  assert.deepEqual(deepLink.getPendingConversationDeepLink(nowMs), { cascadeId: UUID_A, seq: 1 });

  // Non-conversation open-url must not call preventDefault or overwrite pending target
  let officialPrevented = false;
  fakeApp.emit('open-url', { preventDefault: () => { officialPrevented = true; } }, 'antigravity://oauth-success');
  assert.equal(officialPrevented, false);
  assert.deepEqual(deepLink.getPendingConversationDeepLink(nowMs), { cascadeId: UUID_A, seq: 1 });

  // Conversation open-url before app.isReady calls preventDefault and replaces pending without dispatching
  let convPrevented = false;
  fakeApp.emit('open-url', { preventDefault: () => { convPrevented = true; } }, `antigravity://c/${UUID_B}`);
  assert.equal(convPrevented, true);
  assert.equal(scheduled.length, 0);
  assert.deepEqual(deepLink.getPendingConversationDeepLink(nowMs), { cascadeId: UUID_B, seq: 2 });

  // Stale ack(1) must not clear seq 2
  assert.equal(deepLink.ackConversationDeepLink(1), false);
  assert.deepEqual(deepLink.getPendingConversationDeepLink(nowMs), { cascadeId: UUID_B, seq: 2 });

  // Exact ack(2) clears pending
  assert.equal(deepLink.ackConversationDeepLink(2), true);
  assert.equal(deepLink.getPendingConversationDeepLink(nowMs), null);

  // second-instance after ready enqueues and schedules dispatch
  appReady = true;
  fakeApp.emit('second-instance', {}, ['Antigravity', `antigravity://c/${UUID_A}`]);
  assert.equal(scheduled.length, 1);
  assert.deepEqual(deepLink.getPendingConversationDeepLink(nowMs), { cascadeId: UUID_A, seq: 3 });

  // TTL expiration clears stale entry
  assert.equal(
    deepLink.getPendingConversationDeepLink(nowMs + deepLink.PENDING_DEEP_LINK_TTL_MS + 1),
    null
  );
  assert.equal(focusStealCalls, 0);
  deepLink.resetDeepLinkStateForTest();
});

test('dispatchPendingDeepLink prefers window already viewing target conversation, else last focused, and ignores SSH windows', () => {
  deepLink.resetDeepLinkStateForTest();
  const makeWin = (name, url, { minimized = false, loading = false, ssh = false } = {}) => {
    const sent = [];
    const events = [];
    const wc = {
      isDestroyed: () => false,
      getURL: () => url,
      isLoadingMainFrame: () => loading,
      send: (ch, payload) => sent.push({ ch, payload }),
    };
    return {
      name,
      ssh,
      sent,
      events,
      webContents: wc,
      isDestroyed: () => false,
      isMinimized: () => minimized,
      restore: () => events.push('restore'),
      show: () => events.push('show'),
      focus: () => events.push('focus'),
    };
  };

  const sshWin = makeWin('ssh', `http://127.0.0.1:40001/c/${UUID_A}`, { ssh: true });
  const win1 = makeWin('win1', `http://127.0.0.1:50001/c/${UUID_B}`);
  const win2 = makeWin('win2', `http://127.0.0.1:50001/c/${UUID_A}`, { minimized: true });
  const injectedWins = [];
  let appFocusCalls = 0;

  const deps = {
    electron: { app: { isReady: () => true, focus: () => { appFocusCalls++; } } },
    utils: {
      getLocalHubWindows: () => [sshWin, win1, win2],
      getLastFocusedLocalHubWindow: () => win1,
    },
    meterMain: {
      getWindowWebContents: (w) => w.webContents,
      ensureMeterInjected: (w) => { injectedWins.push(w.name); return Promise.resolve(true); },
    },
    getRemoteBackendForWindow: (w) => (w.ssh ? { hostId: 'h1' } : null),
    deferDispatch: true,
  };

  // Case 1: win2 already shows UUID_A -> pick win2 even though win1 was last focused
  deepLink.enqueueConversationDeepLink(`antigravity://c/${UUID_A}`, deps);
  const res1 = deepLink.dispatchPendingDeepLink(deps);
  assert.equal(res1.dispatched, true);
  assert.equal(res1.window, win2);
  assert.deepEqual(win2.events, ['restore', 'show', 'focus']);
  assert.equal(win2.sent.length, 1);
  assert.equal(win2.sent[0].ch, 'context-meter:open-conversation');
  assert.equal(win2.sent[0].payload.cascadeId, UUID_A);
  assert.equal(sshWin.sent.length, 0);
  assert.equal(appFocusCalls, 1);
  assert.deepEqual(injectedWins, ['win2']);

  // Case 2: Window already showing ?tab=side_question__<sq> is preferred for both bare <sq> and explicit <parent>?sideQuestion=<sq>
  const winSq = makeWin('winSq', `http://127.0.0.1:50001/c/${UUID_A}?tab=side_question__${UUID_SQ}`);
  const sqDeps = {
    ...deps,
    utils: {
      getLocalHubWindows: () => [win1, winSq],
      getLastFocusedLocalHubWindow: () => win1,
    },
  };
  deepLink.enqueueConversationDeepLink(`antigravity://c/${UUID_SQ}`, sqDeps);
  const resSqBare = deepLink.dispatchPendingDeepLink(sqDeps);
  assert.equal(resSqBare.dispatched, true);
  assert.equal(resSqBare.window, winSq);
  assert.equal(winSq.sent[0].payload.cascadeId, UUID_SQ);

  deepLink.enqueueConversationDeepLink(`antigravity://c/${UUID_A}?sideQuestion=${UUID_SQ}`, sqDeps);
  const resSqExplicit = deepLink.dispatchPendingDeepLink(sqDeps);
  assert.equal(resSqExplicit.dispatched, true);
  assert.equal(resSqExplicit.window, winSq);
  assert.equal(winSq.sent[1].payload.cascadeId, UUID_A);
  assert.equal(winSq.sent[1].payload.sideQuestionId, UUID_SQ);

  // Case 3: No window currently shows new UUID -> fall back to getLastFocusedLocalHubWindow (win1)
  const UUID_C = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  deepLink.enqueueConversationDeepLink(`antigravity://conversation/${UUID_C}`, deps);
  const res2 = deepLink.dispatchPendingDeepLink(deps);
  assert.equal(res2.dispatched, true);
  assert.equal(res2.window, win1);
  assert.equal(win1.sent.length, 1);
  assert.equal(win1.sent[0].payload.cascadeId, UUID_C);

  // Case 4: Target window still loading -> keep queued for renderer pull after load
  const loadingWin = makeWin('loading', 'http://127.0.0.1:50001/', { loading: true });
  const res3 = deepLink.dispatchPendingDeepLink({
    ...deps,
    utils: { getLocalHubWindows: () => [loadingWin] },
  });
  assert.equal(res3.dispatched, false);
  assert.equal(res3.reason, 'loading');
  assert.equal(deepLink.getPendingConversationDeepLink()?.cascadeId, UUID_C);

  deepLink.resetDeepLinkStateForTest();
});

test('meter-main deep-link IPC handlers allow local Hub main frame and block Remote SSH or non-local senders', async () => {
  deepLink.resetDeepLinkStateForTest();
  deepLink.enqueueConversationDeepLink(`antigravity://c/${UUID_A}`, { deferDispatch: true });

  const localDeps = {
    isLocalMainFrameSender: () => new URL('http://127.0.0.1:50001/'),
    getRemoteBackendForSender: () => null,
    deepLink,
  };
  const pending = await meterMain.handleDeepLinkPending({ sender: {} }, localDeps);
  assert.deepEqual(pending, { cascadeId: UUID_A, seq: 1 });

  // Remote SSH sender gets null / { ok: false } and cannot consume local pending link
  const sshDeps = {
    isLocalMainFrameSender: () => new URL('http://127.0.0.1:50001/'),
    getRemoteBackendForSender: () => ({ hostId: 'remote-1' }),
    deepLink,
  };
  assert.equal(await meterMain.handleDeepLinkPending({ sender: {} }, sshDeps), null);
  assert.deepEqual(await meterMain.handleDeepLinkAck({ sender: {} }, 1, sshDeps), { ok: false });
  assert.deepEqual(deepLink.getPendingConversationDeepLink(), { cascadeId: UUID_A, seq: 1 });

  // Local ack succeeds
  assert.deepEqual(await meterMain.handleDeepLinkAck({ sender: {} }, 1, localDeps), { ok: true });
  assert.equal(deepLink.getPendingConversationDeepLink(), null);

  // Non-local / subframe sender rejected
  await assert.rejects(
    () => meterMain.handleDeepLinkPending({ sender: {} }, { isLocalMainFrameSender: () => null }),
    /仅允许本机主聊天窗口/
  );
  await assert.rejects(
    () => meterMain.handleDeepLinkAck({ sender: {} }, 1, { isLocalMainFrameSender: () => null }),
    /仅允许本机主聊天窗口/
  );

  deepLink.resetDeepLinkStateForTest();
});

function createRendererDeepLinkHarness({
  pathname = '/',
  search = '',
  hash = '',
  routerWrapped = true,
  isRemote = false,
  pending = null,
  sidebarCascadeId = null,
  hostStoreState = null,
} = {}) {
  const rendererPath = path.join(ROOT, 'payload', 'dist', 'meter-renderer.js');
  if (!fs.existsSync(rendererPath)) buildRenderer();
  const code = fs.readFileSync(rendererPath, 'utf8');

  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.className = '';
      this.style = { setProperty() {}, removeProperty() {} };
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.hidden = false;
      this.shadowRoot = null;
      this.dataset = {};
      this.clicked = 0;
      this.classList = {
        add() {},
        remove() {},
        toggle() { return false; },
        contains() { return false; },
      };
    }
    get childElementCount() { return this.children.length; }
    get firstElementChild() { return this.children[0] || null; }
    set innerHTML(html) {
      this.children = [];
      const stripped = String(html || '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
      const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(stripped)) !== null) {
        const child = new FakeElement(m[1]);
        const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(m[2] || '')) !== null) {
          child.setAttribute(am[1], am[2] ?? '');
          if (am[1] === 'hidden') child.hidden = true;
        }
        this.appendChild(child);
      }
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attrs.set(k, s);
      if (k === 'id') this.id = s;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('shadow-root');
      return this.shadowRoot;
    }
    addEventListener() {}
    removeEventListener() {}
    click() { this.clicked++; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    getElementById(id) {
      if (this.id === id) return this;
      for (const c of this.children) {
        const hit = c.getElementById(id);
        if (hit) return hit;
      }
      return null;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        if (sel === '[data-testid="conversation-row-sidebar"][data-cascade-id]') {
          if (node.getAttribute('data-testid') === 'conversation-row-sidebar' && node.hasAttribute('data-cascade-id')) {
            out.push(node);
          }
        } else if (sel === '[data-side-panel-maximized="true"]') {
          if (node.getAttribute('data-side-panel-maximized') === 'true') out.push(node);
        } else if (sel === '[data-testid="toggle-maximize-pane"]') {
          if (node.getAttribute('data-testid') === 'toggle-maximize-pane') out.push(node);
        } else if (sel === '[data-testid="side-panel-popover"]') {
          if (node.getAttribute('data-testid') === 'side-panel-popover') out.push(node);
        } else if (sel === 'a[href]' || sel === 'a') {
          if (node.tagName === 'A') out.push(node);
        }
        for (const c of node.children) walk(c);
      };
      for (const c of this.children) walk(c);
      return out;
    }
  }

  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const rootEl = new FakeElement('div');
  rootEl.setAttribute('id', 'root');
  const mainEl = new FakeElement('main');
  rootEl.appendChild(mainEl);
  body.appendChild(rootEl);

  let currentStoreState = hostStoreState;
  const dispatchedActions = [];
  const storeSubscribers = new Set();
  const hostStore = hostStoreState
    ? {
      getState: () => currentStoreState,
      dispatch: (action) => { dispatchedActions.push(JSON.parse(JSON.stringify(action))); },
      subscribe: (fn) => {
        storeSubscribers.add(fn);
        return () => storeSubscribers.delete(fn);
      },
    }
    : null;
  if (hostStore) {
    mainEl.__reactFiber$test = {
      memoizedProps: { value: { store: hostStore } },
      return: null,
      child: null,
      sibling: null,
    };
  }

  let sidebarAnchor = null;
  if (sidebarCascadeId) {
    const row = new FakeElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('data-cascade-id', sidebarCascadeId);
    sidebarAnchor = new FakeElement('a');
    sidebarAnchor.setAttribute('href', `/c/${sidebarCascadeId}`);
    row.appendChild(sidebarAnchor);
    body.appendChild(row);
  }

  const doc = {
    head,
    body,
    documentElement: new FakeElement('html'),
    hidden: false,
    readyState: 'complete',
    createElement: (tag) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('fragment'),
    getElementById: (id) => head.getElementById(id) || body.getElementById(id),
    querySelector: (sel) => body.querySelector(sel) || head.querySelector(sel),
    querySelectorAll: (sel) => [...body.querySelectorAll(sel), ...head.querySelectorAll(sel)],
    addEventListener() {},
    removeEventListener() {},
  };

  class FakeHistory {
    constructor() {
      this.state = { __TSR_index: 2, key: 'init', __TSR_key: 'init' };
    }
    pushState(st, _title, url) {
      this.state = st;
      applyUrl(url);
    }
  }

  const pushCalls = [];
  const assignCalls = [];
  const locationObj = {
    protocol: 'http:',
    hostname: '127.0.0.1',
    pathname,
    search,
    hash,
    assign(url) {
      assignCalls.push(url);
      applyUrl(url);
    },
  };
  function applyUrl(url) {
    const parsed = new URL(url, 'http://127.0.0.1:50001');
    locationObj.pathname = parsed.pathname;
    locationObj.search = parsed.search;
    locationObj.hash = parsed.hash;
  }

  const historyObj = new FakeHistory();
  const wrapRouterPushState = () => {
    historyObj.pushState = function (st, title, url) {
      pushCalls.push({ state: st, url });
      return FakeHistory.prototype.pushState.call(this, st, title, url);
    };
  };
  if (routerWrapped) wrapRouterPushState();

  const acks = [];
  let pushListener = null;
  let unsubCalled = 0;
  let pendingGetCalls = 0;
  const timers = new Map();
  let nextTimerId = 1;

  const contextMeterAPI = {
    getPendingConversationDeepLink: async () => {
      pendingGetCalls++;
      return pending;
    },
    ackConversationDeepLink: async (seq) => {
      acks.push(seq);
      return { ok: true };
    },
    onConversationDeepLink: (cb) => {
      pushListener = cb;
      return () => {
        unsubCalled++;
        pushListener = null;
      };
    },
    getSettings: async () => ({ ok: true, uiPreferences: {} }),
    getTokenHistory: async () => ({ ok: false }),
    getModulesStatus: async () => ({ ok: false }),
    getCliUnlockStatus: async () => ({ ok: false }),
    getHakimiUpgradeStatus: async () => ({ ok: false }),
    getHakimiIconStatus: async () => ({ ok: false }),
    getAccountsStatus: async () => ({ ok: false }),
  };

  let fakeNow = 1000;
  const FakeDate = class extends Date {
    static now() { return fakeNow; }
  };

  const sandbox = {
    console,
    Math,
    Date: FakeDate,
    JSON,
    Set,
    Map,
    WeakMap,
    WeakSet,
    Promise,
    URL,
    AbortController,
    History: FakeHistory,
    history: historyObj,
    document: doc,
    location: locationObj,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 24)', paddingRight: '0px' }),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.contextMeterAPI = contextMeterAPI;
  if (isRemote) {
    sandbox.__AGContextMeterRemote = { kind: 'ssh', hostId: 'ssh-1', label: 'devbox' };
  }

  vm.runInNewContext(code, sandbox, { filename: 'meter-renderer.js' });

  const flushTimers = (advanceMs = 100) => {
    fakeNow += advanceMs;
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, entry] of entries) {
      entry.fn();
    }
  };

  return {
    meter: sandbox.__AGContextMeter,
    doc,
    body,
    FakeElement,
    locationObj,
    historyObj,
    pushCalls,
    assignCalls,
    acks,
    sidebarAnchor,
    timers,
    wrapRouterPushState,
    flushTimers,
    dispatchedActions,
    setHostStoreState: (next) => {
      currentStoreState = next;
      for (const fn of storeSubscribers) fn();
    },
    emitPush: (payload) => pushListener && pushListener(payload),
    getUnsubCalled: () => unsubCalled,
    getPendingGetCalls: () => pendingGetCalls,
  };
}

test('renderer deep-link navigates via TanStack Router pushState with valid __TSR_index state on warm push', () => {
  const h = createRendererDeepLinkHarness({ pathname: `/c/${UUID_B}` });
  h.emitPush({ cascadeId: UUID_A, seq: 5 });

  assert.equal(h.pushCalls.length, 1);
  assert.equal(h.pushCalls[0].url, `/c/${UUID_A}`);
  assert.equal(h.pushCalls[0].state.__TSR_index, 3);
  assert.equal(typeof h.pushCalls[0].state.key, 'string');
  assert.equal(h.pushCalls[0].state.__TSR_key, h.pushCalls[0].state.key);
  assert.equal(h.locationObj.pathname, `/c/${UUID_A}`);
  assert.deepEqual(h.acks, [5]);

  // Duplicate seq is ignored
  h.emitPush({ cascadeId: UUID_A, seq: 5 });
  assert.equal(h.pushCalls.length, 1);

  // Already on target without query params -> acks but does not push redundant history entry
  h.emitPush({ cascadeId: UUID_A, seq: 6 });
  assert.equal(h.pushCalls.length, 1);
  assert.deepEqual(h.acks, [5, 6]);

  h.meter.dispose();
  assert.equal(h.getUnsubCalled(), 1);
});

test('renderer deep-link waits for #t= auth bootstrap removal and router wrap on cold start without premature ack', async () => {
  const h = createRendererDeepLinkHarness({
    pathname: '/',
    hash: '#t=secret-bootstrap-token',
    routerWrapped: false,
    pending: { cascadeId: UUID_A, seq: 1 },
  });

  // Let initial getPendingConversationDeepLink promise resolve
  await new Promise((r) => setImmediate(r));
  assert.equal(h.pushCalls.length, 0);
  assert.deepEqual(h.acks, [], 'must not ack while auth bootstrap token is still in hash');

  // Even if disposed before ready (e.g. did-finish-load re-injection), pending stays un-acked
  // and flushing timers after dispose must not trigger navigation or ack
  h.meter.dispose();
  h.locationObj.hash = '';
  h.wrapRouterPushState();
  h.flushTimers(200);
  assert.deepEqual(h.acks, []);
  assert.equal(h.pushCalls.length, 0);

  // Simulate second injection after did-finish-load: bootstrap clears hash, then router wraps pushState
  const h2 = createRendererDeepLinkHarness({
    pathname: '/',
    hash: '#t=secret-bootstrap-token',
    routerWrapped: false,
    pending: { cascadeId: UUID_A, seq: 1 },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(h2.pushCalls.length, 0);

  h2.locationObj.hash = '';
  h2.flushTimers(100);
  assert.equal(h2.pushCalls.length, 0, 'waits briefly for TanStack Router pushState wrap before fallback');

  h2.wrapRouterPushState();
  h2.flushTimers(100);
  assert.equal(h2.pushCalls.length, 1);
  assert.equal(h2.pushCalls[0].url, `/c/${UUID_A}`);
  assert.deepEqual(h2.acks, [1]);
  h2.meter.dispose();
});

test('renderer deep-link defers on /onboarding, falls back when router is unwrapped, and skips Remote SSH windows', async () => {
  // 1. /onboarding deferral
  const hOnboard = createRendererDeepLinkHarness({ pathname: '/onboarding', routerWrapped: true });
  hOnboard.emitPush({ cascadeId: UUID_A, seq: 7 });
  assert.equal(hOnboard.pushCalls.length, 0);
  assert.deepEqual(hOnboard.acks, []);

  hOnboard.locationObj.pathname = '/';
  hOnboard.flushTimers(100);
  assert.equal(hOnboard.pushCalls.length, 1);
  assert.equal(hOnboard.locationObj.pathname, `/c/${UUID_A}`);
  assert.deepEqual(hOnboard.acks, [7]);
  hOnboard.meter.dispose();

  // 2. Unwrapped fallback: sidebar click first, then location.assign
  const hSidebar = createRendererDeepLinkHarness({
    pathname: '/',
    routerWrapped: false,
    sidebarCascadeId: UUID_A,
  });
  hSidebar.meter.handleConversationDeepLinkForTest({ cascadeId: UUID_A, seq: 8 }, { fallbackWaitMs: 200 });
  hSidebar.flushTimers(250);
  assert.equal(hSidebar.sidebarAnchor.clicked, 1);
  assert.equal(hSidebar.assignCalls.length, 0);
  assert.deepEqual(hSidebar.acks, [8]);
  hSidebar.meter.dispose();

  const hAssign = createRendererDeepLinkHarness({ pathname: '/', routerWrapped: false });
  hAssign.meter.handleConversationDeepLinkForTest({ cascadeId: UUID_A, seq: 9 }, { fallbackWaitMs: 200 });
  hAssign.flushTimers(250);
  assert.deepEqual(hAssign.assignCalls, [`/c/${UUID_A}`]);
  assert.deepEqual(hAssign.acks, [9]);
  hAssign.meter.dispose();

  // 3. Remote SSH window does not subscribe or pull pending local deep links
  const hSsh = createRendererDeepLinkHarness({ isRemote: true, pending: { cascadeId: UUID_A, seq: 10 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(hSsh.getPendingGetCalls(), 0);
  assert.equal(hSsh.meter.handleConversationDeepLinkForTest({ cascadeId: UUID_A, seq: 10 }), false);
  hSsh.meter.dispose();
});

test('renderer deep-link auto-resolves bare Side Question UUID (including nested owner and archived parent) and opens right AuxPane tab', () => {
  const h = createRendererDeepLinkHarness({
    pathname: `/c/${UUID_B}`,
    hostStoreState: {
      trajectorySummaries: {
        hasLoadedInitialSummaries: true,
        snapshotInFlight: false,
        summaries: {
          [UUID_A]: { annotations: { archived: true } },
          [UUID_SUB]: {
            trajectoryMetadata: { parentConversationId: UUID_A },
            annotations: { sideQuestionCascadeIds: [UUID_SQ] },
          },
        },
      },
      sidePanelV2: { conversationPanes: {} },
      sideQuestion: { states: {} },
    },
  });

  h.emitPush({ cascadeId: UUID_SQ, seq: 11 });
  assert.equal(h.pushCalls.length, 1);
  assert.equal(h.pushCalls[0].url, `/c/${UUID_A}?tab=side_question__${UUID_SQ}`);
  assert.equal(h.locationObj.pathname, `/c/${UUID_A}`);
  assert.equal(h.locationObj.search, `?tab=side_question__${UUID_SQ}`);
  assert.deepEqual(h.acks, [11]);
  assert.deepEqual(
    h.dispatchedActions.map((a) => a.type),
    ['sidePanelV2/setContent', 'sidePanel/setSidePanelOpen']
  );
  assert.deepEqual(h.dispatchedActions[0].payload, {
    panelScope: { kind: 'cascadeId', cascadeId: UUID_A },
    content: {
      type: 'sideQuestionView',
      sideQuestionView: { cascadeId: UUID_SQ, parentCascadeId: UUID_SUB },
    },
    tabId: `side_question__${UUID_SQ}`,
  });
  assert.deepEqual(h.dispatchedActions[1].payload, {
    panelScope: { kind: 'cascadeId', cascadeId: UUID_A },
    isOpen: true,
    dismissTransientCollapse: true,
  });

  // Regular main conversation UUID navigates cleanly without side-panel dispatches
  h.dispatchedActions.length = 0;
  h.emitPush({ cascadeId: UUID_B, seq: 12 });
  assert.equal(h.pushCalls.length, 2);
  assert.equal(h.pushCalls[1].url, `/c/${UUID_B}`);
  assert.equal(h.dispatchedActions.length, 0);
  assert.deepEqual(h.acks, [11, 12]);
  h.meter.dispose();
});

test('renderer deep-link waits for cold-start trajectorySummaries before resolving bare Side Question UUID, while explicit sideQuestion navigates immediately', async () => {
  // 1. Cold start bare <sqUuid>: waits while hasLoadedInitialSummaries === false
  const hCold = createRendererDeepLinkHarness({
    pathname: '/',
    pending: { cascadeId: UUID_SQ, seq: 1 },
    hostStoreState: {
      trajectorySummaries: { hasLoadedInitialSummaries: false, snapshotInFlight: true, summaries: {} },
      sidePanelV2: { conversationPanes: {} },
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(hCold.pushCalls.length, 0, 'must wait for initial summaries before deciding bare UUID is not a Side Question');
  assert.deepEqual(hCold.acks, []);

  // Summaries finish loading with UUID_SQ under UUID_A
  hCold.setHostStoreState({
    trajectorySummaries: {
      hasLoadedInitialSummaries: true,
      snapshotInFlight: false,
      summaries: {
        [UUID_A]: { annotations: { sideQuestionCascadeIds: [UUID_SQ] } },
      },
    },
    sidePanelV2: { conversationPanes: {} },
  });
  hCold.flushTimers(100);
  assert.equal(hCold.pushCalls.length, 1);
  assert.equal(hCold.pushCalls[0].url, `/c/${UUID_A}?tab=side_question__${UUID_SQ}`);
  assert.deepEqual(hCold.acks, [1]);
  hCold.meter.dispose();

  // 2. Explicit sideQuestionId navigates immediately even while summaries are still loading
  const hExplicit = createRendererDeepLinkHarness({
    pathname: `/c/${UUID_A}`,
    search: `?tab=side_question__${UUID_SQ}`,
    hostStoreState: {
      trajectorySummaries: { hasLoadedInitialSummaries: false, snapshotInFlight: true, summaries: {} },
      sidePanelV2: { conversationPanes: {} },
    },
  });
  // Already on exact URL, but side panel may be collapsed: must still dispatch open without pushing redundant history entry
  hExplicit.emitPush({ cascadeId: UUID_A, sideQuestionId: UUID_SQ, seq: 2 });
  assert.equal(hExplicit.pushCalls.length, 0);
  assert.deepEqual(hExplicit.acks, [2]);
  assert.deepEqual(
    hExplicit.dispatchedActions.map((a) => a.type),
    ['sidePanelV2/setContent', 'sidePanel/setSidePanelOpen']
  );
  hExplicit.meter.dispose();

  // 3. Legacy-only Side Question opens via sideQuestion reducer without ?tab=side_question__
  const hLegacy = createRendererDeepLinkHarness({
    pathname: `/c/${UUID_B}`,
    hostStoreState: {
      trajectorySummaries: { hasLoadedInitialSummaries: true, summaries: {} },
      sideQuestion: {
        states: {
          [UUID_A]: {
            cascadeId: UUID_SQ,
            minimized: true,
            history: [{ cascadeId: UUID_SUB }, { cascadeId: UUID_SQ }],
          },
        },
      },
    },
  });
  hLegacy.emitPush({ cascadeId: UUID_SQ, seq: 3 });
  assert.equal(hLegacy.pushCalls.length, 1);
  assert.equal(hLegacy.pushCalls[0].url, `/c/${UUID_A}`);
  assert.deepEqual(hLegacy.dispatchedActions, [
    { type: 'sideQuestion/setSideQuestionIndex', payload: { conversationId: UUID_A, index: 1 } },
    { type: 'sideQuestion/restoreSideQuestion', payload: UUID_A },
  ]);
  assert.deepEqual(hLegacy.acks, [3]);
  hLegacy.meter.dispose();
});

test('renderer deep-link to main conversation exits maximized Side Question (same conv, already_open, cross-conv, narrow popover, DOM fallback) without unmaximizing Side Question links', () => {
  // 1. Same conversation with ?tab=side_question__<sq> and layout.isSidePanelMaximized === true
  const hSameWithTab = createRendererDeepLinkHarness({
    pathname: `/c/${UUID_A}`,
    search: `?tab=side_question__${UUID_SQ}`,
    hostStoreState: {
      trajectorySummaries: {
        hasLoadedInitialSummaries: true,
        snapshotInFlight: false,
        summaries: {
          [UUID_A]: { annotations: { sideQuestionCascadeIds: [UUID_SQ] } },
          [UUID_B]: { annotations: {} },
        },
      },
      layout: { isSidePanelMaximized: true },
      sidePanel: { conversationPanes: { [UUID_A]: { isPaneOpen: true }, [UUID_B]: { isPaneOpen: false } } },
      sidePanelV2: { conversationPanes: { [UUID_A]: { activeTabId: `side_question__${UUID_SQ}`, tabs: [] } } },
      sideQuestion: { states: {} },
    },
  });
  hSameWithTab.emitPush({ cascadeId: UUID_A, seq: 20 });
  assert.deepEqual(hSameWithTab.dispatchedActions, [
    { type: 'layout/setSidePanelMaximized', payload: false },
  ]);
  assert.equal(hSameWithTab.pushCalls.length, 1);
  assert.equal(hSameWithTab.pushCalls[0].url, `/c/${UUID_A}`);
  assert.equal(hSameWithTab.locationObj.pathname, `/c/${UUID_A}`);
  assert.equal(hSameWithTab.locationObj.search, '');
  assert.deepEqual(hSameWithTab.acks, [20]);

  // 2. Already on clean /c/<UUID_A> (already_open) while still maximized -> still dispatches unmaximize without redundant pushState
  hSameWithTab.dispatchedActions.length = 0;
  hSameWithTab.emitPush({ cascadeId: UUID_A, seq: 21 });
  assert.deepEqual(hSameWithTab.dispatchedActions, [
    { type: 'layout/setSidePanelMaximized', payload: false },
  ]);
  assert.equal(hSameWithTab.pushCalls.length, 1, 'must not push redundant history entry on already_open');
  assert.deepEqual(hSameWithTab.acks, [20, 21]);

  // 3. Returning from another conversation (/c/<UUID_B>) to /c/<UUID_A> while global isSidePanelMaximized is still true
  hSameWithTab.locationObj.pathname = `/c/${UUID_B}`;
  hSameWithTab.locationObj.search = '';
  hSameWithTab.dispatchedActions.length = 0;
  hSameWithTab.emitPush({ cascadeId: UUID_A, seq: 22 });
  assert.deepEqual(hSameWithTab.dispatchedActions, [
    { type: 'layout/setSidePanelMaximized', payload: false },
  ]);
  assert.equal(hSameWithTab.pushCalls.length, 2);
  assert.equal(hSameWithTab.pushCalls[1].url, `/c/${UUID_A}`);

  // 4. Side Question deep links (both bare <UUID_SQ> and explicit ?sideQuestion=<UUID_SQ>) must NOT unmaximize
  hSameWithTab.dispatchedActions.length = 0;
  hSameWithTab.emitPush({ cascadeId: UUID_SQ, seq: 23 });
  assert.equal(
    hSameWithTab.dispatchedActions.some((a) => a.type === 'layout/setSidePanelMaximized'),
    false,
    'bare Side Question deep link must keep maximized layout intact'
  );
  hSameWithTab.dispatchedActions.length = 0;
  hSameWithTab.emitPush({ cascadeId: UUID_A, sideQuestionId: UUID_SQ, seq: 24 });
  assert.equal(
    hSameWithTab.dispatchedActions.some((a) => a.type === 'layout/setSidePanelMaximized'),
    false,
    'explicit Side Question deep link must keep maximized layout intact'
  );

  // 5. Desktop docked split view (isPaneOpen: true, isSidePanelMaximized: false, no popover) -> zero dispatches (preserves split view)
  hSameWithTab.setHostStoreState({
    trajectorySummaries: {
      hasLoadedInitialSummaries: true,
      snapshotInFlight: false,
      summaries: { [UUID_A]: { annotations: { sideQuestionCascadeIds: [UUID_SQ] } } },
    },
    layout: { isSidePanelMaximized: false },
    sidePanel: { conversationPanes: { [UUID_A]: { isPaneOpen: true } } },
    sidePanelV2: { conversationPanes: { [UUID_A]: { activeTabId: `side_question__${UUID_SQ}`, tabs: [] } } },
    sideQuestion: { states: {} },
  });
  hSameWithTab.dispatchedActions.length = 0;
  hSameWithTab.emitPush({ cascadeId: UUID_A, seq: 25 });
  assert.deepEqual(hSameWithTab.dispatchedActions, [], 'docked split view must remain intact');

  // 6. Narrow popover mode ([data-testid="side-panel-popover"] mounted + isPaneOpen: true) -> closes blocking popover
  const popoverEl = new hSameWithTab.FakeElement('div');
  popoverEl.setAttribute('data-testid', 'side-panel-popover');
  hSameWithTab.body.appendChild(popoverEl);
  hSameWithTab.dispatchedActions.length = 0;
  hSameWithTab.emitPush({ cascadeId: UUID_A, seq: 26 });
  assert.deepEqual(hSameWithTab.dispatchedActions, [
    {
      type: 'sidePanel/setSidePanelOpen',
      payload: { panelScope: { kind: 'cascadeId', cascadeId: UUID_A }, isOpen: false },
    },
  ]);
  hSameWithTab.meter.dispose();

  // 7. DOM fallback when host Redux store is unavailable: clicks toggle-maximize-pane only if data-side-panel-maximized="true"
  const hDomFallback = createRendererDeepLinkHarness({
    pathname: `/c/${UUID_A}`,
    search: `?tab=side_question__${UUID_SQ}`,
    hostStoreState: null,
  });
  const toggleBtn = new hDomFallback.FakeElement('button');
  toggleBtn.setAttribute('data-testid', 'toggle-maximize-pane');
  hDomFallback.body.appendChild(toggleBtn);

  // Without data-side-panel-maximized="true" -> must NOT click toggle button
  hDomFallback.emitPush({ cascadeId: UUID_A, seq: 30 });
  assert.equal(toggleBtn.clicked, 0);

  // With data-side-panel-maximized="true" -> clicks toggle button once to restore split view
  const sheetEl = new hDomFallback.FakeElement('div');
  sheetEl.setAttribute('data-side-panel-maximized', 'true');
  hDomFallback.body.appendChild(sheetEl);
  hDomFallback.emitPush({ cascadeId: UUID_A, seq: 31 });
  assert.equal(toggleBtn.clicked, 1);
  hDomFallback.meter.dispose();
});
