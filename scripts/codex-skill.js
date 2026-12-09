#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const name = 'hakimi-codex';
const source = path.join(__dirname, '..', 'skills', name);
const target = path.join(os.homedir(), '.gemini', 'config', 'skills', name);
const files = ['delegate.cjs', 'SKILL.md'];

function manage(action) {
  if (!['install', 'uninstall'].includes(action)) {
    throw new Error('用法: npm run skill:codex -- install|uninstall');
  }
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing) {
    const matches = existing.isDirectory() && fs.readdirSync(target).length === files.length &&
      files.every(file => {
        const dest = path.join(target, file);
        return fs.lstatSync(dest, { throwIfNoEntry: false })?.isFile() &&
          fs.readFileSync(dest).equals(fs.readFileSync(path.join(source, file)));
      });
    if (!matches) throw new Error(`保留已有内容，请先检查并移走同名目录或链接：${target}`);
    if (action === 'uninstall') {
      for (const file of [...files].reverse()) fs.unlinkSync(path.join(target, file));
      fs.rmdirSync(target);
    }
  } else if (action === 'install') {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(target);
    // Publish SKILL.md last so discovery never sees a missing helper.
    for (const file of files) {
      fs.copyFileSync(path.join(source, file), path.join(target, file), fs.constants.COPYFILE_EXCL);
    }
  }
  console.log(action === 'install' ? `已安装 ${target}，请在新会话中试用。` : `已移除 ${target}`);
}

try {
  manage(process.argv[2]);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
