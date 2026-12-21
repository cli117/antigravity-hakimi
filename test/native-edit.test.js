'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  clipboardShortcut,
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

test('clipboard shortcuts match macOS edit chords without catching app commands', () => {
  const event = (code, extra = {}) => ({ type: 'keyDown', meta: true, code, ...extra });
  assert.equal(clipboardShortcut(event('KeyC')), 'copy');
  assert.equal(clipboardShortcut(event('KeyX')), 'cut');
  assert.equal(clipboardShortcut(event('KeyV')), 'paste');
  assert.equal(clipboardShortcut(event('KeyV', { alt: true, shift: true })), 'pasteAndMatchStyle');
  assert.equal(clipboardShortcut(event('KeyD')), undefined);
  assert.equal(clipboardShortcut(event('KeyV', { control: true })), undefined);
  assert.equal(clipboardShortcut(event('KeyV', { isComposing: true })), undefined);
});

test('keyboard and native menu edit the exact focused Hub contents', async () => {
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
    pasteAndMatchStyle: () => calls.push('pasteAndMatchStyle'),
    selectAll: () => calls.push('selectAll'),
  });
  const win = emitter({ isDestroyed: () => false, isFocused: () => true });
  let template;
  const Menu = {
    buildFromTemplate(items) {
      template = items;
      return { popup() {} };
    },
  };
  installHubNativeEdit(win, contents, { Menu, platform: 'darwin' });
  assert.ok(contents.has('before-input-event'));
  const keyEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('before-input-event', keyEvent, { type: 'keyDown', meta: true, code: 'KeyV' });
  assert.equal(keyEvent.prevented, true);
  assert.deepEqual(calls, ['paste']);

  const contextEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('context-menu', contextEvent, {
    isEditable: true,
    frame: mainFrame,
    x: 3,
    y: 4,
    editFlags: { canPaste: true },
  });
  assert.equal(contextEvent.prevented, true);
  template.find((item) => item.label === 'Paste').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['paste', 'paste']);

  contents.focusedFrame = {};
  const otherFrameEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  contents.emit('before-input-event', otherFrameEvent, { type: 'keyDown', meta: true, code: 'KeyC' });
  assert.equal(otherFrameEvent.prevented, false);
  assert.deepEqual(calls, ['paste', 'paste']);
});
