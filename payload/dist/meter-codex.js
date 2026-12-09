'use strict';

// Read existing codex exec history over a private stdio pipe. Never start or resume a turn.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const clip = (value, limit) => typeof value !== 'string' ? '' :
  value.length > limit ? value.slice(0, limit) + '…' : value;
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";

function findCli() {
  const candidates = process.env.HAKIMI_CODEX_BIN ? [process.env.HAKIMI_CODEX_BIN] : [
    ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map(dir => path.join(dir, 'codex')),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    '/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(os.homedir(), '.local/bin/codex'),
  ];
  for (const file of candidates) {
    if (!path.isAbsolute(file)) continue;
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  throw new Error('missingCli');
}

// Reuse the reader while a panel is visible. Expire idle processes, including after a window closes.
let reader;
function connect(cli) {
  if (reader) return reader;
  const child = spawn(cli, ['app-server', '--stdio'], {
    cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map();
  let nextId = 0;
  let timer;
  let buffer = '';
  let closed = false;
  function stop(reason = 'unavailable') {
    if (closed) return;
    closed = true;
    reader = null;
    clearTimeout(timer);
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(new Error(reason));
    }
    pending.clear();
    child.stdin.destroy();
    child.kill();
  }
  function arm() {
    clearTimeout(timer);
    if (pending.size) return;
    timer = setTimeout(() => stop(), 20000);
    timer.unref();
  }
  child.on('error', () => stop());
  child.on('exit', () => stop());
  child.stdin.on('error', () => stop());
  child.stdout.on('error', () => stop());
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      if (end > 16 * 1024 * 1024) return stop('tooLarge');
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const request = pending.get(msg?.id);
      if (!request || msg.method) continue;
      clearTimeout(request.timeout);
      pending.delete(msg.id);
      if (msg.error) request.reject(new Error('unavailable'));
      else request.resolve(msg.result);
      arm();
    }
    if (buffer.length > 16 * 1024 * 1024) stop('tooLarge');
  });
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  function call(method, params) {
    if (closed || pending.size >= 12) return Promise.reject(new Error('unavailable'));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timeout = setTimeout(() => stop(), 12000);
      pending.set(id, { resolve, reject, timeout });
      arm();
      send({ id, method, params });
    });
  }
  const ready = call('initialize', { clientInfo: { name: 'hakimi', version: '1.0.0' } })
    .then(() => send({ method: 'initialized', params: {} }))
    .catch(err => { stop(); throw err; });
  reader = async (method, params) => { await ready; return call(method, params); };
  return reader;
}

function summarizeTurn(turn, cwd) {
  let task = '', reply = '', commands = 0, failedCommands = 0;
  const files = new Set();
  for (const item of turn.items || []) {
    if (item.type === 'userMessage') {
      task = (item.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    } else if (item.type === 'agentMessage' && item.text) {
      reply = item.text;
    } else if (item.type === 'commandExecution') {
      commands++;
      if (item.status === 'failed' || (item.exitCode != null && item.exitCode !== 0)) failedCommands++;
    } else if (item.type === 'fileChange' && item.status === 'completed') {
      for (const change of item.changes || []) {
        const file = change.path;
        if (typeof file === 'string') files.add(path.isAbsolute(file) ? path.relative(cwd, file) : file);
      }
    }
  }
  return {
    id: turn.id, status: turn.status, startedAt: turn.startedAt, durationMs: turn.durationMs,
    task: clip(task, 4000), reply: clip(reply, 10000), commands, failedCommands,
    files: [...files].slice(0, 40).map(file => clip(file, 300)), fileCount: files.size,
  };
}

async function readSessions(cwd, options = {}, deps = {}) {
  const cli = deps.cli || findCli();
  const call = deps.call || connect(cli);
  // The main process supplies links from this conversation. Never use a renderer
  // ID as a lookup key until it matches a verified link or a project listing.
  const links = options.links;
  const scope = links ? { includedThreadIds: links.map(link => link.id) } : { cwd };
  const list = await call('thread/list', {
    ...scope, sourceKinds: ['exec'], sortKey: 'updated_at', limit: 50, useStateDbOnly: true,
  });
  const rows = list.data.filter(row => row.source === 'exec' && ID.test(row.id) &&
    typeof row.cwd === 'string' && path.isAbsolute(row.cwd) && (links ? scope.includedThreadIds.includes(row.id) : row.cwd === cwd));
  const sessions = rows.map(row => ({
    id: row.id, title: clip(row.name || row.preview, 100), updatedAt: row.updatedAt, model: clip(row.model, 80),
  }));
  if (links) {
    // A new exec session may announce its ID before Codex has indexed the first turn.
    for (const link of links) {
      if (!sessions.some(row => row.id === link.id)) sessions.push({ id: link.id });
    }
    sessions.sort((a, b) => scope.includedThreadIds.indexOf(a.id) - scope.includedThreadIds.indexOf(b.id));
  }
  const selected = sessions.find(row => row.id === options.id) || (links || !options.id ? sessions[0] : null);
  if (!selected) return { cwd, sessions, selected: null, turns: [] };
  const phase = links?.find(link => link.id === selected.id)?.phase || '';
  cwd = rows.find(row => row.id === selected.id)?.cwd;
  if (!cwd) return { sessions, selected: selected.id, phase, turns: [], detailError: 'indexing' };
  const limit = Math.min(30, Math.max(1, Number.isInteger(options.limit) ? options.limit : 6));
  const detail = {
    cwd, sessions, selected: selected.id, phase,
    resume: 'cd -- ' + quote(cwd) + ' && ' + quote(cli) + ' resume ' + selected.id,
  };
  try {
    const page = await call('thread/turns/list', {
      threadId: selected.id, sortDirection: 'desc', itemsView: 'full', limit,
    });
    const turns = page.data.map(turn => summarizeTurn(turn, cwd));
    // A separate app-server reconstructs an unfinished exec rollout as
    // interrupted. Only correct the newest turn while its delegate is alive.
    if (phase === 'inProgress' && turns[0]?.status === 'interrupted') turns[0].status = 'inProgress';
    return {
      ...detail, turns,
      more: Boolean(page.nextCursor) && limit < 30,
    };
  } catch (err) {
    // Keep the picker and resume command usable even when one rollout cannot be displayed.
    return { ...detail, turns: [], detailError: err.message === 'tooLarge' ? 'tooLarge' : 'unavailable' };
  }
}

module.exports = { readSessions };
