'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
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

function openSseStream(baseUrl) {
  const u = new URL('/api/v1/events', baseUrl);
  const events = [];
  let buffer = '';
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET' });
  const ready = new Promise((resolve, reject) => {
    req.on('response', (res) => {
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
          if (name && dataLine) events.push({ event: name, data: JSON.parse(dataLine) });
        }
      });
      resolve(res);
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
  });
  req.end();
  return { req, events, ready };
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
    const stream = openSseStream(url);
    const res = await stream.ready;
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/i);

    await waitFor(() => stream.events.length >= 2);
    assert.equal(stream.events[0].event, 'metrics');
    assert.equal(stream.events[0].data.summary.grandTotalTokens, 4000);
    assert.equal(stream.events[1].event, 'quota');
    assert.equal(Array.isArray(stream.events[1].data.groups), true);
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

    await waitFor(() => stream.events.some((e) => e.event === 'quota' && e.data.accountEmail === 'sse@example.com'));
    const quotaEvent = stream.events.find((e) => e.event === 'quota' && e.data.accountEmail === 'sse@example.com');
    assert.equal(quotaEvent.data.groups[0].remainingFraction, 0.72);

    stream.req.destroy();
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

test('CLI exits 2 on empty or whitespace numeric and value flags (never binds port 0)', () => {
  const cases = [
    ['serve', '--port='],
    ['serve', '--port', '   '],
    ['serve', '--interval='],
    ['heatmap', '--weeks='],
    ['quota', '--state-dir='],
  ];
  for (const args of cases) {
    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [CLI_BIN, ...args], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      status = err.status;
      stderr = String(err.stderr || '');
    }
    assert.equal(status, 2, `args ${JSON.stringify(args)} must exit 2`);
    assert.match(stderr, /Error:/);
  }
});

test('Multi-account SSE quota preserves all accounts (no clobber) and emits initial quota on connect', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({ host: '127.0.0.1', port: 0, pollIntervalMs: 0, geminiDir: fx.geminiDir, stateDir: fx.stateDir });
  const nowMs = Date.now();
  const resetIso = new Date(nowMs + 5 * 86400000).toISOString();
  const makeObs = (email, groupKey, frac) => ({
    accountEmail: email,
    now: nowMs,
    groups: [{ groupKey, displayName: groupKey, buckets: [{ windowKind: 'weekly', remainingFraction: frac, resetTime: resetIso }] }],
  });

  try {
    const { url } = await meter.start();
    assert.equal((await httpRequest(url, '/api/v1/quota-cycles/observe', { method: 'POST', body: makeObs('alice@example.com', 'claude-weekly', 0.9) })).status, 200);
    assert.equal((await httpRequest(url, '/api/v1/quota-cycles/observe', { method: 'POST', body: makeObs('bob@example.com', 'gemini-weekly', 0.8) })).status, 200);

    const stream = openSseStream(url);
    await stream.ready;
    await waitFor(() => stream.events.length >= 2);
    assert.equal(stream.events[0].event, 'metrics');
    assert.equal(stream.events[1].event, 'quota');
    const initialEmails = (stream.events[1].data.accounts || []).map((a) => a.accountEmail).sort();
    assert.deepStrictEqual(initialEmails, ['alice@example.com', 'bob@example.com']);

    const upd = await httpRequest(url, '/api/v1/quota-cycles/observe', { method: 'POST', body: makeObs('bob@example.com', 'gemini-weekly', 0.65) });
    assert.equal(upd.status, 200);
    await waitFor(() => stream.events.filter((e) => e.event === 'quota').length >= 2);
    const liveQuota = stream.events.filter((e) => e.event === 'quota').at(-1).data;
    const liveEmails = (liveQuota.accounts || []).map((a) => a.accountEmail).sort();
    assert.deepStrictEqual(liveEmails, ['alice@example.com', 'bob@example.com']);
    const bobEntry = liveQuota.accounts.find((a) => a.accountEmail === 'bob@example.com');
    assert.equal(bobEntry.groups[0].remainingFraction, 0.65);

    stream.req.destroy();
    await waitFor(() => meter.sseClients.size === 0);
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('HTTP hardening rejects cross-origin CSRF (403), non-JSON POST (415), invalid URL (400), and SSE cap (503)', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({ host: '127.0.0.1', port: 0, pollIntervalMs: 0, geminiDir: fx.geminiDir, stateDir: fx.stateDir });
  const payload = {
    accountEmail: 'sec@example.com',
    now: Date.now(),
    groups: [{ groupKey: 'g1', displayName: 'G1', buckets: [{ windowKind: 'weekly', remainingFraction: 0.8, resetTime: new Date(Date.now() + 86400000).toISOString() }] }],
  };
  const openStreams = [];

  try {
    const { url } = await meter.start();

    const evilOrigin = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
      body: payload,
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.json.error, 'forbidden_origin');

    const nullOrigin = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      headers: { origin: 'null' },
      body: payload,
    });
    assert.equal(nullOrigin.status, 403);
    assert.equal(nullOrigin.json.error, 'forbidden_origin');

    const textPlain = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify(payload),
    });
    assert.equal(textPlain.status, 415);
    assert.equal(textPlain.json.error, 'unsupported_media_type');

    const validLocal = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:18797', 'content-type': 'application/json; charset=utf-8' },
      body: payload,
    });
    assert.equal(validLocal.status, 200);

    const u = new URL(url);
    const protoRel = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: u.hostname, port: u.port, path: '//evil.example/api/v1/health', method: 'GET' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(protoRel.status, 400);
    assert.equal(protoRel.json.error, 'invalid_url');

    for (let i = 0; i < 64; i++) {
      const s = openSseStream(url);
      openStreams.push(s);
      const r = await s.ready;
      assert.equal(r.statusCode, 200);
    }
    assert.equal(meter.sseClients.size, 64);

    const overflow = await httpRequest(url, '/api/v1/events');
    assert.equal(overflow.status, 503);
    assert.equal(overflow.json.error, 'too_many_sse_clients');

    for (const s of openStreams) s.req.destroy();
    await waitFor(() => meter.sseClients.size === 0);
  } finally {
    for (const s of openStreams) s.req.destroy();
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Aborted POST request mid-body rejects cleanly without hanging server', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({ host: '127.0.0.1', port: 0, pollIntervalMs: 0, geminiDir: fx.geminiDir, stateDir: fx.stateDir });

  try {
    const { url } = await meter.start();
    const u = new URL('/api/v1/quota-cycles/observe', url);
    await new Promise((resolve) => {
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '120' },
      });
      req.on('error', () => resolve());
      req.on('close', () => resolve());
      req.write('{"accountEmail":"aborted@ex');
      setTimeout(() => req.destroy(), 20);
    });

    const health = await httpRequest(url, '/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Lifecycle safety deduplicates start(), closes socket on start error, drains inFlight before flush, and keeps pendingFull atomic', async () => {
  const fx = createFixtureDirs();
  const realCollector = new IncrementalCollector({ geminiDir: fx.geminiDir, stateDir: fx.stateDir });
  const events = [];
  const scanModes = [];
  let delayMs = 35;

  const collector = {
    async scan(opts) {
      events.push('scan_start');
      scanModes.push(Boolean(opts?.full));
      await new Promise((r) => setTimeout(r, delayMs));
      const snap = realCollector.scan(opts);
      events.push('scan_end');
      return snap;
    },
    async flush() {
      events.push('flush');
    },
  };

  const meter = createMeterServer({ host: '127.0.0.1', port: 0, pollIntervalMs: 0, geminiDir: fx.geminiDir, stateDir: fx.stateDir, collector });
  const failMeter = createMeterServer({
    host: '127.0.0.1',
    port: 0,
    pollIntervalMs: 0,
    geminiDir: fx.geminiDir,
    stateDir: fx.stateDir,
    collector: { async scan() { throw new Error('initial_scan_boom'); } },
  });

  try {
    const [a, b] = await Promise.all([meter.start(), meter.start()]);
    assert.deepStrictEqual(a, b);
    assert.equal(scanModes.length, 1, 'concurrent start() calls must deduplicate initial scan');

    scanModes.length = 0;
    const first = meter.refresh({ full: false });
    const queuedFull = meter.refresh({ full: true });
    let sneaked = null;
    first.then(() => { sneaked = meter.refresh({ full: false }); });
    await Promise.all([first, queuedFull]);
    if (sneaked) await sneaked;
    assert.deepStrictEqual(scanModes, [false, true], 'queued full scan must run atomically before any follow-up incremental scan');

    events.length = 0;
    delayMs = 50;
    const inflightScan = meter.refresh({ full: false });
    await new Promise((r) => setTimeout(r, 10));
    await meter.stop();
    await inflightScan.catch(() => null);
    assert.deepStrictEqual(events, ['scan_start', 'scan_end', 'flush'], 'stop() must drain inFlight before flushing collector');
    assert.equal(meter.server.listening, false);

    await assert.rejects(() => failMeter.start(), /initial_scan_boom/);
    assert.equal(failMeter.server.listening, false, 'failed start() must close listening server so no socket leaks');
  } finally {
    await meter.stop();
    await failMeter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Dashboard HTML script aligns heatmap weekdays, sanitizes invalid metrics/alerts, and refetches quota on SSE open', async () => {
  const fx = createFixtureDirs();
  const meter = createMeterServer({ host: '127.0.0.1', port: 0, pollIntervalMs: 0, geminiDir: fx.geminiDir, stateDir: fx.stateDir });

  try {
    const { url } = await meter.start();
    const htmlRes = await httpRequest(url, '/');
    const scriptMatch = htmlRes.text.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'dashboard HTML must embed inline script');

    const dom = new Map();
    const getEl = (id) => {
      if (!dom.has(id)) dom.set(id, { id, textContent: '', innerHTML: '', className: '', disabled: false, addEventListener() {} });
      return dom.get(id);
    };
    const fetches = [];
    let esInstance = null;
    class FakeEventSource {
      constructor(target) { this.target = target; this.listeners = {}; esInstance = this; }
      addEventListener(name, fn) { this.listeners[name] = fn; }
    }
    const sandbox = {
      document: { getElementById: getEl },
      EventSource: FakeEventSource,
      fetch: (u) => { fetches.push(u); return Promise.resolve({ ok: true, json: async () => ({ groups: [] }) }); },
      console,
    };
    vm.runInNewContext(scriptMatch[1], sandbox);

    esInstance.listeners.metrics({
      data: JSON.stringify({
        summary: { grandTotalTokens: 1000, todayTokens: 200, totalSteps: 999 },
        heatmap52w: [
          { date: '2026-12-09', tokens: Number.NaN, level: 99 },
          { date: '2026-12-10', tokens: 500, level: -1 },
        ],
        byModel: { '': { product: 'Gemini', total: 500, steps: 2 } },
      }),
    });
    assert.equal(getEl('k-today-sub').textContent, 'today');
    assert.equal((getEl('hm-grid').innerHTML.match(/class="hm-pad"/g) || []).length, 3, 'Wednesday 2026-12-09 must emit 3 leading spacers');
    assert.equal(getEl('hm-grid').innerHTML.includes('l99'), false);
    assert.equal(getEl('hm-grid').innerHTML.includes('l-1'), false);
    assert.equal(getEl('hm-grid').innerHTML.includes('NaN'), false);
    assert.equal(getEl('models-body').innerHTML.includes('Gemini ()'), false);

    esInstance.listeners.metrics({
      data: JSON.stringify({ summary: { grandTotalTokens: 1000, todayTokens: 200, todaySteps: 7, totalSteps: 999 } }),
    });
    assert.equal(getEl('k-today-sub').textContent, '7 steps');

    esInstance.listeners.quota({
      data: JSON.stringify({
        accountEmail: 'ui@example.com',
        groups: [{ groupKey: 'g1', displayName: 'G1', window: 'weekly', accountUsedPct: 40, localPct: 20, alertLevel: 'WARN " onclick="x' }],
      }),
    });
    assert.match(getEl('quota-body').innerHTML, /class="tag warnonclickx"/);

    const beforeCount = fetches.length;
    esInstance.onopen();
    assert.equal(fetches.length, beforeCount + 1);
    assert.equal(fetches.at(-1), '/api/v1/quota-cycles');
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('Quota store write failure returns 500 and resets in-memory cache so state never diverges from disk', async () => {
  const fx = createFixtureDirs();
  const blockedFile = path.join(fx.stateDir, 'blocked_quota.json');
  fs.mkdirSync(blockedFile);
  const meter = createMeterServer({
    host: '127.0.0.1',
    port: 0,
    pollIntervalMs: 0,
    geminiDir: fx.geminiDir,
    stateDir: fx.stateDir,
    quotaStorePath: blockedFile,
  });

  try {
    const { url } = await meter.start();
    const res = await httpRequest(url, '/api/v1/quota-cycles/observe', {
      method: 'POST',
      body: {
        accountEmail: 'fail@example.com',
        now: Date.now(),
        groups: [{ groupKey: 'g1', displayName: 'G1', buckets: [{ windowKind: 'weekly', remainingFraction: 0.5, resetTime: new Date(Date.now() + 86400000).toISOString() }] }],
      },
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'quota_persist_failed');

    const after = await httpRequest(url, '/api/v1/quota-cycles');
    assert.equal(after.status, 200);
    assert.equal(after.json.groups.length, 0, 'failed write must clear mutated in-memory quotaStore');
  } finally {
    await meter.stop();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
