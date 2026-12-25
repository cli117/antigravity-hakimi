'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const {
  installHubNativeEdit,
  isHubDocument,
} = require(path.join(ROOT, 'payload', 'dist', 'hakimi-native-edit.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'payload', 'dist', 'hakimi-asar-packer.js'));

function emitter(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    on(name, fn) { listeners.set(name, fn); },
    off(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    once(name, fn) { listeners.set(name, fn); },
    emit(name, ...args) { return listeners.get(name)?.(...args); },
    has(name) { return listeners.has(name); },
  };
}

test('native edit module is packed and only accepts Hub loopback documents', () => {
  assert.ok(PAYLOAD_FILES.includes('hakimi-native-edit.js'));
  assert.equal(isHubDocument('http://127.0.0.1:1234/c/id'), true);
  assert.equal(isHubDocument('https://localhost:1234/'), true);
  assert.equal(isHubDocument('https://example.com/'), false);
  assert.equal(isHubDocument('file:///tmp/x'), false);
  assert.equal(isHubDocument('http://user@127.0.0.1:1234/'), false);
});

test('native edit context menu only targets focused macOS Remote SSH Hub editable inputs without intercepting keydown', async () => {
  const mainFrame = {};
  const calls = [];
  const contents = emitter({
    mainFrame,
    focusedFrame: mainFrame,
    getURL: () => 'http://127.0.0.1:54321/c/id',
    isDestroyed: () => false,
    isFocused: () => true,
    copy: () => calls.push('copy'),
    cut: () => calls.push('cut'),
    paste: () => calls.push('paste'),
    selectAll: () => calls.push('selectAll'),
  });
  const win = emitter({ isDestroyed: () => false, isFocused: () => true });
  let template = null;
  let popupCount = 0;
  const Menu = {
    buildFromTemplate(items) {
      template = items;
      return { popup() { popupCount += 1; } };
    },
  };

  let remote = false;
  installHubNativeEdit(win, contents, { Menu, platform: 'darwin', isRemoteWindow: () => remote });
  assert.equal(contents.has('before-input-event'), false, 'must not intercept keyboard events globally');
  assert.equal(contents.has('context-menu'), true);

  // Local Hub window (isRemoteWindow === false) is left untouched
  const localEv = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('context-menu', localEv, {
    isEditable: true,
    frame: mainFrame,
    x: 3,
    y: 4,
    editFlags: { canPaste: true },
  });
  assert.equal(localEv.prevented, false);
  assert.equal(popupCount, 0);

  // Remote SSH window opens native context menu and pastes into focused main frame
  remote = true;
  const sshEv = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('context-menu', sshEv, {
    isEditable: true,
    frame: mainFrame,
    x: 3,
    y: 4,
    editFlags: { canPaste: true },
  });
  assert.equal(sshEv.prevented, true);
  assert.equal(popupCount, 1);
  template.find((item) => item.label === 'Paste').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['paste']);

  // Non-darwin platforms do not attach listeners
  const linuxContents = emitter({ mainFrame });
  installHubNativeEdit(win, linuxContents, { Menu, platform: 'linux', isRemoteWindow: () => true });
  assert.equal(linuxContents.has('context-menu'), false);
});

test('renderer native-edit contextmenu bridge only activates on macOS Remote SSH composer inputs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'native-edit.js'), 'utf8');
  const runFixture = ({ platform, remote }) => {
    const handlers = [];
    class FakeElement {
      closest(sel) { return sel === '[data-lexical-editor="true"][contenteditable="true"]' ? this : null; }
    }
    const sandbox = {
      Element: FakeElement,
      navigator: { platform },
      getRemoteSshMeta: () => (remote ? { kind: 'ssh', hostId: 'h1' } : null),
      window: {
        addEventListener: (_type, fn) => handlers.push(fn),
        removeEventListener: (_type, fn) => {
          const idx = handlers.indexOf(fn);
          if (idx >= 0) handlers.splice(idx, 1);
        },
      },
    };
    vm.runInNewContext(`${src}\ninitNativeEditContextMenu();`, sandbox);
    let stopped = false;
    for (const fn of handlers) {
      fn({
        isTrusted: true,
        defaultPrevented: false,
        target: new FakeElement(),
        stopImmediatePropagation: () => { stopped = true; },
      });
    }
    return { registered: handlers.length, stopped };
  };

  assert.deepEqual(runFixture({ platform: 'MacIntel', remote: true }), { registered: 1, stopped: true });
  assert.deepEqual(runFixture({ platform: 'MacIntel', remote: false }), { registered: 0, stopped: false });
  assert.deepEqual(runFixture({ platform: 'Win32', remote: true }), { registered: 0, stopped: false });
  assert.deepEqual(runFixture({ platform: 'Linux x86_64', remote: true }), { registered: 0, stopped: false });
});
