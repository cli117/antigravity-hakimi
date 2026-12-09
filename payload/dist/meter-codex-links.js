'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const io = fs.promises;
const stepCache = new Map();

// Never follow links out of the conversation or open special files as logs.
async function openRecord(root, relative) {
  const file = path.join(root, relative);
  if (await io.realpath(file) !== file) throw new Error('Unexpected conversation path');
  const handle = await io.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Expected regular file');
    return { handle, stat };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

function invokesDelegate(command) {
  if (typeof command !== 'string') return false;
  // CommandLine can be JSON-encoded. Match the invocation, never the heredoc body.
  if (command.startsWith('"')) {
    try { command = JSON.parse(command); } catch {}
  }
  if (typeof command !== 'string') return false;
  const invocation = command.split('<<', 1)[0];
  return /(?:^|[;&|\n])\s*["']?(?:[^\s"']*\/)?node["']?\s+(?:"[^"\n]*|[^\s"'\n]*|'[^'\n]*)hakimi-codex\/delegate\.cjs(?:["'\s]|$)/.test(invocation);
}

// Read only the current chat. Cache step numbers, never transcript text. Long
// tasks get their own task record, short commands may have only a step output.
async function delegationSteps(root, cascadeId) {
  const { handle, stat } = await openRecord(root, 'logs/transcript.jsonl');
  try {
    const signature = [stat.ino, stat.size, stat.mtimeMs].join('/');
    const cached = stepCache.get(root);
    if (cached?.signature === signature) return cached.steps;
    const found = new Set();
    for await (const line of handle.readLines({ autoClose: false })) {
      if (!line.includes('delegate.cjs')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.source !== 'MODEL' || !Number.isSafeInteger(row.step_index)) continue;
      if (row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
        row.tool_calls.forEach((tool, i) => {
          if (tool?.name === 'run_command' && invokesDelegate(tool.args?.CommandLine)) found.add(row.step_index + i + 1);
        });
      }
      if (row.type === 'GENERIC' && typeof row.content === 'string') {
        const prefix = 'Tool is running as a background task with task id: ' + cascadeId + '/task-' + row.step_index + '\nTask Description: ';
        const offset = row.content.indexOf(prefix);
        if (offset >= 0 && invokesDelegate(row.content.slice(offset + prefix.length))) found.add(row.step_index);
      }
    }
    const steps = [...found].sort((a, b) => b - a).slice(0, 100);
    if (stepCache.size >= 32) stepCache.delete(stepCache.keys().next().value);
    stepCache.set(root, { signature, steps });
    return steps;
  } finally { await handle.close(); }
}

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  // Signal 0 checks existence without sending a signal to the process.
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function readLink(root, file) {
  const { handle, stat } = await openRecord(root, file);
  try {
    const slice = async (size, offset) => {
      const buf = Buffer.alloc(Math.min(size, stat.size));
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      return buf.toString('utf8', 0, bytesRead).replace(/\r/g, '');
    };
    const head = (await slice(1024, 0)).replace(/^Command exited with code \d+\.\n+Command output:\n/, '');
    const [first, marker = ''] = head.trimStart().split('\n');
    const id = first.startsWith('session ') ? first.slice(8) : '';
    if (!ID.test(id)) return null;
    // Older installations printed just the session line. The invocation was
    // already verified above, so the same history works without another run.
    const start = 'hakimi-codex started ' + id;
    if (marker !== start && !marker.startsWith(start + ' ')) return { id, phase: '' };
    const tail = (await slice(2048, Math.max(0, stat.size - 2048))).split('\n');
    if (tail.includes('hakimi-codex completed ' + id)) return { id, phase: 'completed' };
    if (tail.includes('hakimi-codex failed ' + id)) return { id, phase: 'failed' };
    return { id, phase: running(Number(marker.slice(start.length))) ? 'inProgress' : 'unknown' };
  } finally { await handle.close(); }
}

async function findDelegations(cascadeId, agDir = process.env.AG_DIR || path.join(os.homedir(), '.gemini', 'antigravity')) {
  if (!ID.test(cascadeId)) return [];
  const base = await io.realpath(path.join(agDir, 'brain')).catch(() => null);
  if (!base) return [];
  const root = path.join(base, cascadeId, '.system_generated');
  const steps = await delegationSteps(root, cascadeId).catch(() => []);
  const linked = new Map();
  for (const step of steps) {
    const link = await readLink(root, 'tasks/task-' + step + '.log').catch(() => null) ||
      await readLink(root, 'steps/' + step + '/output.txt').catch(() => null);
    if (link && !linked.has(link.id)) linked.set(link.id, link);
    if (linked.size === 50) break;
  }
  return [...linked.values()];
}

module.exports = { findDelegations };
