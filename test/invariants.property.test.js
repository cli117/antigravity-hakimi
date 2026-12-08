'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { atomicWriteJsonSync, safeReadJsonDetailed } = require('../src/core/storage');
const {
  computeCacheMetrics,
  isValidSpeedSample,
  normalizeModelId,
  summarizeSpeedByModel,
} = require('../src/core/primitives');
const { IncrementalCollector, parseTranscriptSlice } = require('../src/core/collector');
const {
  MAX_DROP_SAMPLES,
  MAX_PREVIOUS_CYCLES,
  LIVE_BEFORE_TRANSCRIPT_SKEW_MS,
  RESET_TIME_SHIFT_TOLERANCE_MS,
  REBOUND_FRACTION_THRESHOLD,
  FULL_REBOUND_MIN_PREV_FRACTION,
  FULL_REBOUND_TARGET_FRACTION,
  computeAttributedLocalDrop,
  deduplicateCycleCalls,
  reconcileAccountQuotaCycles,
} = require('../src/core/quota-cycle');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function randFloat(rng, min, max) {
  return min + rng() * (max - min);
}

function pick(rng, arr) {
  return arr[randInt(rng, 0, arr.length - 1)];
}

function shuffleInPlace(rng, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(rng, 0, i);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

const ASCII_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789_- ';
const UTF8_TOKENS = ['alpha', 'beta', '测试', '数据', '校验', '模块', 'gamma'];

function randString(rng, maxLen = 16) {
  const len = randInt(rng, 1, maxLen);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += rng() < 0.25 ? pick(rng, UTF8_TOKENS) : ASCII_CHARS[randInt(rng, 0, ASCII_CHARS.length - 1)];
  }
  return out;
}

function randJsonValue(rng, depth = 0) {
  const kind = depth >= 2 ? randInt(rng, 0, 3) : randInt(rng, 0, 5);
  if (kind === 0) return randInt(rng, -100000, 100000);
  if (kind === 1) return Math.round(randFloat(rng, -1000, 1000) * 1000) / 1000;
  if (kind === 2) return rng() < 0.5;
  if (kind === 3) return randString(rng, 12);
  if (kind === 4) {
    const len = randInt(rng, 0, 4);
    const arr = [];
    for (let i = 0; i < len; i++) arr.push(randJsonValue(rng, depth + 1));
    return arr;
  }
  const obj = {};
  const keys = randInt(rng, 1, 4);
  for (let i = 0; i < keys; i++) {
    obj[`k${i}_${randInt(rng, 0, 9)}`] = randJsonValue(rng, depth + 1);
  }
  return obj;
}

function randNestedPayload(rng, tag) {
  const obj = { tag, seq: randInt(rng, 1, 1000000), nested: randJsonValue(rng, 0) };
  const extra = randInt(rng, 1, 4);
  for (let i = 0; i < extra; i++) {
    obj[`f${i}`] = randJsonValue(rng, 1);
  }
  return obj;
}

function makeTruncatedCorruptBytes(rng, rawBuf) {
  if (rawBuf.length <= 2) return Buffer.from('{', 'utf8');
  // Slicing a JSON object strictly between 1 and rawBuf.length - 1 leaves an unclosed brace.
  const cut = randInt(rng, 1, rawBuf.length - 1);
  const sliced = rawBuf.subarray(0, cut);
  try {
    JSON.parse(sliced.toString('utf8'));
    return Buffer.concat([sliced, Buffer.from('{"broken":', 'utf8')]);
  } catch {
    return sliced;
  }
}

test('Property 1: Storage crash recovery and atomic round-trip (120 randomized payloads)', () => {
  const rng = mulberry32(0x51a70001);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-prop1-'));
  try {
    for (let trial = 0; trial < 120; trial++) {
      const caseDir = path.join(tmpRoot, `case-${trial}`);
      const target = path.join(caseDir, 'state.json');
      const backup = `${target}.bak`;
      const payloadA = randNestedPayload(rng, `a-${trial}`);
      const payloadB = randNestedPayload(rng, `b-${trial}`);

      atomicWriteJsonSync(target, payloadA, { pretty: rng() < 0.5 });
      const leftoverAfterA = fs.readdirSync(caseDir).filter((name) => name.includes('.tmp.'));
      assert.equal(leftoverAfterA.length, 0, `trial ${trial}: orphaned temp file after first write`);

      const readA = safeReadJsonDetailed(target, { fallback: true });
      assert.equal(readA.recovered, false);
      assert.equal(readA.corrupt, false);
      assert.equal(readA.source, 'primary');
      assert.deepStrictEqual(readA.data, payloadA);

      atomicWriteJsonSync(target, payloadB, { pretty: rng() < 0.5 });
      const leftoverAfterB = fs.readdirSync(caseDir).filter((name) => name.includes('.tmp.'));
      assert.equal(leftoverAfterB.length, 0, `trial ${trial}: orphaned temp file after overwrite`);
      assert.equal(fs.existsSync(backup), true, `trial ${trial}: backup file missing after overwrite`);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(backup, 'utf8')), payloadA);

      const readB = safeReadJsonDetailed(target, { fallback: true });
      assert.equal(readB.source, 'primary');
      assert.deepStrictEqual(readB.data, payloadB);

      const rawPrimary = fs.readFileSync(target);
      const corruptBytes = trial % 10 === 0 ? Buffer.alloc(0) : makeTruncatedCorruptBytes(rng, rawPrimary);
      fs.writeFileSync(target, corruptBytes);

      const recovered = safeReadJsonDetailed(target, { fallback: true });
      assert.equal(recovered.recovered, true, `trial ${trial}: expected recovered=true`);
      assert.equal(recovered.corrupt, true, `trial ${trial}: expected corrupt=true`);
      assert.equal(recovered.source, 'backup', `trial ${trial}: expected source=backup`);
      assert.deepStrictEqual(recovered.data, payloadA, `trial ${trial}: recovered payload mismatch`);

      if (trial % 15 === 0) {
        fs.unlinkSync(target);
        const missingPrimary = safeReadJsonDetailed(target, { fallback: true });
        assert.equal(missingPrimary.recovered, true);
        assert.equal(missingPrimary.corrupt, false);
        assert.equal(missingPrimary.source, 'backup');
        assert.deepStrictEqual(missingPrimary.data, payloadA);

        fs.writeFileSync(target, '{corrupt-primary');
        fs.writeFileSync(backup, '{corrupt-backup');
        const fallbackRes = safeReadJsonDetailed(target, { fb: trial });
        assert.equal(fallbackRes.recovered, false);
        assert.equal(fallbackRes.corrupt, true);
        assert.equal(fallbackRes.source, 'fallback');
        assert.deepStrictEqual(fallbackRes.data, { fb: trial });
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Property 2: Token conservation, cache bounds (200 tuples) and speed quantiles (100 streams)', () => {
  const rng = mulberry32(0x51a70002);
  const edgeNumbers = [
    -1e9, -1, -0, 0, 1, 42, 999999,
    1e12, 1e15, Number.MAX_SAFE_INTEGER,
    NaN, Infinity, -Infinity, null, undefined, 'not-a-number', '128',
  ];

  function pickTokenValue() {
    if (rng() < 0.35) return pick(rng, edgeNumbers);
    return rng() < 0.5 ? randInt(rng, 0, 5000000) : randFloat(rng, -500, 500000);
  }

  for (let i = 0; i < 200; i++) {
    const useSnake = rng() < 0.5;
    const raw = useSnake
      ? {
          input_tokens: pickTokenValue(),
          output_tokens: pickTokenValue(),
          cache_read_tokens: pickTokenValue(),
          cache_creation_tokens: pickTokenValue(),
        }
      : {
          inputTokens: pickTokenValue(),
          outputTokens: pickTokenValue(),
          cacheReadTokens: pickTokenValue(),
          cacheCreationTokens: pickTokenValue(),
        };

    const m = computeCacheMetrics(raw);
    assert.equal(Number.isFinite(m.inputTokens) && m.inputTokens >= 0, true, `tuple ${i}: inputTokens`);
    assert.equal(Number.isFinite(m.outputTokens) && m.outputTokens >= 0, true, `tuple ${i}: outputTokens`);
    assert.equal(Number.isFinite(m.cacheReadTokens) && m.cacheReadTokens >= 0, true, `tuple ${i}: cacheReadTokens`);
    assert.equal(Number.isFinite(m.cacheCreationTokens) && m.cacheCreationTokens >= 0, true, `tuple ${i}: cacheCreationTokens`);
    assert.equal(m.promptTokens, m.inputTokens + m.cacheReadTokens, `tuple ${i}: promptTokens conservation`);
    assert.equal(m.totalTokens, m.inputTokens + m.outputTokens + m.cacheReadTokens, `tuple ${i}: totalTokens conservation`);
    assert.equal(Number.isFinite(m.cacheHitRate) && m.cacheHitRate >= 0 && m.cacheHitRate <= 1, true, `tuple ${i}: cacheHitRate bounds`);
    if (m.promptTokens === 0) assert.equal(m.cacheHitRate, 0, `tuple ${i}: zero promptTokens must have zero hit rate`);
  }

  const speedModels = [
    'model_placeholder_m535',
    'models/gemini-3-flash',
    'claude-opus-4-6',
    'gemini-4-hydrogen-high',
    'gpt-oss-120b',
    '',
  ];

  for (let trial = 0; trial < 100; trial++) {
    const cap = trial % 7 === 0 ? undefined : randInt(rng, 1, 80);
    const effectiveCap = cap === undefined ? 64 : cap;
    const streamLen = randInt(rng, 1, 140);
    const samples = [];

    for (let j = 0; j < streamLen; j++) {
      const model = pick(rng, speedModels);
      const injectInvalid = rng() < 0.25;
      if (injectInvalid) {
        const badKind = randInt(rng, 0, 4);
        if (badKind === 0) samples.push({ model, tokens: randInt(rng, 10, 500), durationSec: 0.05 });
        else if (badKind === 1) samples.push({ model, tokens: randInt(rng, 10, 500), durationSec: 600 });
        else if (badKind === 2) samples.push({ model, tokens: -50, durationSec: 2 });
        else if (badKind === 3) samples.push({ model, tokens: 100000, durationSec: 1 });
        else samples.push({ model, tokens: NaN, durationSec: NaN });
      } else {
        const durationSec = randFloat(rng, 0.1, 120);
        const targetTps = randFloat(rng, 1, 4500);
        const tokens = Math.max(1, Math.floor(targetTps * durationSec));
        samples.push(rng() < 0.5 ? { model, tokens, durationSec } : { modelId: model, outputTokens: tokens, durationSec });
      }
    }

    const summary = summarizeSpeedByModel(samples, cap);
    const oracleByModel = Object.create(null);
    for (const s of samples) {
      if (!isValidSpeedSample(s)) continue;
      const key = normalizeModelId(s.model ?? s.modelId);
      if (!key) continue;
      const tps = Number(s.tokens ?? s.outputTokens) / Number(s.durationSec);
      if (!oracleByModel[key]) oracleByModel[key] = [];
      oracleByModel[key].push(tps);
    }

    assert.deepStrictEqual(Object.keys(summary).sort(), Object.keys(oracleByModel).sort(), `stream ${trial}: model keys`);
    for (const [modelKey, allTps] of Object.entries(oracleByModel)) {
      const windowTps = allTps.slice(-effectiveCap);
      const min = Math.min(...windowTps);
      const max = Math.max(...windowTps);
      const stat = summary[modelKey];
      assert.equal(stat.count <= effectiveCap, true, `stream ${trial} ${modelKey}: count exceeded cap`);
      assert.equal(stat.count, windowTps.length, `stream ${trial} ${modelKey}: count mismatch`);
      assert.equal(min <= stat.medianTps, true, `stream ${trial} ${modelKey}: min <= medianTps`);
      assert.equal(stat.medianTps <= stat.p90Tps, true, `stream ${trial} ${modelKey}: medianTps <= p90Tps`);
      assert.equal(stat.p90Tps <= max, true, `stream ${trial} ${modelKey}: p90Tps <= max`);
      assert.equal(min - 1e-9 <= stat.avgTps && stat.avgTps <= max + 1e-9, true, `stream ${trial} ${modelKey}: avgTps in [min, max]`);
    }
  }
});

const COLLECTOR_MODELS = [
  'gemini-4-neon-xhigh',
  'gemini-4-hydrogen-high',
  'claude-opus-4-6',
  'gemini-3-flash',
  'model_placeholder_m535',
];

const COLLECTOR_DATES = [
  '2026-11-28T08:15:00.000Z',
  '2026-11-30T14:22:00.000Z',
  '2026-12-03T19:05:00.000Z',
  '2026-12-07T09:40:00.000Z',
  '2026-12-08T11:30:00.000Z',
];

function makeTranscriptLine(rng, stepIndex, kind, callSeq) {
  const createdAt = pick(rng, COLLECTOR_DATES);
  const model = pick(rng, COLLECTOR_MODELS);
  const inp = randInt(rng, 10, 8000);
  const outp = randInt(rng, 5, 4000);
  const cap = randInt(rng, 0, 50000);

  if (kind === 'nested') {
    const rec = {
      created_at: createdAt,
      step_index: stepIndex,
      chatModel: {
        model,
        usage: {
          inputTokens: inp,
          outputTokens: outp,
          cacheReadTokens: cap,
        },
      },
      content: `嵌套中文载荷-${callSeq}`,
    };
    if (rng() < 0.3) rec.chatModel.usage.responseId = `resp-${callSeq}`;
    return JSON.stringify(rec);
  }

  if (kind === 'long-fast') {
    // 70 KiB UTF-8 payload crossing the 64 KiB read chunk boundary with multi-byte CJK chars.
    const filler = '数据A校验B'.repeat(5500);
    return JSON.stringify({
      created_at: createdAt,
      model,
      input_tokens: inp,
      output_tokens: outp,
      cache_read_tokens: cap,
      step_index: stepIndex,
      thinking: filler,
    });
  }

  if (kind === 'long-fallback') {
    const filler = '长文本内容X'.repeat(5600);
    return JSON.stringify({
      created_at: createdAt,
      content: filler,
      step_index: stepIndex,
      chatModel: {
        model,
        usage: { inputTokens: inp, outputTokens: outp, cacheReadTokens: cap },
      },
    });
  }

  return JSON.stringify({
    created_at: createdAt,
    model,
    input_tokens: inp,
    output_tokens: outp,
    cache_read_tokens: cap,
    step_index: stepIndex,
    note: `普通消息-${callSeq}-中文`,
  });
}

function assertSnapshotParity(incSnap, fullSnap, label) {
  assert.equal(incSnap.summary.grandTotalTokens, fullSnap.summary.grandTotalTokens, `${label}: grandTotalTokens`);
  assert.equal(incSnap.summary.totalInputTokens, fullSnap.summary.totalInputTokens, `${label}: totalInputTokens`);
  assert.equal(incSnap.summary.totalOutputTokens, fullSnap.summary.totalOutputTokens, `${label}: totalOutputTokens`);
  assert.equal(incSnap.summary.totalCacheTokens, fullSnap.summary.totalCacheTokens, `${label}: totalCacheTokens`);
  assert.equal(incSnap.summary.totalSteps, fullSnap.summary.totalSteps, `${label}: totalSteps`);
  assert.equal(incSnap.summary.firstUseDate, fullSnap.summary.firstUseDate, `${label}: firstUseDate`);
  assert.deepStrictEqual(incSnap.dailyMap, fullSnap.dailyMap, `${label}: dailyMap`);
  assert.deepStrictEqual(incSnap.byModel, fullSnap.byModel, `${label}: byModel`);
}

test('Property 3: Incremental tail equivalence across arbitrary splits, UTF-8, >64KiB lines, truncations & reloads (60 schedules)', () => {
  const rng = mulberry32(0x51a70003);
  const fixedNow = new Date('2026-12-08T16:00:00.000Z');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-prop3-'));
  let globalCallSeq = 0;

  try {
    for (let schedule = 0; schedule < 60; schedule++) {
      const schedDir = path.join(tmpRoot, `s-${schedule}`);
      const geminiDir = path.join(schedDir, 'gemini');
      const stateDir = path.join(schedDir, 'state');
      const freshStateDir = path.join(schedDir, 'fresh');

      const fileCount = randInt(rng, 1, 3);
      const fileStates = [];
      for (let f = 0; f < fileCount; f++) {
        const isCli = f % 2 === 1;
        const rel = isCli
          ? path.join('antigravity-cli', 'brain', `conv-${f}`, '.system_generated', 'logs', 'transcript.jsonl')
          : path.join('antigravity', 'brain', `conv-${f}`, 'transcript.jsonl');
        const fullPath = path.join(geminiDir, rel);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fileStates.push({
          filePath: fullPath,
          exists: false,
          nextStep: 1,
          emittedSteps: [],
          pendingTail: null,
          needsNewline: false,
          hasCorruptTail: false,
        });
      }

      const incCollector = new IncrementalCollector({ geminiDir, stateDir, persistIndex: true });
      const stepsCount = randInt(rng, 6, 9);

      for (let step = 0; step < stepsCount; step++) {
        const target = pick(rng, fileStates);
        let op;
        if (target.pendingTail) {
          op = rng() < 0.85 ? 'complete-partial' : 'truncate';
        } else if (!target.exists) {
          op = 'append-batch';
        } else if (schedule % 5 === 0 && step === 2) {
          op = 'append-long';
        } else if (schedule % 4 === 0 && step === 3) {
          op = 'start-partial-utf8';
        } else if (schedule % 3 === 0 && step === 4) {
          op = 'append-no-newline';
        } else {
          op = pick(rng, [
            'append-batch',
            'append-batch',
            'start-partial-utf8',
            'append-no-newline',
            'append-dup-step',
            'append-long',
            'truncate',
            'delete',
          ]);
        }

        if (op === 'complete-partial' && target.pendingTail) {
          fs.appendFileSync(target.filePath, target.pendingTail);
          target.pendingTail = null;
          target.needsNewline = false;
        } else if (op === 'start-partial-utf8') {
          const line = `${makeTranscriptLine(rng, target.nextStep++, rng() < 0.4 ? 'nested' : 'flat', ++globalCallSeq)}\n`;
          const buf = Buffer.from(line, 'utf8');
          const prefix = target.needsNewline ? Buffer.from('\n', 'utf8') : Buffer.alloc(0);
          let utf8Start = -1;
          for (let b = 0; b < buf.length - 3; b++) {
            if (buf[b] >= 0xe0 && buf[b] <= 0xef) { utf8Start = b; break; }
          }
          const splitAt = utf8Start > 0 ? utf8Start + randInt(rng, 1, 2) : Math.max(1, Math.floor(buf.length / 2));
          fs.appendFileSync(target.filePath, Buffer.concat([prefix, buf.subarray(0, splitAt)]));
          target.exists = true;
          target.needsNewline = false;
          target.hasCorruptTail = false;
          target.pendingTail = buf.subarray(splitAt);
          target.emittedSteps.push(target.nextStep - 1);
        } else if (op === 'append-no-newline') {
          const prefix = target.needsNewline ? '\n' : '';
          const stepId = target.nextStep++;
          const line = makeTranscriptLine(rng, stepId, rng() < 0.5 ? 'nested' : 'flat', ++globalCallSeq);
          fs.appendFileSync(target.filePath, `${prefix}${line}`, 'utf8');
          target.exists = true;
          target.needsNewline = true;
          target.hasCorruptTail = false;
          target.emittedSteps.push(stepId);
        } else if (op === 'append-dup-step' && target.emittedSteps.length > 0) {
          const prefix = target.needsNewline ? '\n' : '';
          const dupStep = pick(rng, target.emittedSteps);
          const line = makeTranscriptLine(rng, dupStep, rng() < 0.5 ? 'nested' : 'flat', ++globalCallSeq);
          fs.appendFileSync(target.filePath, `${prefix}${line}\n`, 'utf8');
          target.exists = true;
          target.needsNewline = false;
          target.hasCorruptTail = false;
        } else if (op === 'append-long') {
          const prefix = target.needsNewline ? '\n' : '';
          const stepId = target.nextStep++;
          const longKind = rng() < 0.5 ? 'long-fast' : 'long-fallback';
          const line = makeTranscriptLine(rng, stepId, longKind, ++globalCallSeq);
          fs.appendFileSync(target.filePath, `${prefix}${line}\n`, 'utf8');
          target.exists = true;
          target.needsNewline = false;
          target.hasCorruptTail = false;
          target.emittedSteps.push(stepId);
        } else if (op === 'truncate' && target.exists) {
          const stat = fs.statSync(target.filePath);
          if (stat.size > 0) {
            const nextLen = randInt(rng, 0, stat.size - 1);
            fs.truncateSync(target.filePath, nextLen);
            target.pendingTail = null;
            target.needsNewline = nextLen > 0;
            target.hasCorruptTail = nextLen > 0;
          }
        } else if (op === 'delete' && target.exists) {
          fs.unlinkSync(target.filePath);
          target.exists = false;
          target.pendingTail = null;
          target.needsNewline = false;
          target.hasCorruptTail = false;
          target.emittedSteps = [];
        } else {
          const count = randInt(rng, 1, 5);
          const lines = [];
          for (let k = 0; k < count; k++) {
            const stepId = target.nextStep++;
            lines.push(makeTranscriptLine(rng, stepId, rng() < 0.35 ? 'nested' : 'flat', ++globalCallSeq));
            target.emittedSteps.push(stepId);
          }
          const prefix = target.needsNewline ? '\n' : '';
          fs.appendFileSync(target.filePath, `${prefix}${lines.join('\n')}\n`, 'utf8');
          target.exists = true;
          target.needsNewline = false;
          target.hasCorruptTail = false;
        }

        const incSnap = incCollector.scan({ now: fixedNow });
        const fullCollector = new IncrementalCollector({ geminiDir, stateDir: freshStateDir, persistIndex: false });
        const fullSnap = fullCollector.scan({ now: fixedNow });
        assertSnapshotParity(incSnap, fullSnap, `schedule=${schedule} step=${step} op=${op}`);
      }

      const finalFull = new IncrementalCollector({ geminiDir, stateDir: freshStateDir, persistIndex: false }).scan({ now: fixedNow });
      const reloaded = new IncrementalCollector({ geminiDir, stateDir, persistIndex: true });
      const reloadSnap = reloaded.scan({ now: fixedNow });
      assertSnapshotParity(reloadSnap, finalFull, `schedule=${schedule} persisted-reload`);
      assert.equal(reloadSnap.scanMode, 'cached', `schedule=${schedule}: reload must be cached`);
      assert.equal(reloadSnap.stats.scannedCount, 0, `schedule=${schedule}: reload scannedCount must be 0`);
      assert.equal(reloadSnap.stats.tailedCount, 0, `schedule=${schedule}: reload tailedCount must be 0`);
      assert.equal(reloadSnap.stats.cachedCount, reloadSnap.stats.totalFiles, `schedule=${schedule}: reload cachedCount`);

      for (const fState of fileStates) {
        if (!fState.exists || fState.pendingTail || fState.hasCorruptTail) continue;
        const entry = reloaded.files[fState.filePath];
        assert.ok(entry, `schedule=${schedule}: missing persisted index entry`);
        const sliceCheck = parseTranscriptSlice(fState.filePath, entry.offset);
        assert.equal(sliceCheck.bytesRead, 0, `schedule=${schedule}: persisted offset should read 0 bytes`);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Property 4: Live vs transcript zero double-counting and idempotency (200 randomized call sequences)', () => {
  const rng = mulberry32(0x51a70004);
  const models = [
    ['gemini-4-neon-xhigh', 'gemini-4-neon'],
    ['gemini-4-hydrogen-high', 'gemini-4-hydrogen'],
    ['claude-opus-4-6-high', 'claude-opus-4-6'],
    ['gemini-3-flash', 'gemini-3-flash'],
  ];

  for (let trial = 0; trial < 200; trial++) {
    const baseEpoch = 1765152000000 + trial * 10000000;
    const pairedCount = randInt(rng, 1, 8);
    const distinctCount = randInt(rng, 0, 6);
    const calls = [];
    const expectedTranscriptIds = new Set();
    const expectedDistinctIds = new Set();

    for (let i = 0; i < pairedCount; i++) {
      const convId = `conv-pair-${trial}-${i}`;
      const [liveModel, trModel] = pick(rng, models);
      const inp = randInt(rng, 100, 9000) + i;
      const outp = randInt(rng, 50, 4000);
      const cap = randInt(rng, 0, 20000);
      const trTs = baseEpoch + i * 2000000;
      const skew = randInt(rng, -(LIVE_BEFORE_TRANSCRIPT_SKEW_MS - 1000), LIVE_BEFORE_TRANSCRIPT_SKEW_MS - 1000);
      const trId = `/home/u/.gemini/antigravity-cli/brain/${convId}/transcript.jsonl#${i + 1}`;

      expectedTranscriptIds.add(trId);
      calls.push({
        callId: trId,
        source: 'transcript',
        conversationId: convId,
        accountEmail: 'alice@example.com',
        model: trModel,
        inputTokens: inp,
        outputTokens: outp,
        cacheReadTokens: cap,
        timestamp: trTs,
      });
      calls.push({
        callId: `live-pair-${trial}-${i}`,
        source: 'live',
        conversationId: convId,
        accountEmail: 'alice@example.com',
        model: liveModel,
        effort: 'xhigh',
        thinkingTokens: 320,
        inputTokens: inp,
        outputTokens: outp,
        cacheReadTokens: cap,
        timestamp: trTs + skew,
      });

      if (rng() < 0.35) {
        calls.push({
          callId: trId,
          source: 'transcript',
          conversationId: convId,
          accountEmail: 'alice@example.com',
          model: trModel,
          inputTokens: inp,
          outputTokens: outp,
          cacheReadTokens: cap,
          timestamp: trTs,
        });
      }
    }

    for (let j = 0; j < distinctCount; j++) {
      const liveId = `live-distinct-${trial}-${j}`;
      expectedDistinctIds.add(liveId);
      const reusePairConv = j < pairedCount && rng() < 0.6;
      const convId = reusePairConv ? `conv-pair-${trial}-${j}` : `conv-only-${trial}-${j}`;
      const sign = rng() < 0.5 ? 1 : -1;
      const outsideSkew = sign * randInt(rng, LIVE_BEFORE_TRANSCRIPT_SKEW_MS + 5000, LIVE_BEFORE_TRANSCRIPT_SKEW_MS + 900000);
      const baseTs = baseEpoch + j * 2000000;

      calls.push({
        callId: liveId,
        source: 'live',
        conversationId: convId,
        accountEmail: 'alice@example.com',
        model: 'gemini-4-neon-xhigh',
        inputTokens: randInt(rng, 200, 9000),
        outputTokens: randInt(rng, 50, 4000),
        cacheReadTokens: randInt(rng, 0, 10000),
        timestamp: baseTs + outsideSkew,
      });
    }

    shuffleInPlace(rng, calls);
    const once = deduplicateCycleCalls(calls);
    const twice = deduplicateCycleCalls(once);

    assert.deepStrictEqual(twice, once, `trial ${trial}: deduplicateCycleCalls must be idempotent`);
    assert.equal(once.length, pairedCount + distinctCount, `trial ${trial}: unexpected deduplicated call count`);

    const resultIds = new Set(once.map((c) => c.callId));
    for (const id of expectedTranscriptIds) {
      assert.equal(resultIds.has(id), true, `trial ${trial}: missing canonical transcript call ${id}`);
    }
    for (const id of expectedDistinctIds) {
      assert.equal(resultIds.has(id), true, `trial ${trial}: distinct out-of-skew call dropped ${id}`);
    }
    for (const c of once) {
      if (expectedTranscriptIds.has(c.callId)) {
        assert.equal(c.effort, 'xhigh', `trial ${trial}: missing backfilled metadata`);
        assert.equal(c.thinkingTokens, 320, `trial ${trial}: missing backfilled thinkingTokens`);
      }
    }
  }
});

test('Property 5: Quota-cycle cross-device attribution bounds and reset state machine (250 multi-tick histories)', () => {
  const rng = mulberry32(0x51a70005);
  const groupKey = 'claude-weekly';

  const makeGroups = (frac, resetMs) => [{
    groupKey,
    displayName: 'Claude Weekly',
    buckets: [{
      windowKind: 'weekly',
      remainingFraction: Number(Math.min(1, Math.max(0, frac)).toFixed(6)),
      resetTime: new Date(resetMs).toISOString(),
    }],
  }];

  for (let trial = 0; trial < 250; trial++) {
    const store = { version: '1.0.0', updatedAt: '', accounts: {} };
    let nowMs = 1765000000000 + trial * 86400000;
    let resetMs = nowMs + 7 * 86400000;
    let frac = 1.0;
    let localWeighted = 0;
    const ticks = randInt(rng, 20, 75);

    for (let t = 0; t < ticks; t++) {
      const eventRoll = rng();
      let isPureCrossDeviceSpike = false;

      if (t > 0) {
        if (eventRoll < 0.06) {
          // Shift resetTime strictly beyond the 10-minute tolerance.
          const dir = rng() < 0.5 ? 1 : -1;
          resetMs += dir * (RESET_TIME_SHIFT_TOLERANCE_MS + randInt(rng, 60000, 7200000));
          nowMs += randInt(rng, 1000, 600000);
          localWeighted = 0;
        } else if (eventRoll < 0.12 && frac <= 0.85) {
          // Sudden refill >= 0.10.
          frac = Math.min(1.0, frac + REBOUND_FRACTION_THRESHOLD + randFloat(rng, 0.01, 0.25));
          nowMs += randInt(rng, 1000, 600000);
          localWeighted = 0;
        } else if (eventRoll < 0.17 && frac <= FULL_REBOUND_MIN_PREV_FRACTION) {
          // Near-full refill (<= 0.95 -> >= 0.995).
          frac = randFloat(rng, FULL_REBOUND_TARGET_FRACTION, 1.0);
          nowMs += randInt(rng, 1000, 600000);
          localWeighted = 0;
        } else if (eventRoll < 0.20) {
          // Natural cycle expiration.
          nowMs = resetMs + randInt(rng, 1000, 3600000);
          resetMs = nowMs + 7 * 86400000;
          frac = 1.0;
          localWeighted = 0;
        } else if (eventRoll < 0.50 && frac > 0.02) {
          // Cross-device drop with zero local token delta.
          frac = Math.max(0, frac - randFloat(rng, 0.005, Math.min(0.25, frac)));
          nowMs += randInt(rng, -60000, 600000);
          isPureCrossDeviceSpike = true;
        } else if (frac > 0.01) {
          // Normal local usage drop with positive local weighted tokens.
          frac = Math.max(0, frac - randFloat(rng, 0.002, Math.min(0.08, frac)));
          localWeighted += randInt(rng, 1000, 80000);
          nowMs += randInt(rng, -60000, 600000);
        } else {
          nowMs += randInt(rng, -30000, 300000);
        }
      }

      const prevGroup = store.accounts['dev@example.com']?.groups?.[groupKey] || null;
      const prevCycleId = prevGroup?.cycleId || null;
      const prevLocalDrop = prevGroup?.observedLocalDrop ?? 0;
      const prevSampleCount = prevGroup?.dropSamples?.length ?? 0;

      const res = reconcileAccountQuotaCycles(store, 'dev@example.com', makeGroups(frac, resetMs), {
        nowMs,
        localWeightedByGroup: { [groupKey]: localWeighted },
      });
      const g = res.accountEntry.groups[groupKey];

      assert.equal(g.observedLocalDrop >= 0, true, `trial ${trial} tick ${t}: observedLocalDrop < 0`);
      assert.equal(g.observedLocalDrop <= g.observedAccountDrop + 1e-6, true, `trial ${trial} tick ${t}: local > account drop`);
      assert.equal(g.observedAccountDrop <= 1.0 + 1e-6, true, `trial ${trial} tick ${t}: account drop > 1`);
      assert.equal(g.localShareRatio >= 0 && g.localShareRatio <= 1.0, true, `trial ${trial} tick ${t}: localShareRatio bounds`);
      assert.equal(g.previousCycles.length <= MAX_PREVIOUS_CYCLES, true, `trial ${trial} tick ${t}: previousCycles cap`);
      assert.equal(g.dropSamples.length <= MAX_DROP_SAMPLES, true, `trial ${trial} tick ${t}: dropSamples cap`);
      assert.equal(g.startedAt <= g.updatedAt, true, `trial ${trial} tick ${t}: startedAt <= updatedAt`);

      const attrBefore = computeAttributedLocalDrop(g.dropSamples);
      assert.equal(attrBefore.attributedLocalDrop >= 0, true);
      assert.equal(attrBefore.attributedLocalDrop <= attrBefore.totalAccountDrop + 1e-6, true);
      assert.equal(attrBefore.totalAccountDrop <= 1.0 + 1e-6, true);
      assert.equal(attrBefore.localShareRatio >= 0 && attrBefore.localShareRatio <= 1.0, true);

      const withZeroSpike = computeAttributedLocalDrop([
        ...g.dropSamples,
        { deltaDrop: randFloat(rng, 0.02, 0.3), localWeightedDelta: 0 },
      ]);
      assert.equal(
        withZeroSpike.attributedLocalDrop <= attrBefore.attributedLocalDrop + 1e-9,
        true,
        `trial ${trial} tick ${t}: zero-local-token spike inflated attributedLocalDrop`,
      );

      if (isPureCrossDeviceSpike && prevCycleId && g.cycleId === prevCycleId && prevSampleCount < MAX_DROP_SAMPLES) {
        assert.equal(
          g.observedLocalDrop <= prevLocalDrop + 1e-6,
          true,
          `trial ${trial} tick ${t}: zero-local-token tick inflated cycle observedLocalDrop`,
        );
      }
    }
  }

  // Dedicated deterministic proof: pure cross-device drops over > 48 ticks never inflate local drop.
  const crossOnlyStore = { version: '1.0.0', updatedAt: '', accounts: {} };
  let now = 1765100000000;
  const reset = now + 7 * 86400000;
  for (let k = 0; k <= 60; k++) {
    const f = Math.max(0.05, 1.0 - k * 0.015);
    const r = reconcileAccountQuotaCycles(crossOnlyStore, 'remote@example.com', makeGroups(f, reset), {
      nowMs: now + k * 60000,
      localWeightedByGroup: { [groupKey]: 0 },
    });
    const grp = r.accountEntry.groups[groupKey];
    assert.equal(grp.observedLocalDrop, 0);
    assert.equal(grp.localShareRatio, 0);
    assert.equal(grp.dropSamples.length <= MAX_DROP_SAMPLES, true);
  }
});
