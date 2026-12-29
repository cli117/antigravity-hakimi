  // =========================================================================
  // 会话与 Side Question 直达深链导航模块
  // - 主会话：antigravity://c/<uuid> | antigravity://conversation/<uuid>
  // - Side Question：支持直接传 <sqUuid> 自动解析父会话，或显式传
  //   ?sideQuestion=<sqUuid> / ?tab=side_question__<sqUuid>
  // =========================================================================
  const DEEP_LINK_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  const DEEP_LINK_BOOTSTRAP_HASH_RE = /(?:^|[#&])t=[^&]+/;
  const DEEP_LINK_SQ_TAB_PREFIX = typeof SQ_TAB_PREFIX === 'string' ? SQ_TAB_PREFIX : 'side_question__';
  const DEEP_LINK_RETRY_MS = 80;
  const DEEP_LINK_FALLBACK_WAIT_MS = 1500;
  const DEEP_LINK_SUMMARIES_WAIT_MS = 3000;
  const DEEP_LINK_MAX_WAIT_MS = 25000;

  const deepLinkState = {
    unsub: null,
    timer: null,
    lastHandledSeq: 0,
    activeRunId: 0
  };

  function isRouterPushStateWrapped() {
    try {
      if (typeof history === 'undefined' || typeof history?.pushState !== 'function') return false;
      const protoPush = globalThis.History?.prototype?.pushState;
      if (typeof protoPush === 'function') {
        return history.pushState !== protoPush;
      }
      return Object.prototype.hasOwnProperty.call(history, 'pushState');
    } catch {
      return false;
    }
  }

  function isHubDomMountedForDeepLink() {
    try {
      if (typeof document === 'undefined') return false;
      const root = document.getElementById?.('root');
      if (root && root.childElementCount > 0) return true;
      return Boolean(document.querySelector?.('[data-testid="conversation-row-sidebar"], [data-testid="conversation-view"]'));
    } catch {
      return false;
    }
  }

  function getHostStoreForDeepLink() {
    try {
      if (typeof sqTracker !== 'undefined' && sqTracker?.store) return sqTracker.store;
      if (typeof discoverHostRuntime === 'function') {
        discoverHostRuntime();
        if (typeof sqTracker !== 'undefined' && sqTracker?.store) return sqTracker.store;
      }
    } catch {}
    return null;
  }

  function lookupSideQuestionForDeepLink(st, candidateId) {
    if (!st || !candidateId || typeof collectSideQuestionGraph !== 'function') return null;
    try {
      const { sqToParent } = collectSideQuestionGraph(st, { includeArchived: true });
      if (!sqToParent || sqToParent.size === 0) return null;
      const exact = sqToParent.get(candidateId);
      if (exact) return { sqId: candidateId, ...exact };
      for (const [sqId, info] of sqToParent.entries()) {
        if (String(sqId || '').toLowerCase() === candidateId) {
          return { sqId, ...info };
        }
      }
    } catch {}
    return null;
  }

  function isSummariesStillLoadingForDeepLink(st) {
    const ts = st?.trajectorySummaries;
    if (!ts || typeof ts !== 'object') return false;
    return ts.hasLoadedInitialSummaries === false || ts.snapshotInFlight === true;
  }

  function activateSideQuestionInStore(store, { rootParentId, ownerId, sqId, isLegacyOnly }) {
    if (!store || typeof store.dispatch !== 'function' || !rootParentId || !sqId) return;
    if (isLegacyOnly) {
      try {
        const legacy = store.getState?.()?.sideQuestion?.states?.[ownerId];
        if (Array.isArray(legacy?.history)) {
          const idx = legacy.history.findIndex((h) => String(h?.cascadeId || '').toLowerCase() === sqId.toLowerCase());
          if (idx >= 0) {
            store.dispatch({
              type: 'sideQuestion/setSideQuestionIndex',
              payload: { conversationId: ownerId, index: idx }
            });
          }
        }
      } catch {}
      try {
        store.dispatch({ type: 'sideQuestion/restoreSideQuestion', payload: ownerId });
      } catch {}
      return;
    }
    const panelScope = { kind: 'cascadeId', cascadeId: rootParentId };
    const tabId = `${DEEP_LINK_SQ_TAB_PREFIX}${sqId}`;
    try {
      store.dispatch({
        type: 'sidePanelV2/setContent',
        payload: {
          panelScope,
          content: {
            type: 'sideQuestionView',
            sideQuestionView: { cascadeId: sqId, parentCascadeId: ownerId || rootParentId }
          },
          tabId
        }
      });
    } catch {}
    try {
      store.dispatch({
        type: 'sidePanel/setSidePanelOpen',
        payload: { panelScope, isOpen: true, dismissTransientCollapse: true }
      });
    } catch {}
  }

  function navigateHubUrlForDeepLink(targetPath, targetSearch = '', fallbackRowId = '') {
    const fullTarget = `${targetPath}${targetSearch}`;
    if (location.pathname === targetPath && (location.search || '') === targetSearch) {
      return 'already_open';
    }
    if (isRouterPushStateWrapped()) {
      const prevIdx = Number(history.state?.__TSR_index);
      const nextIdx = Number.isFinite(prevIdx) ? prevIdx + 1 : 1;
      const key = Math.random().toString(36).slice(2, 10) || String(Date.now());
      history.pushState({ __TSR_index: nextIdx, key, __TSR_key: key }, '', fullTarget);
      try { if (typeof tick === 'function') tick(); } catch {}
      return 'push_state';
    }
    if (!targetSearch && fallbackRowId) {
      try {
        const rows = document.querySelectorAll?.('[data-testid="conversation-row-sidebar"][data-cascade-id]') || [];
        for (const row of rows) {
          if (String(row.getAttribute?.('data-cascade-id') || '').toLowerCase() === fallbackRowId) {
            const target = row.querySelector?.('a[href]') || row.querySelector?.('a') || row;
            if (target && typeof target.click === 'function') {
              target.click();
              return 'sidebar_click';
            }
          }
        }
      } catch {}
    }
    try {
      if (typeof location.assign === 'function') {
        location.assign(fullTarget);
        return 'location_assign';
      }
    } catch {}
    return 'noop';
  }

  function navigateToConversationDeepLink(cascadeId, explicitSideQuestionId = '', store = null) {
    const st = store?.getState?.();
    let sqMeta = null;

    if (explicitSideQuestionId) {
      const found = lookupSideQuestionForDeepLink(st, explicitSideQuestionId);
      const rootParentId = found?.rootParentId ||
        (st && typeof resolveRootParentId === 'function' ? resolveRootParentId(st, cascadeId) : '') ||
        cascadeId;
      sqMeta = {
        sqId: found?.sqId || explicitSideQuestionId,
        ownerId: found?.parentId || cascadeId,
        rootParentId,
        isLegacyOnly: Boolean(found?.isLegacyOnly)
      };
    } else if (st) {
      const found = lookupSideQuestionForDeepLink(st, cascadeId);
      if (found) {
        sqMeta = {
          sqId: found.sqId,
          ownerId: found.parentId,
          rootParentId: found.rootParentId,
          isLegacyOnly: Boolean(found.isLegacyOnly)
        };
      }
    }

    if (sqMeta) {
      activateSideQuestionInStore(store, sqMeta);
      const targetPath = `/c/${encodeURIComponent(sqMeta.rootParentId)}`;
      const targetSearch = sqMeta.isLegacyOnly
        ? ''
        : `?tab=${encodeURIComponent(`${DEEP_LINK_SQ_TAB_PREFIX}${sqMeta.sqId}`)}`;
      return navigateHubUrlForDeepLink(targetPath, targetSearch, sqMeta.rootParentId);
    }

    if (typeof revealMainConversationInHost === 'function') {
      revealMainConversationInHost(store, cascadeId);
    }
    return navigateHubUrlForDeepLink(`/c/${encodeURIComponent(cascadeId)}`, '', cascadeId);
  }

  function clearDeepLinkTimer() {
    if (deepLinkState.timer) {
      clearTimeout(deepLinkState.timer);
      deepLinkState.timer = null;
    }
  }

  function handleConversationDeepLink(payload, opts = {}) {
    if (state.disposed) return false;
    const isRemote = typeof getRemoteSshMeta === 'function' && Boolean(getRemoteSshMeta());
    if (isRemote) return false;
    const rawId = typeof payload === 'string' ? payload : payload?.cascadeId;
    const cascadeId = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
    if (!DEEP_LINK_UUID_RE.test(cascadeId)) return false;

    const rawSqId = typeof payload === 'object' && payload ? payload.sideQuestionId : '';
    const candidateSqId = typeof rawSqId === 'string' ? rawSqId.trim().toLowerCase() : '';
    const explicitSideQuestionId =
      DEEP_LINK_UUID_RE.test(candidateSqId) && candidateSqId !== cascadeId ? candidateSqId : '';

    const seq = Number.isInteger(Number(payload?.seq)) && Number(payload?.seq) > 0 ? Number(payload.seq) : 0;
    if (seq > 0 && seq <= deepLinkState.lastHandledSeq) return false;

    clearDeepLinkTimer();
    const runId = ++deepLinkState.activeRunId;
    const startedAt = Date.now();
    const retryMs = Number.isFinite(Number(opts.retryMs)) ? Number(opts.retryMs) : DEEP_LINK_RETRY_MS;
    const fallbackWaitMs = Number.isFinite(Number(opts.fallbackWaitMs)) ? Number(opts.fallbackWaitMs) : DEEP_LINK_FALLBACK_WAIT_MS;
    const summariesWaitMs = Number.isFinite(Number(opts.summariesWaitMs)) ? Number(opts.summariesWaitMs) : DEEP_LINK_SUMMARIES_WAIT_MS;
    const maxWaitMs = Number.isFinite(Number(opts.maxWaitMs)) ? Number(opts.maxWaitMs) : DEEP_LINK_MAX_WAIT_MS;

    const attempt = () => {
      if (state.disposed || deepLinkState.activeRunId !== runId) {
        clearDeepLinkTimer();
        return;
      }
      const hasBootstrapHash = DEEP_LINK_BOOTSTRAP_HASH_RE.test(String(location.hash || ''));
      const onOnboarding = location.pathname === '/onboarding';
      const elapsed = Date.now() - startedAt;

      if (!hasBootstrapHash && !onOnboarding) {
        const domMounted = isHubDomMountedForDeepLink();
        const routerReady =
          (isRouterPushStateWrapped() && (explicitSideQuestionId || domMounted || elapsed >= fallbackWaitMs)) ||
          (elapsed >= fallbackWaitMs && domMounted);
        if (routerReady) {
          const store = getHostStoreForDeepLink();
          const st = store?.getState?.();
          const waitingForSummaries =
            !explicitSideQuestionId &&
            Boolean(st) &&
            !lookupSideQuestionForDeepLink(st, cascadeId) &&
            isSummariesStillLoadingForDeepLink(st) &&
            elapsed < summariesWaitMs;

          if (!waitingForSummaries) {
            clearDeepLinkTimer();
            if (seq > 0) deepLinkState.lastHandledSeq = seq;
            if (seq > 0 && typeof window?.contextMeterAPI?.ackConversationDeepLink === 'function') {
              void Promise.resolve(window.contextMeterAPI.ackConversationDeepLink(seq)).catch(() => {});
            }
            navigateToConversationDeepLink(cascadeId, explicitSideQuestionId, store);
            return;
          }
        }
      }

      if (elapsed >= maxWaitMs) {
        clearDeepLinkTimer();
        return;
      }
      deepLinkState.timer = setTimeout(attempt, retryMs);
    };

    attempt();
    return true;
  }

  function initDeepLinkNavigator() {
    const isRemote = typeof getRemoteSshMeta === 'function' && Boolean(getRemoteSshMeta());
    if (isRemote || state.disposed) return;
    if (typeof window?.contextMeterAPI?.onConversationDeepLink === 'function') {
      try {
        deepLinkState.unsub = window.contextMeterAPI.onConversationDeepLink((payload) => {
          handleConversationDeepLink(payload);
        });
      } catch {}
    }
    if (typeof window?.contextMeterAPI?.getPendingConversationDeepLink === 'function') {
      void Promise.resolve(window.contextMeterAPI.getPendingConversationDeepLink())
        .then((payload) => {
          if (payload && !state.disposed) handleConversationDeepLink(payload);
        })
        .catch(() => {});
    }
  }

  function disposeDeepLinkNavigator() {
    clearDeepLinkTimer();
    deepLinkState.activeRunId++;
    try {
      if (typeof deepLinkState.unsub === 'function') deepLinkState.unsub();
    } catch {}
    deepLinkState.unsub = null;
  }
