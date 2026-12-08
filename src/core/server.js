'use strict';

const http = require('http');
const { performance } = require('perf_hooks');
const { resolveDataDirs } = require('./storage');
const { IncrementalCollector, collectSnapshot } = require('./collector');
const {
  loadQuotaCycleStore, saveQuotaCycleStore, reconcileAccountQuotaCycles,
  buildQuotaCycleSummary, updateAccountQuotaShareConfig, manualResetAccountQuotaCycle,
} = require('./quota-cycle');
const { renderDashboardHtml } = require('./web-ui');

const MAX_BODY_BYTES = 64 * 1024;
const MAX_SSE_CLIENTS = 64;
const SSE_PING_MS = 25000;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const QUOTA_POST_ROUTES = new Set(['/api/v1/quota-cycles/observe', '/api/v1/quota-cycles/config', '/api/v1/quota-cycles/reset']);
const PKG_VERSION = (() => { try { return require('../../package.json').version || '1.0.0'; } catch (_err) { return '1.0.0'; } })();

const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const fmtHost = (h) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);

function sendJson(res, status, payload, extraHeaders) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' }, extraHeaders || null));
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0, settled = false;
    const fail = (status, code) => { if (!settled) { settled = true; reject(Object.assign(new Error(code), { status, code })); } };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((bytes += buf.length) > maxBytes) {
        // SAFETY: Stop buffering without destroying socket so client cleanly receives HTTP 413.
        chunks.length = 0;
        return fail(413, 'payload_too_large');
      }
      chunks.push(buf);
    });
    req.on('aborted', () => fail(400, 'request_aborted'));
    req.on('close', () => { if (!settled && !req.complete) fail(400, 'request_aborted'); });
    req.on('error', () => fail(400, 'request_stream_error'));
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return fail(400, 'invalid_json');
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_err) { return fail(400, 'invalid_json'); }
      settled = true;
      resolve(parsed);
    });
  });
}

function createMeterServer(options = {}) {
  const {
    host = '127.0.0.1', port = 18797, pollIntervalMs = 15000, collector = null,
    homeDir, geminiDir, stateDir, indexPath, quotaStorePath, liveQuotaProvider = null,
  } = options;

  const dirs = resolveDataDirs({ homeDir, geminiDir, stateDir });
  const resolvedQuotaTarget = quotaStorePath || dirs.stateDir;
  const activeCollector = collector || new IncrementalCollector({
    homeDir: dirs.homeDir, geminiDir: dirs.geminiDir, stateDir: dirs.stateDir, indexPath, liveQuotaProvider,
  });
  const dashboardHtml = Buffer.from(renderDashboardHtml(), 'utf8');
  const startedAt = Date.now(), sseClients = new Set();
  let quotaStore = null, cachedSnapshot = null, lastScanMs = null, scanMode = 'idle';
  let inFlight = null, inFlightFull = false, pendingFull = null, pollTimer = null, ssePingTimer = null;
  let listening = false, stopped = false, startPromise = null, closePromise = null;

  const getQuotaStore = () => (quotaStore || (quotaStore = loadQuotaCycleStore(resolvedQuotaTarget)));

  function summarizeQuota(store, accountEmail) {
    if (isNonEmptyStr(accountEmail)) return buildQuotaCycleSummary(store, accountEmail.trim());
    const emails = Object.keys(store?.accounts || {});
    if (emails.length === 0) return buildQuotaCycleSummary(store, undefined);
    if (emails.length === 1) return buildQuotaCycleSummary(store, emails[0]);
    const accounts = emails.map((e) => buildQuotaCycleSummary(store, e));
    return Object.assign({}, accounts[0], { accounts });
  }

  function removeSseClient(res) {
    if (sseClients.delete(res) && sseClients.size === 0 && ssePingTimer) {
      clearInterval(ssePingTimer);
      ssePingTimer = null;
    }
  }

  function sendSse(res, event, data) {
    if (res.destroyed || res.writableEnded) { removeSseClient(res); return; }
    try { res.write(event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : ': ping\n\n'); }
    catch (_err) { removeSseClient(res); }
  }

  const broadcastSse = (event, data) => { for (const c of Array.from(sseClients)) sendSse(c, event, data); };

  function ensureSsePingTimer() {
    if (ssePingTimer || sseClients.size === 0) return;
    ssePingTimer = setInterval(() => broadcastSse(null, null), SSE_PING_MS);
    ssePingTimer.unref();
  }

  async function runScan(full) {
    const t0 = performance.now();
    if (full && activeCollector.files && typeof activeCollector.files === 'object') activeCollector.files = Object.create(null);
    const snap = typeof activeCollector.scan === 'function'
      ? await activeCollector.scan({ full })
      : typeof activeCollector.collect === 'function'
        ? await activeCollector.collect({ full })
        : await collectSnapshot({ homeDir: dirs.homeDir, geminiDir: dirs.geminiDir, stateDir: dirs.stateDir, indexPath, full });
    cachedSnapshot = snap;
    lastScanMs = snap?.scanMs ?? Number((performance.now() - t0).toFixed(2));
    scanMode = snap?.scanMode ?? (full ? 'cold' : 'incremental');
    broadcastSse('metrics', snap);
    if (typeof liveQuotaProvider === 'function') {
      try {
        const live = await liveQuotaProvider(snap);
        if (isPlainObj(live) && isNonEmptyStr(live.accountEmail) && Array.isArray(live.groups)) {
          const store = getQuotaStore(), email = live.accountEmail.trim();
          reconcileAccountQuotaCycles(store, email, live.groups, { now: live.now, calls: live.calls, multiAccountDetected: live.multiAccountDetected });
          persistAndPublishQuota(store, email);
        }
      } catch (err) { process.stderr.write(`[hakimi-meter] liveQuotaProvider error: ${err?.message || err}\n`); }
    }
    return snap;
  }

  function launchScan(wantFull) {
    inFlightFull = wantFull;
    const active = Promise.resolve().then(() => runScan(wantFull)).finally(() => {
      if (inFlight !== active) return;
      if (pendingFull && !stopped) {
        // INVARIANT: Promote queued full scan before clearing inFlight so no incremental scan sneaks ahead.
        const queued = pendingFull;
        pendingFull = null;
        launchScan(true).then(queued.resolve, queued.reject);
        return;
      }
      if (pendingFull) {
        const queued = pendingFull;
        pendingFull = null;
        queued.reject(Object.assign(new Error('server_stopped'), { code: 'server_stopped' }));
      }
      inFlight = null;
      inFlightFull = false;
    });
    return (inFlight = active);
  }

  function refresh({ full = false } = {}) {
    const wantFull = Boolean(full);
    if (inFlight) {
      if (!wantFull || inFlightFull) return inFlight;
      if (!pendingFull) {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        pendingFull = { promise, resolve, reject };
      }
      return pendingFull.promise;
    }
    return launchScan(wantFull);
  }

  function persistAndPublishQuota(store, email) {
    let saved;
    try { saved = saveQuotaCycleStore(store, resolvedQuotaTarget); }
    catch (err) { saved = { ok: false, error: err?.message || String(err) }; }
    if (saved && saved.ok === false) {
      quotaStore = null;
      throw Object.assign(new Error(saved.error || 'quota_persist_failed'), { status: 500, code: 'quota_persist_failed' });
    }
    const summary = buildQuotaCycleSummary(store, email);
    broadcastSse('quota', summarizeQuota(store, null));
    return summary;
  }

  async function handleRequest(req, res) {
    const rawUrl = req.url || '/';
    let url = null;
    if (!rawUrl.startsWith('//')) { try { url = new URL(rawUrl, 'http://127.0.0.1'); } catch (_err) { url = null; } }
    if (!url || url.origin !== 'http://127.0.0.1') return sendJson(res, 400, { ok: false, error: 'invalid_url' });
    const { pathname, searchParams } = url;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': dashboardHtml.length, 'Cache-Control': 'no-store' });
      return res.end(dashboardHtml);
    }
    if (method === 'GET' && pathname === '/api/v1/health') {
      return sendJson(res, 200, {
        ok: true, version: PKG_VERSION, uptimeSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        rssMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
        platform: process.platform, arch: process.arch, nodeVersion: process.version,
        sseClients: sseClients.size, lastScanMs, scanMode,
      });
    }
    if (method === 'GET' && pathname === '/api/v1/metrics') {
      const full = searchParams.get('full') === '1' || searchParams.get('full') === 'true';
      const wantRefresh = searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';
      return sendJson(res, 200, full || wantRefresh || !cachedSnapshot ? await refresh({ full }) : cachedSnapshot);
    }
    if (method === 'GET' && pathname === '/api/v1/quota-cycles') {
      return sendJson(res, 200, summarizeQuota(getQuotaStore(), searchParams.get('account')));
    }
    if (method === 'GET' && pathname === '/api/v1/events') {
      if (sseClients.size >= MAX_SSE_CLIENTS) return sendJson(res, 503, { ok: false, error: 'too_many_sse_clients' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      sseClients.add(res);
      ensureSsePingTimer();
      const cleanup = () => removeSseClient(res);
      req.on('close', cleanup); res.on('close', cleanup); res.on('error', cleanup);
      if (cachedSnapshot) sendSse(res, 'metrics', cachedSnapshot);
      else refresh({ full: false }).catch((err) => process.stderr.write(`[hakimi-meter] sse refresh error: ${err?.message || err}\n`));
      sendSse(res, 'quota', summarizeQuota(getQuotaStore(), null));
      return;
    }
    if (method === 'POST' && QUOTA_POST_ROUTES.has(pathname)) {
      if (req.headers.origin !== undefined) {
        let originHost = '';
        try { originHost = new URL(String(req.headers.origin)).hostname.toLowerCase(); } catch (_err) { originHost = ''; }
        if (!LOCAL_HOSTS.has(originHost)) return sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
      }
      const ct = String(req.headers['content-type'] || '').trim().toLowerCase();
      if (!/^application\/json(?:\s*;|$)/.test(ct)) return sendJson(res, 415, { ok: false, error: 'unsupported_media_type' });
      const body = await readJsonBody(req);
      if (!isPlainObj(body) || !isNonEmptyStr(body.accountEmail)) return sendJson(res, 400, { ok: false, error: 'invalid_payload' });
      const store = getQuotaStore(), email = body.accountEmail.trim();
      if (pathname === '/api/v1/quota-cycles/observe') {
        if (!Array.isArray(body.groups)) return sendJson(res, 400, { ok: false, error: 'invalid_payload' });
        reconcileAccountQuotaCycles(store, email, body.groups, { now: body.now, calls: body.calls, multiAccountDetected: body.multiAccountDetected });
        return sendJson(res, 200, persistAndPublishQuota(store, email));
      }
      if (pathname === '/api/v1/quota-cycles/config') {
        const result = updateAccountQuotaShareConfig(store, email, body);
        if (result && result.ok === false) return sendJson(res, 400, { ok: false, error: result.error || 'invalid_config' });
        return sendJson(res, 200, { ok: true, config: result?.config ?? result, summary: persistAndPublishQuota(store, email) });
      }
      if (pathname === '/api/v1/quota-cycles/reset') {
        if (!isNonEmptyStr(body.groupKey)) return sendJson(res, 400, { ok: false, error: 'invalid_payload' });
        const result = manualResetAccountQuotaCycle(store, email, body.groupKey.trim(), body.nowMs ?? body.now);
        if (result && result.ok === false) return sendJson(res, 400, { ok: false, error: result.error || 'reset_failed' });
        return sendJson(res, 200, { ok: true, result, summary: persistAndPublishQuota(store, email) });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.end();
      const status = Number.isInteger(err?.status) ? err.status : 500;
      sendJson(res, status, { ok: false, error: err?.code || 'internal_error' }, status === 413 ? { Connection: 'close' } : null);
    });
  });

  function closeListeningServer() {
    if (closePromise) return closePromise;
    if (!listening) return Promise.resolve();
    listening = false;
    closePromise = new Promise((resolve) => {
      server.close(() => { closePromise = null; resolve(); });
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    return closePromise;
  }

  function start() {
    if (startPromise) return startPromise;
    stopped = false;
    startPromise = (async () => {
      try {
        if (!listening) {
          await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, host, () => { server.removeListener('error', reject); listening = true; resolve(); });
          });
        }
        const addr = server.address(), boundPort = addr?.port ?? port, boundHost = addr?.address || host;
        const info = { host: boundHost, port: boundPort, url: `http://${fmtHost(boundHost)}:${boundPort}` };
        if (stopped) { await closeListeningServer(); return info; }
        await refresh({ full: false });
        if (stopped) { await closeListeningServer(); return info; }
        if (pollIntervalMs > 0 && !pollTimer && !stopped) {
          pollTimer = setInterval(() => refresh({ full: false }).catch((e) => process.stderr.write(`[hakimi-meter] poll error: ${e?.message || e}\n`)), pollIntervalMs);
          pollTimer.unref();
        }
        return info;
      } catch (err) {
        startPromise = null;
        await closeListeningServer();
        throw err;
      }
    })();
    return startPromise;
  }

  async function stop() {
    stopped = true;
    const pendingStart = startPromise;
    startPromise = null;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (ssePingTimer) { clearInterval(ssePingTimer); ssePingTimer = null; }
    for (const c of Array.from(sseClients)) { if (!c.destroyed && !c.writableEnded) c.end(); }
    sseClients.clear();
    await closeListeningServer();
    if (pendingStart) await pendingStart.then(() => null, () => null);
    while (inFlight) { const cur = inFlight; await cur.then(() => null, () => null); }
    if (typeof activeCollector.flush === 'function') await activeCollector.flush();
    else if (typeof activeCollector._saveIndex === 'function' && activeCollector.persistIndex !== false) activeCollector._saveIndex();
    await closeListeningServer();
  }

  return { start, stop, refresh, getSnapshot: () => cachedSnapshot, sseClients, server };
}

module.exports = { createMeterServer };
