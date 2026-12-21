'use strict';

// Keep editing on the native user-action path. In particular, do not grant
// clipboard-read to SSH pages and do not add a renderer clipboard API.
const CLIPBOARD_KEYS = { KeyC: 'copy', KeyX: 'cut', KeyV: 'paste' };
const EDIT_ITEMS = [
  ['cut', 'Cut', 'canCut'],
  ['copy', 'Copy', 'canCopy'],
  ['paste', 'Paste', 'canPaste'],
  ['selectAll', 'Select All', 'canSelectAll'],
];

function isHubDocument(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function clipboardShortcut(input) {
  if (input?.type !== 'keyDown' || !input.meta || input.control || input.isComposing) return undefined;
  if (input.code === 'KeyV' && input.alt && input.shift) return 'pasteAndMatchStyle';
  if (!input.alt && !input.shift && Object.hasOwn(CLIPBOARD_KEYS, input.code)) return CLIPBOARD_KEYS[input.code];
  return undefined;
}

function installHubNativeEdit(win, contents, { Menu, platform = process.platform } = {}) {
  if (platform !== 'darwin' || !contents || !Menu?.buildFromTemplate) return;
  const focusedOwner = () => !win.isDestroyed?.() && !contents.isDestroyed?.() && win.isFocused?.();
  const isFocusedHubDocument = () => focusedOwner() && !contents.isDestroyed?.() &&
    isHubDocument(contents.getURL()) && contents.mainFrame &&
    (!contents.focusedFrame || contents.focusedFrame === contents.mainFrame);

  const onInput = (event, input) => {
    const command = clipboardShortcut(input);
    if (!command || !isFocusedHubDocument() || !contents.isFocused?.() || typeof contents[command] !== 'function') return;
    event.preventDefault();
    contents[command]();
  };

  let menuSequence = 0;
  const onContextMenu = (event, params) => {
    if (!focusedOwner() || !params?.isEditable || params.frame !== contents.mainFrame ||
        !isHubDocument(contents.getURL())) return;
    const sourceFrame = params.frame;
    const sourceUrl = contents.getURL();
    const sequence = ++menuSequence;
    let picked = false;
    const menu = Menu.buildFromTemplate(EDIT_ITEMS.map(([command, label, flag]) => ({
      label,
      enabled: params.editFlags?.[flag] !== false,
      click: () => {
        if (picked) return;
        picked = true;
        setImmediate(() => {
          // Revalidate after the native menu closes. Never edit a different
          // window, a new document or an unrelated focused frame.
          if (sequence !== menuSequence || !isFocusedHubDocument() ||
              contents.mainFrame !== sourceFrame || contents.getURL() !== sourceUrl) return;
          contents[command]?.();
        });
      },
    })));
    event.preventDefault?.();
    menu.popup({ window: win, x: params.x, y: params.y });
  };

  contents.on('before-input-event', onInput);
  contents.on('context-menu', onContextMenu);
  win.once('closed', () => {
    menuSequence += 1;
    contents.off?.('before-input-event', onInput);
    contents.off?.('context-menu', onContextMenu);
  });
}

module.exports = { clipboardShortcut, installHubNativeEdit, isHubDocument };
