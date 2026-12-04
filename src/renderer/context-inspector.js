  // =========================================================================
  // 模块: 上下文构成树、逐轮演进视图与按需消息明细检查器（对标 DeepSeek Harness）
  // =========================================================================
  const EVO_TYPE_COLORS = {
    system_prompt: '#3b82f6',
    rules: '#8b5cf6',
    workflows: '#a855f7',
    skills: '#ec4899',
    subagents: '#f43f5e',
    plugins: '#d946ef',
    flows: '#6366f1',
    tools: '#10b981',
    mcp_tools: '#06b6d4',
    chat_messages: '#f59e0b',
    other: '#64748b'
  };

  const EVO_ROLE_META = {
    user: { labelKey: 'evo.role.user', cls: 'is-user' },
    assistant: { labelKey: 'evo.role.assistant', cls: 'is-assistant' },
    tool: { labelKey: 'evo.role.tool', cls: 'is-tool' },
    system: { labelKey: 'evo.role.system', cls: 'is-system' },
    developer: { labelKey: 'evo.role.system', cls: 'is-system' },
    context: { labelKey: 'evo.role.context', cls: 'is-context' },
    other: { labelKey: 'evo.role.other', cls: 'is-other' }
  };

  const MAX_EVO_SNAPSHOT_ENTRIES = 160;
  const evoState = {
    route: null,
    rawRows: [],
    breakdownSnapshots: new Map(),
    timeline: null,
    selectedTurnIndex: null,
    filterMode: 'all', // 'all' | 'events'
    sortOrder: 'asc',  // 'asc' | 'desc'
    loading: false,
    error: '',
    lastFetchedCount: -1,
    lastFetchedAt: 0,
    fetchController: null,
    deepSnapshot: null,
    deepTurnIndex: null,
    deepLoading: false,
    deepError: '',
    deepTab: 'messages', // 'messages' | 'top' | 'sections' | 'tools'
    deepController: null
  };

  function getEvoTypeColor(type) {
    return EVO_TYPE_COLORS[type] || EVO_TYPE_COLORS.other;
  }

  function getEvoTypeLabel(type, fallbackName) {
    const key = `evo.type.${type || 'other'}`;
    const localized = t(key);
    if (localized && localized !== key) return localized;
    return fallbackName || String(type || 'Other');
  }

  function formatEvoChildDisplayName(rawName) {
    const s = String(rawName || '').trim();
    if (s.startsWith('CORTEX_STEP_TYPE_')) return s.slice('CORTEX_STEP_TYPE_'.length);
    return s;
  }

  function formatEvoSignedTokens(val) {
    if (val == null || !Number.isFinite(Number(val))) return '—';
    const n = Number(val);
    if (n === 0) return '±0';
    return (n > 0 ? '+' : '-') + short(Math.abs(n));
  }

  function formatEvoTimeClock(isoStr) {
    if (!isoStr) return '';
    try {
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return '';
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${hh}:${mm}:${ss}`;
    } catch {
      return '';
    }
  }

  function makeDomEl(tag, cls, text) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNodeChildren(node) {
    if (!node) return;
    if (typeof node.replaceChildren === 'function') {
      node.replaceChildren();
    } else {
      node.textContent = '';
    }
  }

  function getRowCallIdSafe(row, idx) {
    const cm = row?.chatModel || {};
    const usage = (cm.retryInfos || []).at(-1)?.usage || cm.usage || {};
    return String(usage.responseId || usage.messageId || row?.callId || row?.executionId || `idx-${idx}`);
  }

  function storeBreakdownSnapshot(row, idx) {
    if (!row || typeof parseTokenBreakdown !== 'function') return null;
    const parsed = parseTokenBreakdown(row);
    if (!parsed) return null;
    const key = getRowCallIdSafe(row, idx);
    if (evoState.breakdownSnapshots.has(key)) evoState.breakdownSnapshots.delete(key);
    evoState.breakdownSnapshots.set(key, parsed);
    if (Number.isFinite(idx) && idx >= 0) {
      evoState.breakdownSnapshots.set(idx, parsed);
    }
    while (evoState.breakdownSnapshots.size > MAX_EVO_SNAPSHOT_ENTRIES) {
      const oldest = evoState.breakdownSnapshots.keys().next().value;
      if (oldest === undefined) break;
      evoState.breakdownSnapshots.delete(oldest);
    }
    return parsed;
  }

  function captureLiveGeneratorRowsForInspector(offset, rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const baseOffset = Math.max(0, Number(offset) || 0);
    for (let i = 0; i < rows.length; i++) {
      const absIdx = baseOffset + i;
      const row = rows[i];
      if (!row) continue;
      storeBreakdownSnapshot(row, absIdx);
      if (evoState.rawRows.length > 0 && absIdx <= evoState.rawRows.length) {
        evoState.rawRows[absIdx] = row;
      }
    }
    if (evoState.rawRows.length > 0) {
      rebuildEvolutionTimeline();
      if (!el('panel')?.hidden && activeContextTab === 'evolution') {
        renderContextEvolutionTab();
      }
    }
  }

  function releaseDeepContextMemory(rerender = false) {
    if (evoState.deepController) {
      try { evoState.deepController.abort(); } catch {}
      evoState.deepController = null;
    }
    evoState.deepSnapshot = null;
    evoState.deepTurnIndex = null;
    evoState.deepLoading = false;
    evoState.deepError = '';
    if (rerender && !el('panel')?.hidden && activeContextTab === 'evolution') {
      renderDeepInspectorSection();
    }
  }

  function resetContextInspectorSession(nextRoute = null) {
    if (evoState.fetchController) {
      try { evoState.fetchController.abort(); } catch {}
      evoState.fetchController = null;
    }
    releaseDeepContextMemory(false);
    evoState.route = nextRoute;
    evoState.rawRows = [];
    evoState.breakdownSnapshots.clear();
    evoState.timeline = null;
    evoState.selectedTurnIndex = null;
    evoState.loading = false;
    evoState.error = '';
    evoState.lastFetchedCount = -1;
    evoState.lastFetchedAt = 0;
  }

  function rebuildEvolutionTimeline() {
    if (typeof buildContextEvolutionTimeline !== 'function') {
      evoState.timeline = null;
      return null;
    }
    evoState.timeline = buildContextEvolutionTimeline(evoState.rawRows, {
      cascadeModelConfigs: state.cascadeModelConfigs || [],
      breakdownSnapshots: evoState.breakdownSnapshots
    });
    const total = evoState.timeline?.turns?.length || 0;
    if (total > 0) {
      if (!evoState.selectedTurnIndex || evoState.selectedTurnIndex > total) {
        evoState.selectedTurnIndex = total;
      }
    } else {
      evoState.selectedTurnIndex = null;
    }
    return evoState.timeline;
  }

  async function fetchFullEvolutionTimeline(force = false) {
    const id = state.route || route();
    if (!id) {
      evoState.rawRows = [];
      evoState.timeline = null;
      evoState.error = '';
      evoState.loading = false;
      renderContextEvolutionTab();
      return;
    }
    if (evoState.route !== id) {
      resetContextInspectorSession(id);
    }
    const now = Date.now();
    if (!force && evoState.rawRows.length > 0 && evoState.lastFetchedCount === state.count && (now - evoState.lastFetchedAt) < 4000) {
      rebuildEvolutionTimeline();
      renderContextEvolutionTab();
      return;
    }

    if (evoState.fetchController) {
      try { evoState.fetchController.abort(); } catch {}
    }
    const controller = new AbortController();
    evoState.fetchController = controller;
    const gen = state.generation;
    evoState.loading = true;
    evoState.error = '';
    renderContextEvolutionTab();

    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const csrf = getHostCsrfToken();
      if (!csrf) throw new Error(t('evo.err.noCsrf'));
      const collected = [];
      let offset = 0;
      const maxPages = 30;
      for (let page = 0; page < maxPages; page++) {
        const res = await fetch('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-codeium-csrf-token': csrf
          },
          body: JSON.stringify({
            cascadeId: id,
            generatorMetadataOffset: offset,
            includeMessages: false
          }),
          signal: controller.signal
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (gen !== state.generation || state.disposed) return;
        const batch = Array.isArray(data?.generatorMetadata) ? data.generatorMetadata : [];
        if (!batch.length) break;
        for (let i = 0; i < batch.length; i++) {
          const absIdx = offset + i;
          collected[absIdx] = batch[i];
          storeBreakdownSnapshot(batch[i], absIdx);
        }
        offset += batch.length;
        // 若未达到已知末尾继续分页，避免因服务端字节预算截断导致漏拉
        if (state.count > 0 && offset >= state.count) break;
        if (batch.length < 2 && offset >= collected.length && state.count <= offset) break;
      }
      evoState.rawRows = collected;
      evoState.lastFetchedCount = Math.max(state.count || 0, collected.length);
      evoState.lastFetchedAt = Date.now();
      rebuildEvolutionTimeline();
    } catch (err) {
      if (gen !== state.generation || state.disposed) return;
      if (err?.name !== 'AbortError') {
        evoState.error = err?.message || String(err);
      }
    } finally {
      clearTimeout(timeout);
      if (evoState.fetchController === controller) evoState.fetchController = null;
      if (gen === state.generation && !state.disposed) {
        evoState.loading = false;
        renderContextEvolutionTab();
      }
    }
  }

  async function fetchDeepContextMessages() {
    const id = state.route || route();
    if (!id) return;
    if (evoState.deepController) {
      try { evoState.deepController.abort(); } catch {}
    }
    const controller = new AbortController();
    evoState.deepController = controller;
    const gen = state.generation;
    evoState.deepLoading = true;
    evoState.deepError = '';
    renderDeepInspectorSection();

    const timeout = setTimeout(() => controller.abort(), 18000);
    try {
      const csrf = getHostCsrfToken();
      if (!csrf) throw new Error(t('evo.err.noCsrf'));
      const targetOffset = Math.max(0, (evoState.rawRows.length || state.count || 1) - 1);
      const res = await fetch('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf
        },
        body: JSON.stringify({
          cascadeId: id,
          generatorMetadataOffset: targetOffset,
          includeMessages: true
        }),
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (gen !== state.generation || state.disposed) return;
      const rows = Array.isArray(data?.generatorMetadata) ? data.generatorMetadata : [];
      let picked = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]?.chatModel) {
          picked = rows[i];
          storeBreakdownSnapshot(rows[i], targetOffset + i);
          break;
        }
      }
      if (!picked || typeof parseDeepContextSnapshot !== 'function') {
        throw new Error(t('evo.deep.empty'));
      }
      evoState.deepSnapshot = parseDeepContextSnapshot(picked);
      evoState.deepTurnIndex = evoState.timeline?.summary?.totalTurns || (targetOffset + rows.length);
      if (evoState.deepSnapshot?.tokenBreakdown && evoState.rawRows.length) {
        rebuildEvolutionTimeline();
      }
    } catch (err) {
      if (gen !== state.generation || state.disposed) return;
      if (err?.name !== 'AbortError') {
        evoState.deepError = err?.message || String(err);
      }
    } finally {
      clearTimeout(timeout);
      if (evoState.deepController === controller) evoState.deepController = null;
      if (gen === state.generation && !state.disposed) {
        evoState.deepLoading = false;
        renderContextEvolutionTab();
      }
    }
  }

  function renderEvolutionKpiStrip(summary) {
    const usedEl = el('evo-kpi-used');
    const turnsEl = el('evo-kpi-turns');
    const cacheEl = el('evo-kpi-cache');
    const eventsEl = el('evo-kpi-events');
    if (!summary || !summary.totalTurns) {
      if (usedEl) usedEl.textContent = '—';
      if (turnsEl) turnsEl.textContent = '0';
      if (cacheEl) cacheEl.textContent = '—';
      if (eventsEl) eventsEl.textContent = '—';
      return;
    }
    const pctStr = summary.latestPercent != null ? ` (${summary.latestPercent.toFixed(1)}%)` : '';
    const budgetStr = summary.budget ? ` / ${short(summary.budget)}` : '';
    if (usedEl) usedEl.textContent = `${short(summary.latestContextTokens)}${budgetStr}${pctStr}`;
    if (turnsEl) {
      turnsEl.textContent = t('evo.kpi.turnsVal', {
        n: summary.totalTurns,
        peak: short(summary.peakContextTokens)
      });
    }
    if (cacheEl) {
      cacheEl.textContent = summary.sessionCacheHitRate != null
        ? `${summary.sessionCacheHitRate.toFixed(1)}%`
        : '—';
    }
    if (eventsEl) {
      const parts = [];
      if (summary.compactionCount > 0) parts.push(t('evo.kpi.compactions', { n: summary.compactionCount }));
      if (summary.truncationCount > 0) parts.push(t('evo.kpi.truncations', { n: summary.truncationCount }));
      if (summary.spikeCount > 0) parts.push(t('evo.kpi.spikes', { n: summary.spikeCount }));
      if (summary.cacheDropCount > 0) parts.push(t('evo.kpi.cacheDrops', { n: summary.cacheDropCount }));
      eventsEl.textContent = parts.length ? parts.join(' · ') : t('evo.kpi.clean');
    }
  }

  function renderBreakdownSection(summary, selectedTurn) {
    const emptyEl = el('evo-breakdown-empty');
    const bodyEl = el('evo-breakdown-body');
    const metaEl = el('evo-breakdown-meta');
    const barEl = el('evo-comp-bar');
    const legendEl = el('evo-comp-legend');
    const cacheStripEl = el('evo-cache-boundary-strip');
    const treeEl = el('evo-comp-tree');
    if (!bodyEl || !barEl || !legendEl || !treeEl) return;

    const activeTurn = (selectedTurn && selectedTurn.tokenBreakdown)
      ? selectedTurn
      : (summary?.latestTurn?.tokenBreakdown ? summary.latestTurn : null);
    const bd = activeTurn?.tokenBreakdown || summary?.latestBreakdown || null;
    const diffMap = new Map();
    if (activeTurn?.breakdownDiff?.groups) {
      for (const dg of activeTurn.breakdownDiff.groups) diffMap.set(dg.key, dg);
    }

    if (!bd || !Array.isArray(bd.groups) || !bd.groups.length) {
      if (emptyEl) emptyEl.hidden = false;
      bodyEl.hidden = true;
      if (metaEl) metaEl.textContent = '';
      return;
    }
    if (emptyEl) emptyEl.hidden = true;
    bodyEl.hidden = false;

    const budget = activeTurn?.maxContextTokens || summary?.budget || 0;
    const denom = budget > bd.totalTokens ? budget : bd.totalTokens;
    const turnTag = activeTurn ? `T${activeTurn.turnIndex}` : (summary?.latestBreakdownTurn ? `T${summary.latestBreakdownTurn}` : '');
    if (metaEl) {
      const budgetNote = budget > 0 ? ` / ${short(budget)}` : '';
      metaEl.textContent = `${turnTag ? turnTag + ' · ' : ''}${short(bd.totalTokens)}${budgetNote}`;
    }

    // 1. 多段堆叠构成条
    clearNodeChildren(barEl);
    for (const g of bd.groups) {
      const seg = makeDomEl('div', 'ce-comp-seg');
      if (!seg) continue;
      const pctOfBar = denom > 0 ? Math.max(0.8, (g.numTokens / denom) * 100) : g.pct;
      seg.style.width = `${pctOfBar.toFixed(2)}%`;
      seg.style.backgroundColor = getEvoTypeColor(g.type);
      const label = getEvoTypeLabel(g.type, g.name);
      seg.title = `${label}: ${fmt(g.numTokens)} tok (${g.pct}%)`;
      barEl.appendChild(seg);
    }
    if (budget > bd.totalTokens) {
      const freeTokens = budget - bd.totalTokens;
      const freeSeg = makeDomEl('div', 'ce-comp-seg is-free');
      if (freeSeg) {
        freeSeg.style.width = `${((freeTokens / denom) * 100).toFixed(2)}%`;
        freeSeg.title = `${t('evo.breakdown.free')}: ${fmt(freeTokens)} tok (${((freeTokens / budget) * 100).toFixed(1)}%)`;
        barEl.appendChild(freeSeg);
      }
    }

    // 2. 图例胶囊
    clearNodeChildren(legendEl);
    for (const g of bd.groups) {
      const pill = makeDomEl('span', 'ce-legend-pill');
      if (!pill) continue;
      const dot = makeDomEl('span', 'ce-dot');
      if (dot) dot.style.backgroundColor = getEvoTypeColor(g.type);
      const lbl = makeDomEl('span', 'ce-legend-name', getEvoTypeLabel(g.type, g.name));
      const val = makeDomEl('span', 'ce-legend-val', `${short(g.numTokens)} (${g.pct}%)`);
      if (dot) pill.appendChild(dot);
      if (lbl) pill.appendChild(lbl);
      if (val) pill.appendChild(val);
      legendEl.appendChild(pill);
    }

    // 3. KV Cache 前缀边界条
    if (cacheStripEl) {
      clearNodeChildren(cacheStripEl);
      const cb = activeTurn ? {
        cacheReadTokens: activeTurn.cacheRead,
        uncachedTokens: activeTurn.uncachedInput,
        totalInputTokens: activeTurn.totalInput,
        hitRate: activeTurn.cacheHitRate,
        level: activeTurn.cacheLevel,
        hasSystemPromptCache: activeTurn.hasSystemPromptCache,
        cacheBreakpointIndices: activeTurn.cacheBreakpointIndices,
        latestStableMessageIndex: activeTurn.latestStableMessageIndex,
        lastCacheIndex: activeTurn.lastCacheIndex
      } : summary?.latestCacheBoundary;

      if (cb && cb.totalInputTokens > 0) {
        cacheStripEl.hidden = false;
        const left = makeDomEl('div', 'ce-cache-boundary-left');
        const hitTag = makeDomEl(
          'span',
          `ce-cache-pill is-${cb.level || 'good'}`,
          `${t('evo.cache.prefixHit')} ${cb.hitRate != null ? cb.hitRate.toFixed(1) + '%' : '—'}`
        );
        const detail = makeDomEl(
          'span',
          'ce-cache-boundary-detail',
          t('evo.cache.boundaryDetail', {
            cached: short(cb.cacheReadTokens),
            fresh: short(cb.uncachedTokens)
          })
        );
        if (left) {
          if (hitTag) left.appendChild(hitTag);
          if (detail) left.appendChild(detail);
          cacheStripEl.appendChild(left);
        }

        const right = makeDomEl('div', 'ce-cache-boundary-right');
        const metaParts = [];
        if (cb.hasSystemPromptCache) metaParts.push(t('evo.cache.sysCached'));
        if (Array.isArray(cb.cacheBreakpointIndices) && cb.cacheBreakpointIndices.length) {
          metaParts.push(`${t('evo.cache.breakpoints')} #${cb.cacheBreakpointIndices.join(', #')}`);
        } else if (cb.lastCacheIndex != null) {
          metaParts.push(`${t('evo.cache.lastIdx')} #${cb.lastCacheIndex}`);
        }
        if (cb.latestStableMessageIndex != null && cb.latestStableMessageIndex >= 0) {
          metaParts.push(`${t('evo.cache.stableMsg')} #${cb.latestStableMessageIndex}`);
        }
        if (right && metaParts.length) {
          right.textContent = metaParts.join(' · ');
          cacheStripEl.appendChild(right);
        }
      } else {
        cacheStripEl.hidden = true;
      }
    }

    // 4. 可折叠构成树（使用原生 <details>/<summary>）
    clearNodeChildren(treeEl);
    for (const g of bd.groups) {
      const color = getEvoTypeColor(g.type);
      const hasChildren = Array.isArray(g.children) && g.children.length > 0;
      const gDiff = diffMap.get(g.key);
      const label = getEvoTypeLabel(g.type, g.name);

      const buildRowContent = (container) => {
        const left = makeDomEl('div', 'ce-tree-left');
        const dot = makeDomEl('span', 'ce-dot');
        if (dot) dot.style.backgroundColor = color;
        const nameEl = makeDomEl('span', 'ce-tree-name', label);
        if (left) {
          if (dot) left.appendChild(dot);
          if (nameEl) left.appendChild(nameEl);
          if (g.source && g.source !== 'unknown') {
            const srcBadge = makeDomEl('span', 'ce-tree-src', g.source === 'system' ? t('evo.src.system') : t('evo.src.user'));
            if (srcBadge) left.appendChild(srcBadge);
          }
          if (hasChildren) {
            const cnt = makeDomEl('span', 'ce-tree-count', `${g.children.length}`);
            if (cnt) left.appendChild(cnt);
          }
          container.appendChild(left);
        }

        const right = makeDomEl('div', 'ce-tree-right');
        if (right) {
          if (gDiff && gDiff.delta !== 0) {
            const dEl = makeDomEl('span', `ce-delta-chip ${gDiff.delta > 0 ? 'is-up' : 'is-down'}`, formatEvoSignedTokens(gDiff.delta));
            if (dEl) right.appendChild(dEl);
          }
          const track = makeDomEl('span', 'ce-mini-track');
          const fill = makeDomEl('span', 'ce-mini-fill');
          if (fill) {
            fill.style.width = `${Math.max(2, Math.min(100, g.pct))}%`;
            fill.style.backgroundColor = color;
          }
          if (track && fill) {
            track.appendChild(fill);
            right.appendChild(track);
          }
          const val = makeDomEl('span', 'ce-tree-val', `${short(g.numTokens)}`);
          const pct = makeDomEl('span', 'ce-tree-pct', `${g.pct}%`);
          if (val) right.appendChild(val);
          if (pct) right.appendChild(pct);
          container.appendChild(right);
        }
      };

      if (hasChildren) {
        const details = makeDomEl('details', 'ce-tree-details');
        const summaryEl = makeDomEl('summary', 'ce-tree-summary');
        const childrenWrap = makeDomEl('div', 'ce-tree-children');
        if (!details || !summaryEl || !childrenWrap) continue;
        // 默认展开 Chat Messages 与 MCP Tools，方便一眼看清大头
        if (g.type === 'chat_messages' || g.type === 'mcp_tools') {
          details.open = true;
        }
        buildRowContent(summaryEl);
        details.appendChild(summaryEl);

        const childDiffMap = new Map((gDiff?.childrenDiff || []).map(cd => [cd.key, cd]));
        for (const ch of g.children) {
          const chRow = makeDomEl('div', 'ce-tree-child-row');
          if (!chRow) continue;
          const cLeft = makeDomEl('div', 'ce-tree-child-left');
          const cName = makeDomEl('span', 'ce-tree-child-name', formatEvoChildDisplayName(ch.name));
          if (cName) cName.title = ch.name;
          if (cLeft && cName) {
            cLeft.appendChild(cName);
            chRow.appendChild(cLeft);
          }
          const cRight = makeDomEl('div', 'ce-tree-right');
          if (cRight) {
            const cDiff = childDiffMap.get(ch.key);
            if (cDiff && cDiff.delta !== 0) {
              const cdEl = makeDomEl('span', `ce-delta-chip ${cDiff.delta > 0 ? 'is-up' : 'is-down'}`, formatEvoSignedTokens(cDiff.delta));
              if (cdEl) cRight.appendChild(cdEl);
            }
            const cTrack = makeDomEl('span', 'ce-mini-track is-sub');
            const cFill = makeDomEl('span', 'ce-mini-fill');
            const relPct = g.numTokens > 0 ? Math.min(100, (ch.numTokens / g.numTokens) * 100) : ch.pct;
            if (cFill) {
              cFill.style.width = `${Math.max(2, relPct)}%`;
              cFill.style.backgroundColor = color;
              cFill.style.opacity = '0.78';
            }
            if (cTrack && cFill) {
              cTrack.appendChild(cFill);
              cRight.appendChild(cTrack);
            }
            const cVal = makeDomEl('span', 'ce-tree-val', short(ch.numTokens));
            const cPct = makeDomEl('span', 'ce-tree-pct', `${ch.pct}%`);
            if (cVal) cRight.appendChild(cVal);
            if (cPct) cRight.appendChild(cPct);
            chRow.appendChild(cRight);
          }
          childrenWrap.appendChild(chRow);
        }
        details.appendChild(childrenWrap);
        treeEl.appendChild(details);
      } else {
        const leaf = makeDomEl('div', 'ce-tree-leaf');
        if (!leaf) continue;
        buildRowContent(leaf);
        treeEl.appendChild(leaf);
      }
    }
  }

  function renderEvolutionChart(timeline) {
    const svg = el('evo-chart-svg');
    const wrap = el('evo-chart-wrap');
    const emptyEl = el('evo-chart-empty');
    const tooltip = el('evo-chart-tooltip');
    const turns = timeline?.turns || [];
    if (tooltip) tooltip.hidden = true;
    if (!turns.length) {
      if (emptyEl) emptyEl.hidden = false;
      if (wrap) wrap.hidden = true;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;
    if (wrap) wrap.hidden = false;
    if (!svg || typeof svg.replaceChildren !== 'function') return;

    const width = 588;
    const height = 152;
    const padL = 44;
    const padR = 14;
    const padT = 18;
    const padB = 22;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));

    const peak = Math.max(...turns.map(tr => tr.totalContext || 0), 1000);
    const budget = timeline?.summary?.budget || 0;
    const yMax = budget > 0 && peak >= budget * 0.55 ? Math.max(peak * 1.08, budget * 1.04) : peak * 1.15;

    const nodes = [];
    // Y 轴参考网格线
    [0, 0.5, 1].forEach(ratio => {
      const y = padT + plotH * (1 - ratio);
      const val = Math.round(yMax * ratio);
      const grid = createSvgEl('line', {
        x1: padL, y1: y.toFixed(1), x2: width - padR, y2: y.toFixed(1),
        stroke: 'var(--ag-border-subtle, rgba(255,255,255,0.08))',
        'stroke-dasharray': ratio === 0 ? 'none' : '3,3'
      });
      const lbl = createSvgEl('text', {
        x: padL - 6, y: (y + 3).toFixed(1),
        'text-anchor': 'end',
        fill: 'var(--ag-text-muted, #8a8a94)',
        'font-size': '9.5'
      });
      if (lbl) lbl.textContent = val === 0 ? '0' : short(val);
      if (grid) nodes.push(grid);
      if (lbl) nodes.push(lbl);
    });

    // 若预算上限在 Y 轴范围内，绘制预算警戒线
    if (budget > 0 && budget <= yMax) {
      const by = padT + plotH * (1 - budget / yMax);
      const bLine = createSvgEl('line', {
        x1: padL, y1: by.toFixed(1), x2: width - padR, y2: by.toFixed(1),
        stroke: 'var(--ag-ring-danger, #ef4444)',
        'stroke-width': '1',
        'stroke-dasharray': '4,3',
        opacity: '0.65'
      });
      const bTxt = createSvgEl('text', {
        x: width - padR, y: Math.max(10, by - 3).toFixed(1),
        'text-anchor': 'end',
        fill: 'var(--ag-ring-danger, #ef4444)',
        'font-size': '8.5',
        opacity: '0.85'
      });
      if (bTxt) bTxt.textContent = `${t('evo.chart.budget')} ${short(budget)}`;
      if (bLine) nodes.push(bLine);
      if (bTxt) nodes.push(bTxt);
    }

    const n = turns.length;
    const stepW = plotW / Math.max(n, 1);
    const barW = Math.max(5, Math.min(28, stepW * 0.66));
    const labelEvery = n <= 12 ? 1 : Math.ceil(n / 10);

    turns.forEach((tr, idx) => {
      const cx = padL + idx * stepW + stepW / 2;
      const bx = cx - barW / 2;
      const baseY = padT + plotH;

      // Compaction 分隔竖线（位于发生压缩轮次的左侧）
      if (tr.isCompaction) {
        const mx = padL + idx * stepW;
        const cLine = createSvgEl('line', {
          x1: mx.toFixed(1), y1: padT - 4, x2: mx.toFixed(1), y2: baseY,
          stroke: '#ec4899',
          'stroke-width': '1.25',
          'stroke-dasharray': '3,2'
        });
        const cTag = createSvgEl('text', {
          x: (mx + 2).toFixed(1), y: padT - 5,
          fill: '#ec4899',
          'font-size': '8.5',
          'font-weight': '600'
        });
        if (cTag) cTag.textContent = '✂';
        if (cLine) nodes.push(cLine);
        if (cTag) nodes.push(cTag);
      }

      const grp = createSvgEl('g', { style: 'cursor:pointer' });
      const isSelected = tr.turnIndex === evoState.selectedTurnIndex;

      const hitRect = createSvgEl('rect', {
        x: (padL + idx * stepW).toFixed(1),
        y: padT,
        width: stepW.toFixed(1),
        height: plotH,
        fill: isSelected ? 'rgba(56,189,248,0.10)' : 'transparent',
        rx: '3'
      });
      if (hitRect && grp) grp.appendChild(hitRect);

      const hCache = tr.cacheRead > 0 ? Math.max(1.5, (tr.cacheRead / yMax) * plotH) : 0;
      const hUncached = tr.uncachedInput > 0 ? Math.max(1.5, (tr.uncachedInput / yMax) * plotH) : 0;
      const hOut = tr.output > 0 ? Math.max(1.5, (tr.output / yMax) * plotH) : 0;
      const hTotal = Math.min(plotH, hCache + hUncached + hOut);

      let curY = baseY;
      if (hCache > 0) {
        const y0 = Math.max(padT, curY - hCache);
        const r1 = createSvgEl('rect', {
          x: bx.toFixed(1), y: y0.toFixed(1), width: barW.toFixed(1), height: Math.max(1, curY - y0).toFixed(1),
          fill: '#10b981', opacity: isSelected ? '1' : '0.86'
        });
        if (r1 && grp) grp.appendChild(r1);
        curY = y0;
      }
      if (hUncached > 0) {
        const y0 = Math.max(padT, curY - hUncached);
        const r2 = createSvgEl('rect', {
          x: bx.toFixed(1), y: y0.toFixed(1), width: barW.toFixed(1), height: Math.max(1, curY - y0).toFixed(1),
          fill: '#6366f1', opacity: isSelected ? '1' : '0.9'
        });
        if (r2 && grp) grp.appendChild(r2);
        curY = y0;
      }
      if (hOut > 0) {
        const y0 = Math.max(padT, curY - hOut);
        const r3 = createSvgEl('rect', {
          x: bx.toFixed(1), y: y0.toFixed(1), width: barW.toFixed(1), height: Math.max(1, curY - y0).toFixed(1),
          fill: '#f59e0b', opacity: isSelected ? '1' : '0.92'
        });
        if (r3 && grp) grp.appendChild(r3);
        curY = y0;
      }

      if (isSelected && hTotal > 0) {
        const topY = Math.max(padT, baseY - hTotal);
        const outline = createSvgEl('rect', {
          x: (bx - 1.5).toFixed(1), y: (topY - 1.5).toFixed(1),
          width: (barW + 3).toFixed(1), height: (baseY - topY + 2).toFixed(1),
          fill: 'none', stroke: 'var(--ag-text-primary, #ececef)', 'stroke-width': '1.2', rx: '2'
        });
        if (outline && grp) grp.appendChild(outline);
      }

      // 异常事件顶部圆点
      if (tr.isTruncation || tr.isSpike || tr.isCacheDrop || tr.error) {
        const dotColor = (tr.isTruncation || tr.error) ? '#ef4444' : '#f59e0b';
        const dotY = Math.max(padT + 3, curY - 5);
        const evDot = createSvgEl('circle', {
          cx: cx.toFixed(1), cy: dotY.toFixed(1), r: '2.8', fill: dotColor
        });
        if (evDot && grp) grp.appendChild(evDot);
      }

      // X 轴轮次刻度
      if (idx === 0 || idx === n - 1 || idx % labelEvery === 0) {
        const xTxt = createSvgEl('text', {
          x: cx.toFixed(1), y: (height - 5).toFixed(1),
          'text-anchor': 'middle',
          fill: isSelected ? 'var(--ag-text-primary, #ececef)' : 'var(--ag-text-muted, #8a8a94)',
          'font-size': '9.5',
          'font-weight': isSelected ? '600' : '400'
        });
        if (xTxt) xTxt.textContent = `T${tr.turnIndex}`;
        if (xTxt && grp) grp.appendChild(xTxt);
      }

      if (grp) {
        grp.addEventListener?.('mouseenter', () => {
          if (!tooltip) return;
          clearNodeChildren(tooltip);
          const title = makeDomEl('strong', '', `T${tr.turnIndex} · ${tr.model || t('speed.unknown')}`);
          const l1 = makeDomEl('div', '', `${t('evo.tip.total')}: ${short(tr.totalContext)} (${formatEvoSignedTokens(tr.deltaContext)})`);
          const l2 = makeDomEl('div', '', `${t('evo.tip.cache')}: ${short(tr.cacheRead)} / ${t('evo.tip.fresh')}: ${short(tr.uncachedInput)}${tr.cacheHitRate != null ? ` (${tr.cacheHitRate.toFixed(1)}%)` : ''}`);
          const l3 = makeDomEl('div', '', `${t('evo.tip.output')}: ${short(tr.output)}${tr.thinking > 0 ? ` (${t('evo.tip.thinking')} ${short(tr.thinking)})` : ''}`);
          if (title) tooltip.appendChild(title);
          if (l1) tooltip.appendChild(l1);
          if (l2) tooltip.appendChild(l2);
          if (l3) tooltip.appendChild(l3);
          tooltip.hidden = false;
          if (tooltip.style) {
            tooltip.style.top = '6px';
            if (cx > width * 0.55) {
              tooltip.style.left = '8px';
              tooltip.style.right = 'auto';
            } else {
              tooltip.style.right = '8px';
              tooltip.style.left = 'auto';
            }
          }
        });
        grp.addEventListener?.('mouseleave', () => {
          if (tooltip) tooltip.hidden = true;
        });
        grp.addEventListener?.('click', () => {
          evoState.selectedTurnIndex = tr.turnIndex;
          renderContextEvolutionTab();
          const rowEl = el(`evo-turn-row-${tr.turnIndex}`);
          if (rowEl) {
            rowEl.open = true;
            rowEl.scrollIntoView?.({ block: 'nearest' });
          }
        });
        nodes.push(grp);
      }
    });

    svg.replaceChildren(...nodes);
  }

  function buildEventBadges(tr) {
    const badges = [];
    if (tr.isCompaction) badges.push({ cls: 'is-compaction', text: t('evo.event.compaction') });
    if (tr.truncationReason === 'prompt_cache_ttl_expired') badges.push({ cls: 'is-danger', text: t('evo.event.truncTtl') });
    if (tr.truncationReason === 'max_token_limit') badges.push({ cls: 'is-danger', text: t('evo.event.truncLimit') });
    if (tr.isSpike) badges.push({ cls: 'is-warn', text: t('evo.event.spike') });
    if (tr.isCacheDrop) badges.push({ cls: 'is-warn', text: t('evo.event.cacheDrop') });
    if (tr.isColdStart) badges.push({ cls: 'is-muted', text: t('evo.event.coldStart') });
    if (tr.error) badges.push({ cls: 'is-danger', text: tr.errorClassification?.badgeText || t('evo.event.error') });
    return badges;
  }

  function renderTurnLedger(timeline) {
    const listEl = el('evo-turn-list');
    const emptyEl = el('evo-turn-empty');
    const btnAll = el('evo-filter-all');
    const btnEvents = el('evo-filter-events');
    const btnSort = el('evo-sort-toggle');
    if (!listEl) return;

    const allTurns = timeline?.turns || [];
    const eventTurns = allTurns.filter(tr => tr.events && tr.events.length > 0 && !(tr.events.length === 1 && tr.events[0] === 'cold_start'));
    if (btnAll) {
      btnAll.textContent = `${t('evo.filter.all')} (${allTurns.length})`;
      setPillActive(btnAll, evoState.filterMode === 'all');
    }
    if (btnEvents) {
      btnEvents.textContent = `${t('evo.filter.events')} (${eventTurns.length})`;
      setPillActive(btnEvents, evoState.filterMode === 'events');
    }
    if (btnSort) {
      btnSort.textContent = evoState.sortOrder === 'desc' ? t('evo.sort.desc') : t('evo.sort.asc');
    }

    let visible = evoState.filterMode === 'events' ? eventTurns.slice() : allTurns.slice();
    if (evoState.sortOrder === 'desc') visible.reverse();

    if (!visible.length) {
      clearNodeChildren(listEl);
      if (emptyEl) {
        emptyEl.textContent = allTurns.length ? t('evo.turn.noEvents') : t('evo.turn.empty');
        emptyEl.hidden = false;
      }
      return;
    }
    if (emptyEl) emptyEl.hidden = true;

    const scaleDenom = Math.max(timeline?.summary?.peakContextTokens || 1, timeline?.summary?.budget || 0, 1);
    clearNodeChildren(listEl);

    for (const tr of visible) {
      // 压缩事件分隔条（按时间正序浏览时突出显示上下文收缩）
      if (tr.isCompaction) {
        const divider = makeDomEl(
          'div',
          'ce-compaction-divider',
          t('evo.compaction.banner', {
            turn: tr.turnIndex,
            covered: tr.stepsCoveredCount || '—',
            delta: formatEvoSignedTokens(tr.deltaContext)
          })
        );
        if (divider) listEl.appendChild(divider);
      }

      const details = makeDomEl('details', `ce-turn-item${tr.turnIndex === evoState.selectedTurnIndex ? ' is-selected' : ''}`);
      if (!details) continue;
      details.id = `evo-turn-row-${tr.turnIndex}`;
      if (tr.turnIndex === evoState.selectedTurnIndex) details.open = true;

      const summaryEl = makeDomEl('summary', 'ce-turn-summary');
      if (!summaryEl) continue;

      const topRow = makeDomEl('div', 'ce-turn-top');
      const left = makeDomEl('div', 'ce-turn-left');
      const idPill = makeDomEl('span', 'ce-turn-id', `T${tr.turnIndex}`);
      if (left && idPill) left.appendChild(idPill);

      if (tr.minStep != null) {
        const stepStr = tr.minStep === tr.maxStep ? `Step ${tr.minStep}` : `Step ${tr.minStep}–${tr.maxStep}`;
        const stEl = makeDomEl('span', 'ce-turn-step', stepStr);
        if (left && stEl) left.appendChild(stEl);
      }

      const clockStr = formatEvoTimeClock(tr.createdAt);
      if (clockStr) {
        const tmEl = makeDomEl('span', 'ce-turn-clock', clockStr);
        if (left && tmEl) left.appendChild(tmEl);
      }

      const badges = buildEventBadges(tr);
      for (const b of badges) {
        const bEl = makeDomEl('span', `ce-ev-badge ${b.cls}`, b.text);
        if (left && bEl) left.appendChild(bEl);
      }

      const right = makeDomEl('div', 'ce-turn-right');
      const totEl = makeDomEl('span', 'ce-turn-total', short(tr.totalContext));
      const deltaEl = makeDomEl(
        'span',
        `ce-delta-chip ${tr.deltaContext > 0 ? 'is-up' : (tr.deltaContext < 0 ? 'is-down' : 'is-flat')}`,
        tr.turnIndex === 1 ? short(tr.totalContext) : formatEvoSignedTokens(tr.deltaContext)
      );
      if (right) {
        if (totEl) right.appendChild(totEl);
        if (deltaEl) right.appendChild(deltaEl);
        if (tr.cacheHitRate != null) {
          const hitEl = makeDomEl('span', `ce-cache-pill is-${tr.cacheLevel || 'good'}`, `${tr.cacheHitRate.toFixed(0)}%`);
          if (hitEl) right.appendChild(hitEl);
        }
      }
      if (topRow) {
        if (left) topRow.appendChild(left);
        if (right) topRow.appendChild(right);
        summaryEl.appendChild(topRow);
      }

      // 6px 水平堆叠条
      const barWrap = makeDomEl('div', 'ce-turn-bar-track');
      if (barWrap) {
        const wCache = (tr.cacheRead / scaleDenom) * 100;
        const wFresh = (tr.uncachedInput / scaleDenom) * 100;
        const wOut = (tr.output / scaleDenom) * 100;
        if (wCache > 0) {
          const s1 = makeDomEl('span', 'ce-turn-bar-seg is-cache');
          if (s1) { s1.style.width = `${Math.max(0.8, wCache).toFixed(2)}%`; barWrap.appendChild(s1); }
        }
        if (wFresh > 0) {
          const s2 = makeDomEl('span', 'ce-turn-bar-seg is-fresh');
          if (s2) { s2.style.width = `${Math.max(0.8, wFresh).toFixed(2)}%`; barWrap.appendChild(s2); }
        }
        if (wOut > 0) {
          const s3 = makeDomEl('span', 'ce-turn-bar-seg is-out');
          if (s3) { s3.style.width = `${Math.max(0.8, wOut).toFixed(2)}%`; barWrap.appendChild(s3); }
        }
        summaryEl.appendChild(barWrap);
      }

      summaryEl.addEventListener?.('click', () => {
        if (evoState.selectedTurnIndex !== tr.turnIndex) {
          evoState.selectedTurnIndex = tr.turnIndex;
          // 同步更新图表选中态和构成树（若该轮有快照）
          renderEvolutionChart(timeline);
          if (tr.tokenBreakdown) renderBreakdownSection(timeline.summary, tr);
        }
      });

      details.appendChild(summaryEl);

      // 展开详情体
      const body = makeDomEl('div', 'ce-turn-body');
      if (body) {
        const grid = makeDomEl('div', 'ce-turn-grid');
        const cells = [
          [t('evo.detail.cacheRead'), fmt(tr.cacheRead)],
          [t('evo.detail.uncached'), fmt(tr.uncachedInput)],
          [t('evo.detail.thinking'), fmt(tr.thinking)],
          [t('evo.detail.response'), fmt(tr.responseTokens)],
          [t('evo.detail.latency'), tr.speed?.ttft != null ? `${tr.speed.ttft}s / ${tr.speed.duration ?? '—'}s` : '—'],
          [t('evo.detail.speed'), tr.speed?.tps != null ? `${tr.speed.tps} tok/s` : '—']
        ];
        for (const [k, v] of cells) {
          const cell = makeDomEl('div', 'ce-turn-cell');
          const kl = makeDomEl('div', 'ce-turn-cell-k', k);
          const vl = makeDomEl('div', 'ce-turn-cell-v', v);
          if (cell && kl && vl) {
            cell.appendChild(kl);
            cell.appendChild(vl);
            grid?.appendChild(cell);
          }
        }
        if (grid) body.appendChild(grid);

        const metaLine = [];
        if (tr.model) metaLine.push(tr.model);
        if (tr.percent != null) metaLine.push(`${t('evo.detail.windowPct')} ${tr.percent.toFixed(1)}%`);
        if (tr.startStepIndex != null) metaLine.push(`${t('evo.detail.startStep')} #${tr.startStepIndex}`);
        if (tr.checkpointIndex != null && tr.checkpointIndex >= 0) {
          metaLine.push(`Checkpoint #${tr.checkpointIndex}${tr.stepsCoveredCount ? ` (${tr.stepsCoveredCount} steps)` : ''}`);
        }
        if (tr.cacheBreakpointIndices.length) {
          metaLine.push(`${t('evo.cache.breakpoints')} #${tr.cacheBreakpointIndices.join(',#')}`);
        }
        if (metaLine.length) {
          const ml = makeDomEl('div', 'ce-turn-meta-line', metaLine.join(' · '));
          if (ml) body.appendChild(ml);
        }

        // 若存在该轮与上一轮的 tokenBreakdown 快照，展示逐轮构成 Diff
        if (tr.breakdownDiff && tr.breakdownDiff.groups.length) {
          const diffBox = makeDomEl('div', 'ce-diff-box');
          const diffHdr = makeDomEl('div', 'ce-diff-hdr', `${t('evo.diff.title', { prev: tr.turnIndex - 1 })} (${formatEvoSignedTokens(tr.breakdownDiff.totalDelta)})`);
          if (diffBox && diffHdr) {
            diffBox.appendChild(diffHdr);
            const diffList = makeDomEl('div', 'ce-diff-list');
            for (const dg of tr.breakdownDiff.groups.slice(0, 6)) {
              const row = makeDomEl('div', 'ce-diff-row');
              const dl = makeDomEl('span', 'ce-diff-name');
              const dot = makeDomEl('span', 'ce-dot');
              if (dot) dot.style.backgroundColor = getEvoTypeColor(dg.type);
              const txt = makeDomEl('span', '', getEvoTypeLabel(dg.type, dg.name));
              if (dl && dot && txt) { dl.appendChild(dot); dl.appendChild(txt); }
              const dr = makeDomEl('span', `ce-delta-chip ${dg.delta > 0 ? 'is-up' : 'is-down'}`, formatEvoSignedTokens(dg.delta));
              if (row && dl && dr) {
                row.appendChild(dl);
                row.appendChild(dr);
                diffList?.appendChild(row);
              }
              if (dg.childrenDiff && dg.childrenDiff.length) {
                const subStr = dg.childrenDiff.slice(0, 3).map(c => `${formatEvoChildDisplayName(c.name)} ${formatEvoSignedTokens(c.delta)}`).join(' · ');
                const subRow = makeDomEl('div', 'ce-diff-sub', subStr);
                if (subRow) diffList?.appendChild(subRow);
              }
            }
            if (diffList) diffBox.appendChild(diffList);
            body.appendChild(diffBox);
          }
        }
        details.appendChild(body);
      }
      listEl.appendChild(details);
    }
  }

  function renderDeepInspectorSection() {
    const btnLoad = el('btn-evo-load-deep');
    const btnRelease = el('btn-evo-release-deep');
    const hintEl = el('evo-deep-hint');
    const errEl = el('evo-deep-error');
    const bodyEl = el('evo-deep-body');
    const summaryEl = el('evo-deep-summary');
    const contentEl = el('evo-deep-content');
    if (!bodyEl || !contentEl) return;

    if (btnLoad) {
      btnLoad.disabled = evoState.deepLoading || !state.route;
      btnLoad.textContent = evoState.deepLoading
        ? t('evo.deep.loading')
        : (evoState.deepSnapshot ? t('evo.deep.reloadBtn') : t('evo.deep.loadBtn'));
    }
    if (btnRelease) btnRelease.hidden = !evoState.deepSnapshot;
    if (errEl) {
      errEl.hidden = !evoState.deepError;
      errEl.textContent = evoState.deepError ? translateBackendText(evoState.deepError) : '';
    }

    const snap = evoState.deepSnapshot;
    if (!snap) {
      bodyEl.hidden = true;
      if (hintEl) hintEl.hidden = false;
      clearNodeChildren(contentEl);
      return;
    }
    if (hintEl) hintEl.hidden = true;
    bodyEl.hidden = false;

    if (summaryEl) {
      summaryEl.textContent = t('evo.deep.summary', {
        turn: evoState.deepTurnIndex || '—',
        msgs: snap.messageCount,
        msgTok: short(snap.totalMessageTokens),
        secs: snap.promptSections.length,
        tools: snap.totalToolsCount
      });
    }

    // 同步子分页高亮
    ['messages', 'top', 'sections', 'tools'].forEach(tabKey => {
      const b = el(`evo-deep-tab-${tabKey}`);
      if (b) setPillActive(b, evoState.deepTab === tabKey);
    });

    clearNodeChildren(contentEl);

    if (evoState.deepTab === 'messages' || evoState.deepTab === 'top') {
      const list = evoState.deepTab === 'top' ? snap.topMessages : snap.messages;
      if (!list.length) {
        const emp = makeDomEl('div', 'ce-empty-note', t('evo.deep.noMessages'));
        if (emp) contentEl.appendChild(emp);
        return;
      }
      const maxTok = Math.max(...list.map(m => m.numTokens || 0), 1);
      for (const m of list.slice(0, 80)) {
        const det = makeDomEl('details', 'ce-msg-item');
        const sum = makeDomEl('summary', 'ce-msg-summary');
        if (!det || !sum) continue;
        const roleMeta = EVO_ROLE_META[m.role] || EVO_ROLE_META.other;

        const rowTop = makeDomEl('div', 'ce-msg-top');
        const left = makeDomEl('div', 'ce-msg-left');
        const idxEl = makeDomEl('span', 'ce-msg-idx', `#${m.index + 1}`);
        const roleEl = makeDomEl('span', `ce-role-badge ${roleMeta.cls}`, t(roleMeta.labelKey));
        if (left) {
          if (idxEl) left.appendChild(idxEl);
          if (roleEl) left.appendChild(roleEl);
          if (m.stepIdx != null) {
            const st = makeDomEl('span', 'ce-turn-step', `Step ${m.stepIdx}`);
            if (st) left.appendChild(st);
          }
          if (m.hasCacheBreakpoint) {
            const bp = makeDomEl('span', 'ce-ev-badge is-compaction', t('evo.deep.cacheBp'));
            if (bp) left.appendChild(bp);
          }
          if (m.toolResultIsError) {
            const er = makeDomEl('span', 'ce-ev-badge is-danger', t('evo.deep.toolErr'));
            if (er) left.appendChild(er);
          }
          if (m.hasThinking) {
            const th = makeDomEl('span', 'ce-ev-badge is-muted', 'CoT');
            if (th) left.appendChild(th);
          }
        }

        const right = makeDomEl('div', 'ce-tree-right');
        if (right) {
          const track = makeDomEl('span', 'ce-mini-track is-sub');
          const fill = makeDomEl('span', 'ce-mini-fill');
          if (fill) {
            fill.style.width = `${Math.max(2, (m.numTokens / maxTok) * 100)}%`;
            fill.style.backgroundColor = m.role === 'tool' ? '#06b6d4' : (m.role === 'user' ? '#3b82f6' : '#f59e0b');
          }
          if (track && fill) { track.appendChild(fill); right.appendChild(track); }
          const tokEl = makeDomEl('span', 'ce-tree-val', `${m.estimated ? '~' : ''}${short(m.numTokens)}`);
          const pctEl = makeDomEl('span', 'ce-tree-pct', `${m.pct}%`);
          if (tokEl) right.appendChild(tokEl);
          if (pctEl) right.appendChild(pctEl);
        }
        if (rowTop) {
          if (left) rowTop.appendChild(left);
          if (right) rowTop.appendChild(right);
          sum.appendChild(rowTop);
        }

        const preview = makeDomEl('div', 'ce-msg-preview', m.textPreview || (m.hasThinking ? m.thinkingPreview : t('evo.deep.emptyMsg')));
        if (preview) sum.appendChild(preview);
        det.appendChild(sum);

        const body = makeDomEl('div', 'ce-msg-body');
        if (body) {
          if (m.toolCalls && m.toolCalls.length) {
            const tcWrap = makeDomEl('div', 'ce-msg-tools');
            for (const tc of m.toolCalls) {
              const tcChip = makeDomEl('div', 'ce-msg-tool-chip', `🔧 ${tc.name}${tc.argsPreview ? ` — ${tc.argsPreview}` : ''}`);
              if (tcChip) tcWrap?.appendChild(tcChip);
            }
            if (tcWrap) body.appendChild(tcWrap);
          }
          if (m.hasThinking && m.fullThinking) {
            const thLbl = makeDomEl('div', 'ce-msg-subhdr', `Thinking (${fmt(m.thinkingChars)} chars)`);
            const thPre = makeDomEl('pre', 'ce-msg-pre is-thinking', m.fullThinking);
            if (thLbl) body.appendChild(thLbl);
            if (thPre) body.appendChild(thPre);
          }
          if (m.fullText) {
            const txLbl = makeDomEl('div', 'ce-msg-subhdr', `Content (${fmt(m.textChars)} chars)`);
            const txPre = makeDomEl('pre', 'ce-msg-pre', m.fullText);
            if (txLbl) body.appendChild(txLbl);
            if (txPre) body.appendChild(txPre);
          }
          det.appendChild(body);
        }
        contentEl.appendChild(det);
      }
      return;
    }

    if (evoState.deepTab === 'sections') {
      if (!snap.promptSections.length) {
        const note = snap.systemPromptChars > 0
          ? t('evo.deep.sysPromptOnly', { chars: fmt(snap.systemPromptChars), tok: short(snap.systemPromptEstTokens) })
          : t('evo.deep.noSections');
        const emp = makeDomEl('div', 'ce-empty-note', note);
        if (emp) contentEl.appendChild(emp);
        return;
      }
      const maxSec = Math.max(...snap.promptSections.map(s => s.estTokens || 0), 1);
      for (const sec of snap.promptSections) {
        const det = makeDomEl('details', 'ce-msg-item');
        const sum = makeDomEl('summary', 'ce-msg-summary');
        if (!det || !sum) continue;
        const top = makeDomEl('div', 'ce-msg-top');
        const left = makeDomEl('div', 'ce-msg-left');
        const dot = makeDomEl('span', 'ce-dot');
        if (dot) dot.style.backgroundColor = getEvoTypeColor(sec.tokenType);
        const title = makeDomEl('span', 'ce-tree-name', sec.title);
        if (left) {
          if (dot) left.appendChild(dot);
          if (title) left.appendChild(title);
          if (sec.hasDynamic) {
            const dyn = makeDomEl('span', 'ce-ev-badge is-warn', t('evo.deep.dynamic'));
            if (dyn) left.appendChild(dyn);
          }
        }
        const right = makeDomEl('div', 'ce-tree-right');
        if (right) {
          const track = makeDomEl('span', 'ce-mini-track is-sub');
          const fill = makeDomEl('span', 'ce-mini-fill');
          if (fill) {
            fill.style.width = `${Math.max(2, (sec.estTokens / maxSec) * 100)}%`;
            fill.style.backgroundColor = getEvoTypeColor(sec.tokenType);
          }
          if (track && fill) { track.appendChild(fill); right.appendChild(track); }
          const val = makeDomEl('span', 'ce-tree-val', `~${short(sec.estTokens)}`);
          if (val) right.appendChild(val);
        }
        if (top) {
          if (left) top.appendChild(left);
          if (right) top.appendChild(right);
          sum.appendChild(top);
        }
        const prev = makeDomEl('div', 'ce-msg-preview', sec.preview);
        if (prev) sum.appendChild(prev);
        det.appendChild(sum);
        const pre = makeDomEl('pre', 'ce-msg-pre', sec.fullContent);
        if (pre) det.appendChild(pre);
        contentEl.appendChild(det);
      }
      return;
    }

    if (evoState.deepTab === 'tools') {
      if (!snap.toolGroups.length) {
        const emp = makeDomEl('div', 'ce-empty-note', t('evo.deep.noTools'));
        if (emp) contentEl.appendChild(emp);
        return;
      }
      const maxGrp = Math.max(...snap.toolGroups.map(g => g.estTokens || 0), 1);
      for (const grp of snap.toolGroups) {
        const det = makeDomEl('details', 'ce-tree-details');
        const sum = makeDomEl('summary', 'ce-tree-summary');
        const wrap = makeDomEl('div', 'ce-tree-children');
        if (!det || !sum || !wrap) continue;
        const color = grp.isMcp ? EVO_TYPE_COLORS.mcp_tools : EVO_TYPE_COLORS.tools;
        const left = makeDomEl('div', 'ce-tree-left');
        const dot = makeDomEl('span', 'ce-dot');
        if (dot) dot.style.backgroundColor = color;
        const nm = makeDomEl('span', 'ce-tree-name', grp.isMcp ? `MCP · ${grp.serverName}` : t('evo.type.tools'));
        const cnt = makeDomEl('span', 'ce-tree-count', `${grp.tools.length}`);
        if (left) {
          if (dot) left.appendChild(dot);
          if (nm) left.appendChild(nm);
          if (cnt) left.appendChild(cnt);
          sum.appendChild(left);
        }
        const right = makeDomEl('div', 'ce-tree-right');
        if (right) {
          const track = makeDomEl('span', 'ce-mini-track');
          const fill = makeDomEl('span', 'ce-mini-fill');
          if (fill) {
            fill.style.width = `${Math.max(2, (grp.estTokens / maxGrp) * 100)}%`;
            fill.style.backgroundColor = color;
          }
          if (track && fill) { track.appendChild(fill); right.appendChild(track); }
          const val = makeDomEl('span', 'ce-tree-val', `~${short(grp.estTokens)}`);
          if (val) right.appendChild(val);
          sum.appendChild(right);
        }
        det.appendChild(sum);
        for (const td of grp.tools) {
          const row = makeDomEl('div', 'ce-tree-child-row');
          const cl = makeDomEl('div', 'ce-tree-child-left');
          const cn = makeDomEl('span', 'ce-tree-child-name', td.name);
          if (cl && cn) { cl.appendChild(cn); row?.appendChild(cl); }
          const cr = makeDomEl('div', 'ce-tree-right');
          const cv = makeDomEl('span', 'ce-tree-val', `~${short(td.estTokens)}`);
          if (cr && cv) { cr.appendChild(cv); row?.appendChild(cr); }
          if (row) wrap.appendChild(row);
        }
        det.appendChild(wrap);
        contentEl.appendChild(det);
      }
    }
  }

  function renderContextEvolutionTab() {
    const statusEl = el('evo-status-banner');
    const btnRefresh = el('btn-evo-refresh');
    if (btnRefresh) {
      btnRefresh.disabled = evoState.loading || !state.route;
      btnRefresh.textContent = evoState.loading ? t('evo.refreshing') : t('evo.refresh');
    }

    if (statusEl) {
      if (!state.route) {
        statusEl.textContent = t('evo.noSession');
        statusEl.className = 'ce-status-banner is-muted';
        statusEl.hidden = false;
      } else if (evoState.error) {
        statusEl.textContent = `${t('evo.err.prefix')}: ${translateBackendText(evoState.error)}`;
        statusEl.className = 'ce-status-banner is-error';
        statusEl.hidden = false;
      } else if (evoState.loading && !evoState.timeline?.turns?.length) {
        statusEl.textContent = t('evo.loading');
        statusEl.className = 'ce-status-banner is-muted';
        statusEl.hidden = false;
      } else {
        statusEl.hidden = true;
      }
    }

    const timeline = evoState.timeline;
    const summary = timeline?.summary || null;
    const selectedTurn = timeline?.turns?.find(tr => tr.turnIndex === evoState.selectedTurnIndex) || summary?.latestTurn || null;

    renderEvolutionKpiStrip(summary);
    renderBreakdownSection(summary, selectedTurn);
    renderEvolutionChart(timeline);
    renderTurnLedger(timeline);
    renderDeepInspectorSection();
  }

  // 事件绑定
  el('btn-evo-refresh')?.addEventListener('click', () => {
    void fetchFullEvolutionTimeline(true);
  });
  el('evo-filter-all')?.addEventListener('click', () => {
    evoState.filterMode = 'all';
    renderTurnLedger(evoState.timeline);
  });
  el('evo-filter-events')?.addEventListener('click', () => {
    evoState.filterMode = 'events';
    renderTurnLedger(evoState.timeline);
  });
  el('evo-sort-toggle')?.addEventListener('click', () => {
    evoState.sortOrder = evoState.sortOrder === 'asc' ? 'desc' : 'asc';
    renderTurnLedger(evoState.timeline);
  });
  el('btn-evo-load-deep')?.addEventListener('click', () => {
    void fetchDeepContextMessages();
  });
  el('btn-evo-release-deep')?.addEventListener('click', () => {
    releaseDeepContextMemory(true);
  });
  ['messages', 'top', 'sections', 'tools'].forEach(tabKey => {
    el(`evo-deep-tab-${tabKey}`)?.addEventListener('click', () => {
      evoState.deepTab = tabKey;
      renderDeepInspectorSection();
    });
  });
  el('btn-open-evolution-from-session')?.addEventListener('click', () => {
    switchContextTab('evolution');
  });

  function setEvolutionTestDataForTest(rows, deepRow = null, snapshots = null) {
    resetContextInspectorSession(state.route || '00000000-0000-0000-0000-000000000001');
    if (snapshots && typeof snapshots === 'object') {
      for (const [k, v] of Object.entries(snapshots)) {
        const parsed = parseTokenBreakdown(v);
        if (parsed) evoState.breakdownSnapshots.set(k, parsed);
      }
    }
    evoState.rawRows = Array.isArray(rows) ? rows.slice() : [];
    for (let i = 0; i < evoState.rawRows.length; i++) {
      storeBreakdownSnapshot(evoState.rawRows[i], i);
    }
    evoState.lastFetchedCount = evoState.rawRows.length;
    evoState.lastFetchedAt = Date.now();
    rebuildEvolutionTimeline();
    if (deepRow && typeof parseDeepContextSnapshot === 'function') {
      evoState.deepSnapshot = parseDeepContextSnapshot(deepRow);
      evoState.deepTurnIndex = evoState.timeline?.summary?.totalTurns || evoState.rawRows.length;
    }
    renderContextEvolutionTab();
    return evoState.timeline;
  }
