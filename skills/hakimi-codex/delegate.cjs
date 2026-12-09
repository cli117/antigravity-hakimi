#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { parseArgs } = require('node:util');

const sessionId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function findCodex() {
  const candidates = process.env.HAKIMI_CODEX_BIN ? [process.env.HAKIMI_CODEX_BIN] : [
    ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute).map(dir => path.join(dir, 'codex')),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];
  for (const file of candidates) {
    if (!path.isAbsolute(file)) continue;
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  throw new Error('找不到 Codex CLI。请安装并登录，或将 HAKIMI_CODEX_BIN 设为可执行文件的绝对路径。');
}

async function main() {
  const { values: { write, resume } } = parseArgs({
    options: { write: { type: 'boolean' }, resume: { type: 'string' } },
  });
  if (resume !== undefined && !sessionId.test(resume)) throw new Error('--resume 需要本次任务的完整会话编号');
  if (process.stdin.isTTY) throw new Error('请从标准输入传入任务正文');
  const prompt = fs.readFileSync(0, 'utf8');
  if (!prompt.trim()) throw new Error('任务正文不能为空');

  const mode = write ? 'workspace-write' : 'read-only';
  const args = ['exec', '--json', '--sandbox', mode, '-c', 'approval_policy="never"'];
  if (resume) args.push('resume', resume);
  args.push('-');
  const child = spawn(findCodex(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
  // The terminal may cancel just the wrapper. Stop the delegated CLI as well.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => child.kill(signal));
  }
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let diagnostic = '';
  // CLI startup logs can contain unrelated local paths and plugin diagnostics.
  child.stderr.resume();
  child.stdin.on('error', err => { diagnostic = err.message; });
  child.stdin.end(prompt);

  // Forward progress and agent replies, without echoing command output or reasoning.
  let thread = '';
  let complete = false;
  let replied = false;
  let failure = '';
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const { type, item } = event;
    if (type === 'thread.started' && sessionId.test(event.thread_id)) {
      thread = event.thread_id;
      // Antigravity saves stdout under the invoking conversation, including projectless chats.
      console.log('session ' + thread);
      console.log('hakimi-codex started ' + thread + ' ' + process.pid);
    }
    if (type === 'item.started' && item?.type === 'command_execution') console.log('Codex 正在执行命令');
    if (type === 'item.completed' && item?.type === 'file_change') console.log('Codex 已修改文件');
    if (type === 'item.completed' && item?.type === 'agent_message' && item.text?.trim()) {
      replied = true;
      console.log(item.text);
    }
    if (type === 'turn.completed') complete = true;
    if (type === 'turn.failed') failure = event.error?.message || 'Codex 任务失败';
    if (type === 'error') diagnostic = event.message || diagnostic;
  });
  const { code, signal } = await done;
  const failed = code !== 0 || !!failure || !complete || !replied;
  if (thread) console.log('hakimi-codex ' + (failed ? 'failed ' : 'completed ') + thread);
  if (failed) {
    throw new Error(failure || diagnostic.trim() ||
      `Codex 未返回完整结果 (${signal || code})。请检查 Git 工作目录、CLI 版本和 codex login status。`);
  }
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
