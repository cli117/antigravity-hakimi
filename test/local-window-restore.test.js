'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const localRestore = require(path.join(ROOT, 'payload', 'dist', 'hakimi-local-window-restore.js'));
const { PAYLOAD_FILES } = require(path.join(ROOT, 'payload', 'dist', 'hakimi-asar-packer.js'));
const {
  TAGS,
  injectMainLocalRestoreSource,
  cleanMainLocalRestoreSource,
  validateSyntax,
} = require(path.join(ROOT, 'payload', 'dist', 'modular-installer.js'));

const UUID_1 = '11111111-1111-1111-1111-111111111111';
const UUID_2 = '22222222-2222-2222-2222-222222222222';
const UUID_SQ = '33333333-3333-3333-3333-333333333333';

function makeFakeWin(initialUrl = 'http://127.0.0.1:50001/') {
  const emitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  let url = initialUrl;
  let destroyed = false;
  let focused = false;
  let focusCalls = 0;
  let showCalls = 0;

  const wc = Object.assign(wcEmitter, {
    getURL: () => url,
    isDestroyed: () => destroyed,
    navigate(nextUrl, inPage = true) {
      url = nextUrl;
      wcEmitter.emit(inPage ? 'did-navigate-in-page' : 'did-navigate', {}, nextUrl);
    },
  });

  const win = Object.assign(emitter, {
    webContents: wc,
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    getFocusCalls: () => focusCalls,
    getShowCalls: () => showCalls,
    show: () => { showCalls++; },
    focus: () => {
      focusCalls++;
      focused = true;
      emitter.emit('focus');
    },
    blur: () => { focused = false; },
    destroy: () => {
      destroyed = true;
      focused = false;
      emitter.emit('closed');
    },
  });

  return { win, wc };
}

test('sanitizeLocalRoute whitelists / and /c/<uuid> routes, strips port and #t= bootstrap tokens, and rejects unsafe URLs', () => {
  assert.equal(localRestore.sanitizeLocalRoute('http://127.0.0.1:54321/#t=secret-token'), '/');
  assert.equal(
    localRestore.sanitizeLocalRoute(`http://127.0.0.1:54321/c/${UUID_1.toUpperCase()}/?tab=side_question__${UUID_SQ}&project=demo&prompt=dropme#t=secret`),
    `/c/${UUID_1}?tab=side_question__${UUID_SQ}&project=demo`
  );
  assert.equal(
    localRestore.sanitizeLocalRoute(`/c/${UUID_2}?workspaceUri=file%3A%2F%2F%2Ftmp%2Fproj`),
    `/c/${UUID_2}?workspaceUri=file%3A%2F%2F%2Ftmp%2Fproj`
  );

  // Disallowed routes or non-loopback hosts return null
  for (const bad of [
    '',
    null,
    'https://example.com/c/' + UUID_1,
    'http://user@127.0.0.1:50001/',
    '//evil.com/',
    'http://127.0.0.1:50001/onboarding',
    'http://127.0.0.1:50001/settings',
    'http://127.0.0.1:50001/c/not-a-uuid',
  ]) {
    assert.equal(localRestore.sanitizeLocalRoute(bad), null, `expected null for ${String(bad)}`);
  }

  // Rebase preserves route onto new dynamic LS port without fragments
  assert.equal(
    localRestore.rebaseRouteOntoBaseUrl('http://127.0.0.1:61234/', `/c/${UUID_1}?tab=side_question__${UUID_SQ}`),
    `http://127.0.0.1:61234/c/${UUID_1}?tab=side_question__${UUID_SQ}`
  );
});

test('LocalWindowRestore tracks navigations, duplicate routes, active tab, manual close, freeze, and update unfreeze', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-local-restore-'));
  try {
    const filePath = path.join(tmp, localRestore.LOCAL_WINDOWS_FILE);
    const deps = {
      filePath,
      platform: 'darwin',
      loadModulesConfig: () => ({ windowTabs: { mode: 'all', alwaysShowTabBar: true, restoreLocalTabs: true } }),
      getHubWebContents: (w) => w.webContents,
      saveDelayMs: 5,
    };

    const mgr = new localRestore.LocalWindowRestore(filePath, deps);
    const a = makeFakeWin('http://127.0.0.1:50001/');
    const b = makeFakeWin(`http://127.0.0.1:50001/c/${UUID_1}#t=tok1`);
    const c = makeFakeWin(`http://127.0.0.1:50001/c/${UUID_1}`); // Duplicate route allowed!

    const eA = mgr.track(a.win);
    const eB = mgr.track(b.win);
    const eC = mgr.track(c.win);

    // SPA navigation updates route; /onboarding is ignored and does not clobber route
    a.wc.navigate(`http://127.0.0.1:50001/c/${UUID_2}?tab=side_question__${UUID_SQ}#t=secret`, true);
    a.wc.navigate('http://127.0.0.1:50001/onboarding', true);
    b.win.focus();

    // Manually closing tab C while not frozen removes it from snapshot
    c.win.destroy();
    mgr.saveNow();

    let saved = localRestore.readSavedLocalWindows(filePath);
    assert.equal(saved.windows.length, 2);
    assert.equal(saved.windows[0].id, eA.id);
    assert.equal(saved.windows[0].route, `/c/${UUID_2}?tab=side_question__${UUID_SQ}`);
    assert.equal(saved.windows[1].id, eB.id);
    assert.equal(saved.windows[1].route, `/c/${UUID_1}`);
    assert.equal(saved.activeId, eB.id);

    // Verify file mode 0600 and zero bootstrap token leakage
    const rawText = fs.readFileSync(filePath, 'utf8');
    assert.equal(rawText.includes('secret'), false);
    assert.equal(rawText.includes('tok1'), false);
    assert.equal(rawText.includes('50001'), false);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

    // Re-add duplicate route tab and freeze for quit: closing windows after freeze must preserve snapshot!
    const d = makeFakeWin(`http://127.0.0.1:50001/c/${UUID_1}`);
    mgr.track(d.win);
    mgr.freeze();
    a.win.destroy();
    b.win.destroy();
    d.win.destroy();

    saved = localRestore.readSavedLocalWindows(filePath);
    assert.equal(saved.windows.length, 3, 'duplicate routes and all tabs must survive post-freeze destroy');
    assert.equal(saved.windows[1].route, `/c/${UUID_1}`);
    assert.equal(saved.windows[2].route, `/c/${UUID_1}`);
    assert.equal(saved.activeId, eB.id);
    assert.ok(eC);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('openStartupWindows restores saved tabs onto new port in order, restores active tab focus, and respects pendingDeepLink', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-local-restore-boot-'));
  try {
    const filePath = path.join(tmp, localRestore.LOCAL_WINDOWS_FILE);
    localRestore.writeSavedLocalWindows(filePath, {
      version: 1,
      activeId: 'tab-2',
      windows: [
        { id: 'tab-1', route: `/c/${UUID_1}` },
        { id: 'tab-2', route: `/c/${UUID_2}?tab=side_question__${UUID_SQ}` },
        { id: 'tab-3', route: '/' },
      ],
    });

    const deps = {
      filePath,
      platform: 'darwin',
      loadModulesConfig: () => ({ windowTabs: { mode: 'all', alwaysShowTabBar: true, restoreLocalTabs: true } }),
      getHubWebContents: (w) => w.webContents,
      restoreStepDelayMs: 0,
    };

    const mgr = new localRestore.LocalWindowRestore(filePath, deps);
    const createdCalls = [];
    const createWindow = (url, _storage, opts) => {
      const fake = makeFakeWin(url);
      createdCalls.push({ url, opts, fake });
      // Simulate attachWindowToTabGroup calling track() synchronously during createWindow
      mgr.track(fake.win);
      // Verify pending tabs 2..N were NOT wiped when tab 1 opened!
      if (createdCalls.length === 1) {
        const midSnap = mgr.buildSnapshot();
        assert.equal(midSnap.windows.length, 3, 'pending tabs must remain protected while tab 1 initializes');
      }
      return fake.win;
    };

    const res = mgr.openStartupWindows('http://127.0.0.1:62000/', {}, createWindow, {
      hasPendingDeepLink: false,
      restoreStepDelayMs: 0,
    });
    assert.equal(res.restored, true);
    assert.equal(createdCalls.length, 3);
    assert.equal(createdCalls[0].url, `http://127.0.0.1:62000/c/${UUID_1}`);
    assert.equal(createdCalls[1].url, `http://127.0.0.1:62000/c/${UUID_2}?tab=side_question__${UUID_SQ}`);
    assert.equal(createdCalls[1].opts.inactive, false);
    assert.equal(createdCalls[2].url, 'http://127.0.0.1:62000/');
    assert.equal(createdCalls[2].opts.inactive, true);
    assert.ok(createdCalls[1].fake.win.getFocusCalls() >= 1, 'saved active tab-2 must be focused after restore');

    // When restoreLocalTabs is disabled, only default single window opens
    const mgrOff = new localRestore.LocalWindowRestore(filePath, {
      ...deps,
      loadModulesConfig: () => ({ windowTabs: { mode: 'all', alwaysShowTabBar: true, restoreLocalTabs: false } }),
    });
    const offCalls = [];
    const offRes = mgrOff.openStartupWindows('http://127.0.0.1:62000/', {}, (url) => {
      offCalls.push(url);
      return makeFakeWin(url).win;
    });
    assert.equal(offRes.restored, false);
    assert.deepEqual(offCalls, ['http://127.0.0.1:62000/']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PAYLOAD_FILES and dist/main.js local-window-restore hooks inject cleanly and round-trip idempotently', () => {
  assert.ok(PAYLOAD_FILES.includes('hakimi-local-window-restore.js'));

  const sampleMain = [
    '"use strict";',
    'if (!HEADLESS) {',
    '    sshWindows = new sshWindowRestore_1.SshWindowRestore(file);',
    "    electron_1.autoUpdater.on('before-quit-for-update', () => sshWindows?.freezeForUpdate());",
    '}',
    'if (!HEADLESS) {',
    '    (0, menu_1.setupApplicationMenu)(url);',
    '        (0, utils_1.createWindow)(url, storageManager);',
    '}',
    "electron_1.app.on('before-quit', async () => {",
    '        sshWindows?.freeze();',
    '    win.destroy();',
    '});',
  ].join('\n');

  const injected = injectMainLocalRestoreSource(sampleMain, './hakimi-local-window-restore');
  assert.ok(injected.includes(TAGS.LOCAL_RESTORE_START));
  assert.ok(injected.includes('openStartupLocalWindows'));
  assert.ok(injected.includes('freezeForUpdate'));
  assert.ok(injected.includes('.freeze()'));
  assert.equal(validateSyntax(injected, 'dist/main.js'), true);
  assert.equal(injectMainLocalRestoreSource(injected, './hakimi-local-window-restore'), injected);
  assert.equal(cleanMainLocalRestoreSource(injected), sampleMain);
});
