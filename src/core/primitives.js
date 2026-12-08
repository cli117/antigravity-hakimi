'use strict';

const MODEL_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  model_placeholder_m18: 'gemini-3-flash',
  model_placeholder_m26: 'claude-opus-4-6',
  model_placeholder_m35: 'claude-sonnet-4-6',
  model_placeholder_m36: 'gemini-3.1-pro-low',
  model_placeholder_m37: 'gemini-3.1-pro-high',
  model_placeholder_m47: 'gemini-3-flash',
  model_placeholder_m535: 'gemini-4-neon-xhigh',
  model_neon_low: 'gemini-4-neon-low',
  model_neon_med: 'gemini-4-neon-medium',
  model_neon_high: 'gemini-4-neon-high',
  model_neon_xhigh: 'gemini-4-neon-xhigh',
  model_hydrogen_low: 'gemini-4-hydrogen-low',
  model_hydrogen_med: 'gemini-4-hydrogen-medium',
  model_hydrogen_high: 'gemini-4-hydrogen-high',
  model_carbon_med: 'gemini-4-carbon-medium',
  model_carbon_high: 'gemini-4-carbon-high',
  model_argon_med: 'gemini-4-argon-medium',
  model_argon_high: 'gemini-4-argon-high',
  model_flash: 'gemini-3-flash',
  model_claude_low: 'claude-opus-5-5-low',
  model_claude_med: 'claude-opus-5-5-medium',
  model_claude_high: 'claude-opus-5-5-high',
  model_gpt_oss: 'gpt-oss-120b',
  'flash-n': 'gemini-3.8-flash',
  'gemini 3.8 flash': 'gemini-3.8-flash',
  'gemini 4 argon': 'gemini-4-argon',
  'gemini 4 neon': 'gemini-4-neon',
  'gemini 4 hydrogen': 'gemini-4-hydrogen',
  'gemini 4 carbon': 'gemini-4-carbon',
  'gemini 3.1 pro': 'gemini-3.1-pro-preview',
  'gemini 3.5 flash-lite': 'gemini-3.5-flash-lite',
  'gemini 2.5 pro': 'gemini-2.5-pro',
}));

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const GOOGLE_VENDOR_RE = /^(?:product:google:|gemini|google|gemma|imagen|veo)\b|\b(?:gemini-4-)?(?:neon|hydrogen|argon|carbon)\b|^sir_flash/;
const ANTHROPIC_VENDOR_RE = /^(?:product:anthropic:|claude|anthropic|opus|sonnet|haiku)\b/;
const OPENAI_VENDOR_RE = /^(?:product:openai:|gpt|openai|o1|o3|o4|chatgpt|codex)\b/;
const GEMINI_FAMILY_RE = /\bgemini\b|\b(?:neon|hydrogen|argon|carbon)\b|^sir_flash/;
const WIN_5H_RE = /^(?:5h|5_hour|5hours|5 hours)$|\b5\s*h(?:our)?s?\b/;
const WIN_WEEKLY_RE = /^(?:weekly|week|7d|168h)$|\bweek(?:ly)?\b|\b7\s*d(?:ay)?s?\b/;
const WIN_DAILY_RE = /^(?:daily|day|24h|1d)$|\bdaily\b|\b24\s*h(?:our)?s?\b|\b1\s*d(?:ay)?\b/;

function formatLocalDateKey(input) {
  let d;
  if (input instanceof Date) {
    d = input;
  } else if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    d = new Date(input);
  } else if (typeof input === 'string') {
    const s = input.trim();
    if (!s) return null;
    const m = DATE_ONLY_RE.exec(s);
    if (m) {
      const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
      d = new Date(y, mo - 1, day);
      return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day ? s : null;
    }
    d = new Date(s);
  } else {
    return null;
  }
  if (!Number.isFinite(d.getTime())) return null;
  const y = d.getFullYear(), mo = d.getMonth() + 1, day = d.getDate();
  const ys = y >= 0 && y < 1000 ? String(y).padStart(4, '0') : String(y);
  return `${ys}-${mo < 10 ? '0' : ''}${mo}-${day < 10 ? '0' : ''}${day}`;
}

function normalizeModelId(raw) {
  if (typeof raw !== 'string') return '';
  let id = raw.trim().toLowerCase();
  if (!id) return '';
  if (id.startsWith('models/')) id = id.slice(7);
  return MODEL_ALIASES[id] || id;
}

function detectModelVendor(modelId) {
  const id = normalizeModelId(modelId);
  if (!id) return 'other';
  if (GOOGLE_VENDOR_RE.test(id)) return 'google';
  if (ANTHROPIC_VENDOR_RE.test(id)) return 'anthropic';
  if (OPENAI_VENDOR_RE.test(id)) return 'openai';
  return 'other';
}

function groupModelProduct(modelId) {
  const id = normalizeModelId(modelId);
  if (!id) return 'Other';
  const vendor = detectModelVendor(id);
  if (vendor === 'anthropic') return 'Claude';
  if (vendor === 'openai') return 'GPT';
  if (GEMINI_FAMILY_RE.test(id)) return id.includes('flash') ? 'Gemini Flash' : 'Gemini Pro';
  return 'Other';
}

function nonNegFinite(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function computeCacheMetrics(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const inputTokens = nonNegFinite(src.inputTokens ?? src.input_tokens);
  const outputTokens = nonNegFinite(src.outputTokens ?? src.output_tokens);
  const cacheReadTokens = nonNegFinite(src.cacheReadTokens ?? src.cache_read_tokens ?? src.cacheReadInputTokens);
  const cacheCreationTokens = nonNegFinite(src.cacheCreationTokens ?? src.cache_creation_tokens ?? src.cacheCreationInputTokens);
  const promptTokens = inputTokens + cacheReadTokens;
  const totalTokens = inputTokens + outputTokens + cacheReadTokens;
  const ratio = promptTokens > 0 ? cacheReadTokens / promptTokens : 0;
  const cacheHitRate = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, promptTokens, totalTokens, cacheHitRate };
}

function isValidSpeedSample(sample) {
  if (!sample || typeof sample !== 'object') return false;
  const tokens = Number(sample.tokens ?? sample.outputTokens);
  const durationSec = Number(sample.durationSec);
  if (!Number.isFinite(tokens) || tokens <= 0) return false;
  if (!Number.isFinite(durationSec) || durationSec <= 0.05 || durationSec >= 600) return false;
  const tps = tokens / durationSec;
  return Number.isFinite(tps) && tps > 0 && tps <= 5000;
}

function medianSorted(sorted) {
  const len = sorted.length;
  if (len === 0) return 0;
  const mid = len >> 1;
  return (len & 1) === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [];
  for (let i = 0; i < values.length; i++) {
    if (typeof values[i] === 'number' && Number.isFinite(values[i])) sorted.push(values[i]);
  }
  if (sorted.length === 0) return 0;
  sorted.sort((a, b) => a - b);
  return medianSorted(sorted);
}

function summarizeSpeedByModel(samples, maxPerModel = 64) {
  const out = {};
  if (!Array.isArray(samples) || samples.length === 0) return out;
  const cap = Number.isInteger(maxPerModel) && maxPerModel > 0 ? maxPerModel : 64;
  const grouped = new Map();
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!isValidSpeedSample(s)) continue;
    const model = normalizeModelId(s.model ?? s.modelId);
    if (!model) continue;
    const tps = Number(s.tokens ?? s.outputTokens) / Number(s.durationSec);
    let list = grouped.get(model);
    if (!list) { list = []; grouped.set(model, list); }
    list.push(tps);
  }
  for (const [model, rawList] of grouped.entries()) {
    const win = rawList.length > cap ? rawList.slice(-cap) : rawList.slice();
    let sum = 0;
    for (let i = 0; i < win.length; i++) sum += win[i];
    win.sort((a, b) => a - b);
    const count = win.length;
    const p90Idx = Math.min(count - 1, Math.max(0, Math.ceil(0.9 * count) - 1));
    out[model] = { count, medianTps: medianSorted(win), p90Tps: win[p90Idx], avgTps: sum / count };
  }
  return out;
}

function matchWindowText(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (WIN_5H_RE.test(s)) return '5h';
  if (WIN_WEEKLY_RE.test(s)) return 'weekly';
  if (WIN_DAILY_RE.test(s)) return 'daily';
  return null;
}

function classifyBucketWindowKind(bucket) {
  if (!bucket || typeof bucket !== 'object') return 'other';
  const fromText = matchWindowText(bucket.windowKind) || matchWindowText(bucket.window) || matchWindowText(bucket.displayName);
  if (fromText) return fromText;
  const hours = Number(bucket.durationHours);
  if (Number.isFinite(hours) && hours > 0) {
    if (hours >= 120) return 'weekly';
    if (hours >= 18 && hours <= 36) return 'daily';
    if (hours >= 3 && hours <= 8) return '5h';
  }
  if (bucket.resetTime != null && bucket.resetTime !== '') {
    const resetMs = typeof bucket.resetTime === 'number' ? bucket.resetTime : Date.parse(String(bucket.resetTime));
    const nowMs = Number.isFinite(Number(bucket.nowMs)) ? Number(bucket.nowMs) : Date.now();
    if (Number.isFinite(resetMs)) {
      const deltaHours = (resetMs - nowMs) / 3600000;
      if (deltaHours > 36) return 'weekly';
      if (deltaHours > 6) return 'daily';
      if (deltaHours > 0) return '5h';
    }
  }
  return 'other';
}

function pickPrimaryCycleBucket(group) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const valid = [];
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    if (!b || typeof b !== 'object' || b.disabled) continue;
    const f = b.remainingFraction;
    if (typeof f === 'number' && Number.isFinite(f) && f >= 0 && f <= 1) {
      valid.push({ bucket: b, kind: classifyBucketWindowKind(b) });
    }
  }
  if (valid.length === 0) return null;
  return (
    valid.find((x) => x.kind === 'weekly') ||
    valid.find((x) => x.kind === 'daily') ||
    valid.find((x) => x.kind !== '5h') ||
    valid[0]
  ).bucket;
}

function formatScaled(abs, divisor, suffix) {
  const s = (abs / divisor).toFixed(1);
  return `${s.endsWith('.0') ? s.slice(0, -2) : s}${suffix}`;
}

function formatTokensK(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || Math.abs(num) < 0.5) return '0';
  const sign = num < 0 ? '-' : '';
  const abs = Math.abs(num);
  if (abs >= 999_950_000_000) return `${sign}${formatScaled(abs, 1e12, 'T')}`;
  if (abs >= 999_950_000) return `${sign}${formatScaled(abs, 1e9, 'B')}`;
  if (abs >= 999_950) return `${sign}${formatScaled(abs, 1e6, 'M')}`;
  if (abs >= 999.5) return `${sign}${formatScaled(abs, 1e3, 'K')}`;
  return `${sign}${Math.round(abs)}`;
}

module.exports = {
  formatLocalDateKey,
  normalizeModelId,
  detectModelVendor,
  groupModelProduct,
  computeCacheMetrics,
  isValidSpeedSample,
  computeMedian,
  summarizeSpeedByModel,
  classifyBucketWindowKind,
  pickPrimaryCycleBucket,
  formatTokensK,
};
