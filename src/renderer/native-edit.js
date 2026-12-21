  let nativeEditContextMenuHandler = null;

  function isComposerEditable(node) {
    const el = node instanceof Element ? node : node?.parentElement;
    return Boolean(el?.closest?.('[data-lexical-editor="true"][contenteditable="true"]'));
  }

  function initNativeEditContextMenu() {
    if (nativeEditContextMenuHandler) return;
    nativeEditContextMenuHandler = (event) => {
      if (!event?.isTrusted || event.defaultPrevented || !isComposerEditable(event.target)) return;
      // Leave Chromium's native context-menu event intact for the main process.
      // Stop the toolkit's web menu, whose Paste action calls navigator.clipboard
      // and is intentionally denied in Remote SSH windows.
      event.stopImmediatePropagation?.();
    };
    window.addEventListener?.('contextmenu', nativeEditContextMenuHandler, true);
  }

  function disposeNativeEditContextMenu() {
    if (!nativeEditContextMenuHandler) return;
    window.removeEventListener?.('contextmenu', nativeEditContextMenuHandler, true);
    nativeEditContextMenuHandler = null;
  }
