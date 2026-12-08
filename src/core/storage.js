'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function resolveDataDirs(options = {}) {
  const opts = options || {};
  const homeDir = opts.homeDir || os.homedir();
  const geminiDir = opts.geminiDir || path.join(homeDir, '.gemini');
  const platform = opts.platform || process.platform;
  const defaultState = platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'hakimi-meter')
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'hakimi-meter')
      : path.join(process.env.XDG_STATE_HOME || path.join(homeDir, '.local', 'state'), 'hakimi-meter');
  const stateDir = opts.stateDir || process.env.HAKIMI_STATE_DIR || defaultState;
  return {
    homeDir, geminiDir, stateDir,
    desktopBrainDir: path.join(geminiDir, 'antigravity', 'brain'),
    cliBrainDir: path.join(geminiDir, 'antigravity-cli', 'brain'),
    desktopConvDir: path.join(geminiDir, 'antigravity', 'conversations'),
    cliConvDir: path.join(geminiDir, 'antigravity-cli', 'conversations'),
  };
}

function unlinkQuiet(filePath) {
  try { fs.unlinkSync(filePath); } catch (err) { if (err && err.code !== 'ENOENT') throw err; }
}

function writeTempFsyncSync(targetPath, buf, mode) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
  let ok = false;
  try {
    for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    ok = true;
  } finally {
    fs.closeSync(fd);
    if (!ok) unlinkQuiet(tmpPath);
  }
  return tmpPath;
}

function renameWithRetry(src, dst) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      // SAFETY: Windows AV/indexer locks can trigger transient EPERM/EBUSY on atomic rename.
      if (!err || (err.code !== 'EPERM' && err.code !== 'EBUSY') || attempt >= 3) throw err;
      Atomics.wait(SLEEP_BUF, 0, 0, 15 * (attempt + 1));
    }
  }
}

function tryReadJsonFile(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (err) {
    return { ok: false, corrupt: !(err && err.code === 'ENOENT'), raw: null, data: null };
  }
  if (!raw || !raw.trim()) return { ok: false, corrupt: true, raw, data: null };
  try {
    const data = JSON.parse(raw);
    return data === null ? { ok: false, corrupt: true, raw, data: null } : { ok: true, corrupt: false, raw, data };
  } catch (err) {
    return { ok: false, corrupt: true, raw, data: null, error: err };
  }
}

function atomicWriteJsonSync(filePath, data, options = {}) {
  if (!filePath || typeof filePath !== 'string') throw new TypeError('atomicWriteJsonSync requires filePath');
  const opts = options || {};
  const mode = opts.mode ?? 0o600;
  const json = opts.pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data);
  if (typeof json !== 'string') throw new TypeError('atomicWriteJsonSync: data is not JSON-serializable');
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = writeTempFsyncSync(filePath, Buffer.from(json, 'utf8'), mode);
  let renamed = false;
  try {
    // INVARIANT: Atomically snapshot last valid primary to .bak before replacing primary.
    if (opts.backup !== false) {
      const prev = tryReadJsonFile(filePath);
      if (prev.ok) {
        const bakPath = `${filePath}.bak`;
        const bakTmp = writeTempFsyncSync(bakPath, Buffer.from(prev.raw, 'utf8'), mode);
        let bakDone = false;
        try { renameWithRetry(bakTmp, bakPath); bakDone = true; } finally { if (!bakDone) unlinkQuiet(bakTmp); }
      }
    }
    renameWithRetry(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) unlinkQuiet(tmpPath);
  }
}

function safeReadJsonDetailed(filePath, fallback = null) {
  if (!filePath || typeof filePath !== 'string') return { data: fallback, recovered: false, corrupt: false, source: 'fallback' };
  const primary = tryReadJsonFile(filePath);
  if (primary.ok) return { data: primary.data, recovered: false, corrupt: false, source: 'primary' };
  const backup = tryReadJsonFile(`${filePath}.bak`);
  if (backup.ok) return { data: backup.data, recovered: true, corrupt: primary.corrupt, source: 'backup' };
  return { data: fallback, recovered: false, corrupt: primary.corrupt, source: 'fallback' };
}

function safeReadJsonSync(filePath, fallback = null) {
  return safeReadJsonDetailed(filePath, fallback).data;
}

module.exports = { resolveDataDirs, atomicWriteJsonSync, safeReadJsonDetailed, safeReadJsonSync };
