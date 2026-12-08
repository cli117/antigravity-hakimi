'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { resolveDataDirs, atomicWriteJsonSync, safeReadJsonSync } = require('./storage');
const { formatLocalDateKey, normalizeModelId, detectModelVendor, groupModelProduct, computeCacheMetrics } = require('./primitives');

const INDEX_SCHEMA_VERSION = 1, CHUNK_SIZE = 65536, MAX_WALK_DEPTH = 4;
const SKIP_DIRS = new Set(['steps', 'scratch', 'media', 'artifacts', 'node_modules', '.git', '__pycache__']);
const COMPANION_SUFFIX_RE = /(?:-wal|-shm|-journal|\.tmp|\.lock|\.bak)$/i;
const HEADER_STOP_RE = /"(?:thinking|response|content|tool_calls|parts|messages|metadata)"\s*:|:\s*[\[{]/;
const HEADER_FIELD_RE = /"(created_at|model|input_tokens|output_tokens|cache_read_tokens|step_index)"\s*:\s*(?:"([^"\\]*)"|(\d+))/g;
const CREATED_RE = /"created_at"\s*:\s*"([^"\\]{10,48})"/;
const B_TOKENS = Buffer.from('_tokens"'), B_INP = Buffer.from('"input_tokens"'), B_OUT = Buffer.from('"output_tokens"'), B_CAP = Buffer.from('"cache_read_tokens"');
const B_CHAT = Buffer.from('"chatModel"'), B_CREATED = Buffer.from('"created_at"'), B_MODEL = Buffer.from('"model"'), B_MODEL_ID = Buffer.from('"modelId"');
const B_STEP = Buffer.from('"step_index"'), B_CALL_ID = Buffer.from('"callId"'), B_RESP_ID = Buffer.from('"responseId"');
const isWs = (b) => b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
const statNoThrow = (p) => fs.statSync(p, { throwIfNoEntry: false }) || null;
const resolveModelKey = (raw) => { const s = typeof raw === 'string' ? raw.trim() : ''; return s ? (normalizeModelId(s) || s.toLowerCase()) : 'unknown'; };

// INVARIANT: In valid JSON, key quotes are never preceded by '\\' (0x5c); string-embedded quotes always are.
function hasUnescaped(buf, needle, from = 0, end = buf.length) {
  const view = end < buf.length ? buf.subarray(0, end) : buf;
  for (let pos = view.indexOf(needle, from); pos !== -1; pos = view.indexOf(needle, pos + 1)) if (pos === 0 || view[pos - 1] !== 0x5c) return true;
  return false;
}

const hasTokenNeedle = (buf, len = buf.length) => hasUnescaped(buf, B_TOKENS, 0, len) || hasUnescaped(buf, B_CHAT, 0, len);
const hasFallbackNeedle = (buf, len = buf.length) =>
  hasUnescaped(buf, B_CHAT, 0, len) || hasUnescaped(buf, B_CALL_ID, 0, len) || hasUnescaped(buf, B_RESP_ID, 0, len) || hasUnescaped(buf, B_MODEL_ID, 0, len);

function extractCreatedAt(buf, len = buf.length) {
  const view = len < buf.length ? buf.subarray(0, len) : buf;
  for (let pos = view.indexOf(B_CREATED); pos !== -1; pos = view.indexOf(B_CREATED, pos + 1)) {
    if (pos > 0 && view[pos - 1] === 0x5c) continue;
    const m = CREATED_RE.exec(view.toString('ascii', pos, Math.min(len, pos + 72)));
    if (m) return m[1];
  }
  return null;
}

function parseFastHeader(buf, len, fullLine) {
  let start = 0, end = len;
  while (start < end && isWs(buf[start])) start++;
  if (start >= end || buf[start] !== 0x7b) return null;
  if (fullLine) { while (end > start && isWs(buf[end - 1])) end--; if (end - start < 2 || buf[end - 1] !== 0x7d) return null; }
  const rawHead = buf.toString('utf8', start, Math.min(end, start + 640));
  const stop = HEADER_STOP_RE.exec(rawHead);
  // INVARIANT: On chunk-truncated long lines, only trust fast header if payload stop key already appeared in chunk 0.
  if (!fullLine && !stop) return null;
  const head = stop ? rawHead.slice(0, stop.index) : rawHead;
  if (head.includes('\\"') || head.indexOf('{', 1) !== -1 || head.indexOf('[') !== -1) return null;
  let createdAt = null, model = '', inp = 0, outp = 0, cap = 0, stepIndex = null, sawInp = false, sawOut = false, sawCap = false;
  HEADER_FIELD_RE.lastIndex = 0;
  for (let m; (m = HEADER_FIELD_RE.exec(head)) !== null; ) {
    const k = m[1];
    if (k === 'created_at' && m[2] !== undefined) createdAt = m[2];
    else if (k === 'model' && m[2] !== undefined) model = m[2];
    else if (m[3] !== undefined) {
      const n = Number(m[3]);
      if (k === 'input_tokens') { inp = n; sawInp = true; } else if (k === 'output_tokens') { outp = n; sawOut = true; }
      else if (k === 'cache_read_tokens') { cap = n; sawCap = true; } else if (k === 'step_index') stepIndex = n;
    }
  }
  if (!createdAt || (!sawInp && !sawOut && !sawCap)) return null;
  if (!fullLine && (!sawInp || !sawOut || !sawCap || !model || stepIndex === null)) return null;
  const scanned = start + Buffer.byteLength(head, 'utf8');
  if (fullLine && scanned < end && (
    (!model && hasUnescaped(buf, B_MODEL, scanned, end)) || (stepIndex === null && hasUnescaped(buf, B_STEP, scanned, end)) ||
    (!sawInp && hasUnescaped(buf, B_INP, scanned, end)) || (!sawOut && hasUnescaped(buf, B_OUT, scanned, end)) || (!sawCap && hasUnescaped(buf, B_CAP, scanned, end))
  )) return null;
  return { createdAt, model, inp, outp, cap, stepIndex, explicitId: null };
}

function parseJsonEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const u = ev.chatModel?.usage, hasTop = ev.input_tokens != null || ev.output_tokens != null || ev.cache_read_tokens != null;
  return {
    createdAt: typeof ev.created_at === 'string' ? ev.created_at : null,
    inp: Number(hasTop ? ev.input_tokens || 0 : u?.inputTokens || 0), outp: Number(hasTop ? ev.output_tokens || 0 : u?.outputTokens || 0),
    cap: Number(hasTop ? ev.cache_read_tokens || 0 : u?.cacheReadTokens || 0),
    model: ev.chatModel?.model || ev.chatModel?.responseModel || ev.model || ev.modelId || '',
    explicitId: ev.callId || ev.responseId || u?.responseId || null, stepIndex: ev.step_index != null ? ev.step_index : null,
  };
}

function readExactRange(fd, start, length) {
  const out = Buffer.allocUnsafe(length);
  for (let off = 0; off < length; ) { const n = fs.readSync(fd, out, off, length - off, start + off); if (n <= 0) return out.subarray(0, off); off += n; }
  return out;
}

function parseTranscriptSlice(filePath, startOffset = 0, options = {}) {
  const buf = Buffer.isBuffer(options.sharedBuf) ? options.sharedBuf : Buffer.allocUnsafe(CHUNK_SIZE);
  const overlapBuf = Buffer.allocUnsafe(64), records = [];
  let firstDate = options.firstDate || null, lastIso = '', lastDateKey = null;
  let pos = Math.max(0, Number(startOffset) || 0), nextOffset = pos, bytesRead = 0, partialTail = false;
  let inLong = false, longStart = 0, longMode = null, longEv = null, longLastNonWs = 0, overlapLen = 0;

  const toDateKey = (iso) => (!iso ? null : (iso === lastIso ? lastDateKey : (lastIso = iso, lastDateKey = formatLocalDateKey(iso))));
  const noteDate = (dk) => { if (dk && (!firstDate || dk < firstDate)) firstDate = dk; };
  const emitEvent = (ev, lineOffset) => {
    if (!ev) return;
    const dateKey = toDateKey(ev.createdAt);
    noteDate(dateKey);
    if (ev.inp + ev.outp + ev.cap > 0 && dateKey) {
      records.push({ dateKey, modelKey: resolveModelKey(ev.model), inp: ev.inp, outp: ev.outp, cap: ev.cap, explicitId: ev.explicitId ? String(ev.explicitId) : null, stepIndex: ev.stepIndex, lineOffset });
    }
  };
  const parseLineBuf = (view, lineOff, strictJson) => {
    const len = view.length > 0 && view[view.length - 1] === 0x0d ? view.length - 1 : view.length;
    if (len === 0) return true;
    const slice = len === view.length ? view : view.subarray(0, len);
    if (strictJson) { try { emitEvent(parseJsonEvent(JSON.parse(slice.toString('utf8'))), lineOff); return true; } catch { return false; } }
    if (!hasTokenNeedle(slice, len)) { if (!firstDate && slice.includes(B_CREATED)) noteDate(toDateKey(extractCreatedAt(slice, len))); return true; }
    let ev = !hasFallbackNeedle(slice, len) ? parseFastHeader(slice, len, true) : null;
    if (!ev) { try { ev = parseJsonEvent(JSON.parse(slice.toString('utf8'))); } catch { return true; } }
    emitEvent(ev, lineOff);
    return true;
  };
  const streamLongSeg = (seg) => {
    for (let k = seg.length - 1; k >= 0; k--) if (!isWs(seg[k])) { longLastNonWs = seg[k]; break; }
    if (longMode === 'need-full') return;
    const check = longMode === 'skip' ? hasTokenNeedle : hasFallbackNeedle;
    if (overlapLen > 0) { const head = Math.min(seg.length, 32); seg.copy(overlapBuf, overlapLen, 0, head); if (check(overlapBuf, overlapLen + head)) { longMode = 'need-full'; return; } }
    if (check(seg, seg.length)) { longMode = 'need-full'; return; }
    overlapLen = Math.min(seg.length, 32);
    if (overlapLen > 0) seg.copy(overlapBuf, 0, seg.length - overlapLen, seg.length);
  };

  const fd = fs.openSync(filePath, 'r');
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0; ) {
      const chunkStart = pos; pos += n; bytesRead += n;
      for (let cursor = 0; cursor < n; ) {
        const nl = buf.indexOf(0x0a, cursor);
        if (nl === -1 || nl >= n) {
          const seg = buf.subarray(cursor, n);
          if (!inLong) {
            inLong = true; longStart = chunkStart + cursor; longLastNonWs = 0; overlapLen = 0; longEv = null;
            if (!hasTokenNeedle(seg, seg.length)) { longMode = 'skip'; if (!firstDate && seg.includes(B_CREATED)) noteDate(toDateKey(extractCreatedAt(seg, seg.length))); }
            else { longEv = !hasFallbackNeedle(seg, seg.length) ? parseFastHeader(seg, seg.length, false) : null; longMode = longEv ? 'fast' : 'need-full'; }
          }
          streamLongSeg(seg);
          break;
        }
        if (!inLong) parseLineBuf(buf.subarray(cursor, nl), chunkStart + cursor, false);
        else {
          if (nl > cursor) streamLongSeg(buf.subarray(cursor, nl));
          const lineLen = (chunkStart + nl) - longStart;
          if (longMode === 'fast' && longLastNonWs === 0x7d) emitEvent(longEv, longStart);
          else if (longMode !== 'skip' && lineLen > 0) parseLineBuf(readExactRange(fd, longStart, lineLen), longStart, false);
          inLong = false; longMode = null; longEv = null;
        }
        nextOffset = chunkStart + nl + 1; cursor = nl + 1;
      }
    }
    // INVARIANT: Trailing bytes without '\n' advance nextOffset only if they form complete valid JSON.
    if (inLong && pos > longStart) {
      const tailBuf = readExactRange(fd, longStart, pos - longStart);
      if (tailBuf.some((b) => !isWs(b))) { if (parseLineBuf(tailBuf, longStart, true)) nextOffset = pos; else partialTail = true; }
    }
  } finally { fs.closeSync(fd); }
  return { nextOffset, bytesRead, records, firstDate, partialTail };
}

function countConversationFiles(dir) {
  if (!dir) return 0;
  let names; try { names = fs.readdirSync(dir); } catch { return 0; }
  let count = 0;
  for (let i = 0; i < names.length; i++) if ((names[i].endsWith('.pb') || names[i].endsWith('.db')) && !COMPANION_SUFFIX_RE.test(names[i])) count++;
  return count;
}

function discoverTranscripts(dirs = {}) {
  const visitedDirs = new Set(), seenFiles = new Set(), transcripts = [], sep = path.sep;
  const stdSuffix = `${sep}.system_generated${sep}logs${sep}transcript.jsonl`;
  const pushFile = (p, source, stat) => { if (!seenFiles.has(p)) { seenFiles.add(p); transcripts.push({ path: p, source, stat }); } };
  const walk = (dir, source, depth) => {
    if (!dir || depth > MAX_WALK_DEPTH) return;
    let realDir, names;
    try { realDir = fs.realpathSync(dir); } catch { return; }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    try { names = fs.readdirSync(realDir); } catch { return; }
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (SKIP_DIRS.has(name)) continue;
      const full = `${realDir}${sep}${name}`;
      if (depth === 0) {
        const std = `${full}${stdSuffix}`, stStd = statNoThrow(std);
        if (stStd?.isFile()) { pushFile(std, source, stStd); continue; }
        const direct = `${full}${sep}transcript.jsonl`, stDir = statNoThrow(direct);
        if (stDir?.isFile()) { pushFile(direct, source, stDir); continue; }
      }
      let lst; try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isDirectory()) walk(full, source, depth + 1);
      else if (lst.isSymbolicLink()) {
        let target; try { target = fs.realpathSync(full); } catch { continue; }
        const st = statNoThrow(target);
        if (st?.isDirectory()) walk(target, source, depth + 1);
        else if (st?.isFile() && name === 'transcript.jsonl') pushFile(target, source, st);
      } else if (lst.isFile() && name === 'transcript.jsonl') pushFile(full, source, lst);
    }
  };
  walk(dirs.desktopBrainDir, 'desktop', 0);
  walk(dirs.cliBrainDir, 'cli', 0);
  return { transcripts, desktopConvFiles: countConversationFiles(dirs.desktopConvDir), cliConvFiles: countConversationFiles(dirs.cliConvDir) };
}

const addBucket = (map, key, inp, outp, cap, steps) => {
  const s = map[key] || (map[key] = [0, 0, 0, 0]);
  s[0] += inp; s[1] += outp; s[2] += cap; s[3] += steps;
};

function buildHeatmap52w(dailyMap = {}, now = new Date()) {
  const base = now instanceof Date ? now : new Date(now), cells = new Array(364);
  let maxTokens = 0;
  for (let i = 363; i >= 0; i--) {
    const date = formatLocalDateKey(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i)), rec = dailyMap[date];
    const tokens = typeof rec === 'number' ? rec : Number(rec?.total ?? rec?.totalTokens ?? 0) || 0;
    const steps = typeof rec === 'object' && rec ? Number(rec.steps) || 0 : 0;
    if (tokens > maxTokens) maxTokens = tokens;
    cells[363 - i] = { date, tokens, steps, level: 0 };
  }
  if (maxTokens > 0) {
    const sqrtMax = Math.sqrt(maxTokens);
    for (let i = 0; i < 364; i++) cells[i].level = cells[i].tokens > 0 ? Math.min(4, Math.max(1, Math.ceil((Math.sqrt(cells[i].tokens) / sqrtMax) * 4))) : 0;
  }
  return cells;
}

function applyRecords(entry, records, isFullScan) {
  const seenSteps = isFullScan ? new Set() : null;
  let explicitIds = entry.explicitRecs ? new Set(entry.explicitRecs.map((r) => r[0])) : null;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.explicitId) {
      if (!entry.explicitRecs) entry.explicitRecs = [];
      if (!explicitIds) explicitIds = new Set();
      if (explicitIds.has(r.explicitId)) continue;
      explicitIds.add(r.explicitId);
      entry.explicitRecs.push([r.explicitId, r.dateKey, r.modelKey, r.inp, r.outp, r.cap]);
      continue;
    }
    if (r.stepIndex !== null && Number.isInteger(r.stepIndex)) {
      if (seenSteps) { if (seenSteps.has(r.stepIndex)) continue; seenSteps.add(r.stepIndex); }
      else if (entry.maxStep !== undefined && r.stepIndex <= entry.maxStep) return false;
      if (entry.maxStep === undefined || r.stepIndex > entry.maxStep) entry.maxStep = r.stepIndex;
    }
    addBucket(entry.daily, r.dateKey, r.inp, r.outp, r.cap, 1);
    addBucket(entry.models, r.modelKey, r.inp, r.outp, r.cap, 1);
  }
  return true;
}

class IncrementalCollector {
  constructor(options = {}) {
    const base = options.dirs || resolveDataDirs(options);
    this.dirs = { ...base, desktopBrainDir: options.desktopBrainDir ?? base.desktopBrainDir, cliBrainDir: options.cliBrainDir ?? base.cliBrainDir, desktopConvDir: options.desktopConvDir ?? base.desktopConvDir, cliConvDir: options.cliConvDir ?? base.cliConvDir, stateDir: options.stateDir ?? base.stateDir };
    this.persistIndex = options.persistIndex !== false;
    this.indexPath = options.indexPath || path.join(this.dirs.stateDir, 'hakimi_index_v1.json');
    this.liveQuotaProvider = typeof options.liveQuotaProvider === 'function' ? options.liveQuotaProvider : null;
    this.sharedBuf = Buffer.allocUnsafe(CHUNK_SIZE);
    this.files = Object.create(null); this._epochs = Object.create(null); this._epoch = 0;
    this._cachedSnap = null; this._cachedSig = ''; this.loadedFromDisk = false;
    const saved = this.persistIndex ? safeReadJsonSync(this.indexPath, null) : null;
    if (saved?.version === INDEX_SCHEMA_VERSION && saved.files && typeof saved.files === 'object') { Object.setPrototypeOf(saved.files, null); this.files = saved.files; this.loadedFromDisk = Object.keys(this.files).length > 0; }
  }

  _scanFile(filePath, source, stat, prev) {
    let isTail = Boolean(prev && prev.ino === stat.ino && stat.size > prev.size && stat.size > prev.offset);
    let entry = isTail ? prev : { ino: stat.ino, size: 0, mtimeMs: 0, offset: 0, source, firstDate: null, daily: {}, models: {} };
    let slice = parseTranscriptSlice(filePath, isTail ? entry.offset : 0, { sharedBuf: this.sharedBuf, firstDate: entry.firstDate });
    if (isTail && !applyRecords(entry, slice.records, false)) {
      isTail = false; entry = { ino: stat.ino, size: 0, mtimeMs: 0, offset: 0, source, firstDate: null, daily: {}, models: {} };
      slice = parseTranscriptSlice(filePath, 0, { sharedBuf: this.sharedBuf });
      applyRecords(entry, slice.records, true);
    } else if (!isTail) applyRecords(entry, slice.records, true);
    if (slice.firstDate && (!entry.firstDate || slice.firstDate < entry.firstDate)) entry.firstDate = slice.firstDate;
    entry.ino = stat.ino; entry.size = stat.size; entry.mtimeMs = stat.mtimeMs; entry.offset = slice.nextOffset; entry.source = source;
    return { entry, isTail };
  }

  scan(options = {}) {
    const t0 = performance.now(), now = options.now instanceof Date ? options.now : (options.now ? new Date(options.now) : new Date());
    const { transcripts, desktopConvFiles, cliConvFiles } = discoverTranscripts(this.dirs), epoch = ++this._epoch;
    let dirty = false, scannedCount = 0, tailedCount = 0, cachedCount = 0, deskTr = 0, cliTr = 0;
    for (let i = 0; i < transcripts.length; i++) {
      const { path: filePath, source, stat } = transcripts[i];
      this._epochs[filePath] = epoch;
      if (source === 'cli') cliTr++; else deskTr++;
      const prev = this.files[filePath];
      if (prev && prev.ino === stat.ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) { if (prev.source !== source) { prev.source = source; dirty = true; } cachedCount++; continue; }
      try { const { entry, isTail } = this._scanFile(filePath, source, stat, prev); this.files[filePath] = entry; dirty = true; if (isTail) tailedCount++; else scannedCount++; } catch { /* Skip file removed mid-scan. */ }
    }
    for (const oldPath in this.files) if (this._epochs[oldPath] !== epoch) { delete this.files[oldPath]; delete this._epochs[oldPath]; dirty = true; }
    if (dirty && this.persistIndex) atomicWriteJsonSync(this.indexPath, { version: INDEX_SCHEMA_VERSION, updatedAt: new Date().toISOString(), files: this.files }, { backup: false });
    const desktopConversations = Math.max(deskTr, desktopConvFiles), cliConversations = Math.max(cliTr, cliConvFiles);
    const todayKey = formatLocalDateKey(now), sig = `${todayKey}|${desktopConversations}|${cliConversations}`;
    const scanMode = scannedCount > 0 && cachedCount === 0 ? 'cold' : (dirty ? 'incremental' : 'cached');
    const stats = { totalFiles: transcripts.length, scannedCount, tailedCount, cachedCount };
    let snap = !dirty && this._cachedSnap && this._cachedSig === sig
      ? { ...this._cachedSnap, updatedAt: now.toISOString(), scanMode, stats }
      : (this._cachedSig = sig, this._cachedSnap = this._aggregate({ now, todayKey, desktopConversations, cliConversations, scanMode, stats }));
    snap = { ...snap, scanMs: Number((performance.now() - t0).toFixed(2)) };
    const provider = typeof options.liveQuotaProvider === 'function' ? options.liveQuotaProvider : this.liveQuotaProvider;
    if (options.includeLive && provider) snap.liveQuota = provider();
    return snap;
  }

  _aggregate({ now, todayKey, desktopConversations, cliConversations, scanMode, stats }) {
    const dailyAll = Object.create(null), dailyDesktop = Object.create(null), dailyCli = Object.create(null), modelRaw = Object.create(null), globalIds = new Set();
    let firstUseDate = null;
    const addDaily = (map, dk, inp, outp, cap, steps) => { const r = map[dk] || (map[dk] = { total: 0, input: 0, output: 0, cache: 0, steps: 0 }); r.input += inp; r.output += outp; r.cache += cap; r.total += inp + outp + cap; r.steps += steps; };
    for (const k in this.files) {
      const e = this.files[k];
      if (!e?.daily || !e.models) continue;
      if (e.firstDate && (!firstUseDate || e.firstDate < firstUseDate)) firstUseDate = e.firstDate;
      const srcMap = e.source === 'cli' ? dailyCli : dailyDesktop;
      for (const dk in e.daily) { const v = e.daily[dk]; if (!firstUseDate || dk < firstUseDate) firstUseDate = dk; addDaily(srcMap, dk, v[0], v[1], v[2], v[3]); addDaily(dailyAll, dk, v[0], v[1], v[2], v[3]); }
      for (const mk in e.models) { const v = e.models[mk]; addBucket(modelRaw, mk, v[0], v[1], v[2], v[3]); }
      if (e.explicitRecs) for (let i = 0; i < e.explicitRecs.length; i++) {
        const [id, dk, mk, inp, outp, cap] = e.explicitRecs[i];
        if (globalIds.has(id)) continue;
        globalIds.add(id); if (!firstUseDate || dk < firstUseDate) firstUseDate = dk;
        addDaily(srcMap, dk, inp, outp, cap, 1); addDaily(dailyAll, dk, inp, outp, cap, 1); addBucket(modelRaw, mk, inp, outp, cap, 1);
      }
    }
    const monthPrefix = todayKey.slice(0, 7), yearPrefix = todayKey.slice(0, 4), dailyMap = {}, byModel = {};
    let grandTotalTokens = 0, totalInputTokens = 0, totalOutputTokens = 0, totalCacheTokens = 0, totalSteps = 0;
    let todayTokens = 0, monthTokens = 0, yearTokens = 0, currentMonthInput = 0, currentMonthOutput = 0, currentMonthCache = 0;
    for (const dk of Object.keys(dailyAll).sort()) {
      const v = dailyAll[dk]; dailyMap[dk] = v;
      grandTotalTokens += v.total; totalInputTokens += v.input; totalOutputTokens += v.output; totalCacheTokens += v.cache; totalSteps += v.steps;
      if (dk === todayKey) todayTokens += v.total;
      if (dk.startsWith(monthPrefix)) { monthTokens += v.total; currentMonthInput += v.input; currentMonthOutput += v.output; currentMonthCache += v.cache; }
      if (dk.startsWith(yearPrefix)) yearTokens += v.total;
    }
    for (const [mk, v] of Object.entries(modelRaw).sort((a, b) => (b[1][0] + b[1][1] + b[1][2]) - (a[1][0] + a[1][1] + a[1][2]))) {
      const cm = computeCacheMetrics({ inputTokens: v[0], outputTokens: v[1], cacheReadTokens: v[2] });
      byModel[mk] = { model: mk, vendor: detectModelVendor(mk), product: groupModelProduct(mk), input: v[0], output: v[1], cache: v[2], total: cm.totalTokens, steps: v[3], cacheHitRate: cm.cacheHitRate };
    }
    const cmAll = computeCacheMetrics({ inputTokens: totalInputTokens, outputTokens: totalOutputTokens, cacheReadTokens: totalCacheTokens });
    const summary = {
      grandTotalTokens, totalInputTokens, totalOutputTokens, totalCacheTokens, todayTokens, monthTokens, yearTokens,
      currentMonthInput, currentMonthOutput, currentMonthCache, totalSteps, totalConversations: desktopConversations + cliConversations,
      desktopConversations, cliConversations, activeDaysCount: Object.keys(dailyMap).length,
      cacheHitRate: cmAll.cacheHitRate, cacheHitRatePct: Number((cmAll.cacheHitRate * 100).toFixed(1)), firstUseDate,
    };
    return { updatedAt: now.toISOString(), scanMs: 0, scanMode, stats, summary, dailyMap, dailyMapBySource: { desktop: { ...dailyDesktop }, cli: { ...dailyCli } }, heatmap52w: buildHeatmap52w(dailyMap, now), byModel };
  }
}

const collectSnapshot = (options = {}) => new IncrementalCollector(options).scan(options);
module.exports = { IncrementalCollector, collectSnapshot, buildHeatmap52w, parseTranscriptSlice, discoverTranscripts };
