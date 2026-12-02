  // =========================================================================
  // 会话快捷按钮（归档 / 置顶）显示控制模块
  // - 纯本地 Electron DOM 样式控制，不触碰提示词、外发请求或官方原版包
  // - 仅作用于会话顶栏与侧边栏会话行外露的纯图标快捷按钮，严格保留「⋮」菜单
  //   与右键菜单中的归档 / 置顶入口，以及已归档会话的「取消归档」入口。
  // - 开关状态持久化至 uiPreferences（showArchiveButton / showPinButton）与
  //   localStorage，实时生效无需重启。
  // =========================================================================
  const CONV_ACT_STYLE_ID = 'ag-conv-actions-style';
  const CONV_ACT_LOCAL_STORAGE_KEY = 'ag_conv_action_buttons_v1';
  const CONV_ACT_KIND_ATTR = 'data-hakimi-conv-action';
  const CONV_ACT_HIDDEN_ATTR = 'data-hakimi-conv-action-hidden';

  const CONV_ACT_EXCLUDE_LABEL_RE =
    /\b(?:unarchive|archived|restore|filter|tab|tabs|sidebar|panel|section|group|project|workspace|environment|more|menu|options|actions|settings|search|close|split|fork|copy|stop|delete|remove|rename)\b|取消归档|取消歸檔|取消封存|已归档|已歸檔|已封存|恢复|恢復|筛选|篩選|标签页|標籤頁|分頁|侧边栏|側邊欄|工作区|工作區|项目|項目|环境|環境|更多|菜单|選單|设置|設定|搜索|搜尋|删除|刪除|重命名|置顶操作|置頂操作|置顶会话列表|仅固定|僅固定/i;
  const CONV_ACT_ARCHIVE_LABEL_RE =
    /^(?:archive(?:\s+(?:this\s+)?(?:conversation|chat|thread|session))?|归档(?:此?(?:会话|对话))?|歸檔(?:此?(?:會話|對話))?|封存(?:此?(?:工作階段|會話|對話))?)$/i;
  const CONV_ACT_PIN_LABEL_RE =
    /^(?:(?:un)?pin(?:\s*\/\s*unpin)?(?:\s+(?:this\s+)?(?:conversation|chat|thread|session))?|(?:取消)?(?:置顶|置頂|钉选|釘選|固定)(?:此?(?:会话|对话|會話|對話|工作階段))?)$/i;

  const CONV_ACT_EXCLUDE_TESTID_RE =
    /(?:unarchive|archived|restore|filter|tab|sidebar-toggle|section|group|list|header|pinned|title|menu|more|delete|remove)/i;
  const CONV_ACT_ARCHIVE_TESTID_RE =
    /(?:^|[-_])archive(?:$|[-_](?:btn|button|action|conversation|chat|icon|toggle))/i;
  const CONV_ACT_PIN_TESTID_RE =
    /(?:^|[-_])(?:un)?pin(?:$|[-_](?:btn|button|action|conversation|chat|icon|toggle))/i;

  const CONV_ACT_ARCHIVE_ICONS = new Set(['archive', 'archiveicon']);
  const CONV_ACT_PIN_ICONS = new Set([
    'pin', 'pinoff', 'pin-off', 'pin_off', 'pinicon', 'pinofficon',
    'keep', 'keepoff', 'keep-off', 'keep_off', 'keepicon', 'keepofficon',
    'pushpin', 'push-pin', 'push_pin', 'pushpinicon'
  ]);
  const CONV_ACT_ICON_FONT_CLS_RE = /(?:material[-_](?:symbols|icons)|google[-_]symbols|font[-_](?:symbols|icons?)|symbol[-_]icon)/i;
  const CONV_ACT_LIGATURE_TOKEN_RE = /^[a-z][a-z0-9_]{1,24}$/;
  const CONV_ACT_ICON_FONT_FAMILY_RE = /(?:material|symbols|icons)/i;
  const CONV_ACT_EXCLUDED_ROLES = new Set(['menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab']);

  let convActionPrefs = {
    showArchiveButton: true,
    showPinButton: true
  };
  let convActionsObserver = null;
  let isSyncingConvActions = false;

  function normalizeConvActionPrefs(raw, fallback = convActionPrefs) {
    const base = {
      showArchiveButton: fallback?.showArchiveButton !== false,
      showPinButton: fallback?.showPinButton !== false
    };
    if (!raw || typeof raw !== 'object') return base;
    return {
      showArchiveButton: typeof raw.showArchiveButton === 'boolean' ? raw.showArchiveButton : base.showArchiveButton,
      showPinButton: typeof raw.showPinButton === 'boolean' ? raw.showPinButton : base.showPinButton
    };
  }

  function getConvActionPrefs() {
    return {
      showArchiveButton: convActionPrefs.showArchiveButton,
      showPinButton: convActionPrefs.showPinButton
    };
  }

  function applyConvActionPrefsState(nextRaw) {
    const next = normalizeConvActionPrefs(nextRaw, convActionPrefs);
    const changed =
      next.showArchiveButton !== convActionPrefs.showArchiveButton ||
      next.showPinButton !== convActionPrefs.showPinButton;
    convActionPrefs = next;
    return changed;
  }

  // 启动时优先从宿主持久化快照恢复，无快照时回退 localStorage
  (() => {
    const bootUi = (typeof window !== 'undefined' && window.__AGContextMeterSettings?.uiPreferences) || null;
    if (bootUi && (typeof bootUi.showArchiveButton === 'boolean' || typeof bootUi.showPinButton === 'boolean')) {
      applyConvActionPrefsState(bootUi);
      return;
    }
    try {
      const saved = localStorage?.getItem(CONV_ACT_LOCAL_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') applyConvActionPrefsState(parsed);
      }
    } catch {}
  })();

  function normalizeActionLabelText(raw) {
    if (typeof raw !== 'string') return '';
    return raw
      .replace(/\s*[\(\[（【][^)\]）】]{1,32}[\)\]）】]\s*$/u, '')
      .replace(/\s*(?:·|—|-)\s*(?:(?:Cmd|Ctrl|Alt|Option|Shift|Meta|⌘|⌥|⇧|⌃)[\s+\-]*)+[A-Z0-9]\s*$/iu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 返回 'archive' | 'pin' | 'exclude' | null
  function classifyConvActionLabel(raw) {
    const text = normalizeActionLabelText(raw);
    if (!text || text.length > 64) return null;
    if (CONV_ACT_EXCLUDE_LABEL_RE.test(text)) return 'exclude';
    if (CONV_ACT_ARCHIVE_LABEL_RE.test(text)) return 'archive';
    if (CONV_ACT_PIN_LABEL_RE.test(text)) return 'pin';
    return null;
  }

  function classifyConvActionTestId(raw) {
    if (typeof raw !== 'string') return null;
    const val = raw.trim();
    if (!val || val.length > 96) return null;
    if (CONV_ACT_EXCLUDE_TESTID_RE.test(val)) return 'exclude';
    if (CONV_ACT_ARCHIVE_TESTID_RE.test(val)) return 'archive';
    if (CONV_ACT_PIN_TESTID_RE.test(val)) return 'pin';
    return null;
  }

  function classifyConvActionIconName(raw) {
    if (typeof raw !== 'string') return null;
    const lower = raw.trim().toLowerCase().replace(/^(?:lucide-|icon-|material-|google-)/, '');
    if (!lower) return null;
    if (lower.includes('unarchive') || lower.includes('restore')) return 'exclude';
    if (CONV_ACT_ARCHIVE_ICONS.has(lower)) return 'archive';
    if (CONV_ACT_PIN_ICONS.has(lower)) return 'pin';
    return null;
  }

  function getElementClassString(node) {
    if (!node || node.nodeType !== 1) return '';
    if (typeof node.className === 'string') return node.className;
    if (typeof node.className?.baseVal === 'string') return node.className.baseVal;
    return String(node.getAttribute?.('class') || '');
  }

  function isIconFontElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const cls = getElementClassString(node);
    if (CONV_ACT_ICON_FONT_CLS_RE.test(cls)) return true;
    if (node.hasAttribute?.('data-icon') || node.hasAttribute?.('data-lucide')) return true;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'SPAN' || tag === 'I') {
      const txt = String(node.textContent || '').trim();
      if (CONV_ACT_LIGATURE_TOKEN_RE.test(txt)) {
        if (node.getAttribute?.('aria-hidden') === 'true') return true;
        try {
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            const ff = window.getComputedStyle(node)?.fontFamily || '';
            if (CONV_ACT_ICON_FONT_FAMILY_RE.test(ff)) return true;
          }
        } catch {}
      }
    }
    return false;
  }

  function isSrOnlyElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const cls = getElementClassString(node);
    return /\bsr-only\b/.test(cls);
  }

  function inspectConvActionButtonVisual(btn) {
    let hasSvg = false;
    let iconLigature = '';
    let iconMetaName = '';
    let srOnlyText = '';
    const visibleParts = [];

    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const txt = String(node.nodeValue || '').trim();
        if (txt) visibleParts.push(txt);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'SVG') {
        hasSvg = true;
        if (!iconMetaName) {
          const dataIcon = node.getAttribute?.('data-icon') || node.getAttribute?.('data-lucide') || '';
          if (dataIcon) {
            iconMetaName = dataIcon;
          } else {
            const cls = getElementClassString(node);
            const lucideMatch = cls.match(/\blucide-([a-z0-9-]+)\b/i);
            if (lucideMatch) iconMetaName = lucideMatch[1];
          }
        }
        return;
      }
      if (isSrOnlyElement(node)) {
        const sr = String(node.textContent || '').trim();
        if (sr && !srOnlyText) srOnlyText = sr;
        return;
      }
      if (isIconFontElement(node)) {
        const dataIcon = node.getAttribute?.('data-icon') || node.getAttribute?.('data-lucide') || '';
        if (dataIcon && !iconMetaName) iconMetaName = dataIcon;
        const lig = String(node.textContent || '').trim();
        if (lig && !iconLigature) iconLigature = lig;
        return;
      }
      if (node.childNodes && node.childNodes.length > 0) {
        for (const ch of node.childNodes) walk(ch);
        return;
      }
      if (node.children && node.children.length > 0) {
        if (typeof node._textContent === 'string' && node._textContent.trim()) {
          visibleParts.push(node._textContent.trim());
        }
        for (const ch of node.children) walk(ch);
        return;
      }
      const leafTxt = String(node.textContent || '').trim();
      if (leafTxt) visibleParts.push(leafTxt);
    };

    if (btn.childNodes && btn.childNodes.length > 0) {
      for (const ch of btn.childNodes) walk(ch);
    } else if (btn.children && btn.children.length > 0) {
      if (typeof btn._textContent === 'string' && btn._textContent.trim()) {
        visibleParts.push(btn._textContent.trim());
      }
      for (const ch of btn.children) walk(ch);
    } else {
      const direct = String(btn.textContent || '').trim();
      if (direct) {
        if (isIconFontElement(btn)) iconLigature = direct;
        else visibleParts.push(direct);
      }
    }

    return {
      hasSvg,
      iconLigature,
      iconMetaName,
      srOnlyText,
      visibleText: visibleParts.join(' ').trim()
    };
  }

  function inspectConvActionFiber(btn) {
    try {
      const findFiber = (node) => {
        if (!node || typeof node !== 'object') return null;
        const key = Object.keys(node).find(
          k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
        );
        return key ? node[key] : null;
      };

      let fiber = findFiber(btn);
      for (let depth = 0; fiber && depth < 6; depth++, fiber = fiber.return) {
        const sn = fiber.stateNode;
        if (sn && sn !== btn && sn.nodeType === 1) {
          const siblingBtns = typeof sn.querySelectorAll === 'function'
            ? sn.querySelectorAll('button, [role="button"]')
            : null;
          if (!siblingBtns || siblingBtns.length > 1) break;
        }
        const props = fiber.memoizedProps;
        if (props && typeof props === 'object') {
          for (const propKey of ['aria-label', 'title', 'tooltip', 'content', 'label']) {
            const v = props[propKey];
            if (typeof v === 'string' && v.trim()) {
              const hit = classifyConvActionLabel(v);
              if (hit) return hit;
            }
          }
          for (const iconKey of ['icon', 'iconName', 'name']) {
            const v = props[iconKey];
            if (typeof v === 'string' && v.trim()) {
              const hit = classifyConvActionIconName(v);
              if (hit) return hit;
            }
          }
          // 兼容 Radix <Tooltip><TooltipTrigger /><TooltipContent>Archive</TooltipContent></Tooltip>
          if (Array.isArray(props.children)) {
            for (const ch of props.children) {
              const childContent = ch && typeof ch === 'object' ? ch.props?.children : null;
              if (typeof childContent === 'string' && childContent.trim()) {
                const hit = classifyConvActionLabel(childContent);
                if (hit) return hit;
              }
            }
          }
        }
      }

      const iconNode = btn.querySelector?.('svg, [data-icon], [data-lucide], span');
      let iconFiber = findFiber(iconNode);
      for (let depth = 0; iconFiber && depth < 4; depth++, iconFiber = iconFiber.return) {
        if (iconFiber.stateNode === btn) break;
        const compName =
          (typeof iconFiber.type === 'function' && (iconFiber.type.displayName || iconFiber.type.name)) ||
          (typeof iconFiber.type === 'object' && iconFiber.type && (iconFiber.type.displayName || iconFiber.type.render?.displayName || iconFiber.type.render?.name)) ||
          '';
        if (compName) {
          const hit = classifyConvActionIconName(compName);
          if (hit) return hit;
        }
        const props = iconFiber.memoizedProps;
        if (props && typeof props === 'object') {
          for (const k of ['name', 'icon', 'iconName']) {
            if (typeof props[k] === 'string') {
              const hit = classifyConvActionIconName(props[k]);
              if (hit) return hit;
            }
          }
        }
      }
    } catch {}
    return null;
  }

  function isEligibleConvActionButton(btn) {
    if (!btn || btn.nodeType !== 1) return false;
    const tag = String(btn.tagName || '').toUpperCase();
    const role = String(btn.getAttribute?.('role') || '').toLowerCase();
    if (tag !== 'BUTTON' && role !== 'button') return false;
    if (role && CONV_ACT_EXCLUDED_ROLES.has(role)) return false;

    const testId = btn.getAttribute?.('data-testid') || '';
    if (testId === 'conversation-row-sidebar' || testId === 'conversation-title') return false;
    if (btn.hasAttribute?.('data-cascade-id')) return false;

    if (btn.closest?.('#ag-context-meter, #ag-model-quota-host, #ag-accounts-host')) return false;
    if (btn.closest?.('[role="menu"], [role="menubar"], [role="listbox"], [role="dialog"], [role="alertdialog"], [data-radix-popper-content-wrapper]')) {
      return false;
    }
    if (btn.closest?.('.chat-session, .conversation-view, [data-testid="cascade-system-message-toolbar"]')) {
      return false;
    }
    return true;
  }

  function classifyConvActionButton(btn) {
    if (!isEligibleConvActionButton(btn)) return null;

    const visual = inspectConvActionButtonVisual(btn);
    // 严格要求无非图标可见文字，防止误伤标题按钮或文字按钮
    if (visual.visibleText) return null;

    // Layer 1: 显式 data-testid / data-tooltip-id
    for (const attr of ['data-testid', 'data-tooltip-id']) {
      const hit = classifyConvActionTestId(btn.getAttribute?.(attr));
      if (hit === 'exclude') return null;
      if (hit) return hit;
    }

    // 非显式 data-testid 时必须是图标按钮（含 SVG 或图标字体），避免误伤空壳元素
    const isIconBtn = visual.hasSvg || Boolean(visual.iconLigature) || Boolean(visual.iconMetaName);
    if (!isIconBtn) return null;

    // Layer 2: 无障碍与提示属性（兼容中英双语及汉化前后）
    for (const attr of ['aria-label', 'title', 'data-tooltip', 'data-tooltip-content', 'aria-description']) {
      const hit = classifyConvActionLabel(btn.getAttribute?.(attr));
      if (hit === 'exclude') return null;
      if (hit) return hit;
    }
    if (visual.srOnlyText) {
      const srHit = classifyConvActionLabel(visual.srOnlyText);
      if (srHit === 'exclude') return null;
      if (srHit) return srHit;
    }

    // Layer 3: 图标字体连字 / SVG data-icon / lucide class
    if (visual.iconLigature) {
      const ligHit = classifyConvActionIconName(visual.iconLigature);
      if (ligHit === 'exclude') return null;
      if (ligHit) return ligHit;
    }
    if (visual.iconMetaName) {
      const metaHit = classifyConvActionIconName(visual.iconMetaName);
      if (metaHit === 'exclude') return null;
      if (metaHit) return metaHit;
    }

    // Layer 4: 只读 React Fiber 兜底（用于无 DOM aria-label 的 Radix Tooltip / 图标组件）
    const fiberHit = inspectConvActionFiber(btn);
    if (fiberHit === 'exclude') return null;
    return fiberHit || null;
  }

  function ensureConvActionsStyle() {
    try {
      if (typeof document === 'undefined' || !document.head) return;
      if (document.getElementById?.(CONV_ACT_STYLE_ID)) return;
      const styleEl = document.createElement('style');
      styleEl.id = CONV_ACT_STYLE_ID;
      styleEl.textContent = `[${CONV_ACT_HIDDEN_ATTR}="true"]{display:none!important;}`;
      document.head.appendChild(styleEl);
    } catch {}
  }

  function collectConvActionScopes() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
    const scopes = new Set();
    const selectors = [
      '[class*="@container/titlebar"]',
      '[data-testid="pane-titlebar-toolbar"]',
      '[data-testid="conversation-row-sidebar"]',
      'div[role="navigation"] [data-cascade-id]',
      'div[role="navigation"] [role="listitem"]',
      'div[role="navigation"] [role="treeitem"]',
      'nav [data-cascade-id]',
      'aside [data-cascade-id]'
    ];
    for (const sel of selectors) {
      try {
        for (const node of document.querySelectorAll(sel)) {
          if (node) scopes.add(node);
        }
      } catch {}
    }
    return Array.from(scopes);
  }

  function syncConversationActionButtons() {
    if (state.disposed || isSyncingConvActions || typeof document === 'undefined') {
      return { scanned: 0, hiddenArchive: 0, hiddenPin: 0, changed: 0 };
    }
    isSyncingConvActions = true;
    try {
      const hideArchive = !convActionPrefs.showArchiveButton;
      const hidePin = !convActionPrefs.showPinButton;

      if (hideArchive || hidePin) {
        ensureConvActionsStyle();
      }

      let scanned = 0;
      let hiddenArchive = 0;
      let hiddenPin = 0;
      let changed = 0;
      let titlebarChanged = false;
      const seenButtons = new Set();

      // 若两项均设为显示，只需快速清理已标记节点即可，保持默认零扫描开销
      if (!hideArchive && !hidePin) {
        if (typeof document.querySelectorAll === 'function') {
          for (const node of document.querySelectorAll(`[${CONV_ACT_HIDDEN_ATTR}="true"]`)) {
            node.removeAttribute(CONV_ACT_HIDDEN_ATTR);
            changed++;
            if (node.closest?.('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"]')) {
              titlebarChanged = true;
            }
          }
        }
        if (titlebarChanged && typeof scheduleLayoutSync === 'function') {
          scheduleLayoutSync();
        }
        return { scanned, hiddenArchive, hiddenPin, changed };
      }

      const scopes = collectConvActionScopes();
      for (const scope of scopes) {
        if (typeof scope.querySelectorAll !== 'function') continue;
        const buttons = scope.querySelectorAll('button, [role="button"]');
        for (const btn of buttons) {
          if (!btn || seenButtons.has(btn)) continue;
          seenButtons.add(btn);
          scanned++;

          const kind = classifyConvActionButton(btn);
          if (!kind) {
            if (btn.hasAttribute?.(CONV_ACT_HIDDEN_ATTR)) {
              btn.removeAttribute(CONV_ACT_HIDDEN_ATTR);
              btn.removeAttribute(CONV_ACT_KIND_ATTR);
              changed++;
              if (btn.closest?.('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"]')) {
                titlebarChanged = true;
              }
            }
            continue;
          }

          if (btn.getAttribute?.(CONV_ACT_KIND_ATTR) !== kind) {
            btn.setAttribute(CONV_ACT_KIND_ATTR, kind);
          }

          const shouldHide = (kind === 'archive' && hideArchive) || (kind === 'pin' && hidePin);
          const isHiddenNow = btn.getAttribute?.(CONV_ACT_HIDDEN_ATTR) === 'true';
          if (shouldHide) {
            if (kind === 'archive') hiddenArchive++;
            else hiddenPin++;
            if (!isHiddenNow) {
              btn.setAttribute(CONV_ACT_HIDDEN_ATTR, 'true');
              changed++;
              if (btn.closest?.('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"]')) {
                titlebarChanged = true;
              }
            }
          } else if (isHiddenNow) {
            btn.removeAttribute(CONV_ACT_HIDDEN_ATTR);
            changed++;
            if (btn.closest?.('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"]')) {
              titlebarChanged = true;
            }
          }
        }
      }

      if (titlebarChanged && typeof scheduleLayoutSync === 'function') {
        scheduleLayoutSync();
      }
      return { scanned, hiddenArchive, hiddenPin, changed };
    } finally {
      isSyncingConvActions = false;
    }
  }

  function renderConvActionSettingsUI() {
    const btnArchive = el('btn-toggle-archive-visibility');
    const btnPin = el('btn-toggle-pin-visibility');
    const badge = el('conv-actions-badge');

    if (btnArchive) {
      const shown = Boolean(convActionPrefs.showArchiveButton);
      btnArchive.setAttribute('aria-checked', String(shown));
      btnArchive.setAttribute('data-checked', String(shown));
    }
    if (btnPin) {
      const shown = Boolean(convActionPrefs.showPinButton);
      btnPin.setAttribute('aria-checked', String(shown));
      btnPin.setAttribute('data-checked', String(shown));
    }
    if (badge) {
      const showArchive = Boolean(convActionPrefs.showArchiveButton);
      const showPin = Boolean(convActionPrefs.showPinButton);
      if (showArchive && showPin) {
        badge.textContent = t('settings.convActions.badgeAllShown');
        badge.className = 'key-pill pill-muted';
      } else if (!showArchive && !showPin) {
        badge.textContent = t('settings.convActions.badgeBothHidden');
        badge.className = 'key-pill pill-ok';
      } else if (!showArchive) {
        badge.textContent = t('settings.convActions.badgeArchiveHidden');
        badge.className = 'key-pill pill-ok';
      } else {
        badge.textContent = t('settings.convActions.badgePinHidden');
        badge.className = 'key-pill pill-ok';
      }
    }
  }

  function persistConvActionPrefs(patch = {}) {
    applyConvActionPrefsState(patch);
    userActionSeq++;
    const snapshot = getConvActionPrefs();
    try {
      localStorage?.setItem(CONV_ACT_LOCAL_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.__AGContextMeterSettings && typeof window.__AGContextMeterSettings === 'object') {
        window.__AGContextMeterSettings.uiPreferences = {
          ...(window.__AGContextMeterSettings.uiPreferences || {}),
          ...snapshot
        };
      }
    } catch {}
    if (typeof saveSettingsPayloadBridge === 'function') {
      void saveSettingsPayloadBridge({ uiPreferences: snapshot });
    }
    renderConvActionSettingsUI();
    syncConversationActionButtons();
    return snapshot;
  }

  function setConvActionPrefs(patch = {}) {
    return persistConvActionPrefs(patch);
  }

  function hydrateConvActionPrefs(uiPrefs) {
    if (!uiPrefs || typeof uiPrefs !== 'object') return false;
    if (typeof uiPrefs.showArchiveButton !== 'boolean' && typeof uiPrefs.showPinButton !== 'boolean') {
      return false;
    }
    const changed = applyConvActionPrefsState(uiPrefs);
    try {
      localStorage?.setItem(CONV_ACT_LOCAL_STORAGE_KEY, JSON.stringify(getConvActionPrefs()));
    } catch {}
    renderConvActionSettingsUI();
    if (changed) syncConversationActionButtons();
    return changed;
  }

  function isOwnConvActionsMutation(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id === CONV_ACT_STYLE_ID) return true;
    return Boolean(node.closest?.('#ag-context-meter, #ag-model-quota-host, #ag-accounts-host'));
  }

  function nodeTouchesConvActionScope(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.matches?.('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"], [data-testid="conversation-row-sidebar"], [data-cascade-id]')) {
      return true;
    }
    if (node.closest?.('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"], [data-testid="conversation-row-sidebar"], div[role="navigation"], nav, aside')) {
      return true;
    }
    if (typeof node.querySelector === 'function') {
      return Boolean(
        node.querySelector('[class*="@container/titlebar"], [data-testid="pane-titlebar-toolbar"], [data-testid="conversation-row-sidebar"], [data-cascade-id]')
      );
    }
    return false;
  }

  function initConversationActions() {
    if (state.disposed) return;

    const btnArchive = el('btn-toggle-archive-visibility');
    const btnPin = el('btn-toggle-pin-visibility');
    if (btnArchive && !btnArchive._hakimiConvActBound) {
      btnArchive._hakimiConvActBound = true;
      btnArchive.addEventListener('click', () => {
        persistConvActionPrefs({ showArchiveButton: !convActionPrefs.showArchiveButton });
      });
    }
    if (btnPin && !btnPin._hakimiConvActBound) {
      btnPin._hakimiConvActBound = true;
      btnPin.addEventListener('click', () => {
        persistConvActionPrefs({ showPinButton: !convActionPrefs.showPinButton });
      });
    }

    renderConvActionSettingsUI();
    syncConversationActionButtons();

    if (convActionsObserver || typeof MutationObserver !== 'function') return;
    const root = document.body || document.documentElement;
    if (!root) return;

    convActionsObserver = new MutationObserver((mutations) => {
      if (state.disposed || isSyncingConvActions) return;
      if (convActionPrefs.showArchiveButton && convActionPrefs.showPinButton) return;
      let shouldSync = false;
      for (const m of mutations) {
        if (isOwnConvActionsMutation(m.target)) continue;
        if (m.type === 'attributes') {
          if (nodeTouchesConvActionScope(m.target)) {
            shouldSync = true;
            break;
          }
          continue;
        }
        if (m.type === 'childList') {
          if (nodeTouchesConvActionScope(m.target)) {
            shouldSync = true;
            break;
          }
          for (const n of m.addedNodes || []) {
            if (!isOwnConvActionsMutation(n) && nodeTouchesConvActionScope(n)) {
              shouldSync = true;
              break;
            }
          }
          if (shouldSync) break;
        }
      }
      if (shouldSync) {
        syncConversationActionButtons();
      }
    });

    try {
      convActionsObserver.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-label', 'title', 'data-tooltip', 'data-tooltip-content', 'data-testid']
      });
    } catch {}
  }

  function disposeConversationActions() {
    try { convActionsObserver?.disconnect(); } catch {}
    convActionsObserver = null;
    try { document.getElementById?.(CONV_ACT_STYLE_ID)?.remove?.(); } catch {}
    try {
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        for (const node of document.querySelectorAll(`[${CONV_ACT_HIDDEN_ATTR}], [${CONV_ACT_KIND_ATTR}]`)) {
          node.removeAttribute(CONV_ACT_HIDDEN_ATTR);
          node.removeAttribute(CONV_ACT_KIND_ATTR);
        }
      }
    } catch {}
  }
