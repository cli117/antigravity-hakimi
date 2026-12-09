  // Refresh only the visible tab. A late response must never repopulate a closed or changed view.
  let cxEpoch = 0, cxBusy = false, cxNext = 0, cxLimit = 6;
  let cxPinned = false;
  let cxId = '', cxResume = '', cxSignature = '';
  function codexVisible() {
    return !state.disposed && !document.hidden && activeContextTab === 'codex' &&
      !el('panel')?.hidden && !getRemoteSshMeta() && !!window.contextMeterAPI?.getCodexSessions;
  }

  function clearCodexDetails() {
    cxSignature = cxResume = '';
    el('cx-detail').hidden = true;
    el('cx-turns').replaceChildren();
    el('cx-id').textContent = el('cx-model').textContent = el('cx-feedback').textContent = '';
  }

  function closeCodexPanel() {
    if (!cxBusy && !cxSignature && !cxNext) return;
    cxEpoch++;
    setCodexBusy(false);
    cxNext = 0;
    cxId = '';
    cxPinned = false;
    cxLimit = 6;
    clearCodexDetails();
    el('cx-sessions').replaceChildren();
    el('cx-sessions').hidden = el('cx-follow').hidden = true;
    el('cx-message').textContent = '';
    el('cx-project').title = '';
    el('cx-project').textContent = t('cx.project');
  }

  function cxNode(tag, text, cls) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function cxDate(seconds) {
    return seconds ? new Date(seconds * 1000).toLocaleString(currentPanelLanguage, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }) : '';
  }

  function codexTurnCard(turn, open) {
    const card = cxNode('details');
    card.dataset.turn = turn.id;
    card.open = open;
    const summary = cxNode('summary');
    const status = ['completed', 'failed', 'interrupted', 'inProgress'].includes(turn.status) ? turn.status : 'unknown';
    summary.append(cxNode('span', t('cx.' + status), 'cx-status cx-' + status));
    const duration = Number.isFinite(turn.durationMs) ? ' · ' + (turn.durationMs / 1000).toFixed(1) + ' s' : '';
    summary.append(cxNode('span', cxDate(turn.startedAt) + duration, 'cx-muted'));
    summary.append(cxNode('span', turn.task.split('\n')[0] || t('cx.task'), 'cx-title'));
    card.append(summary);
    const body = cxNode('div', '', 'cx-body');
    if (turn.task) body.append(cxNode('strong', t('cx.task')), cxNode('p', turn.task));
    const stats = [t('cx.commands', { n: turn.commands })];
    if (turn.failedCommands) stats.push(t('cx.failedCommands', { n: turn.failedCommands }));
    if (turn.fileCount) stats.push(t('cx.files', { n: turn.fileCount }));
    body.append(cxNode('div', stats.join(' · '), 'cx-muted'));
    for (const file of turn.files) body.append(cxNode('code', file, 'cx-file'));
    if (turn.fileCount > turn.files.length) body.append(cxNode('span', '…'));
    if (turn.reply) body.append(cxNode('strong', t('cx.reply')), cxNode('p', turn.reply));
    card.append(body);
    return card;
  }

  function renderCodexPanel(data) {
    const signature = currentPanelLanguage + cxPinned + JSON.stringify(data);
    if (signature === cxSignature) return;
    const same = cxResume && cxResume === data.resume;
    const expanded = new Map();
    if (same) {
      for (const node of el('cx-turns').children) expanded.set(node.dataset.turn, node.open);
    } else {
      clearCodexDetails();
    }
    cxSignature = signature;
    const project = el('cx-project');
    project.title = data.cwd || '';
    project.textContent = data.cwd?.split('/').pop() || data.cwd || t('cx.project');
    const pinned = data.linked && cxPinned;
    el('cx-scope').textContent = t(pinned ? 'cx.pinned' : data.linked ? 'cx.linked'
      : data.error === 'noWorkspace' ? 'cx.waiting' : 'cx.scope');
    el('cx-follow').hidden = !data.manual && !pinned;
    el('cx-follow').textContent = t(pinned ? 'cx.latest' : 'cx.follow');
    const select = el('cx-sessions');
    const sessions = data.sessions || [];
    select.hidden = !sessions.length;
    select.replaceChildren(...sessions.map(row => {
      const option = cxNode('option', [cxDate(row.updatedAt), row.title || row.id].filter(Boolean).join(' · '));
      option.value = row.id;
      return option;
    }));
    cxId = data.selected || '';
    select.value = cxId;
    let message = data.error || data.detailError;
    if (!message && !sessions.length) message = 'empty';
    if (!message && !cxId) message = 'sessions';
    if (!message && !data.turns.length) message = 'noTurns';
    el('cx-message').textContent = message ? t('cx.' + message) : '';
    if (cxId) {
      el('cx-detail').hidden = false;
      el('cx-phase').hidden = !data.phase;
      el('cx-phase').textContent = data.phase ? t('cx.delegation', { state: t('cx.' + data.phase) }) : '';
      el('cx-copy-resume').hidden = !data.resume;
      const model = sessions.find(row => row.id === cxId)?.model || 'Codex';
      el('cx-model').textContent = data.turns.length
        ? model + ' · ' + t('cx.turnCount', { n: data.turns.length }) : model;
      el('cx-id').textContent = cxId;
      cxResume = data.resume;
      el('cx-turns').replaceChildren(...data.turns.map((turn, i) =>
        codexTurnCard(turn, expanded.get(turn.id) ?? (i === 0))));
      el('cx-more').hidden = !data.more;
    }
    positionFloatingPanels();
  }

  function setCodexBusy(busy, background = false) {
    cxBusy = busy;
    // A background read must not steal focus or close the native session picker.
    for (const name of ['choose', 'follow', 'refresh', 'sessions', 'more']) {
      el('cx-' + name).disabled = busy && !background;
    }
  }

  async function syncCodexPanel(action = '') {
    if (!codexVisible() || (!action && (cxBusy || Date.now() < cxNext))) return;
    const epoch = ++cxEpoch;
    const pathname = location.pathname;
    const switching = action === 'choose' || action === 'follow';
    const previous = el('cx-message').textContent;
    setCodexBusy(true, !action && !!cxSignature);
    if (action || !cxSignature) el('cx-message').textContent = t('cx.loading');
    try {
      const data = await window.contextMeterAPI.getCodexSessions({
        action, id: !switching && cxPinned ? cxId : '', limit: switching ? 6 : cxLimit,
      });
      if (epoch !== cxEpoch || pathname !== location.pathname || !codexVisible()) return;
      el('cx-message').textContent = previous;
      if (data?.error === 'cancelled') return;
      if (switching) { cxLimit = 6; cxPinned = false; }
      renderCodexPanel(data);
    } catch {
      if (epoch === cxEpoch && codexVisible()) renderCodexPanel({ ok: false, error: 'unavailable' });
    } finally {
      if (epoch === cxEpoch) {
        setCodexBusy(false);
        cxNext = Date.now() + 8000;
        if (!codexVisible() || pathname !== location.pathname) closeCodexPanel();
      }
    }
  }

  el('cx-choose')?.addEventListener('click', () => syncCodexPanel('choose'));
  el('cx-follow')?.addEventListener('click', () => syncCodexPanel('follow'));
  el('cx-refresh')?.addEventListener('click', () => syncCodexPanel('refresh'));
  el('cx-sessions')?.addEventListener('change', () => {
    cxPinned = true;
    cxId = el('cx-sessions').value;
    cxLimit = 6;
    clearCodexDetails();
    void syncCodexPanel('select');
  });
  el('cx-more')?.addEventListener('click', () => {
    cxLimit = Math.min(cxLimit + 6, 30);
    void syncCodexPanel('more');
  });
  async function copyCodexValue(value) {
    const copied = await copyTextToClipboardSafe(value);
    if (codexVisible()) el('cx-feedback').textContent = t(copied ? 'cx.copied' : 'cx.copyFailed');
  }
  el('cx-copy-id')?.addEventListener('click', () => copyCodexValue(cxId));
  el('cx-copy-resume')?.addEventListener('click', () => copyCodexValue(cxResume));
