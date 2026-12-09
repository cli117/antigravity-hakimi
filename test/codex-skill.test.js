'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const installer = path.join(root, 'scripts', 'codex-skill.js');
const runner = path.join(root, 'skills', 'hakimi-codex', 'delegate.cjs');
const id = '11111111-2222-3333-4444-555555555555';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi codex 测试-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cli = path.join(cwd, 'mock codex');
  const run = (script, args, input = '') => spawnSync(process.execPath, [script, ...args], {
    cwd, input, encoding: 'utf8',
    env: { ...process.env, HOME: cwd, HAKIMI_CODEX_BIN: cli },
  });
  return { cwd, cli, run };
}

test('optional skill installation is independent of the checkout and protects local edits', t => {
  const { cwd, run } = fixture(t);
  const dir = path.join(cwd, '.gemini', 'config', 'skills', 'hakimi-codex');
  const skill = path.join(dir, 'SKILL.md');
  for (const action of ['install', 'install', 'uninstall', 'uninstall', 'install']) {
    const result = run(installer, [action]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(skill), action === 'install');
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 'delegate.cjs')), fs.readFileSync(runner));
  fs.writeFileSync(skill, 'local edits');
  for (const action of ['install', 'uninstall']) {
    assert.notEqual(run(installer, [action]).status, 0);
    assert.equal(fs.readFileSync(skill, 'utf8'), 'local edits');
  }
});

test('delegation preserves stdin and cwd, defaults to read-only and resumes only the named session', t => {
  const { cwd, cli, run } = fixture(t);
  fs.writeFileSync(cli, `#!/usr/bin/env node
    const fs = require('node:fs');
    fs.writeFileSync('received.json', JSON.stringify({ args: process.argv.slice(2), task: fs.readFileSync(0, 'utf8') }));
    console.log(JSON.stringify({ type: 'thread.started', thread_id: '${id}' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'private-output' } }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
  `, { mode: 0o700 });
  const task = '检查空输入\n$(touch unwanted) "quoted" --write';
  for (const [args, mode, tail] of [
    [[], 'read-only', ['-']],
    [['--write', '--resume', id], 'workspace-write', ['resume', id, '-']],
    [['--resume', id], 'read-only', ['resume', id, '-']],
  ]) {
    const result = run(runner, args, task);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().replace(/(hakimi-codex started [\da-f-]+) \d+/, '$1'), `session ${id}\nhakimi-codex started ${id}\ndone\nhakimi-codex completed ${id}`);
    const received = JSON.parse(fs.readFileSync(path.join(cwd, 'received.json'), 'utf8'));
    assert.equal(received.task, task);
    assert.deepEqual(received.args, ['exec', '--json', '--sandbox', mode, '-c', 'approval_policy="never"', ...tail]);
    assert.equal(fs.existsSync(path.join(cwd, 'unwanted')), false);
  }
});

test('invalid input never launches Codex and failed or interrupted turns cannot report success', t => {
  const { cwd, cli, run } = fixture(t);
  fs.writeFileSync(cli, '#!/bin/sh\ntouch launched\n', { mode: 0o700 });
  for (const [args, input] of [[[], '  '], [['--resume', '--last'], 'task'], [['--unknown'], 'task']]) {
    assert.notEqual(run(runner, args, input).status, 0);
  }
  assert.equal(fs.existsSync(path.join(cwd, 'launched')), false);
  for (const body of [
    'exit 2',
    'echo \'{"type":"turn.started"}\'',
    'echo \'{"type":"turn.completed"}\'',
    'echo \'{"type":"turn.failed","error":{"message":"failed"}}\'',
  ]) {
    fs.writeFileSync(cli, '#!/bin/sh\n' + body + '\n');
    assert.notEqual(run(runner, [], 'task').status, 0);
  }
});
