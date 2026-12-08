#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const { IncrementalCollector } = require('../src/core/collector');
const { reconcileAccountQuotaCycles } = require('../src/core/quota-cycle');
const { atomicWriteJsonSync } = require('../src/core/storage');

const REPO_ROOT = path.resolve(__dirname, '..');
const OLD_BASELINE_PATH = path.join(REPO_ROOT, 'benchmarks', 'baselines', 'old_baseline.json');
const DEFAULT_OUT_PATH = path.join(REPO_ROOT, 'benchmarks', 'baselines', 'cross_os_core.json');
const LEGACY_COLLECTOR_PATH = path.join(REPO_ROOT, 'payload', 'dist', 'meter-collector.js');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function rssMB() {
  return round2(process.memoryUsage().rss / (1024 * 1024));
}

function parseCliArgs(argv) {
  const opts = { skipReal: false, outPath: DEFAULT_OUT_PATH, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-real') opts.skipReal = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--out' && argv[i + 1]) opts.outPath = path.resolve(argv[++i]);
    else if (arg.startsWith('--out=')) opts.outPath = path.resolve(arg.slice(6));
  }
  return opts;
}

function countLines(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  if (!text) return 0;
  return text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
}

function measureCurrentProductionLoc() {
  const coreDir = path.join(REPO_ROOT, 'src', 'core');
  const coreFiles = fs.readdirSync(coreDir).filter((f) => f.endsWith('.js')).sort();
  const files = {};
  let coreLines = 0;
  for (const name of coreFiles) {
    const rel = path.join('src', 'core', name);
    const lines = countLines(path.join(REPO_ROOT, rel));
    files[rel] = lines;
    coreLines += lines;
  }
  const cliRel = path.join('bin', 'hakimi-meter.js');
  const cliLines = countLines(path.join(REPO_ROOT, cliRel));
  files[cliRel] = cliLines;
  return {
    fileCount: Object.keys(files).length,
    coreLines,
    cliLines,
    productionTotalLines: coreLines + cliLines,
    files,
  };
}

function generateSyntheticDataset(rootDir, { transcriptCount = 200, stepsPerTranscript = 50 } = {}) {
  const rng = mulberry32(0x4b1d2026);
  const models = ['gemini-4-neon-xhigh', 'gemini-4-hydrogen-high', 'claude-opus-4-6', 'gemini-3-flash'];
  const baseMs = Date.parse('2026-11-15T08:00:00.000Z');
  const thinkingPad = 'reasoning-trace-token-segment-0123456789-'.repeat(27);
  const paths = [];
  let totalBytes = 0;
  let totalSteps = 0;

  for (let i = 0; i < transcriptCount; i++) {
    const isCli = i % 2 === 0;
    const rel = isCli
      ? path.join('antigravity-cli', 'brain', `bench-conv-${i}`, '.system_generated', 'logs', 'transcript.jsonl')
      : path.join('antigravity', 'brain', `bench-conv-${i}`, 'transcript.jsonl');
    const filePath = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    const lines = new Array(stepsPerTranscript);
    for (let s = 1; s <= stepsPerTranscript; s++) {
      const ts = new Date(baseMs + ((i * 7 + s) % 24) * 86400000 + s * 15000).toISOString();
      const model = models[(i + s) % models.length];
      const inp = 500 + Math.floor(rng() * 4500);
      const outp = 100 + Math.floor(rng() * 1500);
      const cap = Math.floor(rng() * 60000);
      lines[s - 1] = JSON.stringify({
        created_at: ts,
        model,
        input_tokens: inp,
        output_tokens: outp,
        cache_read_tokens: cap,
        step_index: s,
        thinking: thinkingPad,
      });
      totalSteps++;
    }
    const content = `${lines.join('\n')}\n`;
    fs.writeFileSync(filePath, content, 'utf8');
    totalBytes += Buffer.byteLength(content, 'utf8');
    paths.push(filePath);
  }

  return { transcriptCount, totalSteps, totalBytes, totalMB: round2(totalBytes / (1024 * 1024)), paths };
}

function benchmarkQuotaCycle500() {
  const store = { version: '1.0.0', updatedAt: '', accounts: {} };
  const baseNow = Date.parse('2026-12-01T00:00:00.000Z');
  const resetIso = new Date(baseNow + 7 * 86400000).toISOString();
  const t0 = performance.now();

  for (let i = 0; i < 500; i++) {
    const frac = Math.max(0.05, Number((1 - (i % 100) * 0.009).toFixed(4)));
    reconcileAccountQuotaCycles(
      store,
      'bench@example.com',
      [{
        groupKey: 'claude-weekly',
        displayName: 'Claude Weekly',
        buckets: [{ windowKind: 'weekly', remainingFraction: frac, resetTime: resetIso }],
      }],
      {
        nowMs: baseNow + i * 60000,
        localWeightedByGroup: { 'claude-weekly': (i % 100) * 12000 },
      },
    );
  }

  return round2(performance.now() - t0);
}

function runIsolatedCollectorChild(geminiDir, stateDir) {
  const script = `
    const { performance } = require('node:perf_hooks');
    const { IncrementalCollector } = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'core', 'collector.js'))});
    const geminiDir = process.argv[1];
    const stateDir = process.argv[2];
    const toMB = () => process.memoryUsage().rss / (1024 * 1024);
    let peakRss = toMB();

    const tCold0 = performance.now();
    const c1 = new IncrementalCollector({ geminiDir, stateDir, persistIndex: true });
    const sCold = c1.scan();
    const coldMs = performance.now() - tCold0;
    peakRss = Math.max(peakRss, toMB());

    const tWarm0 = performance.now();
    const sWarm = c1.scan();
    const warmMs = performance.now() - tWarm0;
    peakRss = Math.max(peakRss, toMB());

    const tReload0 = performance.now();
    const c2 = new IncrementalCollector({ geminiDir, stateDir, persistIndex: true });
    const sReload = c2.scan();
    const reloadMs = performance.now() - tReload0;
    peakRss = Math.max(peakRss, toMB());

    process.stdout.write(JSON.stringify({
      coldMs: Number(coldMs.toFixed(2)),
      warmMs: Number(warmMs.toFixed(2)),
      reloadMs: Number(reloadMs.toFixed(2)),
      peakRssMB: Number(peakRss.toFixed(2)),
      loadedFromDisk: c2.loadedFromDisk,
      coldMode: sCold.scanMode,
      warmMode: sWarm.scanMode,
      reloadMode: sReload.scanMode,
      summary: {
        grandTotalTokens: sCold.summary.grandTotalTokens,
        totalInputTokens: sCold.summary.totalInputTokens,
        totalOutputTokens: sCold.summary.totalOutputTokens,
        totalCacheTokens: sCold.summary.totalCacheTokens,
        totalSteps: sCold.summary.totalSteps,
        totalConversations: sCold.summary.totalConversations,
        firstUseDate: sCold.summary.firstUseDate,
        activeDaysCount: sCold.summary.activeDaysCount,
      },
    }));
  `;
  const coldRaw = execFileSync(process.execPath, ['-e', script, geminiDir, stateDir], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const coldParsed = JSON.parse(coldRaw);
  const steadyScript = `
    const { performance } = require('node:perf_hooks');
    const { IncrementalCollector } = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'core', 'collector.js'))});
    const geminiDir = process.argv[1];
    const stateDir = process.argv[2];
    const toMB = () => process.memoryUsage().rss / (1024 * 1024);
    const tReload0 = performance.now();
    const c2 = new IncrementalCollector({ geminiDir, stateDir, persistIndex: true });
    c2.scan();
    const reloadMs = performance.now() - tReload0;
    const tWarm0 = performance.now();
    c2.scan();
    const warmMs = performance.now() - tWarm0;
    process.stdout.write(JSON.stringify({
      reloadMs: Number(reloadMs.toFixed(2)),
      warmMs: Number(warmMs.toFixed(2)),
      steadyRssMB: Number(toMB().toFixed(2)),
      loadedFromDisk: c2.loadedFromDisk,
    }));
  `;
  const steadyRaw = execFileSync(process.execPath, ['-e', steadyScript, geminiDir, stateDir], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const steadyParsed = JSON.parse(steadyRaw);
  return {
    ...coldParsed,
    reloadMs: steadyParsed.reloadMs,
    warmMs: steadyParsed.warmMs,
    steadyRssMB: steadyParsed.steadyRssMB,
    loadedFromDisk: steadyParsed.loadedFromDisk,
  };
}

function runLegacyCollectorChild(geminiDir) {
  if (!fs.existsSync(LEGACY_COLLECTOR_PATH)) {
    return { skipped: true, reason: 'payload/dist/meter-collector.js not present on disk' };
  }
  const script = `
    const path = require('node:path');
    const { performance } = require('node:perf_hooks');
    const legacy = require(${JSON.stringify(LEGACY_COLLECTOR_PATH)});
    const geminiDir = process.argv[1];
    const agDir = path.join(geminiDir, 'antigravity');
    const agCliDir = path.join(geminiDir, 'antigravity-cli');
    const toMB = () => process.memoryUsage().rss / (1024 * 1024);

    (async () => {
      let peakRss = toMB();
      const tCold0 = performance.now();
      const sCold = await legacy.collectTokenHistoryAsync({ agDir, agCliDir, force: true, userStatus: null });
      const coldMs = performance.now() - tCold0;
      peakRss = Math.max(peakRss, toMB());

      const tRep0 = performance.now();
      await legacy.collectTokenHistoryAsync({ agDir, agCliDir, force: true, userStatus: null });
      const repeatMs = performance.now() - tRep0;
      peakRss = Math.max(peakRss, toMB());

      process.stdout.write(JSON.stringify({
        skipped: false,
        oldColdScanMs: Number(coldMs.toFixed(2)),
        oldRepeatForceMs: Number(repeatMs.toFixed(2)),
        oldPeakRssMB: Number(peakRss.toFixed(2)),
        grandTotalTokens: sCold?.summary?.grandTotalTokens ?? sCold?.grandTotalTokens ?? null,
      }));
    })().catch((err) => {
      process.stderr.write(String(err && err.stack || err));
      process.exit(1);
    });
  `;
  const raw = execFileSync(process.execPath, ['-e', script, geminiDir], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

function runSyntheticBenchmark() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bench-synth-'));
  try {
    const geminiDir = path.join(tmpRoot, 'gemini');
    const stateDir = path.join(tmpRoot, 'state');
    const dataset = generateSyntheticDataset(geminiDir, { transcriptCount: 200, stepsPerTranscript: 50 });

    const newRun = runIsolatedCollectorChild(geminiDir, stateDir);

    // Measure incremental +10 appended lines across 5 transcripts in-process using persisted index.
    const incCollector = new IncrementalCollector({ geminiDir, stateDir, persistIndex: true });
    const appendTs = '2026-12-08T15:00:00.000Z';
    for (let i = 0; i < 5; i++) {
      const target = dataset.paths[i];
      const extraLines = [51, 52].map((step) => JSON.stringify({
        created_at: appendTs,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1200,
        output_tokens: 350,
        cache_read_tokens: 8000,
        step_index: step,
        thinking: 'incremental-append-payload-'.repeat(20),
      })).join('\n');
      fs.appendFileSync(target, `${extraLines}\n`, 'utf8');
    }
    const tAppend0 = performance.now();
    const appendSnap = incCollector.scan();
    const newWarmAppend10Ms = round2(performance.now() - tAppend0);

    const quotaCycle500ReconcileMs = benchmarkQuotaCycle500();
    const oldLive = runLegacyCollectorChild(geminiDir);

    const speedup = !oldLive.skipped && newRun.coldMs > 0
      ? {
          coldSpeedupRatio: round2(oldLive.oldColdScanMs / newRun.coldMs),
          warmNoChangeSpeedupRatio: newRun.warmMs > 0 ? round2(oldLive.oldRepeatForceMs / newRun.warmMs) : null,
          rssReductionRatio: newRun.peakRssMB > 0 ? round2(oldLive.oldPeakRssMB / newRun.peakRssMB) : null,
        }
      : null;

    return {
      dataset: {
        transcriptsCount: dataset.transcriptCount,
        totalSteps: dataset.totalSteps,
        totalBytes: dataset.totalBytes,
        totalMB: dataset.totalMB,
      },
      new: {
        coldScanMs: newRun.coldMs,
        warmNoChangeMs: newRun.warmMs,
        warmAppend10Ms: newWarmAppend10Ms,
        warmAppendTailedFiles: appendSnap.stats.tailedCount,
        restartLoadMs: newRun.reloadMs,
        peakRssMB: Math.max(newRun.peakRssMB, rssMB()),
        isolatedPeakRssMB: newRun.peakRssMB,
        quotaCycle500ReconcileMs,
        grandTotalTokens: newRun.summary.grandTotalTokens,
      },
      oldLive,
      speedup,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runRealGeminiBenchmark(oldBaseline, skipReal) {
  if (skipReal) {
    return { skipped: true, reason: '--skip-real flag provided' };
  }
  const realGeminiDir = path.join(os.homedir(), '.gemini');
  const cliBrainDir = path.join(realGeminiDir, 'antigravity-cli', 'brain');
  if (!fs.existsSync(cliBrainDir)) {
    return { skipped: true, reason: `${cliBrainDir} not found` };
  }

  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bench-real-'));
  try {
    const res = runIsolatedCollectorChild(realGeminiDir, tmpStateDir);
    const oldReal = oldBaseline?.realGeminiDataset || null;
    const ratios = oldReal
      ? {
          coldSpeedupRatio: res.coldMs > 0 ? round2(oldReal.oldCollectColdMs / res.coldMs) : null,
          warmSpeedupRatio: res.warmMs > 0 ? round2(oldReal.oldCollectRepeatForceMs / res.warmMs) : null,
          restartSpeedupRatio: res.reloadMs > 0 ? round2(oldReal.oldCollectColdMs / res.reloadMs) : null,
          rssReductionRatio: res.peakRssMB > 0 ? round2(oldReal.oldPeakRssMB / res.peakRssMB) : null,
          steadyRssReductionRatio: res.steadyRssMB > 0 ? round2(oldReal.oldPeakRssMB / res.steadyRssMB) : null,
        }
      : null;

    return {
      skipped: false,
      newColdFirstScanMs: res.coldMs,
      newWarmRefreshMs: res.warmMs,
      newRestartLoadMs: res.reloadMs,
      newPeakRssMB: res.peakRssMB,
      newSteadyRssMB: res.steadyRssMB,
      loadedFromDisk: res.loadedFromDisk,
      summary: res.summary,
      vsOldBaseline: ratios,
    };
  } finally {
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
}

function pad(str, width, alignRight = false) {
  const s = String(str);
  if (s.length >= width) return s;
  return alignRight ? ' '.repeat(width - s.length) + s : s + ' '.repeat(width - s.length);
}

function printSummaryTable(report) {
  const lines = [];
  lines.push('');
  lines.push('Hakimi Meter Benchmark Summary (old vs new)');
  const header = `${pad('Metric', 34)} | ${pad('Old', 14, true)} | ${pad('New', 14, true)} | ${pad('Ratio / Delta', 14, true)}`;
  lines.push('='.repeat(header.length));
  lines.push(header);
  lines.push('-'.repeat(header.length));

  const loc = report.loc;
  const fmtPct = (v) => (v == null ? 'n/a' : `${v >= 0 ? '-' : '+'}${Math.abs(v)}%`);
  lines.push(`${pad('Production LOC (core + CLI)', 34)} | ${pad(loc.oldCorePlusRendererLines ?? 'n/a', 14, true)} | ${pad(loc.newProductionTotalLines, 14, true)} | ${pad(fmtPct(loc.reductionVsCorePlusRendererPct), 14, true)}`);
  lines.push(`${pad('Repo Total LOC vs New Prod', 34)} | ${pad(loc.oldRepoTotalLines ?? 'n/a', 14, true)} | ${pad(loc.newProductionTotalLines, 14, true)} | ${pad(fmtPct(loc.reductionVsRepoTotalPct), 14, true)}`);

  const syn = report.synthetic;
  const oldCold = syn.oldLive.skipped ? 'n/a (pruned)' : `${syn.oldLive.oldColdScanMs} ms`;
  const oldRep = syn.oldLive.skipped ? 'n/a (pruned)' : `${syn.oldLive.oldRepeatForceMs} ms`;
  const oldRss = syn.oldLive.skipped ? 'n/a (pruned)' : `${syn.oldLive.oldPeakRssMB} MB`;
  const synColdRatio = syn.speedup ? `${syn.speedup.coldSpeedupRatio}x` : 'n/a';
  const synWarmRatio = syn.speedup?.warmNoChangeSpeedupRatio ? `${syn.speedup.warmNoChangeSpeedupRatio}x` : 'n/a';
  const synRssRatio = syn.speedup?.rssReductionRatio ? `${syn.speedup.rssReductionRatio}x` : 'n/a';

  lines.push(`${pad(`Synth Cold (${syn.dataset.totalMB} MB, 10k steps)`, 34)} | ${pad(oldCold, 14, true)} | ${pad(`${syn.new.coldScanMs} ms`, 14, true)} | ${pad(synColdRatio, 14, true)}`);
  lines.push(`${pad('Synth Warm (0 changes)', 34)} | ${pad(oldRep, 14, true)} | ${pad(`${syn.new.warmNoChangeMs} ms`, 14, true)} | ${pad(synWarmRatio, 14, true)}`);
  lines.push(`${pad('Synth Warm (+10 appended lines)', 34)} | ${pad(oldRep, 14, true)} | ${pad(`${syn.new.warmAppend10Ms} ms`, 14, true)} | ${pad('incremental', 14, true)}`);
  lines.push(`${pad('Synth Restart Index Reload', 34)} | ${pad(oldRep, 14, true)} | ${pad(`${syn.new.restartLoadMs} ms`, 14, true)} | ${pad('cached', 14, true)}`);
  lines.push(`${pad('Synth Peak RSS (isolated)', 34)} | ${pad(oldRss, 14, true)} | ${pad(`${syn.new.isolatedPeakRssMB} MB`, 14, true)} | ${pad(synRssRatio, 14, true)}`);
  const oldQ = report.oldBaseline?.realGeminiDataset?.oldQuotaCycle500ReconcileMs;
  lines.push(`${pad('Quota-Cycle 500x Reconcile', 34)} | ${pad(oldQ != null ? `${oldQ} ms` : 'n/a', 14, true)} | ${pad(`${syn.new.quotaCycle500ReconcileMs} ms`, 14, true)} | ${pad(oldQ && syn.new.quotaCycle500ReconcileMs > 0 ? `${round2(oldQ / syn.new.quotaCycle500ReconcileMs)}x` : 'n/a', 14, true)}`);

  const real = report.realGemini;
  if (!real.skipped) {
    const oldR = report.oldBaseline?.realGeminiDataset || null;
    const vs = real.vsOldBaseline || null;
    const mbLabel = oldR?.totalTranscriptMB != null ? `${oldR.totalTranscriptMB} MiB` : `${real.transcriptsCount || '?'} files`;
    lines.push('-'.repeat(header.length));
    lines.push(`${pad(`Real Cold (${mbLabel})`, 34)} | ${pad(oldR ? `${oldR.oldCollectColdMs} ms` : 'n/a', 14, true)} | ${pad(`${real.newColdFirstScanMs} ms`, 14, true)} | ${pad(vs ? `${vs.coldSpeedupRatio}x` : 'n/a', 14, true)}`);
    lines.push(`${pad('Real Warm Refresh (0 changes)', 34)} | ${pad(oldR ? `${oldR.oldCollectRepeatForceMs} ms` : 'n/a', 14, true)} | ${pad(`${real.newWarmRefreshMs} ms`, 14, true)} | ${pad(vs ? `${vs.warmSpeedupRatio}x` : 'n/a', 14, true)}`);
    lines.push(`${pad('Real Restart Index Reload', 34)} | ${pad(oldR ? `${oldR.oldCollectColdMs} ms` : 'n/a', 14, true)} | ${pad(`${real.newRestartLoadMs} ms`, 14, true)} | ${pad(vs ? `${vs.restartSpeedupRatio}x` : 'n/a', 14, true)}`);
    lines.push(`${pad('Real Peak RSS (cold isolated)', 34)} | ${pad(oldR ? `${oldR.oldPeakRssMB} MB` : 'n/a', 14, true)} | ${pad(`${real.newPeakRssMB} MB`, 14, true)} | ${pad(vs ? `${vs.rssReductionRatio}x` : 'n/a', 14, true)}`);
    lines.push(`${pad('Real Steady RSS (daemon reload)', 34)} | ${pad(oldR ? `${oldR.oldPeakRssMB} MB` : 'n/a', 14, true)} | ${pad(`${real.newSteadyRssMB} MB`, 14, true)} | ${pad(vs?.steadyRssReductionRatio ? `${vs.steadyRssReductionRatio}x` : 'n/a', 14, true)}`);
  } else {
    const skipLabel = real.reason === '--skip-real flag provided' ? '--skip-real' : 'no ~/.gemini';
    lines.push(`${pad('Real ~/.gemini Benchmark', 34)} | ${pad('baseline', 14, true)} | ${pad('skipped', 14, true)} | ${pad(skipLabel, 14, true)}`);
  }
  lines.push('='.repeat(header.length));
  lines.push(`Report written: ${report.outputPath}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node benchmarks/run_bench.js [--skip-real] [--out <path>]\n');
    return;
  }

  const oldBaseline = fs.existsSync(OLD_BASELINE_PATH)
    ? JSON.parse(fs.readFileSync(OLD_BASELINE_PATH, 'utf8'))
    : null;

  const prodLoc = measureCurrentProductionLoc();
  const oldRepoLines = oldBaseline?.loc?.repoTotalLines ?? null;
  const oldCorePlusRenderer = oldBaseline?.loc?.corePlusRendererLines ?? null;
  const oldCoreLines = oldBaseline?.loc?.coreMeterLines ?? null;

  const loc = {
    newFileCount: prodLoc.fileCount,
    newCoreLines: prodLoc.coreLines,
    newCliLines: prodLoc.cliLines,
    newProductionTotalLines: prodLoc.productionTotalLines,
    files: prodLoc.files,
    oldRepoTotalLines: oldRepoLines,
    oldCorePlusRendererLines: oldCorePlusRenderer,
    oldCoreMeterLines: oldCoreLines,
    reductionVsRepoTotalPct: oldRepoLines ? round2((1 - prodLoc.productionTotalLines / oldRepoLines) * 100) : null,
    reductionVsCorePlusRendererPct: oldCorePlusRenderer ? round2((1 - prodLoc.productionTotalLines / oldCorePlusRenderer) * 100) : null,
    reductionVsCoreMeterPct: oldCoreLines ? round2((1 - prodLoc.productionTotalLines / oldCoreLines) * 100) : null,
  };

  const synthetic = runSyntheticBenchmark();
  const realGemini = runRealGeminiBenchmark(oldBaseline, opts.skipReal);

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    outputPath: (path.relative(REPO_ROOT, opts.outPath) || path.basename(opts.outPath)).replace(/\\/g, '/'),
    oldBaseline,
    loc,
    synthetic,
    realGemini,
  };

  atomicWriteJsonSync(opts.outPath, report, { pretty: true, backup: false });
  printSummaryTable(report);
}

main();
