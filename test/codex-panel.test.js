'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readSessions } = require('../payload/dist/meter-codex');
const { handleCodexSessions } = require('../payload/dist/meter-main');
const { PAYLOAD_FILES } = require('../payload/dist/hakimi-asar-packer');

const id = 'abcde123-1234-1234-1234-123456789abc';
const other = 'abcde123-1234-1234-1234-123456789def';
const cwd = "/work/Kit's demo";
const cli = '/Applications/Example CLI/codex';
const row = { cwd, id, source: 'exec', preview: 'test', model: 'example', updatedAt: 42 };

test('Codex history reads only project exec sessions and summarizes public turn items', async () => {
  assert.ok(PAYLOAD_FILES.includes('meter-codex.js'));
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/list') return { data: [
      row, { ...row, id: other, cwd: '/unrelated' }, { ...row, source: 'cli' },
      { ...row, id: 'invalid; exit' },
    ] };
    return { nextCursor: 'older', data: [{ id: 'turn', status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: '<img onerror=alert(1)>' }] },
      { type: 'reasoning', text: 'private' },
      { type: 'agentMessage', text: 'working' },
      { type: 'commandExecution', command: 'private', exitCode: 1, aggregatedOutput: 'private' },
      { type: 'fileChange', status: 'completed', changes: [{ path: cwd + '/a.js', diff: 'private' }] },
      { type: 'fileChange', status: 'failed', changes: [{ path: 'private' }] },
      { type: 'agentMessage', text: 'done' },
    ] }] };
  };
  const result = await readSessions(cwd, {}, { cli, call });
  assert.deepEqual(calls.map(([key]) => key), ['thread/list', 'thread/turns/list']);
  assert.equal(calls[0][1].cwd, cwd);
  assert.deepEqual(calls[0][1].sourceKinds, ['exec']);
  assert.deepEqual(calls[1][1], { threadId: id, limit: 6, itemsView: 'full', sortDirection: 'desc' });
  assert.deepEqual(result.sessions.map(s => s.id), [id]);
  assert.equal(result.selected, id);
  assert.equal(result.resume, "cd -- '/work/Kit'\\''s demo' && '/Applications/Example CLI/codex' resume " + id);
  assert.equal(result.more, true);
  assert.equal(result.turns[0].reply, 'done');
  assert.equal(result.turns[0].task, '<img onerror=alert(1)>');
  assert.equal(result.turns[0].failedCommands, 1);
  assert.deepEqual(result.turns[0].files, ['a.js']);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const denied = await readSessions(cwd, { id: other }, { cli, call });
  assert.equal(denied.selected, null);
  assert.deepEqual(denied.turns, []);
  assert.equal(calls.length, 3);
});

test('Codex history caps the requested window and keeps resume available for an oversized turn', async () => {
  const result = await readSessions(cwd, { limit: 999 }, { cli, call: async (method, params) => {
    if (method === 'thread/list') return { data: [row] };
    assert.equal(params.limit, 30);
    throw new Error('tooLarge');
  } });
  assert.equal(result.detailError, 'tooLarge');
  assert.ok(result.resume.endsWith(id));
});

test('Codex IPC rejects foreign frames and SSH, ignores renderer paths, and never falls back to home', async () => {
  let reads = 0;
  const event = { sender: {} };
  const deps = {
    isLocalMainFrameSender: () => new URL('https://127.0.0.1/c/' + id),
    getRemoteBackendForSender: () => null,
    callRpc: async () => ({}),
    runner: { resolveConversationCwd: async args => {
      assert.equal(args.cascadeId, id);
      assert.equal(args.cwd, undefined);
      return { ok: true, cwd: '/home', cwdSource: 'home' };
    } },
    readSessions: async () => { reads++; return {}; },
  };
  for (const override of [{ isLocalMainFrameSender: () => null }, { getRemoteBackendForSender: () => ({}) }]) {
    assert.equal((await handleCodexSessions(event, {}, { ...deps, ...override })).ok, false);
  }
  assert.equal((await handleCodexSessions(event, { cwd: '/secret', cascadeId: other }, deps)).error, 'noWorkspace');
  assert.equal(reads, 0);
});

test('a native folder override is scoped to its window and route and can return to the workspace', async () => {
  let route = id;
  const event = { sender: {} };
  const deps = {
    isLocalMainFrameSender: () => new URL('https://127.0.0.1/c/' + route),
    getRemoteBackendForSender: () => null,
    callRpc: async () => ({}),
    runner: { resolveConversationCwd: async () => ({ ok: true, cwd: '/default', cwdSource: 'workspace' }) },
    dialog: { showOpenDialog: async () => ({ filePaths: [cwd] }) },
    readSessions: async folder => ({ cwd: folder }),
  };
  const read = (action, e = event) => handleCodexSessions(e, { action, cwd: '/ignored' }, deps);
  assert.deepEqual(await read('choose'), { ok: true, manual: true, cwd });
  assert.equal((await read()).cwd, cwd);
  assert.equal((await read('', { sender: {} })).cwd, '/default');
  assert.equal((await read('follow')).cwd, '/default');
  await read('choose');
  route = other;
  assert.equal((await read()).cwd, '/default');
  deps.dialog.showOpenDialog = async () => ({ canceled: true });
  assert.equal((await read('choose')).error, 'cancelled');
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findDelegations } = require('../payload/dist/meter-codex-links');

function records(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-links-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  function write(chat, file, data) {
    const dest = path.join(dir, 'brain', chat, '.system_generated', file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    return dest;
  }
  return { dir, write };
}

test('bindings follow the calling chat, update while a task runs, and deduplicate resumed turns', async t => {
  const { dir, write } = records(t);
  const start = key => 'session ' + key + '\r\nhakimi-codex started ' + key + ' ' + process.pid + '\r\n';
  const invocation = step => JSON.stringify({
    source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: step - 1,
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'cd /work && /opt/bin/node "$HOME/skills/hakimi-codex/delegate.cjs" --write' } }],
  });
  write(id, 'logs/transcript.jsonl', [2, 9, 11].map(invocation).join('\n'));
  write(other, 'logs/transcript.jsonl', invocation(99));
  write(other, 'tasks/task-99.log', start(other));
  assert.deepEqual(await findDelegations(id, dir), []);
  const log = write(id, 'tasks/task-2.log', start(id));
  assert.deepEqual(await findDelegations(id, dir), [{ id, phase: 'inProgress' }]);
  fs.appendFileSync(log, 'x'.repeat(5000) + '\nhakimi-codex completed ' + id + '\n');
  assert.deepEqual(await findDelegations(id, dir), [{ id, phase: 'completed' }]);
  write(id, 'steps/9/output.txt', 'Command exited with code 0.\n\nCommand output:\n' + start(other));
  write(id, 'tasks/task-11.log', start(id) + 'hakimi-codex failed ' + id + '\nerror from stderr\n');
  assert.deepEqual(await findDelegations(id, dir), [{ id, phase: 'failed' }, { id: other, phase: 'inProgress' }]);
  assert.deepEqual(await findDelegations('../' + other, dir), []);
});

test('legacy session lines require a matching delegate invocation, and symlinks and pasted IDs are ignored', async t => {
  const { dir, write } = records(t);
  const target = write(other, 'tasks/task-1.log', 'session ' + other + '\nhakimi-codex started ' + other);
  const local = write(id, 'tasks/task-2.log', 'session ' + id + '\r\n');
  write(id, 'tasks/task-3.log', 'session ' + other + '\n');
  fs.symlinkSync(target, path.join(path.dirname(local), 'task-4.log'));
  const log = write(id, 'logs/transcript.jsonl', JSON.stringify({
    source: 'USER', step_index: 3, content: 'hakimi-codex/delegate.cjs session ' + other,
  }) + '\n');
  assert.deepEqual(await findDelegations(id, dir), []);
  fs.appendFileSync(log, JSON.stringify({
    source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 1,
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'node "$HOME/skills/hakimi-codex/delegate.cjs"' } }],
  }) + '\n');
  assert.deepEqual(await findDelegations(id, dir), [{ id, phase: '' }]);
});

test('projectless IPC uses only the current route and verifies linked exec IDs across project folders', async () => {
  const called = [];
  const omitted = 'abcde123-1234-1234-1234-123456789aaa';
  const deps = {
    isLocalMainFrameSender: () => new URL('https://127.0.0.1/c/' + other + '?project=outside-of-project'),
    getRemoteBackendForSender: () => null,
    findDelegations: async chat => {
      assert.equal(chat, other);
      return [{ id: other, phase: 'inProgress' }, { id, phase: 'completed' }];
    },
    readSessions: (folder, opts) => readSessions(folder, opts, { cli, call: async (method, params) => {
      if (method === 'thread/list') {
        assert.deepEqual(params.includedThreadIds, [other, id]);
        assert.equal(params.cwd, undefined);
        return { data: [row, { ...row, id: omitted }, { ...row, id: other, cwd: '/another' }] };
      }
      called.push(params.threadId);
      return { data: [] };
    } }),
  };
  const event = { sender: {} };
  const result = await handleCodexSessions(event, { id: omitted, links: [{ id: omitted }] }, deps);
  assert.equal(result.linked, true);
  assert.deepEqual(result.sessions.map(s => s.id), [other, id]);
  assert.equal(result.selected, other);
  assert.equal(result.cwd, '/another');
  assert.equal(result.phase, 'inProgress');
  assert.equal((await handleCodexSessions(event, { id }, deps)).cwd, cwd);
  assert.deepEqual(called, [other, id]);
});

test('new delegation exposes its ID while waiting for the Codex index, without opening another thread', async () => {
  const result = await readSessions(null, { links: [{ id, phase: 'inProgress' }] }, { cli, call: async method => {
    assert.equal(method, 'thread/list');
    return { data: [{ ...row, id: other }] };
  } });
  assert.equal(result.selected, id);
  assert.equal(result.detailError, 'indexing');
  assert.equal(result.resume, undefined);
  assert.deepEqual(result.turns, []);
});

test('only a live delegate corrects the spurious interruption on the newest exec turn', async () => {
  const call = async method => method === 'thread/list' ? { data: [row] } : {
    data: [{ id: 'new', status: 'interrupted' }, { id: 'old', status: 'interrupted' }],
  };
  for (const phase of ['inProgress', 'unknown', 'failed', '']) {
    const result = await readSessions(null, { links: [{ id, phase }] }, { cli, call });
    assert.deepEqual(result.turns.map(t => t.status), [
      phase === 'inProgress' ? 'inProgress' : 'interrupted', 'interrupted',
    ]);
  }
});

test('a lost wrapper is not reported as running and a forged marker in another command is ignored', async t => {
  const { dir, write } = records(t);
  write(id, 'logs/transcript.jsonl', JSON.stringify({
    source: 'MODEL', type: 'GENERIC', step_index: 8,
    content: 'Tool is running as a background task with task id: ' + id +
      '/task-8\nTask Description: node /skills/hakimi-codex/delegate.cjs',
  }));
  write(id, 'tasks/task-8.log', 'session ' + id + '\nhakimi-codex started ' + id + ' 999999999\n');
  write(id, 'tasks/task-9.log', 'session ' + other + '\nhakimi-codex started ' + other + ' ' + process.pid);
  assert.deepEqual(await findDelegations(id, dir), [{ id, phase: 'unknown' }]);
});
