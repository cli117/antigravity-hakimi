'use strict';

const crypto = require('crypto');
const path = require('path');
const { resolveDataDirs, atomicWriteJsonSync, safeReadJsonSync } = require('./storage');
const { normalizeModelId, detectModelVendor, groupModelProduct, classifyBucketWindowKind, pickPrimaryCycleBucket } = require('./primitives');

const QUOTA_CYCLE_FILE_NAME = 'quota_cycles_v1.json', QUOTA_CYCLE_SCHEMA_VERSION = '1.0.0';
const RESET_TIME_SHIFT_TOLERANCE_MS = 10 * 60 * 1000, REBOUND_FRACTION_THRESHOLD = 0.10;
const FULL_REBOUND_MIN_PREV_FRACTION = 0.95, FULL_REBOUND_TARGET_FRACTION = 0.995;
const DEFAULT_WEIGHTS = Object.freeze({ input: 1, output: 4, cacheRead: 0.1 });
const MAX_PREVIOUS_CYCLES = 5, MAX_DROP_SAMPLES = 48, RATE_QUANTILE = 0.70, OUTLIER_SPIKE_RATIO = 2.0;
const LIVE_BEFORE_TRANSCRIPT_SKEW_MS = 5 * 60 * 1000, DEFAULT_WARN_THRESHOLD_PCT = 50;
const MIN_DROP_EPS = 1e-6, WEEKLY_WINDOW_MS = 7 * 86400000, DAILY_WINDOW_MS = 86400000;
const TRANSCRIPT_ID_RE = /transcript\.jsonl#/i, TRANSCRIPT_CONV_RE = /[\\/]brain[\\/]([^\\/]+)[\\/]/;
const EFFORT_SUFFIX_RE = /[-_](?:extra[-_]?high|x[-_]?high|low|medium|high|extra|minimal|max)$/i;

const nonNeg = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const isValidFraction = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const normalizeEmailKey = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const normalizeQuotaGroupKey = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
const parseIsoMs = (v) => (typeof v === 'number' ? (Number.isFinite(v) ? v : null) : (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null));
const clampRound = (raw, min, max, dec, fb) => {
  if (raw === undefined || raw === null || raw === '') return fb;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? (dec === 0 ? Math.round(n) : Number(n.toFixed(dec))) : fb;
};
const sanitizeWarnPct = (raw, fb = DEFAULT_WARN_THRESHOLD_PCT) => (raw === null || raw === '' ? null : clampRound(raw, 1e-6, 100, 1, fb));
const sanitizeWeights = (raw) => {
  const s = raw && typeof raw === 'object' ? raw : {};
  return { input: clampRound(s.input, 0, 100, 4, DEFAULT_WEIGHTS.input), output: clampRound(s.output, 0, 100, 4, DEFAULT_WEIGHTS.output), cacheRead: clampRound(s.cacheRead, 0, 100, 4, DEFAULT_WEIGHTS.cacheRead) };
};
const createEmptyStore = () => ({ version: QUOTA_CYCLE_SCHEMA_VERSION, updatedAt: '', accounts: {} });
const resolveStorePath = (p) => (typeof p === 'string' && p.trim() ? (p.endsWith('.json') ? p : path.join(p, QUOTA_CYCLE_FILE_NAME)) : path.join(resolveDataDirs().stateDir, QUOTA_CYCLE_FILE_NAME));
const newCycleId = (nowMs) => `cyc_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
const isTranscriptCall = (c) => Boolean(c && ((typeof c.callId === 'string' && TRANSCRIPT_ID_RE.test(c.callId)) || c.source === 'transcript'));
const normalizeCallModelKey = (c) => normalizeModelId(String(c.modelKey || c.modelExactId || c.model || c.modelLabel || '')).replace(EFFORT_SUFFIX_RE, '');
const extractCallTokens = (c) => (!c || typeof c !== 'object' ? { inp: 0, out: 0, cap: 0 } : {
  inp: nonNeg(c.inputTokens ?? c.input_tokens ?? c.input),
  out: nonNeg(c.outputTokens ?? c.output_tokens ?? c.output),
  cap: nonNeg(c.cacheReadTokens ?? c.cacheTokens ?? c.cache_read_tokens ?? c.cache),
});

function sanitizeAccountConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}, groups = {};
  if (src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups)) {
    for (const [k, v] of Object.entries(src.groups)) if (v && typeof v === 'object') {
      groups[normalizeQuotaGroupKey(k)] = { referenceWeightedTokens: clampRound(v.referenceWeightedTokens, 1, Number.MAX_SAFE_INTEGER, 0, null), warnThresholdPct: sanitizeWarnPct(v.warnThresholdPct, DEFAULT_WARN_THRESHOLD_PCT) };
    }
  }
  return { weights: sanitizeWeights(src.weights), warnThresholdPct: sanitizeWarnPct(src.warnThresholdPct, DEFAULT_WARN_THRESHOLD_PCT), groups };
}

function loadQuotaCycleStore(pathOrDir) {
  const raw = safeReadJsonSync(resolveStorePath(pathOrDir), null);
  if (!raw || typeof raw !== 'object') return createEmptyStore();
  const accounts = {};
  for (const [k, entry] of Object.entries(raw.accounts || {})) {
    const email = normalizeEmailKey(k);
    if (email && entry && typeof entry === 'object') accounts[email] = { config: sanitizeAccountConfig(entry.config), groups: entry.groups && typeof entry.groups === 'object' ? { ...entry.groups } : {} };
  }
  return { version: raw.version || QUOTA_CYCLE_SCHEMA_VERSION, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '', accounts };
}

function saveQuotaCycleStore(store, pathOrDir) {
  const filePath = resolveStorePath(pathOrDir);
  const payload = { version: QUOTA_CYCLE_SCHEMA_VERSION, updatedAt: new Date().toISOString(), accounts: store?.accounts && typeof store.accounts === 'object' ? store.accounts : {} };
  try { atomicWriteJsonSync(filePath, payload); return { ok: true, path: filePath }; } catch (err) { return { ok: false, path: filePath, error: err?.message || String(err) }; }
}

function computeWeightedTokens(call, weights = DEFAULT_WEIGHTS, legacyCap, legacyWeights) {
  const isObj = call && typeof call === 'object', w = sanitizeWeights(isObj ? weights : legacyWeights);
  const { inp, out, cap } = isObj ? extractCallTokens(call) : { inp: nonNeg(call), out: nonNeg(weights), cap: nonNeg(legacyCap) };
  const val = inp * w.input + out * w.output + cap * w.cacheRead;
  return Number.isFinite(val) && val > 0 ? Math.round(val * 1e6) / 1e6 : 0;
}

function getCallTimestampMs(call) {
  if (!call || typeof call !== 'object') return 0;
  for (const cand of [call.timestamp, call.createdAt, call.created_at, call.ts, call.updatedAt]) { const ms = parseIsoMs(cand); if (ms && ms > 0) return ms; }
  return 0;
}

function callTokenSig(call) {
  if (!call || typeof call !== 'object' || call.remoteHostId) return '';
  let convId = '';
  if (typeof call.callId === 'string' && TRANSCRIPT_ID_RE.test(call.callId)) convId = TRANSCRIPT_CONV_RE.exec(call.callId)?.[1] || '';
  if (!convId) { const r = String(call.conversationId || call.cascadeId || '').trim(); if (r && r.toLowerCase() !== 'transcript') convId = r; }
  const { inp, out, cap } = extractCallTokens(call);
  return convId && inp + out + cap > 0 ? `${convId}|${inp}|${out}|${cap}` : '';
}

function mergeCallMetadata(primary, secondary) {
  const out = { ...primary };
  if (!out.accountEmail && !out.email && (secondary.accountEmail || secondary.email)) out.accountEmail = secondary.accountEmail || secondary.email;
  for (const f of ['cascadeId', 'conversationId', 'model', 'modelKey', 'modelLabel', 'modelExactId', 'effort']) if (!out[f] && secondary[f]) out[f] = secondary[f];
  if (!(Number(out.thinkingTokens) > 0) && Number(secondary.thinkingTokens) > 0) out.thinkingTokens = secondary.thinkingTokens;
  return out;
}

// INVARIANT: deduplicateCycleCalls is idempotent: dedup(dedup(xs)) deeply equals dedup(xs).
function deduplicateCycleCalls(calls) {
  if (!Array.isArray(calls) || calls.length === 0) return [];
  const byId = new Map(), phase1 = [];
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (!c || typeof c !== 'object') continue;
    const id = typeof c.callId === 'string' && c.callId.trim() ? c.callId.trim() : '';
    if (!id) { phase1.push(c); continue; }
    const idx = byId.get(id);
    if (idx === undefined) { byId.set(id, phase1.length); phase1.push(c); }
    else phase1[idx] = !isTranscriptCall(phase1[idx]) && isTranscriptCall(c) ? mergeCallMetadata(c, phase1[idx]) : mergeCallMetadata(phase1[idx], c);
  }
  const trBuckets = new Map(), trByIdx = new Map();
  for (let i = 0; i < phase1.length; i++) {
    const c = phase1[i], sig = isTranscriptCall(c) ? callTokenSig(c) : '';
    if (!sig) continue;
    const entry = { call: c, ts: getCallTimestampMs(c), email: normalizeEmailKey(c.accountEmail || c.email || ''), modelKey: normalizeCallModelKey(c), bestLive: null, bestDiff: Infinity };
    let list = trBuckets.get(sig);
    if (!list) trBuckets.set(sig, (list = []));
    list.push(entry); trByIdx.set(i, entry);
  }
  if (trBuckets.size === 0) return phase1;
  const dropped = new Set();
  for (let i = 0; i < phase1.length; i++) {
    const c = phase1[i], sig = !isTranscriptCall(c) ? callTokenSig(c) : '';
    const list = sig ? trBuckets.get(sig) : null;
    if (!list) continue;
    const liveTs = getCallTimestampMs(c), liveEmail = normalizeEmailKey(c.accountEmail || c.email || ''), liveModel = normalizeCallModelKey(c);
    let best = null, bestDiff = Infinity;
    for (let j = 0; j < list.length; j++) {
      const cand = list[j];
      if ((liveEmail && cand.email && liveEmail !== cand.email) || (liveModel && cand.modelKey && liveModel !== cand.modelKey)) continue;
      if (liveTs > 0 && cand.ts > 0 && Math.abs(liveTs - cand.ts) > LIVE_BEFORE_TRANSCRIPT_SKEW_MS) continue;
      const diff = liveTs > 0 && cand.ts > 0 ? Math.abs(liveTs - cand.ts) : 0;
      if (diff < bestDiff) { bestDiff = diff; best = cand; }
    }
    if (best) { dropped.add(i); if (bestDiff < best.bestDiff) { best.bestDiff = bestDiff; best.bestLive = c; } }
  }
  if (dropped.size === 0) return phase1;
  const out = [];
  for (let i = 0; i < phase1.length; i++) if (!dropped.has(i)) { const tr = trByIdx.get(i); out.push(tr?.bestLive ? mergeCallMetadata(tr.call, tr.bestLive) : phase1[i]); }
  return out;
}

// INVARIANT: 0 <= attributedLocalDrop <= totalAccountDrop <= 1.0 and 0 <= localShareRatio <= 1.0 (commit b6133d3).
function computeAttributedLocalDrop(samples, options = {}) {
  const quantile = Number.isFinite(Number(options.quantile)) ? Number(options.quantile) : RATE_QUANTILE;
  const spikeRatio = Number.isFinite(Number(options.outlierSpikeRatio)) ? Number(options.outlierSpikeRatio) : OUTLIER_SPIKE_RATIO;
  const list = Array.isArray(samples) ? samples : [], valid = [], ratePool = [];
  let rawAccountDrop = 0;
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!s || typeof s !== 'object') continue;
    const d = Number(s.deltaDrop ?? s.d), w = nonNeg(s.localWeightedDelta ?? s.w);
    if (!Number.isFinite(d) || d <= 0) continue;
    const clampedD = Math.min(1, d);
    rawAccountDrop += clampedD; valid.push({ d: clampedD, w });
    if (w > 0) ratePool.push({ d: clampedD, w, r: clampedD / w });
  }
  let baselineRate = null;
  if (ratePool.length >= 2) {
    ratePool.sort((a, b) => a.r - b.r);
    const pool = ratePool.length >= 3 && ratePool[ratePool.length - 1].r > ratePool[ratePool.length - 2].r * spikeRatio ? ratePool.slice(0, -1) : ratePool;
    const totalW = pool.reduce((sum, x) => sum + x.w, 0);
    if (totalW > 0) {
      let acc = 0, target = totalW * quantile;
      baselineRate = pool[pool.length - 1].r;
      for (let i = 0; i < pool.length; i++) { acc += pool[i].w; if (acc >= target) { baselineRate = pool[i].r; break; } }
    }
  }
  let attributed = 0, cappedCount = 0;
  for (let i = 0; i < valid.length; i++) {
    const { d, w } = valid[i];
    if (w <= 0) continue;
    if (baselineRate !== null && baselineRate > 0 && d / w > baselineRate * spikeRatio) { attributed += Math.min(d, w * baselineRate); cappedCount++; }
    else attributed += d;
  }
  const maxPossible = options.maxPossible != null ? Math.min(1, nonNeg(options.maxPossible)) : null;
  const totalAccountDrop = Math.min(1, Math.max(0, maxPossible !== null ? Math.min(rawAccountDrop, maxPossible) : rawAccountDrop));
  const attributedLocalDrop = Math.min(totalAccountDrop, Math.max(0, attributed));
  const localShareRatio = totalAccountDrop > 0 ? Math.min(1, Math.max(0, attributedLocalDrop / totalAccountDrop)) : 0;
  const attrRounded = Number(attributedLocalDrop.toFixed(6));
  return { attributedLocalDrop: attrRounded, observedLocalDrop: attrRounded, totalAccountDrop: Number(totalAccountDrop.toFixed(6)), localShareRatio: Number(localShareRatio.toFixed(6)), baselineRate, cappedCount, sampleCount: valid.length };
}

function matchCallToGroupKey(call, groupInfos) {
  if (!groupInfos.length) return null;
  const explicit = call.quotaGroupKey || call.groupKey;
  if (explicit) { const ek = normalizeQuotaGroupKey(explicit); if (groupInfos.some((g) => g.groupKey === ek)) return ek; }
  const norm = normalizeModelId(String(call.modelKey || call.modelExactId || call.model || call.modelLabel || ''));
  if (!norm) return null;
  const find = (pred) => (groupInfos.find(pred) || {}).groupKey || null;
  for (const tok of ['argon', 'neon', 'carbon', 'hydrogen']) if (norm.includes(tok)) { const hit = find((g) => g.normName.includes(tok)); if (hit) return hit; }
  const vendor = detectModelVendor(norm), product = groupModelProduct(norm);
  if (product === 'Gemini Flash') return find((g) => g.normName.includes('flash')) || find((g) => g.normName.includes('gemini'));
  if (product === 'Gemini Pro' || vendor === 'google') return find((g) => g.normName.includes('gemini') && !g.normName.includes('flash')) || find((g) => g.normName.includes('gemini'));
  if (product === 'Claude' || vendor === 'anthropic') return find((g) => g.normName.includes('claude'));
  if (product === 'GPT' || vendor === 'openai') return find((g) => g.normName.includes('gpt') || g.normName.includes('openai'));
  return null;
}

function computeAlertLevel(localPct, warnThresholdPct = DEFAULT_WARN_THRESHOLD_PCT) {
  if (!Number.isFinite(localPct) || warnThresholdPct == null || !Number.isFinite(warnThresholdPct) || warnThresholdPct <= 0) return 'normal';
  const critPct = Math.min(100, Math.max(warnThresholdPct + 15, warnThresholdPct * 1.5));
  return localPct >= critPct ? 'critical' : (localPct >= warnThresholdPct ? 'warn' : 'normal');
}

function archiveCycle(prev, endedAt, endedBy) {
  const history = Array.isArray(prev?.previousCycles) ? prev.previousCycles.slice(0, MAX_PREVIOUS_CYCLES - 1) : [];
  if (!prev || typeof prev !== 'object') return history;
  return [{ cycleId: prev.cycleId || null, startedAt: prev.startedAt || null, endedAt: Math.max(prev.startedAt || 0, endedAt), resetReason: prev.resetReason || 'initial', endedBy, startRemainingFraction: prev.cycleStartRemainingFraction ?? null, endRemainingFraction: prev.lastRemainingFraction ?? null, observedLocalDrop: prev.observedLocalDrop ?? 0, lastResetTime: prev.lastResetTime || null }, ...history].slice(0, MAX_PREVIOUS_CYCLES);
}

function computeGroupMetrics(entry, groupCfg) {
  const frac = isValidFraction(entry.lastRemainingFraction) ? entry.lastRemainingFraction : null;
  const startFrac = isValidFraction(entry.cycleStartRemainingFraction) ? entry.cycleStartRemainingFraction : frac;
  const accountUsedPct = frac !== null ? Number(Math.min(100, Math.max(0, (1 - frac) * 100)).toFixed(1)) : 0;
  const observedAccountDrop = startFrac !== null && frac !== null ? Number(Math.min(1, Math.max(0, startFrac - frac)).toFixed(6)) : 0;
  const attr = computeAttributedLocalDrop(entry.dropSamples, { maxPossible: observedAccountDrop });
  const observedLocalDrop = Number(Math.min(observedAccountDrop, Math.max(0, nonNeg(entry.archivedLocalDrop) + attr.attributedLocalDrop)).toFixed(6));
  const observedLocalPct = Number((observedLocalDrop * 100).toFixed(1));
  const refTokens = groupCfg?.referenceWeightedTokens || null;
  const estimatedLocalPct = refTokens && refTokens > 0 ? Number(((nonNeg(entry.lastSettledWeightedTokens) / refTokens) * 100).toFixed(1)) : observedLocalPct;
  const localShareRatio = observedAccountDrop > 0 ? Number(Math.min(1, Math.max(0, observedLocalDrop / observedAccountDrop)).toFixed(4)) : 0;
  const warnThresholdPct = groupCfg?.warnThresholdPct ?? DEFAULT_WARN_THRESHOLD_PCT;
  return { accountUsedPct, observedAccountDrop, observedLocalDrop, observedLocalPct, estimatedLocalPct, localShareRatio, localSharePct: Number((localShareRatio * 100).toFixed(1)), alertLevel: computeAlertLevel(estimatedLocalPct, warnThresholdPct), warnThresholdPct, referenceWeightedTokens: refTokens };
}

function ensureAccount(store, email) {
  if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};
  const acc = store.accounts[email] || (store.accounts[email] = { config: sanitizeAccountConfig(null), groups: {} });
  acc.config = sanitizeAccountConfig(acc.config);
  if (!acc.groups || typeof acc.groups !== 'object') acc.groups = {};
  return acc;
}

const withMetrics = (entry, grpCfg) => Object.assign(entry, computeGroupMetrics(entry, grpCfg));

function reconcileAccountQuotaCycles(store, accountEmail, quotaGroups, options = {}) {
  const email = normalizeEmailKey(accountEmail);
  if (!store || typeof store !== 'object' || !email || !Array.isArray(quotaGroups) || !quotaGroups.length) return { changed: false, accountEntry: null };
  const rawNow = options.nowMs ?? options.now, nowMs = Number.isFinite(Number(rawNow)) ? Number(rawNow) : Date.now();
  const acc = ensureAccount(store, email), groupInfos = [];
  for (let i = 0; i < quotaGroups.length; i++) {
    const g = quotaGroups[i], bucket = g && typeof g === 'object' ? pickPrimaryCycleBucket(g) : null;
    if (!bucket) continue;
    const displayName = String(g.displayName || bucket.displayName || bucket.bucketId || '').trim();
    if (displayName) groupInfos.push({ groupKey: normalizeQuotaGroupKey(g.groupKey || displayName), displayName, normName: displayName.toLowerCase(), bucket, windowKind: classifyBucketWindowKind(bucket) });
  }
  const deduped = Array.isArray(options.calls) ? deduplicateCycleCalls(options.calls) : null;
  const sumLocalWeighted = (gk, sinceMs) => {
    if (options.localWeightedByGroup && options.localWeightedByGroup[gk] != null) return nonNeg(options.localWeightedByGroup[gk]);
    if (!deduped) return null;
    let sum = 0;
    for (let i = 0; i < deduped.length; i++) {
      const c = deduped[i];
      if (!c || c.remoteHostId) continue;
      const ts = getCallTimestampMs(c), ce = normalizeEmailKey(c.accountEmail || c.email || '');
      if ((ts > 0 && ts < sinceMs) || (ce && ce !== email)) continue;
      if (matchCallToGroupKey(c, groupInfos) === gk) sum += computeWeightedTokens(c, acc.config.weights);
    }
    return sum;
  };
  let changed = false;
  for (let i = 0; i < groupInfos.length; i++) {
    const { groupKey, displayName, bucket, windowKind } = groupInfos[i];
    const frac = Number(bucket.remainingFraction), resetTime = typeof bucket.resetTime === 'string' && bucket.resetTime.trim() ? bucket.resetTime.trim() : null;
    const resetMs = parseIsoMs(bucket.resetTime), windowMs = windowKind === 'weekly' ? WEEKLY_WINDOW_MS : (windowKind === 'daily' ? DAILY_WINDOW_MS : null);
    const prev = acc.groups[groupKey] || null, grpCfg = acc.config.groups[groupKey] || { referenceWeightedTokens: null, warnThresholdPct: acc.config.warnThresholdPct };
    let resetReason = null;
    if (!prev) resetReason = 'initial';
    else if (prev.lastResetMs != null && nowMs >= prev.lastResetMs) resetReason = 'natural_reset';
    else if (prev.lastResetMs != null && resetMs != null && Math.abs(resetMs - prev.lastResetMs) > RESET_TIME_SHIFT_TOLERANCE_MS) resetReason = 'reset_time_shifted';
    else if (isValidFraction(prev.lastRemainingFraction) && (frac - prev.lastRemainingFraction >= REBOUND_FRACTION_THRESHOLD || (prev.lastRemainingFraction <= FULL_REBOUND_MIN_PREV_FRACTION && frac >= FULL_REBOUND_TARGET_FRACTION))) resetReason = 'fraction_rebounded';
    if (resetReason) {
      let startedAt = nowMs;
      if (resetReason === 'initial' && frac < FULL_REBOUND_TARGET_FRACTION && resetMs && resetMs > nowMs && windowMs && resetMs - windowMs <= nowMs) startedAt = resetMs - windowMs;
      else if (resetReason === 'natural_reset' && prev?.lastResetMs != null && prev.lastResetMs <= nowMs) startedAt = windowMs && nowMs - prev.lastResetMs < windowMs ? prev.lastResetMs : nowMs;
      const updatedAt = Math.max(startedAt, nowMs);
      acc.groups[groupKey] = withMetrics({ groupKey, displayName, window: windowKind, cycleId: newCycleId(updatedAt), startedAt, updatedAt, resetReason, cycleStartRemainingFraction: frac, lastRemainingFraction: frac, lastResetTime: resetTime, lastResetMs: resetMs, dropSamples: [], archivedLocalDrop: 0, lastSettledWeightedTokens: sumLocalWeighted(groupKey, startedAt) ?? 0, previousCycles: prev ? archiveCycle(prev, updatedAt, resetReason) : [] }, grpCfg);
      changed = true; continue;
    }
    // INVARIANT: Enforce monotonic timestamps (startedAt <= updatedAt) across clock skew.
    const startedAt = Number(prev.startedAt) || nowMs, updatedAt = Math.max(startedAt, Number(prev.updatedAt) || startedAt, nowMs);
    const samples = Array.isArray(prev.dropSamples) ? prev.dropSamples.slice() : [];
    let archivedLocalDrop = nonNeg(prev.archivedLocalDrop), lastSettled = nonNeg(prev.lastSettledWeightedTokens);
    if (isValidFraction(prev.lastRemainingFraction) && frac < prev.lastRemainingFraction - MIN_DROP_EPS) {
      const deltaDrop = Number((prev.lastRemainingFraction - frac).toFixed(6)), curWeighted = sumLocalWeighted(groupKey, startedAt);
      const localWeightedDelta = curWeighted !== null ? Math.max(0, curWeighted - lastSettled) : 0;
      if (curWeighted !== null) lastSettled = Math.max(lastSettled, curWeighted);
      samples.push({ deltaDrop, localWeightedDelta, durationMs: Math.max(0, updatedAt - (Number(prev.updatedAt) || startedAt)), ts: updatedAt });
      while (samples.length > MAX_DROP_SAMPLES) {
        const { baselineRate } = computeAttributedLocalDrop(samples), old = samples.shift();
        const credit = old.localWeightedDelta > 0 ? (baselineRate > 0 && old.deltaDrop / old.localWeightedDelta > baselineRate * OUTLIER_SPIKE_RATIO ? Math.min(old.deltaDrop, old.localWeightedDelta * baselineRate) : old.deltaDrop) : 0;
        archivedLocalDrop = Number((archivedLocalDrop + credit).toFixed(6));
      }
    }
    acc.groups[groupKey] = withMetrics({ ...prev, displayName, window: windowKind, startedAt, updatedAt, lastRemainingFraction: frac, lastResetTime: resetTime, lastResetMs: resetMs, dropSamples: samples, archivedLocalDrop, lastSettledWeightedTokens: lastSettled }, grpCfg);
    changed = true;
  }
  return { changed, accountEntry: acc };
}

function buildQuotaCycleSummary(store, accountEmail, options = {}) {
  if (accountEmail === undefined && store && typeof store === 'object' && 'accountEmail' in store) { options = store; store = options.store || createEmptyStore(); accountEmail = options.accountEmail; }
  const email = normalizeEmailKey(accountEmail), nowMs = Number.isFinite(Number(options.nowMs ?? options.now)) ? Number(options.nowMs ?? options.now) : Date.now();
  const acc = email && store?.accounts?.[email] ? store.accounts[email] : null, config = sanitizeAccountConfig(acc?.config), groups = [];
  for (const [gk, e] of Object.entries(acc?.groups || {})) {
    if (!e || typeof e !== 'object') continue;
    const m = computeGroupMetrics(e, config.groups[gk] || { referenceWeightedTokens: null, warnThresholdPct: config.warnThresholdPct });
    groups.push({ groupKey: gk, displayName: e.displayName || gk, window: e.window || 'other', cycleId: e.cycleId || null, startedAt: e.startedAt || nowMs, updatedAt: Math.max(e.startedAt || 0, e.updatedAt || nowMs), resetReason: e.resetReason || 'initial', resetTime: e.lastResetTime || null, remainingFraction: isValidFraction(e.lastRemainingFraction) ? e.lastRemainingFraction : null, cycleStartRemainingFraction: isValidFraction(e.cycleStartRemainingFraction) ? e.cycleStartRemainingFraction : null, weightedTokens: nonNeg(e.lastSettledWeightedTokens), localPct: m.estimatedLocalPct, ...m, dropSamplesCount: Array.isArray(e.dropSamples) ? e.dropSamples.length : 0, previousCyclesCount: Array.isArray(e.previousCycles) ? e.previousCycles.length : 0, previousCycles: Array.isArray(e.previousCycles) ? e.previousCycles : [] });
  }
  return { schemaVersion: QUOTA_CYCLE_SCHEMA_VERSION, ready: groups.length > 0, accountEmail: email || null, generatedAt: nowMs, weights: config.weights, groups };
}

function updateAccountQuotaShareConfig(store, accountEmail, patch = {}) {
  const email = normalizeEmailKey(accountEmail);
  if (!store || typeof store !== 'object' || !email) return { ok: false, error: 'invalid_account_email' };
  const acc = ensureAccount(store, email), cur = acc.config;
  const nextWeights = patch.resetWeights ? { ...DEFAULT_WEIGHTS } : (patch.weights && typeof patch.weights === 'object' ? sanitizeWeights({ ...cur.weights, ...patch.weights }) : cur.weights);
  const nextWarn = 'warnThresholdPct' in patch ? sanitizeWarnPct(patch.warnThresholdPct, DEFAULT_WARN_THRESHOLD_PCT) : cur.warnThresholdPct;
  const nextGroups = { ...cur.groups };
  if (patch.groups && typeof patch.groups === 'object' && !Array.isArray(patch.groups)) {
    for (const [k, v] of Object.entries(patch.groups)) if (v && typeof v === 'object') {
      const gk = normalizeQuotaGroupKey(k), prev = nextGroups[gk] || { referenceWeightedTokens: null, warnThresholdPct: nextWarn };
      nextGroups[gk] = { referenceWeightedTokens: 'referenceWeightedTokens' in v ? clampRound(v.referenceWeightedTokens, 1, Number.MAX_SAFE_INTEGER, 0, null) : prev.referenceWeightedTokens, warnThresholdPct: 'warnThresholdPct' in v ? sanitizeWarnPct(v.warnThresholdPct, nextWarn) : prev.warnThresholdPct };
    }
  }
  acc.config = { weights: nextWeights, warnThresholdPct: nextWarn, groups: nextGroups };
  return { ok: true, config: acc.config };
}

function manualResetAccountQuotaCycle(store, accountEmail, groupKey, nowMs = Date.now()) {
  const email = normalizeEmailKey(accountEmail);
  if (!store || typeof store !== 'object' || !email) return { ok: false, error: 'invalid_account_email' };
  const targetKey = groupKey && typeof groupKey === 'object' ? groupKey.groupKey || null : groupKey;
  const rawTs = groupKey && typeof groupKey === 'object' ? (groupKey.nowMs ?? groupKey.now ?? Date.now()) : nowMs;
  const now = Number.isFinite(Number(rawTs)) ? Number(rawTs) : Date.now(), acc = ensureAccount(store, email);
  const keys = targetKey ? [normalizeQuotaGroupKey(targetKey)].filter((k) => acc.groups[k]) : Object.keys(acc.groups);
  if (!keys.length) return { ok: false, error: 'no_matching_group' };
  for (let i = 0; i < keys.length; i++) {
    const gk = keys[i], prev = acc.groups[gk], curFrac = isValidFraction(prev.lastRemainingFraction) ? prev.lastRemainingFraction : null;
    const grpCfg = acc.config.groups[gk] || { referenceWeightedTokens: null, warnThresholdPct: acc.config.warnThresholdPct };
    acc.groups[gk] = withMetrics({ ...prev, cycleId: newCycleId(now), startedAt: now, updatedAt: now, resetReason: 'manual_reset', cycleStartRemainingFraction: curFrac, lastRemainingFraction: curFrac, dropSamples: [], archivedLocalDrop: 0, lastSettledWeightedTokens: 0, previousCycles: archiveCycle(prev, now, 'manual_reset') }, grpCfg);
  }
  return { ok: true, resetKeys: keys };
}

module.exports = {
  QUOTA_CYCLE_FILE_NAME, QUOTA_CYCLE_SCHEMA_VERSION, RESET_TIME_SHIFT_TOLERANCE_MS, REBOUND_FRACTION_THRESHOLD,
  FULL_REBOUND_MIN_PREV_FRACTION, FULL_REBOUND_TARGET_FRACTION, DEFAULT_WEIGHTS, MAX_PREVIOUS_CYCLES,
  MAX_DROP_SAMPLES, RATE_QUANTILE, OUTLIER_SPIKE_RATIO, LIVE_BEFORE_TRANSCRIPT_SKEW_MS, DEFAULT_WARN_THRESHOLD_PCT,
  computeWeightedTokens, deduplicateCycleCalls, computeAttributedLocalDrop, reconcileAccountQuotaCycles,
  buildQuotaCycleSummary, updateAccountQuotaShareConfig, manualResetAccountQuotaCycle, loadQuotaCycleStore, saveQuotaCycleStore,
};
