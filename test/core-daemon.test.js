'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { resolveDataDirs } = require('../src/core/storage');
const { IncrementalCollector } = require('../src/core/collector');
const { createMeterServer } = require('../src/core/server');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_BIN = path.join(REPO_ROOT, 'bin', 'hakimi-meter.js');
const PKG_VERSION = require('../package.json').version;

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function createFixtureDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-daemon-test-'));
  const geminiDir = path.join(root, 'gemini');
  const stateDir = path.join(root, 'state');
  const desktopTr = path.join(geminiDir, 'antigravity', 'brain', 'conv-desk-1', 'transcript.jsonl');
  const cliTr = path.join(geminiDir, 'antigravity-cli', 'brain', 'conv-cli-1', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(desktopTr), { recursive: true });
  fs.mkdirSync(path.dirname(cliTr), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const todayIso = new Date().toISOString();
  fs.writeFileSync(
    desktopTr,
    `${JSON.stringify({
      created_at: todayIso,
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1000,
      output_tokens: 400,
      cache_read_tokens: 600,
      step_index: 1,
    })}\n`,
    'utf8',
  );
  fs.writeFileSync(
    cliTr,
    `${JSON.stringify({
      created_at: todayIso,
      step_index: 1,
      chatModel: {
        model: 'claude-opus-4-6',
        usage: { inputTokens: 500, outputTokens: 250, cacheReadTokens: 1250 },
      },
    })}\n`,
    'utf8',
  );

  return { root, geminiDir, stateDir, desktopTr, cliTr, todayIso };
}

function httpRequest(baseUrl, reqPath, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = String(payload.length);
    }

    let settled = false;
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function waitFor(predicate, timeoutMs = 1500, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('waitFor timed out'));
      setTimeout(check, intervalMs);
    };
    check();
  });
}

test('Cross-OS resolveDataDirs resolves win32, darwin, and linux paths deterministically', () => {
  const savedEnv = {
    HAKIMI_STATE_DIR: process.env.HAKIMI_STATE_DIR,
    APPDATA: process.env.APPDATA,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  delete process.env.HAKIMI_STATE_DIR;
  delete process.env.APPDATA;
  delete process.env.XDG_STATE_HOME;

  try {
    const fakeHome = path.join(os.tmpdir(), 'hakimi-cross-os-home');

    const win = resolveDataDirs({ platform: 'win32', homeDir: fakeHome });
    assert.equal(win.stateDir, path.join(fakeHome, 'AppData', 'Roaming', 'hakimi-meter'));
    assert.equal(win.geminiDir, path.join(fakeHome, '.gemini'));
    assert.equal(win.desktopBrainDir, path.join(fakeHome, '.gemini', 'antigravity', 'brain'));
    assert.equal(win.cliBrainDir, path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain'));

    const mac = resolveDataDirs({ platform: 'darwin', homeDir: fakeHome });
    assert.equal(mac.stateDir, path.join(fakeHome, 'Library', 'Application Support', 'hakimi-meter'));

    const lin = resolveDataDirs({ platform: 'linux', homeDir: fakeHome });
    assert.equal(lin.stateDir, path.join(fakeHome, '.local', 'state', 'hakimi-meter'));

    const overrideState = path.join(fakeHome, 'custom-state');
    const custom = resolveDataDirs({ platform: 'linux', homeDir: fakeHome, stateDir: overrideState });
    assert.equal(custom.stateDir, overrideState);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('HTTP routes serve offline dashboard HTML, health, exact metrics, refresh, and full rescan', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({
    host: '127.0.0.1',
    port: 0,
    pollIntervalMs: 0,
    geminiDir: fx.geminiDir,
    stateDir: fx.stateDir,
  });

  try {
    const { url } = await meter.start();

    const htmlRes = await httpRequest(url, '/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers['content-type'], /text\/html/i);
    assert.match(htmlRes.text, /^<!doctype html>/i);
    assert.equal(/https?:\/\//i.test(htmlRes.text), false, 'dashboard HTML must contain zero external http/https links');
    assert.equal(EMOJI_RE.test(htmlRes.text), false, 'dashboard HTML must contain zero Emoji');
    assert.match(htmlRes.text, /\/api\/v1\/events/);

    const healthRes = await httpRequest(url, '/api/v1/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);
    assert.equal(healthRes.json.sseClients, 0);
    assert.equal(typeof healthRes.json.rssMB, 'number');
    assert.equal(healthRes.json.version, PKG_VERSION);

    const metricsRes = await httpRequest(url, '/api/v1/metrics');
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.json.summary.grandTotalTokens, 4000);
    assert.equal(metricsRes.json.summary.totalInputTokens, 1500);
    assert.equal(metricsRes.json.summary.totalOutputTokens, 650);
    assert.equal(metricsRes.json.summary.totalCacheTokens, 1850);
    assert.equal(metricsRes.json.summary.totalSteps, 2);
    assert.equal(metricsRes.json.heatmap52w.length, 364);

    fs.appendFileSync(
      fx.desktopTr,
      `${JSON.stringify({
        created_at: fx.todayIso,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 300,
        output_tokens: 200,
        cache_read_tokens: 500,
        step_index: 2,
      })}\n`,
      'utf8',
    );

    const refreshRes = await httpRequest(url, '/api/v1/metrics?refresh=1');
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.json.scanMode, 'incremental');
    assert.equal(refreshRes.json.summary.grandTotalTokens, 5000);
    assert.equal(refreshRes.json.summary.totalSteps, 3);
    assert.equal(refreshRes.json.heatmap52w.length, 364);

    const fullRes = await httpRequest(url, '/api/v1/metrics?full=1');
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.json.scanMode, 'cold');
    assert.equal(fullRes.json.summary.grandTotalTokens, 5000);
    assert.equal(fullRes.json.summary.totalSteps, 3);
    assert.equal(fullRes.json.heatmap52w.length, 364);
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Singleflight coalesces 10 concurrent GET /api/v1/metrics?refresh=1 without overlapping scans', async () => {
  const fx = createFixtureDirs();
  const realCollector = new IncrementalCollector({ geminiDir: fx.geminiDir, stateDir: fx.stateDir });
  let inFlight = 0;
  let maxConcurrent = 0;
  let scanCalls = 0;

  // Uses public collector dependency injection contract rather than mutating internals.
  const instrumentedCollector = {
    async scan(opts) {
      inFlight++;
      scanCalls++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      try {
        await new Promise((r) => setTimeout(r, 40));
        return realCollector.scan(opts);
      } finally {
        inFlight--;
      }
    },
  };

  const meter = createMeterServer({
    host: '127.0.0.1',
    port: 0,
    pollIntervalMs: 0,
    geminiDir: fx.geminiDir,
    stateDir: fx.stateDir,
    collector: instrumentedCollector,
  });

  try {
    const { url } = await meter.start();
    scanCalls = 0;
    maxConcurrent = 0;

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => httpRequest(url, '/api/v1/metrics?refresh=1')),
    );

    assert.equal(responses.length, 10);
    for (const r of responses) {
      assert.equal(r.status, 200);
      assert.equal(r.json.summary.grandTotalTokens, 4000);
    }
    assert.equal(maxConcurrent, 1, 'underlying collector.scan() must never overlap');
    assert.equal(scanCalls, 1, '10 parallel refresh=1 calls must coalesce into 1 scan');
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Quota-cycle HTTP lifecycle and error status codes (400, 413, 404)', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({
    host: '127.0.0.1',
    port: 0,
    pollIntervalMs: 0,
    geminiDir: fx.geminiDir,
    stateDir: fx.stateDir,
  });

  try {
    const { url } = await meter.start();
    const nowMs = Date.now();
    const resetIso = new Date(nowMs + 7 * 86400000).toISOString();

    const obs1 = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      body: {
        accountEmail: 'alice@example.com',
        now: nowMs,
        groups: [{
          groupKey: 'claude-weekly',
          displayName: 'Claude Weekly',
          buckets: [{ windowKind: 'weekly', remainingFraction: 0.85, resetTime: resetIso }],
        }],
      },
    });
    assert.equal(obs1.status, 200);
    assert.equal(obs1.json.ready, true);
    assert.equal(obs1.json.groups.length, 1);
    assert.equal(obs1.json.groups[0].groupKey, 'claude-weekly');

    const getCycles = await httpRequest(url, '/api/v1/quota-cycles?account=alice@example.com');
    assert.equal(getCycles.status, 200);
    assert.equal(getCycles.json.accountEmail, 'alice@example.com');
    assert.equal(getCycles.json.groups[0].remainingFraction, 0.85);

    const cfgRes = await httpRequest(url, '/api/v1/quota-cycles/config', {
      method: 'POST',
      body: {
        accountEmail: 'alice@example.com',
        warnThresholdPct: 35,
        weights: { input: 1, output: 5, cacheRead: 0.2 },
      },
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.ok, true);
    assert.equal(cfgRes.json.config.warnThresholdPct, 35);
    assert.equal(cfgRes.json.config.weights.output, 5);

    const resetRes = await httpRequest(url, '/api/v1/quota-cycles/reset', {
      method: 'POST',
      body: {
        accountEmail: 'alice@example.com',
        groupKey: 'claude-weekly',
        nowMs: nowMs + 60000,
      },
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.ok, true);
    assert.deepStrictEqual(resetRes.json.result.resetKeys, ['claude-weekly']);
    assert.equal(resetRes.json.summary.groups[0].previousCyclesCount, 1);

    const badJson = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      body: '{"broken":',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error, 'invalid_json');

    const missingObs = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      body: { accountEmail: 'alice@example.com' },
    });
    assert.equal(missingObs.status, 400);
    assert.equal(missingObs.json.error, 'invalid_payload');

    const missingResetKey = await httpRequest(url, '/api/v1/quota-cycles/reset', {
      method: 'POST',
      body: { accountEmail: 'alice@example.com' },
    });
    assert.equal(missingResetKey.status, 400);
    assert.equal(missingResetKey.json.error, 'invalid_payload');

    const oversizedPayload = JSON.stringify({
      accountEmail: 'alice@example.com',
      groups: [],
      pad: 'x'.repeat(70 * 1024),
    });
    const tooLarge = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      body: oversizedPayload,
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.error, 'payload_too_large');

    const notFound = await httpRequest(url, '/api/v1/does-not-exist');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json.error, 'not_found');
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('SSE /api/v1/events streams initial metrics, live quota broadcasts, and cleans up on abort', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({
    host: '127.0.0.1',
    port: 0,
    pollIntervalMs: 0,
    geminiDir: fx.geminiDir,
    stateDir: fx.stateDir,
  });

  try {
    const { url } = await meter.start();
    const u = new URL('/api/v1/events', url);
    const events = [];
    let buffer = '';

    const sseReq = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET' });
    const streamReady = new Promise((resolve, reject) => {
      sseReq.on('response', (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'], /text\/event-stream/i);
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let name = null;
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) name = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (name && dataLine) {
              events.push({ event: name, data: JSON.parse(dataLine) });
            }
          }
        });
        resolve(res);
      });
      sseReq.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    sseReq.end();
    await streamReady;

    await waitFor(() => events.some((e) => e.event === 'metrics'));
    const initialMetrics = events.find((e) => e.event === 'metrics');
    assert.equal(initialMetrics.data.summary.grandTotalTokens, 4000);
    assert.equal(meter.sseClients.size, 1);

    const healthOpen = await httpRequest(url, '/api/v1/health');
    assert.equal(healthOpen.json.sseClients, 1);

    const obsRes = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      body: {
        accountEmail: 'sse@example.com',
        now: Date.now(),
        groups: [{
          groupKey: 'gemini-weekly',
          displayName: 'Gemini Weekly',
          buckets: [{ windowKind: 'weekly', remainingFraction: 0.72, resetTime: new Date(Date.now() + 86400000 * 5).toISOString() }],
        }],
      },
    });
    assert.equal(obsRes.status, 200);

    await waitFor(() => events.some((e) => e.event === 'quota'));
    const quotaEvent = events.find((e) => e.event === 'quota');
    assert.equal(quotaEvent.data.accountEmail, 'sse@example.com');
    assert.equal(quotaEvent.data.groups[0].remainingFraction, 0.72);

    sseReq.destroy();
    await waitFor(() => meter.sseClients.size === 0);
    const healthClosed = await httpRequest(url, '/api/v1/health');
    assert.equal(healthClosed.json.sseClients, 0);
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('CLI bin/hakimi-meter.js executes status, heatmap, quota, version, help, and exits 2 on unknown command', () => {
  const fx = createFixtureDirs();
  const isolatedEnv = { ...process.env, HOME: fx.root, HAKIMI_STATE_DIR: fx.stateDir };

  try {
    const runCli = (args) => execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: 'utf8',
      env: isolatedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const statusJsonOut = runCli(['status', '--json', '--gemini-dir', fx.geminiDir, '--state-dir', fx.stateDir]);
    const snap = JSON.parse(statusJsonOut);
    assert.equal(snap.summary.grandTotalTokens, 4000);
    assert.equal(snap.summary.totalSteps, 2);

    const heatmapOut = runCli(['heatmap', '--weeks', '8', '--gemini-dir', fx.geminiDir, '--state-dir', fx.stateDir]);
    assert.match(heatmapOut, /Activity Heatmap \(last 8w:/);
    assert.match(heatmapOut, /Sun \|/);
    assert.match(heatmapOut, /Sat \|/);

    const quotaJsonOut = runCli(['quota', '--json', '--state-dir', fx.stateDir]);
    const quotaObj = JSON.parse(quotaJsonOut);
    assert.equal(quotaObj.schemaVersion, '1.0.0');
    assert.equal(Array.isArray(quotaObj.groups), true);

    const versionOut = runCli(['--version']).trim();
    assert.equal(versionOut, PKG_VERSION);

    const helpOut = runCli(['--help']);
    assert.match(helpOut, /status/);
    assert.match(helpOut, /heatmap/);
    assert.match(helpOut, /quota/);
    assert.match(helpOut, /serve/);

    let unknownExitCode = 0;
    let unknownStderr = '';
    try {
      runCli(['unknown-command']);
    } catch (err) {
      unknownExitCode = err.status;
      unknownStderr = String(err.stderr || '');
    }
    assert.equal(unknownExitCode, 2);
    assert.match(unknownStderr, /Error:/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
