#!/usr/bin/env node
'use strict';

const { resolveDataDirs } = require('../src/core/storage');
const { formatTokensK } = require('../src/core/primitives');
const { IncrementalCollector, collectSnapshot } = require('../src/core/collector');
const { loadQuotaCycleStore, buildQuotaCycleSummary } = require('../src/core/quota-cycle');
const { createMeterServer } = require('../src/core/server');

const RAMP = ' .:-=+*#%@';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const VALUE_FLAGS = new Set(['state-dir', 'gemini-dir', 'weeks', 'account', 'host', 'port', 'interval']);
const BOOL_FLAGS = new Set(['json', 'full', 'help', 'version']);
const PKG_VERSION = (() => { try { return require('../package.json').version || '1.0.0'; } catch (_err) { return '1.0.0'; } })();
const USAGE = [
  `hakimi-meter v${PKG_VERSION}`,
  'Usage: hakimi-meter <command> [options]',
  '  status  [--json] [--full] [--state-dir DIR] [--gemini-dir DIR]',
  '  heatmap [--weeks 12] [--json] [--state-dir DIR] [--gemini-dir DIR]',
  '  quota   [--account EMAIL] [--json] [--state-dir DIR]',
  '  serve   [--host 127.0.0.1] [--port 18797] [--interval 15] [--state-dir DIR] [--gemini-dir DIR]',
  '  -h, --help | -v, --version',
].join('\n');

const badArgs = (msg) => Object.assign(new Error(msg), { exitCode: 2 });

function parseArgs(argv) {
  const flags = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') { flags.help = true; continue; }
    if (arg === '-v') { flags.version = true; continue; }
    if (!arg.startsWith('--')) { pos.push(arg); continue; }
    const eq = arg.indexOf('='), key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOL_FLAGS.has(key)) {
      if (eq !== -1) throw badArgs(`Flag --${key} does not accept a value`);
      flags[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      const val = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (val === undefined || val.trim() === '' || (eq === -1 && val.startsWith('--'))) throw badArgs(`Missing value for --${key}`);
      flags[key] = val;
    } else throw badArgs(`Unknown flag: --${key}`);
  }
  if (pos.length > 1) throw badArgs(`Unexpected argument: ${pos[1]}`);
  return { command: pos[0] || '', flags };
}

function parseNum(raw, name, { min, max, integer = false }) {
  const str = typeof raw === 'string' ? raw.trim() : raw;
  const n = str === '' || str === null || str === undefined ? Number.NaN : Number(str);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) {
    throw badArgs(`Invalid --${name}: expected ${integer ? 'integer' : 'number'} in [${min}, ${max}]`);
  }
  return n;
}

function formatStatus(snap) {
  const s = snap.summary || snap;
  const hit = s.cacheHitRatePct ?? (s.totalInputTokens + s.totalCacheTokens > 0 ? (s.totalCacheTokens / (s.totalInputTokens + s.totalCacheTokens)) * 100 : null);
  const lines = [
    `Hakimi Meter v${PKG_VERSION}  [scan: ${snap.scanMs != null ? `${Number(snap.scanMs).toFixed(1)} ms` : '--'} | ${snap.scanMode || 'incremental'}]`,
    `  Grand Total : ${formatTokensK(s.grandTotalTokens)}  (In ${formatTokensK(s.totalInputTokens)} | Out ${formatTokensK(s.totalOutputTokens)} | Cache ${formatTokensK(s.totalCacheTokens)})`,
    `  Today/Month : ${formatTokensK(s.todayTokens)} / ${formatTokensK(s.monthTokens)}  | Cache Hit: ${hit != null ? `${Number(hit).toFixed(1)}%` : '--'}`,
    `  Activity    : ${s.activeDaysCount ?? 0} active days | ${s.totalSteps ?? 0} steps | ${s.totalConversations ?? 0} conversations (CLI ${s.cliConversations ?? '--'} / Desktop ${s.desktopConversations ?? '--'})`,
  ];
  const rawModels = snap.byModel && typeof snap.byModel === 'object' ? snap.byModel : {};
  const models = (Array.isArray(rawModels)
    ? rawModels.filter((m) => m && typeof m === 'object')
    : Object.entries(rawModels).filter(([, v]) => v && typeof v === 'object').map(([k, v]) => Object.assign({ model: k }, v)))
    .sort((a, b) => Number(b.total ?? b.totalTokens ?? 0) - Number(a.total ?? a.totalTokens ?? 0))
    .slice(0, 5);
  if (models.length) {
    lines.push('  Top Models  :');
    for (const m of models) {
      const tot = Number(m.total ?? m.totalTokens ?? 0);
      lines.push(`    - ${String(m.product || m.model || m.modelId || 'unknown').padEnd(26)} ${String(m.vendor || '--').padEnd(10)} ${formatTokensK(tot).padStart(8)}  (${m.steps ?? m.calls ?? 0} steps)`);
    }
  }
  return lines.join('\n');
}

function formatHeatmap(cells, weeks) {
  const maxTok = cells.reduce((m, c) => Math.max(m, c.tokens), 0);
  const totalTok = cells.reduce((sum, c) => sum + c.tokens, 0);
  const parseDow = (date, fb) => {
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00`) : null;
    return dt && !Number.isNaN(dt.getTime()) ? dt.getDay() : fb;
  };
  const startDow = cells.length ? parseDow(cells[0].date, 0) : 0;
  const cols = cells.length ? Math.floor((cells.length - 1 + startDow) / 7) + 1 : 1;
  const grid = Array.from({ length: 7 }, () => Array(cols).fill(' '));
  cells.forEach((c, idx) => {
    const row = parseDow(c.date, (idx + startDow) % 7), col = Math.floor((idx + startDow) / 7);
    const lvl = c.tokens > 0 && maxTok > 0 ? Math.min(RAMP.length - 1, Math.max(1, Math.ceil((Math.sqrt(c.tokens) / Math.sqrt(maxTok)) * (RAMP.length - 1)))) : 0;
    grid[row][col] = RAMP[lvl];
  });
  const span = cells.length ? `${cells[0].date} .. ${cells[cells.length - 1].date}` : 'empty';
  return [
    `Activity Heatmap (last ${weeks}w: ${span} | Total: ${formatTokensK(totalTok)})`,
    ...DAYS.map((day, r) => `${day} |${grid[r].join('')}|`),
    `Scale: [${RAMP}] (0 .. ${formatTokensK(maxTok)} tokens/day)`,
  ].join('\n');
}

function summarizeQuota(store, account) {
  if (account) return buildQuotaCycleSummary(store, account);
  const emails = Object.keys(store?.accounts || {});
  if (emails.length === 0) return buildQuotaCycleSummary(store, undefined);
  if (emails.length === 1) return buildQuotaCycleSummary(store, emails[0]);
  const accounts = emails.map((e) => buildQuotaCycleSummary(store, e));
  return Object.assign({}, accounts[0], { accounts });
}

function formatQuota(summary) {
  const sections = Array.isArray(summary?.accounts) ? summary.accounts : (Array.isArray(summary?.groups) ? [summary] : []);
  const active = sections.filter((s) => Array.isArray(s.groups) && s.groups.length > 0);
  if (!active.length) return 'No quota cycle observations recorded yet.';
  const lines = [];
  for (const sec of active) {
    lines.push(`Account: ${sec.accountEmail || 'default'}`);
    for (const g of sec.groups) {
      const acct = Number(g.accountUsedPct ?? 0).toFixed(1), loc = Number(g.localPct ?? g.observedLocalPct ?? 0).toFixed(1);
      lines.push(`  - ${g.displayName || g.groupKey} [${g.window || 'cycle'}]  acct=${acct}%  local=${loc}%  alert=${g.alertLevel || 'normal'}  weighted=${formatTokensK(g.weightedTokens)}`);
    }
  }
  return lines.join('\n');
}

async function main(argv) {
  const { command, flags } = parseArgs(argv);
  if (flags.version || command === 'version') { process.stdout.write(`${PKG_VERSION}\n`); return 0; }
  if (flags.help || !command || command === 'help') { process.stdout.write(`${USAGE}\n`); return 0; }
  const dirOpts = { stateDir: flags['state-dir'], geminiDir: flags['gemini-dir'] };
  if (command === 'status') {
    let snap;
    if (flags.full) {
      const col = new IncrementalCollector(dirOpts);
      col.files = Object.create(null);
      snap = col.scan();
    } else {
      snap = collectSnapshot(dirOpts);
    }
    process.stdout.write(`${flags.json ? JSON.stringify(snap, null, 2) : formatStatus(snap)}\n`);
    return 0;
  }
  if (command === 'heatmap') {
    const weeks = flags.weeks !== undefined ? parseNum(flags.weeks, 'weeks', { min: 1, max: 52, integer: true }) : 12;
    const snap = collectSnapshot(dirOpts);
    const rawCells = Array.isArray(snap.heatmap52w) ? snap.heatmap52w
      : (Array.isArray(snap.heatmap52w?.cells) ? snap.heatmap52w.cells : (Array.isArray(snap.heatmap52w?.days) ? snap.heatmap52w.days : []));
    const cells = rawCells.slice(-weeks * 7).map((c) => {
      const tok = Number(c?.tokens ?? c?.totalTokens ?? 0);
      return { date: String(c?.date || ''), tokens: Number.isFinite(tok) && tok > 0 ? tok : 0 };
    });
    process.stdout.write(`${flags.json ? JSON.stringify({ weeks, cells }, null, 2) : formatHeatmap(cells, weeks)}\n`);
    return 0;
  }
  if (command === 'quota') {
    const dirs = resolveDataDirs({ stateDir: flags['state-dir'] });
    const summary = summarizeQuota(loadQuotaCycleStore(dirs.stateDir), flags.account);
    process.stdout.write(`${flags.json ? JSON.stringify(summary, null, 2) : formatQuota(summary)}\n`);
    return 0;
  }
  if (command === 'serve') {
    const port = flags.port !== undefined ? parseNum(flags.port, 'port', { min: 0, max: 65535, integer: true }) : 18797;
    const interval = flags.interval !== undefined ? parseNum(flags.interval, 'interval', { min: 0, max: 86400 }) : 15;
    const meter = createMeterServer(Object.assign({ host: flags.host || '127.0.0.1', port, pollIntervalMs: Math.round(interval * 1000) }, dirOpts));
    const info = await meter.start();
    process.stdout.write(`Hakimi Meter listening on ${info.url}\n`);
    let stopping = false;
    const shutdown = () => {
      if (!stopping) {
        stopping = true;
        meter.stop()
          .catch((err) => { process.stderr.write(`${String(err)}\n`); process.exitCode = 1; })
          .finally(() => process.exit(process.exitCode || 0));
      }
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return null;
  }
  throw badArgs(`Unknown command: ${command}`);
}

main(process.argv.slice(2)).then((code) => {
  if (typeof code === 'number') process.exitCode = code;
}).catch((err) => {
  const code = Number.isInteger(err?.exitCode) ? err.exitCode : 1;
  process.stderr.write(`Error: ${err?.message || err}\n${code === 2 ? `\n${USAGE}\n` : ''}`);
  process.exitCode = code;
});
