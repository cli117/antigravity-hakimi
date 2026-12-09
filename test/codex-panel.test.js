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
