'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const meterCore = require(path.join(ROOT, 'payload', 'dist', 'meter-core.js'));

function makeBreakdownFixture(chatMsgTokens, mcpTokens = 6400, extraChild = null) {
  const mcpChildren = [
    { name: 'github', numTokens: 3900 },
    { name: 'filesystem', numTokens: Math.max(0, mcpTokens - 3900) },
  ];
  const msgChildren = [
    { name: 'CORTEX_STEP_TYPE_RUN_COMMAND', numTokens: Math.round(chatMsgTokens * 0.45) },
    { name: 'CORTEX_STEP_TYPE_VIEW_FILE', numTokens: Math.round(chatMsgTokens * 0.35) },
    { name: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', numTokens: Math.round(chatMsgTokens * 0.2) },
  ];
  if (extraChild) msgChildren.push(extraChild);
  const total = 8200 + 3400 + 4100 + 9800 + mcpTokens + chatMsgTokens;
  return {
    totalTokens: total,
    groups: [
      {
        name: 'System Prompt',
        type: 'TOKEN_TYPE_SYSTEM_PROMPT',
        source: 'TOKEN_SOURCE_SYSTEM',
        numTokens: 8200,
        children: [
          { name: 'identity_and_guidelines', numTokens: 4800 },
          { name: 'tool_usage_rules', numTokens: 3400 },
        ],
      },
      {
        name: 'Rules',
        type: 3, // numeric enum TOKEN_TYPE_RULES
        source: 2, // numeric enum TOKEN_SOURCE_USER
        numTokens: 3400,
        children: [{ name: 'user_global', numTokens: 3400 }],
      },
      {
        name: 'Skills',
        type: 'TOKEN_TYPE_SKILLS',
        source: 'TOKEN_SOURCE_USER',
        numTokens: 4100,
        children: [
          { name: 'available_skills_index', numTokens: 2900 },
          { name: 'modern-web-guidance', numTokens: 1200 },
        ],
      },
      {
        name: 'Tools',
        type: 'TOKEN_TYPE_TOOLS',
        source: 'TOKEN_SOURCE_SYSTEM',
        numTokens: 9800,
        children: [
          { name: 'run_command', numTokens: 2800 },
          { name: 'edit_file', numTokens: 2400 },
          { name: 'read_file', numTokens: 2100 },
          { name: 'other_builtin_tools', numTokens: 2500 },
        ],
      },
      {
        name: 'MCP Tools',
        type: 'TOKEN_TYPE_MCP_TOOLS',
        source: 'TOKEN_SOURCE_USER',
        numTokens: mcpTokens,
        children: mcpChildren,
      },
      {
        name: 'Chat Messages',
        type: 'TOKEN_TYPE_CHAT_MESSAGES',
        source: 'TOKEN_SOURCE_USER',
        numTokens: chatMsgTokens,
        children: msgChildren,
      },
    ],
  };
}

function makeGeneratorRow(opts = {}) {
  const {
    id = 'resp-1',
    model = 'Gemini 4 Neon (High)',
    inputTokens = 12000,
    cacheReadTokens = 0,
    outputTokens = 1400,
    thinkingOutputTokens = 600,
    responseOutputTokens = 800,
    maxContextTokens = 200000,
    stepIndices = [1, 2],
    startStepIndex = 0,
    checkpointIndex = 0,
    stepsCoveredByCheckpoint = [],
    truncationReason = 'TRUNCATION_REASON_UNSPECIFIED',
    cacheBreakpoints = [{ index: 0 }],
    systemPromptCache = { index: 0 },
    latestStableMessageIndex = 2,
    lastCacheIndex = 2,
    ttft = '1.2s',
    streaming = '12.5s',
    createdAt = '2026-12-04T05:00:00Z',
    tokenBreakdown = null,
    messagePrompts = null,
    promptSections = null,
    tools = null,
    systemPrompt = '',
  } = opts;

  return {
    stepIndices,
    executionId: `exec-${id}`,
    chatModel: {
      modelDisplayName: model,
      model: 'MODEL_GEMINI_4_NEON_HIGH',
      lastCacheIndex,
      timeToFirstToken: ttft,
      streamingDuration: streaming,
      systemPrompt,
      messagePrompts: messagePrompts || undefined,
      promptSections: promptSections || undefined,
      tools: tools || undefined,
      usage: {
        responseId: id,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingOutputTokens,
        responseOutputTokens,
      },
      chatStartMetadata: {
        createdAt,
        startStepIndex,
        checkpointIndex,
        stepsCoveredByCheckpoint,
        latestStableMessageIndex,
        cacheBreakpoints,
        systemPromptCache,
        contextWindowMetadata: {
          estimatedTokensUsed: inputTokens + cacheReadTokens,
          maxContextTokens,
          truncationReason,
          tokenBreakdown: tokenBreakdown || undefined,
        },
      },
    },
  };
}

test('parseTokenBreakdown and diffTokenBreakdowns normalize mixed enums, compute percentages, and diff child items', () => {
  const b1 = meterCore.parseTokenBreakdown(makeBreakdownFixture(12000, 6400));
  const b2 = meterCore.parseTokenBreakdown(
    makeBreakdownFixture(28000, 8200, { name: 'CORTEX_STEP_TYPE_SEARCH_WEB', numTokens: 3200 })
  );

  assert.ok(b1 && b2);
  assert.equal(b1.groups.length, 6);
  assert.equal(b1.byType.rules, 3400, 'numeric enum TOKEN_TYPE_RULES should normalize to rules');
  assert.equal(b1.byType.mcp_tools, 6400);
  assert.equal(b1.systemSourceTokens, 8200 + 9800);
  assert.equal(b1.userSourceTokens, 3400 + 4100 + 6400 + 12000);
  assert.equal(b1.groups[0].type, 'chat_messages', 'groups should be sorted descending by numTokens');

  const diff = meterCore.diffTokenBreakdowns(b1, b2);
  assert.ok(diff);
  assert.equal(diff.totalDelta, (28000 - 12000) + (8200 - 6400));
  assert.equal(diff.groups[0].type, 'chat_messages');
  assert.equal(diff.groups[0].delta, 16000);
  assert.ok(diff.groups[0].childrenDiff.some((c) => c.name === 'CORTEX_STEP_TYPE_SEARCH_WEB' && c.delta === 3200));

  assert.equal(meterCore.parseTokenBreakdown({}), null);
  assert.equal(meterCore.diffTokenBreakdowns(null, b2), null);
});

test('buildContextEvolutionTimeline detects compaction, truncation, spikes, cache drops, and hydrates pruned snapshots', () => {
  const bd1 = makeBreakdownFixture(10000);
  const bd2 = makeBreakdownFixture(36000);
  const bd4 = makeBreakdownFixture(18000);

  // Older rows (0..2) mimic language_server PruneGeneratorMetadata (no inline tokenBreakdown),
  // while in-session snapshots map preserves T1 & T2 breakdowns for diffing.
  const rows = [
    makeGeneratorRow({
      id: 'r1',
      inputTokens: 41900,
      cacheReadTokens: 0,
      outputTokens: 1200,
      stepIndices: [1, 2],
      createdAt: '2026-12-04T05:00:00Z',
    }),
    makeGeneratorRow({
      id: 'r2',
      inputTokens: 28000,
      cacheReadTokens: 39900,
      outputTokens: 2100,
      stepIndices: [3, 4, 5],
      createdAt: '2026-12-04T05:01:00Z',
    }),
    makeGeneratorRow({
      id: 'r3',
      inputTokens: 61000,
      cacheReadTokens: 12000,
      outputTokens: 1800,
      stepIndices: [6, 7],
      truncationReason: 'TRUNCATION_REASON_PROMPT_CACHE_TTL_EXPIRED',
      createdAt: '2026-12-04T05:08:00Z',
    }),
    makeGeneratorRow({
      id: 'r4',
      inputTokens: 9000,
      cacheReadTokens: 40900,
      outputTokens: 1500,
      stepIndices: [9, 10],
      startStepIndex: 8,
      checkpointIndex: 1,
      stepsCoveredByCheckpoint: [0, 1, 2, 3, 4, 5, 6, 7],
      tokenBreakdown: bd4,
      createdAt: '2026-12-04T05:09:30Z',
    }),
  ];

  const snapshots = new Map([
    ['r1', meterCore.parseTokenBreakdown(bd1)],
    ['r2', meterCore.parseTokenBreakdown(bd2)],
  ]);

  const evo = meterCore.buildContextEvolutionTimeline(rows, { breakdownSnapshots: snapshots });
  assert.equal(evo.summary.totalTurns, 4);
  assert.equal(evo.summary.compactionCount, 1);
  assert.equal(evo.summary.truncationCount, 1);
  assert.ok(evo.summary.spikeCount >= 1);
  assert.equal(evo.summary.latestBreakdownTurn, 4);

  const [t1, t2, t3, t4] = evo.turns;
  assert.equal(t1.isColdStart, true);
  assert.equal(t2.isSpike, true, 'T2 adds +26K input -> spike');
  assert.ok(t2.breakdownDiff && t2.breakdownDiff.totalDelta === 26000, 'T2 should compute diff against T1 snapshot');
  assert.equal(t3.isTruncation, true);
  assert.equal(t3.truncationReason, 'prompt_cache_ttl_expired');
  assert.equal(t3.isCacheDrop, true, 'T3 drops cache hit rate sharply vs T2');
  assert.equal(t4.isCompaction, true, 'T4 advances checkpointIndex 0 -> 1 and shrinks context');
  assert.equal(t4.stepsCoveredCount, 8);
  assert.ok(t4.deltaContext < 0);
});

test('parseDeepContextSnapshot extracts messages, top hogs, prompt sections, and MCP vs built-in tool groups safely', () => {
  const deepRow = makeGeneratorRow({
    id: 'r-deep',
    systemPrompt: 'System prompt body...',
    tokenBreakdown: makeBreakdownFixture(16000),
    messagePrompts: [
      {
        source: 'CHAT_MESSAGE_SOURCE_USER',
        prompt: 'Analyze the diff <script>alert(1)</script>',
        numTokens: 420,
        stepIdx: 1,
      },
      {
        source: 'CHAT_MESSAGE_SOURCE_SYSTEM',
        prompt: 'Let me inspect the build logs.',
        thinking: 'Checking build_log.txt first.',
        numTokens: 980,
        stepIdx: 2,
        toolCalls: [{ id: 'tc-1', name: 'read_file', argumentsJson: '{"Path":"/tmp/build.log"}' }],
        promptCacheOptions: { cacheControlType: 'EPHEMERAL' },
      },
      {
        source: 'CHAT_MESSAGE_SOURCE_TOOL',
        toolCallId: 'tc-1',
        toolResultIsError: true,
        prompt: 'ERR '.repeat(4000),
        numTokens: 14600,
        stepIdx: 3,
      },
    ],
    promptSections: [
      { title: 'identity', content: 'You are an assistant.', tokenType: 'TOKEN_TYPE_SYSTEM_PROMPT', tokenSource: 'TOKEN_SOURCE_SYSTEM' },
      { title: 'workspace_rules', content: 'Rule details '.repeat(80), dynamicContent: 'Dynamic date', tokenType: 'TOKEN_TYPE_RULES', tokenSource: 'TOKEN_SOURCE_USER' },
    ],
    tools: [
      { name: 'run_command', description: 'Run shell command', jsonSchemaString: '{"type":"object","properties":{"CommandLine":{"type":"string"}}}' },
      { name: 'git_status', serverName: 'github', description: 'Check git status', jsonSchemaString: '{"type":"object"}' },
    ],
  });

  const snap = meterCore.parseDeepContextSnapshot(deepRow);
  assert.equal(snap.messageCount, 3);
  assert.equal(snap.totalMessageTokens, 420 + 980 + 14600);
  assert.equal(snap.topMessages[0].role, 'tool');
  assert.equal(snap.topMessages[0].numTokens, 14600);
  assert.equal(snap.topMessages[0].toolResultIsError, true);
  assert.equal(snap.messages[1].hasCacheBreakpoint, true);
  assert.equal(snap.messages[1].hasThinking, true);
  assert.equal(snap.promptSections[0].title, 'workspace_rules');
  assert.equal(snap.promptSections[0].hasDynamic, true);
  assert.equal(snap.toolGroups.length, 2);
  assert.ok(snap.toolGroups.some((g) => g.serverName === 'github' && g.isMcp));
  assert.ok(snap.toolGroups.some((g) => g.serverName === 'Built-in' && !g.isMcp));
});

test('renderer context evolution tab fetches lightweight timeline, loads on-demand deep messages, releases memory on close, and stays free of GetCascadeTrajectorySteps', async () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'main.js'), 'utf8');
  const inspectorSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'context-inspector.js'), 'utf8');
  assert.equal(mainSrc.includes('GetCascadeTrajectorySteps'), false);
  assert.equal(inspectorSrc.includes('GetCascadeTrajectorySteps'), false);

  const rendererCode = fs.readFileSync(path.join(ROOT, 'payload', 'dist', 'meter-renderer.js'), 'utf8');
  const byId = new Map();

  const makeNode = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    let classNameVal = '';
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id,
      hidden: id === 'panel' || id === 'panel-tokens' || id === 'overflow-menu' || id === 'color-picker-popover' || id === 'pane-ctx-evolution' || id === 'pane-ctx-speed' || id === 'pane-ctx-settings' || id === 'evo-deep-body' || id === 'evo-breakdown-body' || id === 'evo-chart-wrap',
      open: false,
      disabled: false,
      textContent: '',
      innerHTML: '',
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        getPropertyValue(k) { return this[k] || ''; },
      },
      children,
      parentElement: null,
      isConnected: true,
      get className() { return classNameVal; },
      set className(v) { classNameVal = String(v || ''); },
      classList: {
        add(...cs) {
          const set = new Set(classNameVal.split(/\s+/).filter(Boolean));
          cs.forEach((c) => set.add(c));
          classNameVal = Array.from(set).join(' ');
        },
        remove(...cs) {
          const set = new Set(classNameVal.split(/\s+/).filter(Boolean));
          cs.forEach((c) => set.delete(c));
          classNameVal = Array.from(set).join(' ');
        },
        contains(c) { return classNameVal.split(/\s+/).filter(Boolean).includes(c); },
        toggle(c, force) {
          const has = this.contains(c);
          const next = force !== undefined ? Boolean(force) : !has;
          if (next) this.add(c); else this.remove(c);
          return next;
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') { this.id = String(v); byId.set(this.id, this); }
        if (k === 'class') classNameVal = String(v);
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatchEvent(ev) {
        for (const fn of (listeners.get(ev.type) || [])) fn(ev);
      },
      appendChild(child) {
        if (child) {
          child.parentElement = this;
          children.push(child);
          if (child.id) byId.set(child.id, child);
        }
        return child;
      },
      replaceChildren(...next) {
        children.length = 0;
        for (const c of next) this.appendChild(c);
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      contains(x) { return x === this || children.includes(x); },
      getBoundingClientRect() { return { left: 100, top: 8, right: 200, bottom: 32, width: 100, height: 24 }; },
      remove() { this.isConnected = false; },
    };
    if (id) byId.set(id, node);
    return node;
  };

  const shadowRoot = {
    innerHTML: '',
    getElementById(id) {
      if (!byId.has(id)) makeNode('div', id);
      return byId.get(id);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  const doc = {
    hidden: false,
    body: makeNode('body'),
    head: makeNode('head'),
    documentElement: makeNode('html'),
    createElement(tag) { return makeNode(tag); },
    createElementNS(_ns, tag) { return makeNode(tag); },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };

  const bodyAppendOrig = doc.body.appendChild.bind(doc.body);
  doc.body.appendChild = (elNode) => {
    if (elNode && elNode.id === 'ag-context-meter') {
      elNode.attachShadow = () => shadowRoot;
    }
    return bodyAppendOrig(elNode);
  };
  const createElOrig = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const n = createElOrig(tag);
    n.attachShadow = () => shadowRoot;
    return n;
  };

  const rpcLog = [];
  const rowsFixture = [
    makeGeneratorRow({ id: 'live-1', inputTokens: 32000, cacheReadTokens: 0, outputTokens: 1100, stepIndices: [1] }),
    makeGeneratorRow({
      id: 'live-2',
      inputTokens: 14000,
      cacheReadTokens: 31000,
      outputTokens: 1600,
      stepIndices: [2, 3],
      tokenBreakdown: makeBreakdownFixture(19000),
    }),
  ];
  const deepRowFixture = makeGeneratorRow({
    id: 'live-2',
    inputTokens: 14000,
    cacheReadTokens: 31000,
    outputTokens: 1600,
    stepIndices: [2, 3],
    tokenBreakdown: makeBreakdownFixture(19000),
    messagePrompts: [
      { source: 'CHAT_MESSAGE_SOURCE_USER', prompt: 'Hello <img src=x onerror=alert(1)>', numTokens: 500, stepIdx: 1 },
      { source: 'CHAT_MESSAGE_SOURCE_TOOL', toolCallId: 'c1', prompt: 'Tool output body', numTokens: 8400, stepIdx: 2 },
    ],
    promptSections: [{ title: 'guidelines', content: 'Follow rules', tokenType: 'TOKEN_TYPE_RULES', tokenSource: 'TOKEN_SOURCE_SYSTEM' }],
    tools: [{ name: 'read_file', description: 'Read file', jsonSchemaString: '{}' }],
  });

  const fakeWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { protocol: 'https:', hostname: '127.0.0.1', pathname: '/c/11111111-2222-3333-4444-555555555555' },
    __APP_CONFIG__: { csrfToken: 'test-csrf-token' },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 24)', color: 'rgb(236, 236, 239)' }),
    setTimeout,
    clearTimeout,
    setInterval: () => 999,
    clearInterval: () => {},
    AbortController,
    URL,
    fetch: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      rpcLog.push({ url, body });
      if (String(url).includes('GetCascadeTrajectoryGeneratorMetadata')) {
        if (body.includeMessages) {
          return { ok: true, status: 200, json: async () => ({ generatorMetadata: [deepRowFixture] }) };
        }
        const off = Number(body.generatorMetadataOffset || 0);
        return { ok: true, status: 200, json: async () => ({ generatorMetadata: rowsFixture.slice(off) }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  };

  const sandbox = {
    ...fakeWindow,
    window: fakeWindow,
    globalThis: null,
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Promise,
    __AGContextMeterCore: meterCore,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(rendererCode, sandbox);

  const api = sandbox.__AGContextMeter;
  assert.ok(api, 'renderer should initialize __AGContextMeter');

  try {
    // 1. Trigger initial route tick (uses includeMessages: false)
    api.tickForTest();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rpcLog.some((r) => r.body.includeMessages === true), false, 'background poll must never pass includeMessages: true');

    // 2. Open context panel and switch to evolution tab
    api.showPanelForTest('context');
    api.switchContextTabForTest('evolution');
    await api.fetchFullEvolutionTimelineForTest(true);

    const panelEl = byId.get('panel');
    assert.equal(panelEl.classList.contains('is-evolution-wide'), true, 'evolution tab should widen context panel');
    assert.equal(byId.get('pane-ctx-evolution').hidden, false);
    assert.equal(byId.get('pane-ctx-session').hidden, true);
    assert.equal(api.getEvolutionStateForTest().turnsCount, 2);
    assert.equal(byId.get('evo-breakdown-body').hidden, false);
    assert.ok(byId.get('evo-comp-tree').children.length >= 6);
    assert.equal(byId.get('evo-turn-list').children.length, 2);

    // 3. On-demand deep inspect calls includeMessages: true only on explicit trigger
    await api.fetchDeepContextMessagesForTest();
    const deepCalls = rpcLog.filter((r) => r.body.includeMessages === true);
    assert.equal(deepCalls.length, 1);
    assert.equal(deepCalls[0].body.generatorMetadataOffset, 1, 'deep fetch should target latest invocation offset');
    assert.equal(api.getEvolutionStateForTest().hasDeepSnapshot, true);
    assert.equal(byId.get('evo-deep-body').hidden, false);
    assert.equal(byId.get('evo-deep-content').children.length, 2);

    // 4. Closing panel frees deepSnapshot memory immediately
    api.showPanelForTest('none');
    assert.equal(api.getEvolutionStateForTest().hasDeepSnapshot, false, 'closing panel must release deep prompt snapshot');

    // 5. Language switch to English updates evolution labels
    api.showPanelForTest('context');
    await api.setPanelLanguage('en', { persist: false });
    assert.equal(byId.get('evo-kpi-turns').textContent.includes('turns'), true);
  } finally {
    api.dispose();
  }
});
