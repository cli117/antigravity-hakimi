'use strict';

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderDashboardHtml({ title = 'Hakimi Meter' } = {}) {
  const safeTitle = escapeHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>
:root{--bg:#0b0f17;--card:#121826;--card2:#161e2e;--bdr:#1f2937;--txt:#e5e7eb;--mut:#94a3b8;--acc:#38bdf8;--ok:#22c55e;--warn:#f59e0b;--crit:#ef4444;--l0:#161b22;--l1:#0e4429;--l2:#006d32;--l3:#26a641;--l4:#39d353}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:1280px;margin:0 auto;padding:18px 20px 36px}
.top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--bdr)}
.brand{font-size:18px;font-weight:700;letter-spacing:.2px}.bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:var(--card);border:1px solid var(--bdr);font:12px/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--mut)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--warn)}.dot.ok{background:var(--ok)}.dot.err{background:var(--crit)}
button{cursor:pointer;background:var(--card2);color:var(--txt);border:1px solid #334155;border-radius:8px;padding:6px 12px;font:600 12px/1.2 inherit}
button:hover{border-color:var(--acc);color:#fff}button:disabled{opacity:.55;cursor:wait}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(185px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--bdr);border-radius:10px;padding:14px}
.kpi-lbl{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:var(--mut);margin-bottom:6px}
.kpi-val{font:700 22px/1.15 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#f8fafc}
.kpi-sub{margin-top:6px;font-size:12px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sec-hd{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.sec-title{font-size:14px;font-weight:600;color:#f1f5f9}.sec-meta{font:12px/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--mut)}
.hm-wrap{overflow-x:auto;padding-bottom:4px}.hm-grid{display:grid;grid-template-rows:repeat(7,12px);grid-auto-flow:column;grid-auto-columns:12px;gap:3px;width:max-content}
.hm-cell{width:12px;height:12px;border-radius:2px;background:var(--l0)}.hm-pad{width:12px;height:12px}.l1{background:var(--l1)}.l2{background:var(--l2)}.l3{background:var(--l3)}.l4{background:var(--l4)}
.legend{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--mut)}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px}
.cols{display:grid;grid-template-columns:1.35fr 1fr;gap:14px;margin-top:16px}@media(max-width:960px){.cols{grid-template-columns:1fr}}
.tbl-wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:12px}
th,td{padding:8px;text-align:left;border-bottom:1px solid var(--bdr);white-space:nowrap}
th{color:var(--mut);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.4px}
td.num,th.num{text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.q-acct{font:12px/1.3 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--acc);margin:8px 0 6px}
.q-item{background:var(--card2);border:1px solid var(--bdr);border-radius:8px;padding:10px 12px;margin-bottom:10px}
.q-top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}.q-name{font-weight:600;font-size:13px}
.tag{display:inline-block;padding:2px 7px;border-radius:999px;font:600 11px/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#1e293b;color:var(--mut);text-transform:uppercase}
.tag.ok,.tag.normal{color:var(--ok);background:rgba(34,197,94,.12)}.tag.warn,.tag.warning{color:var(--warn);background:rgba(245,158,11,.15)}.tag.critical,.tag.exceeded{color:var(--crit);background:rgba(239,68,68,.15)}
.track{position:relative;height:10px;background:#0b1220;border-radius:999px;overflow:hidden;border:1px solid var(--bdr)}
.bar-acct{position:absolute;left:0;top:0;bottom:0;background:rgba(56,189,248,.45)}.bar-loc{position:absolute;left:0;top:0;bottom:0;background:var(--ok)}
.q-stats{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;margin-top:6px;font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--mut)}
.empty{color:var(--mut);font-size:12px;padding:12px 0}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="brand">${safeTitle}</div>
    <div class="bar">
      <span class="pill"><span id="sse-dot" class="dot"></span><span id="sse-lbl">Connecting</span></span>
      <span id="scan-badge" class="pill">Scan: --</span>
      <button id="btn-refresh" type="button">Refresh</button>
    </div>
  </header>
  <section class="kpis">
    <div class="card"><div class="kpi-lbl">Grand Total Tokens</div><div class="kpi-val" id="k-total">--</div><div class="kpi-sub" id="k-total-sub">--</div></div>
    <div class="card"><div class="kpi-lbl">Today Tokens</div><div class="kpi-val" id="k-today">--</div><div class="kpi-sub" id="k-today-sub">--</div></div>
    <div class="card"><div class="kpi-lbl">Month Tokens</div><div class="kpi-val" id="k-month">--</div><div class="kpi-sub" id="k-month-sub">--</div></div>
    <div class="card"><div class="kpi-lbl">Cache Hit Rate</div><div class="kpi-val" id="k-cache">--</div><div class="kpi-sub" id="k-cache-sub">--</div></div>
    <div class="card"><div class="kpi-lbl">Active Days</div><div class="kpi-val" id="k-days">--</div><div class="kpi-sub" id="k-days-sub">--</div></div>
    <div class="card"><div class="kpi-lbl">Total Conversations</div><div class="kpi-val" id="k-conv">--</div><div class="kpi-sub" id="k-conv-sub">CLI -- / Desktop --</div></div>
  </section>
  <section class="card">
    <div class="sec-hd"><div class="sec-title">52-Week Pure-Token Activity Heatmap</div><div class="legend">Less <i class="hm-cell"></i><i class="hm-cell l1"></i><i class="hm-cell l2"></i><i class="hm-cell l3"></i><i class="hm-cell l4"></i> More</div></div>
    <div class="hm-wrap"><div id="hm-grid" class="hm-grid"></div></div>
  </section>
  <div class="cols">
    <section class="card">
      <div class="sec-hd"><div class="sec-title">Top Models Breakdown</div><div class="sec-meta" id="models-meta">--</div></div>
      <div class="tbl-wrap">
        <table>
          <thead><tr><th>Model / Product</th><th>Vendor</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache</th><th class="num">Total</th><th class="num">Steps</th></tr></thead>
          <tbody id="models-body"><tr><td colspan="7" class="empty">Loading metrics...</td></tr></tbody>
        </table>
      </div>
    </section>
    <section class="card">
      <div class="sec-hd"><div class="sec-title">Quota Cycle &amp; Local Share</div><div class="sec-meta" id="quota-meta">--</div></div>
      <div id="quota-body" class="empty">Loading quota cycles...</div>
    </section>
  </div>
</div>
<script>
(function(){
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmtInt = (n) => Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '--';
  const fmtTok = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return '--';
    if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    return v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : Math.round(v).toLocaleString('en-US');
  };
  const clampPct = (v) => Math.max(0, Math.min(100, Number.isFinite(Number(v)) ? Number(v) : 0));
  const setSseState = (cls, text) => { $('sse-dot').className = 'dot ' + cls; $('sse-lbl').textContent = text; };

  function renderHeatmap(snap) {
    let cells = Array.isArray(snap.heatmap52w) ? snap.heatmap52w : (Array.isArray(snap.heatmap52w?.cells) ? snap.heatmap52w.cells : (Array.isArray(snap.heatmap52w?.days) ? snap.heatmap52w.days : []));
    if (!cells.length && snap.dailyMap && typeof snap.dailyMap === 'object') {
      const now = new Date();
      for (let i = 363; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        const e = snap.dailyMap[key];
        cells.push({ date: key, tokens: typeof e === 'number' ? e : Number(e?.totalTokens ?? e?.tokens ?? 0), steps: Number(e?.steps ?? 0) });
      }
    }
    if (!cells.length) { $('hm-grid').innerHTML = '<div class="empty">No activity data</div>'; return; }
    const toTok = (c) => { const n = Number(c?.tokens ?? c?.totalTokens ?? 0); return Number.isFinite(n) && n > 0 ? n : 0; };
    const maxTok = cells.reduce((m, c) => Math.max(m, toTok(c)), 0);
    const firstDate = cells[0]?.date;
    const padDt = typeof firstDate === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(firstDate) ? new Date(firstDate + 'T00:00:00') : null;
    const pad = padDt && !Number.isNaN(padDt.getTime()) ? padDt.getDay() : 0;
    const spacers = pad > 0 ? '<div class="hm-pad" aria-hidden="true"></div>'.repeat(pad) : '';
    $('hm-grid').innerHTML = spacers + cells.map((c) => {
      const tok = toTok(c);
      const rawLvl = Number.isInteger(c.level) && c.level >= 0 && c.level <= 4 ? c.level
        : (Number.isInteger(c.lvl) && c.lvl >= 0 && c.lvl <= 4 ? c.lvl : null);
      const lvl = rawLvl !== null ? rawLvl : (tok > 0 && maxTok > 0 ? Math.min(4, Math.max(1, Math.ceil((Math.sqrt(tok) / Math.sqrt(maxTok)) * 4))) : 0);
      const tip = (c.date || '') + ': ' + fmtInt(tok) + ' tokens' + (c.steps != null ? ' | ' + fmtInt(c.steps) + ' steps' : '');
      return '<div class="hm-cell l' + lvl + '" title="' + esc(tip) + '"></div>';
    }).join('');
  }

  function renderModels(snap) {
    const raw = snap.byModel || {};
    const list = (Array.isArray(raw) ? raw.slice() : Object.entries(raw).map(([k, v]) => Object.assign({ model: k }, v)))
      .sort((a, b) => Number(b.totalTokens ?? b.total ?? 0) - Number(a.totalTokens ?? a.total ?? 0));
    $('models-meta').textContent = list.length + ' models';
    $('models-body').innerHTML = list.length ? list.slice(0, 20).map((m) => {
      const inp = Number(m.inputTokens ?? m.input ?? 0), out = Number(m.outputTokens ?? m.output ?? 0);
      const cache = Number(m.cacheTokens ?? m.cacheReadTokens ?? m.cache ?? 0);
      const tot = Number(m.totalTokens ?? m.total ?? (inp + out + cache));
      const mid = m.model || m.modelId || '';
      const name = m.product && mid && m.product !== mid ? m.product + ' (' + mid + ')' : (mid || m.product || 'unknown');
      return '<tr><td>' + esc(name) + '</td><td>' + esc(m.vendor || '--') + '</td><td class="num">' + esc(fmtTok(inp)) + '</td><td class="num">' + esc(fmtTok(out)) + '</td><td class="num">' + esc(fmtTok(cache)) + '</td><td class="num">' + esc(fmtTok(tot)) + '</td><td class="num">' + esc(fmtInt(m.steps ?? m.calls ?? 0)) + '</td></tr>';
    }).join('') : '<tr><td colspan="7" class="empty">No model usage recorded</td></tr>';
  }

  function renderMetrics(snap) {
    if (!snap || typeof snap !== 'object') return;
    const s = snap.summary || snap;
    const inp = Number(s.totalInputTokens ?? s.inputTokens ?? 0), out = Number(s.totalOutputTokens ?? s.outputTokens ?? 0);
    const cache = Number(s.totalCacheTokens ?? s.cacheTokens ?? 0);
    const hitRate = s.cacheHitRatePct ?? s.cacheHitRate ?? (inp + cache > 0 ? (cache / (inp + cache)) * 100 : null);
    const cliConv = s.cliConversations ?? snap.bySource?.cli?.conversations ?? snap.conversationsBySource?.cli;
    const deskConv = s.desktopConversations ?? snap.bySource?.desktop?.conversations ?? snap.conversationsBySource?.desktop;
    $('k-total').textContent = fmtTok(s.grandTotalTokens ?? s.totalTokens ?? 0);
    $('k-total-sub').textContent = 'In ' + fmtTok(inp) + ' / Out ' + fmtTok(out) + ' / Cache ' + fmtTok(cache);
    $('k-today').textContent = fmtTok(s.todayTokens ?? 0);
    $('k-today-sub').textContent = s.todaySteps != null ? fmtInt(s.todaySteps) + ' steps' : 'today';
    $('k-month').textContent = fmtTok(s.monthTokens ?? 0);
    $('k-month-sub').textContent = s.yearTokens != null ? 'Year ' + fmtTok(s.yearTokens) : 'Total steps ' + fmtInt(s.totalSteps ?? 0);
    $('k-cache').textContent = hitRate != null ? Number(hitRate).toFixed(1) + '%' : '--';
    $('k-cache-sub').textContent = fmtTok(cache) + ' / ' + fmtTok(inp + cache);
    $('k-days').textContent = fmtInt(s.activeDaysCount ?? s.activeDays ?? 0);
    $('k-days-sub').textContent = s.firstUseDate ? 'Since ' + s.firstUseDate : 'Active calendar days';
    $('k-conv').textContent = fmtInt(s.totalConversations ?? 0);
    $('k-conv-sub').textContent = 'CLI ' + (cliConv != null ? fmtInt(cliConv) : '--') + ' / Desktop ' + (deskConv != null ? fmtInt(deskConv) : '--');
    const scanMs = snap.scanMs ?? snap.scan?.durationMs ?? snap.meta?.scanMs;
    const mode = snap.scanMode ?? snap.scan?.mode ?? snap.meta?.scanMode ?? 'cached';
    $('scan-badge').textContent = 'Scan: ' + (scanMs != null ? Number(scanMs).toFixed(1) + ' ms' : '--') + ' | ' + mode;
    renderHeatmap(snap);
    renderModels(snap);
  }

  function renderQuota(data) {
    if (!data || typeof data !== 'object') return;
    const sections = Array.isArray(data.accounts) ? data.accounts.map((a) => ({ email: a.accountEmail || a.email || 'account', groups: a.groups || [] }))
      : Array.isArray(data.groups) ? [{ email: data.accountEmail || 'default', groups: data.groups }]
      : data.accounts && typeof data.accounts === 'object' ? Object.entries(data.accounts).map(([email, a]) => ({ email, groups: Array.isArray(a?.groups) ? a.groups : [] })) : [];
    const nonEmpty = sections.filter((s) => s.groups.length > 0);
    $('quota-meta').textContent = nonEmpty.reduce((n, s) => n + s.groups.length, 0) + ' groups';
    $('quota-body').innerHTML = nonEmpty.length ? nonEmpty.map((sec) => '<div class="q-acct">' + esc(sec.email) + '</div>' +
      sec.groups.map((g) => {
        const acct = clampPct(g.accountUsedPct ?? (g.remainingFraction != null ? (1 - g.remainingFraction) * 100 : 0));
        const loc = clampPct(g.localPct ?? g.observedLocalPct ?? g.estimatedLocalPct ?? 0);
        const share = g.localSharePct != null ? ' (' + clampPct(g.localSharePct).toFixed(0) + '% share)' : '';
        const alert = String(g.alertLevel || 'normal').toLowerCase();
        const alertCls = String(alert || 'normal').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        return '<div class="q-item"><div class="q-top"><span class="q-name">' + esc(g.displayName || g.groupKey || 'group') + ' <span class="tag">' + esc(g.window || g.windowKind || 'cycle') + '</span></span><span class="tag ' + alertCls + '">' + esc(alert) + '</span></div>' +
          '<div class="track" title="Account ' + acct.toFixed(1) + '% / Local ' + loc.toFixed(1) + '%"><div class="bar-acct" style="width:' + acct.toFixed(1) + '%"></div><div class="bar-loc" style="width:' + loc.toFixed(1) + '%"></div></div>' +
          '<div class="q-stats"><span>Account: ' + acct.toFixed(1) + '% | Local: ' + loc.toFixed(1) + '%' + esc(share) + '</span><span>Weighted: ' + esc(fmtTok(g.weightedTokens ?? g.totalTokens ?? 0)) + (g.resetTime ? ' | Reset: ' + esc(String(g.resetTime).slice(0, 16)) : '') + '</span></div></div>';
      }).join('')).join('') : '<div class="empty">No quota cycle observations yet. POST to /api/v1/quota-cycles/observe to track local share.</div>';
  }

  async function refreshNow() {
    const btn = $('btn-refresh');
    btn.disabled = true;
    try {
      const [mRes, qRes] = await Promise.all([fetch('/api/v1/metrics?refresh=1'), fetch('/api/v1/quota-cycles')]);
      if (mRes.ok) renderMetrics(await mRes.json());
      if (qRes.ok) renderQuota(await qRes.json());
    } catch (err) { setSseState('err', 'Refresh failed'); }
    finally { btn.disabled = false; }
  }

  $('btn-refresh').addEventListener('click', refreshNow);
  const loadQuota = () => fetch('/api/v1/quota-cycles').then((r) => r.ok ? r.json() : null).then((d) => d && renderQuota(d)).catch((e) => console.error(e));
  loadQuota();
  const es = new EventSource('/api/v1/events');
  es.onopen = () => { setSseState('ok', 'Live SSE'); loadQuota(); };
  es.onerror = () => setSseState('err', 'Reconnecting');
  es.addEventListener('metrics', (e) => { try { renderMetrics(JSON.parse(e.data)); } catch (err) { console.error(err); } });
  es.addEventListener('quota', (e) => { try { renderQuota(JSON.parse(e.data)); } catch (err) { console.error(err); } });
})();
</script>
</body>
</html>`;
}

module.exports = { renderDashboardHtml };
