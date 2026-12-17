/* app.js —— qlikeapi-plugins 控制台前端（业务层）
 *
 * 通用 UI（吐司/弹窗/确认框/徽章/表格/骨架屏/多选选择器）全部来自组件库
 *   /static/js/ui-kit.js  →  window.UI.*
 *   /static/css/tokens.css + /static/css/ui-kit.css
 * 本文件只写业务：数据加载、渲染组装、动作处理。规范见 docs/DESIGN-SYSTEM.md，
 * 组件展示页 /ui-kit。改样式前先看规范，不要在业务里写行内样式。
 */
const $ = UI.$, $$ = UI.$$, esc = UI.esc, fmtTime = UI.fmtTime, timeAgo = UI.timeAgo,
      fmtMs = UI.fmtMs, cur = UI.cur, money = UI.money, bar = UI.bar,
      fmtBytes = UI.fmtBytes, fmtDur = UI.fmtDur;

const state = {plugins: [], providers: [], siteTypes: [], sites: [], tokens: [],
               trend: 'hourly', auto: true, view: 'overview',
               usage: {days: 7, dim: 'provider', metric: 'requests'},
               logs: {page: 0, size: 50, source: 'all', cursor: '', stack: [], next: ''},
               mats: {page: 0, size: 50, parent: ''},
               charts: {}};

/* ---------------- 基础通讯 ---------------- */
const busy = UI.busy;                          // 顶部进度条（组件库，可重入）

async function api(path, opts = {}) {
  busy(true);                                     // 顶部进度条：请求期间可见
  try {
    const r = await fetch(path, {
      credentials: 'include', headers: {'Content-Type': 'application/json'}, ...opts,
      body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
    });
    if (r.status === 401 && !path.includes('/api/login')) { location.href = '/login'; return null; }
    const txt = await r.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch { data = {raw: txt}; }
    return {ok: r.ok, status: r.status, data};
  } finally { busy(false); }
}

const toast = UI.toast;

// 弹窗 / 关闭 / 复制：组件库实现（modal 第 4 个参数是「显示后回调」，挂载 UI.picker 用）
const modal = UI.modal, closeModal = UI.closeModal, copyText = UI.copy;

/* ---------------- 图表 ---------------- */
const PALETTE = {requests:'#2f6bff', images:'#8b5cf6', cost:'#0ea5e9'};
function hexA(hex, a) {
  const h = (hex || '#2f6bff').replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
function cssVar(name, fb) {
  const v = getComputedStyle(document.body).getPropertyValue(name);
  return (v || '').trim() || fb;
}
function drawChart(el, labels, datasets, opts = {}) {
  const key = el.id;
  if (state.charts[key]) { state.charts[key].destroy(); state.charts[key] = null; }
  el.innerHTML = '';                                  // Chart.js v4 必须传 canvas，不是 div
  const cv = document.createElement('canvas');
  el.appendChild(cv);
  const ctx = cv.getContext('2d');
  const hpx = el.clientHeight || 220;
  // 借鉴 ApexCharts 的柔和面积观感：顶部淡渐变到底部透明
  const ds = datasets.map(d => {
    const c = d.borderColor || cssVar('--brand', '#2f6bff');
    if (d.fill === false) return {...d, borderWidth: 2.2, tension: .35};
    const g = ctx.createLinearGradient(0, 0, 0, hpx);
    g.addColorStop(0, hexA(c, .30)); g.addColorStop(.55, hexA(c, .09)); g.addColorStop(1, hexA(c, 0));
    return {...d, backgroundColor: g, fill: true, borderWidth: 2.2, tension: .4,
            pointRadius: d.data.length > 30 ? 0 : 3, pointHoverRadius: 5,
            pointBackgroundColor: cssVar('--panel', '#fff'), pointBorderColor: c, pointBorderWidth: 2};
  });
  const muted = cssVar('--muted', '#8794a6'), line = cssVar('--line', '#eef1f6');
  state.charts[key] = new Chart(cv, {
    type: 'line',
    data: {labels, datasets: ds},
    options: {
      responsive: true, maintainAspectRatio: false,
      animation: {duration: 420, easing: 'easeOutQuart'},
      interaction: {mode: 'index', intersect: false},
      plugins: {
        legend: {display: datasets.length > 1, labels: {boxWidth: 8, boxHeight: 8, usePointStyle: true,
          pointStyle: 'circle', padding: 14, color: muted, font: {size: 11.5}}},
        tooltip: {
          backgroundColor: 'rgba(15,23,42,.94)', padding: 10, cornerRadius: 10, boxPadding: 5,
          usePointStyle: true, displayColors: true,
          titleFont: {size: 12, weight: '600'}, bodyFont: {size: 11.5},
          callbacks: opts.tooltip || {},
        },
      },
      scales: {
        x: {grid: {display: false}, border: {display: false},
            ticks: {font: {size: 10.5}, maxRotation: 0, autoSkipPadding: 18, color: muted}},
        y: {beginAtZero: true, border: {display: false},
            grid: {color: line, drawTicks: false},
            ticks: {font: {size: 10.5}, color: muted, padding: 6, callback: (v) => (opts.fmt ? opts.fmt(v) : v)}},
      },
    },
  });
}
function lineDS(label, data, color, fill = true) {
  return {label, data, borderColor: color, backgroundColor: color + '22', borderWidth: 2,
          fill, tension: .35, pointRadius: data.length > 30 ? 0 : 2.5, pointHoverRadius: 4};
}

/* ---------------- 视图路由 ---------------- */
const TITLES = {overview:['概览','图片协议转换网关运行状态'], usage:['用量统计','请求量 / 图片张数 / 估算费用'],
  providers:['渠道实例','每个实例 = New API 里的一个上游渠道'], models:['模型目录','客户端模型名 → 上游真实名'],
  plugins:['渠道插件','放一个 .py 到 app/channels/ 即新增渠道类型'],
  logs:['生成日志','图片（本网关）+ 视频（New API）统一时间轴；分类标签可筛，素材转换已拆到素材日志'],
  jobs:['异步任务','fal 队列任务记录'], materials:['素材日志','两类分开：客户端主动上传 + 生成时自动转换（base64 ↔ 公网直链）'],
  tokens:['访问令牌','发给客户端的 API key：可限额度、限模型、限渠道、限 IP'],
  balances:['站点余额','上游站点余额（只读查询）'], storage:['对象存储','Cloudflare R2 存储：可配多个轮询使用'],
  settings:['设置','账号与运行信息']};
const LOADERS = {overview:'loadOverview', usage:'loadUsage', providers:'loadProviders', models:'loadModels',
  plugins:'loadPlugins', logs:'loadLogs', materials:'loadMaterials', jobs:'loadJobs', balances:'loadBalances', tokens:'loadTokens',
  storage:'loadStorage', settings:'loadSettings'};

function show(view) {
  state.view = view;
  $$('#nav .item').forEach(a => a.classList.toggle('on', a.dataset.v === view));
  Object.keys(TITLES).forEach(v => { const el = $('#v-' + v); if (el) el.hidden = (v !== view); });
  const t = TITLES[view] || TITLES.overview;
  $('#title').textContent = t[0];
  $('#subtitle').textContent = t[1];
  $('#side').classList.remove('open');
  const fn = LOADERS[view];
  if (fn && act[fn]) act[fn]();
}
window.addEventListener('hashchange', () => show(location.hash.slice(1) || 'overview'));

const MODE = {native:['info','原生透传'], converted:['warn','本服务翻译'], queue:['info','异步队列'], unsupported:['err','不支持']};
const pill = UI.pill;
const ratePill = (rate, n) => n ? pill(rate >= 99 ? 'ok' : rate >= 90 ? 'warn' : 'err', rate + '%') : '<span class="pill">—</span>';

/* ---------------- 设置页「服务器 / 资源」区块（含实时刷新） ---------------- */
// 一张四列键值表：左半「服务器」、右半「资源」。两半共用同一批行 → 行分隔线天然对齐，
// 底部再收一条 .set-sec 的分隔线。行内容用 [标签, 值] 二元组表示。
const pairRows = (a, b) => {
  const n = Math.max(a.length, b.length);
  let h = '';
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    h += '<tr>' + (x ? `<th>${x[0]}</th><td>${x[1]}</td>` : '<th></th><td></td>')
      + (y ? `<th>${y[0]}</th><td>${y[1]}</td>` : '<th></th><td></td>') + '</tr>';
  }
  return h;
};
const pairBlock = (t1, i1, t2, i2, a, b, id) =>
  `<div class="set-sec"><table class="tb kv kv2"><thead><tr>`
  + `<th colspan="2"><i class="ti ${i1}"></i>${t1}</th><th colspan="2"><i class="ti ${i2}"></i>${t2}</th>`
  + `</tr></thead>${id ? `<tbody id="${id}">` : '<tbody>'}${pairRows(a, b)}</tbody></table></div>`;

// 用量行：进度条 + 「已用 / 总量（百分比）」，窄屏自动上下排（复用现有 .grid2，不新增样式）
const useRow = (o, extra) => `<div class="grid2">${bar(o.percent || 0, (o.percent || 0) >= 90 ? 'err' : 'ok')}`
  + `<div><span class="mono">${fmtBytes(o.used)} / ${fmtBytes(o.total)}</span>`
  + ` <span class="chip">${o.percent || 0}%</span>`
  + (extra ? `<div class="hint">${extra}</div>` : '') + '</div></div>';

// 左半：主机 / 系统 / 时区等静态信息（[标签, 值] 二元组）
const serverCells = (sv) => {
  const su = sv.uptime || {};
  return [
    ['主机名', `<span class="mono">${esc(sv.hostname || '—')}</span>`],
    [sv.docker ? '容器系统' : '系统', esc(sv.os || '—')
      + (sv.kernel ? ` <span class="chip mono">${sv.docker ? '宿主内核' : '内核'} ${esc(sv.kernel)}</span>` : '')
      + (sv.arch ? ` <span class="chip mono">${esc(sv.arch)}</span>` : '')],
    ['运行时长', (su.host ? fmtDur(su.host) : '—')
      + (su.process != null ? ` <span class="hint">（本服务已运行 ${fmtDur(su.process)}）</span>` : '')],
    ['时区 / 服务器时间', esc(sv.tz || '—')
      + (sv.now_str ? ` <span class="mono">${esc(sv.now_str)}</span>` : '')
      + (sv.now ? ` <span class="hint">你本地 ${fmtTime(sv.now)}</span>` : '')],
    ['运行环境', (sv.docker ? pill('ok', 'Docker 容器') : pill('', '直接跑在主机上'))
      + (sv.ip ? ` <span class="chip mono">${esc(sv.ip)}</span>` : '')],
    sv.python ? ['Python', `<span class="chip mono">${esc(sv.python)}</span>`] : null,
  ].filter(Boolean);
};

// 右半：CPU / 负载 / 内存 / 磁盘 —— 这几行会实时刷新
const resourceCells = (sv) => {
  const sc = sv.cpu || {}, sm = sv.mem || {}, sd = sv.disk || {};
  return [
    ['CPU', `<b>${sc.count || '—'}</b> 核`
      + (sc.quota ? ` <span class="chip">容器上限 ${sc.quota} 核</span>` : '')
      + (sc.usage == null ? '' : `<div class="grid2">${bar(sc.usage, sc.usage >= 90 ? 'err' : 'ok')}`
        + `<div><span class="mono">占用 ${sc.usage}%</span></div></div>`)
      + (sc.model ? `<div class="hint">${esc(sc.model)}</div>` : '')],
    (sc.load && sc.load.length) ? ['负载（1 / 5 / 15 分钟）', `<span class="mono">${sc.load.join(' / ')}</span>`] : null,
    sm.total ? ['内存', useRow(sm, sm.limit ? `容器上限 ${fmtBytes(sm.limit)}` : '')] : null,
    sd.total ? ['磁盘', useRow(sd, sd.path ? `数据目录 <span class="mono">${esc(sd.path)}</span>` : '')] : null,
    sv.dbfile ? ['数据文件', `<span class="mono">${fmtBytes(sv.dbfile)}</span>`] : null,
  ].filter(Boolean);
};

// 实时刷新：只重画这张表的 tbody，不动页面其它部分（不弹进度条、不打扰正在填的表单）
async function serverLiveTick() {
  if (!state.auto || (location.hash.slice(1) || 'overview') !== 'settings') return;
  const body = $('#srvLive');
  if (!body) return;
  let sv = null;
  try {
    const r = await fetch('/api/sysinfo', {credentials: 'include'});
    if (!r.ok) return;
    sv = (await r.json()).server;
  } catch (e) { return; }
  if (!sv || !sv.hostname) return;
  body.innerHTML = pairRows(serverCells(sv), resourceCells(sv));
}

const emptyBox = UI.empty;
// 参考图形态：按插件声明的口径显示（合并插件按「面」分别显示）
const refChip = (c) => {
  const faces = c.ref_input_faces || {};
  if (Object.keys(faces).length)
    return Object.entries(faces).map(([k, v]) =>
      `<span class="chip mono" title="${esc(c.ref_input_note || '')}">${esc(k)} ${esc(v)}</span>`).join(' ');
  const v = c.ref_input || 'base64';
  return `<span class="chip mono" title="${esc(c.ref_input_note || '')}">${esc(v)}</span>`;
};

/* ---------------- 渠道插件编辑器（CodeMirror，本地自托管 /static/vendor/codemirror） ---------------- */
let _cm = null;
const cmTheme = () => (document.body.classList.contains('dark') ? 'material-darker' : 'eclipse');
function cmOpen(value) {
  const host = $('#pgEditor');
  _cm = null;
  host.innerHTML = '';
  if (!window.CodeMirror) {                       // 兜底：组件没加载出来也还能编辑
    host.innerHTML = '<textarea id="pgTa" class="pg-src" spellcheck="false"></textarea>';
    $('#pgTa').value = value;
    return;
  }
  _cm = window.CodeMirror(host, {value, mode: 'python', theme: cmTheme(), lineNumbers: true, indentUnit: 2,
    tabSize: 2, lineWrapping: true, matchBrackets: true, autoCloseBrackets: true});
  setTimeout(() => _cm && _cm.refresh(), 90);      // 弹窗动画结束后再量高度，否则行号列错位
}
const cmValue = () => (_cm ? _cm.getValue() : (($('#pgTa') || {}).value || ''));
const cmSet = (v) => (_cm ? _cm.setValue(v) : ($('#pgTa') && ($('#pgTa').value = v)));

/** 校验报告：错误（红）→ 提醒（黄）→ 通过项（绿） */
function renderPluginReport(rep) {
  const box = $('#pgReport'), hint = $('#pgHint');
  if (!rep) { box.innerHTML = ''; hint.innerHTML = ''; return; }
  const E = rep.errors || [], W = rep.warnings || [], C = rep.checks || [];
  const row = (cls, icon, msg, line) => `<div class="r ${cls}"><i class="ti ti-${icon}"></i><span>${esc(msg)}</span>`
    + (line ? `<span class="ln">第 ${line} 行</span>` : '') + '</div>';
  box.innerHTML = E.map(e => row('e', 'alert-triangle', e.msg, e.line)).join('')
    + W.map(w => row('w', 'alert-circle', w.msg, w.line)).join('')
    + (E.length ? '' : C.map(c => row('o', 'circle-check', `${c.name}：${c.detail || '通过'}`)).join(''));
  const id = (rep.info && rep.info.id) || '';
  hint.innerHTML = E.length
    ? `<span class="pill err">${E.length} 处问题</span> 改完再点一次「校验」`
    : `<span class="pill ok">校验通过</span>${id ? ` · 插件 id <span class="mono">${esc(id)}</span>` : ''}`
      + (W.length ? ` · ${W.length} 条提醒` : '');
}

/* ================================================================= 动作 */
const act = {
  closeModal,

  async logout() { await api('/api/logout', {method:'POST'}); location.href = '/login'; },

  toggleAuto() {
    state.auto = !state.auto;
    $('#autoBtn').innerHTML = `<i class="ti ti-${state.auto ? 'player-pause' : 'player-play'}"></i> ${state.auto ? '暂停刷新' : '自动刷新'}`;
    toast(state.auto ? '已开启 30 秒自动刷新' : '已暂停自动刷新');
  },

  /* -------------------- 概览 -------------------- */
  setTrend(t) { state.trend = t; act.loadOverview(); },

  async loadOverview() {
    const r = await api('/api/stats?days=7');
    if (!r) return;
    const d = r.data;
    const t = d.today, l24 = d.last24h, tt = d.total;
    /* 迷你趋势线的数据源：逐时/逐日都是后端真实序列，没有编造；
       「近 24 小时」的环比用的是后端新给的 prev24h（紧邻的等长窗口），
       不用「今日 vs 昨日」——今日是进行中的半天，那样比会虚报跌幅。 */
    const HN = (d.hourly || []).map(x => x.n);
    const HM = (d.hourly || []).map(x => x.avg_ms);
    const DN = (d.series || []).map(x => x.n);
    const p24 = d.prev24h || {};
    $('#kpis').innerHTML = `
      ${stat('今日请求', t.n, `成功 ${t.ok} · 失败 ${t.err} ${ratePill(t.success_rate, t.n)}`, 'ti-send', t.success_rate >= 99 ? 'ok' : '',
        {spark: HN, sparkLabel: '最近 24 小时逐时请求量'})}
      ${stat('今日平均 / P95', fmtMs(t.avg_ms), `P95 ${fmtMs(t.p95_ms)} · 最慢 ${fmtMs(t.max_ms)}`, 'ti-stopwatch', '',
        {spark: HM, sparkLabel: '最近 24 小时逐时平均耗时'})}
      ${stat('近 24 小时', l24.n, `成功率 ${l24.success_rate}% · 重试 ${Math.max(0, (l24.attempts||0) - l24.n)} 次`, 'ti-history', '',
        {spark: HN, sparkLabel: '最近 24 小时逐时请求量', delta: {pct: pctChg(l24.n, p24.n), label: '较前 24 小时'}})}
      ${stat('累计调用', tt.n, `成功率 ${tt.success_rate}% · 平均 ${fmtMs(tt.avg_ms)}`, 'ti-stack-2', '',
        {spark: DN, sparkLabel: '最近 7 天逐日请求量'})}
      ${stat('渠道 / 插件', `${d.providers_enabled}/${d.providers_total}`, `已装载插件 ${d.plugins.length} 个`, 'ti-plug')}
      ${stat('异步任务', d.jobs.n || 0, `进行中 ${d.jobs.running || 0} · 完成 ${d.jobs.done || 0}`, 'ti-hourglass')}`;

    const raw = state.trend === 'hourly' ? d.hourly : d.series;
    const pts = (raw || []).map(x => ({
      label: x.ts != null
        ? (state.trend === 'hourly'
            ? new Date(x.ts*1000).toLocaleTimeString('zh-CN', {hour:'2-digit', minute:'2-digit', hour12:false})
            : new Date(x.ts*1000).toLocaleDateString('zh-CN', {month:'2-digit', day:'2-digit'}))
        : x.label,
      n: x.n ?? x.requests ?? 0, ok: x.ok ?? x.success ?? 0, err: x.err ?? 0, avg_ms: x.avg_ms ?? 0,
    }));
    $('#chartHint').textContent = state.trend === 'hourly' ? '（最近 24 小时 · 逐时）' : '（最近 7 天 · 逐日）';
    if (pts.length) {
      drawChart($('#chart'), pts.map(p => p.label),
        [lineDS('请求量', pts.map(p => p.n), '#2f6bff'), lineDS('成功数', pts.map(p => p.ok), '#16a34a', false)],
        {tooltip: {label: (c) => `${c.dataset.label}: ${c.parsed.y}`, afterBody: (items) => {
          const p = pts[items[0].dataIndex];
          return [`失败 ${p.err}`, `平均耗时 ${fmtMs(p.avg_ms)}`];
        }}});
    } else $('#chart').innerHTML = emptyBox('还没有调用数据', 'ti-trending-up');

    $('#providerUsage').innerHTML = d.per_provider.length ? table(
      ['渠道','请求','成功率','平均耗时','最近调用'],
      d.per_provider.map(p => [`<b>${esc(p.provider)}</b>`, `<span class="num">${p.n}</span>`,
        ratePill(p.success_rate, p.n), fmtMs(p.avg_ms), `<span class="hint">${fmtTime(p.last_ts)}</span>`]))
      : emptyBox('还没有调用记录');

    $('#modelUsage').innerHTML = d.per_model.length ? table(
      ['模型','请求','成功率','平均耗时'],
      d.per_model.map(m => [`<span class="mono">${esc(m.model)}</span>`, m.n, ratePill(m.success_rate, m.n), fmtMs(m.avg_ms)]))
      : emptyBox('还没有模型调用记录');

    const h = d.health.length ? d.health : (state.providers.length ? state.providers.map(p => ({provider: p.key})) : []);
    $('#health').innerHTML = h.length ? table(
      ['渠道','状态','上游码','耗时','最近探测','说明'],
      h.map(r => [`<b>${esc(r.provider)}</b>`, healthPill(r.ok), `<span class="mono">${r.upstream_status ?? '—'}</span>`,
        fmtMs(r.ms), `<span class="hint">${fmtTime(r.checked_at)}</span>`,
        `<span class="hint" style="display:inline-block;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc((r.message||'').slice(0,120))}</span>`]))
      : emptyBox('还没有渠道实例');

    $('#errs').innerHTML = d.recent_errors.length ? table(
      ['时间','渠道','模型','码','错误',''],
      d.recent_errors.map(e => [`<span class="hint">${fmtTime(e.ts)}</span>`, esc(e.provider),
        `<span class="mono">${esc(e.model||'')}</span>`, pill('err', e.http_status),
        `<span class="hint">${esc((e.error||'').slice(0,90))}</span>`,
        `<button class="btn btn-sm btn-outline-secondary" onclick="act.logDetail(${e.id})">详情</button>`]))
      : emptyBox('最近没有错误 🎉', 'ti-mood-smile');
  },

  async healthRun(btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 探测中';
    const r = await api('/api/health/run', {method:'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    const bad = (r.data.results || []).filter(x => !x.ok).length;
    toast(bad ? `探活完成：${bad} 个渠道异常` : '探活完成：全部可达', bad > 0);
    act.loadOverview();
  },

  /* -------------------- 用量统计 -------------------- */
  setUsageDays(d) { state.usage.days = d; act.loadUsage(); },
  setUsageDim(dim) { state.usage.dim = dim; act.loadUsage(); },
  setUsageMetric(m) { state.usage.metric = m; act.loadUsage(); },
  exportCsv() { location.href = `/api/usage.csv?days=${state.usage.days}`; },

  async loadUsage() {
    const u = state.usage;
    const r = await api(`/api/usage?days=${u.days}&bucket=auto`);
    if (!r) return;
    const d = r.data, s0 = d.summary;
    /* 用量页 KPI：趋势线取本区间的真实桶序列；环比用后端新给的 prev（等长的上一周期：
       今天↔昨天、7 天↔前 7 天、30 天↔前 30 天）。上期无数据时 pctChg 返回 null → 不显示。 */
    const kB = d.range.bucket === 'hour' ? '逐时' : '逐日';
    const SN = (d.series || []).map(x => x.requests);
    const SI = (d.series || []).map(x => x.images);
    const SC = (d.series || []).map(x => x.cost);
    const SM = (d.series || []).map(x => x.avg_ms);
    const pv = d.prev || {};
    $('#usageKpis').innerHTML = `
      ${stat('请求数', s0.requests, `成功 ${s0.success} · 失败 ${s0.failure} ${ratePill(s0.success_rate, s0.requests)}`, 'ti-send', '',
        {spark: SN, sparkLabel: `本区间${kB}请求量`, delta: {pct: pctChg(s0.requests, pv.requests), label: '较上期'}})}
      ${stat('产出图片', s0.images, '按成功响应里的图片数统计', 'ti-photo', '',
        {spark: SI, sparkLabel: `本区间${kB}产出张数`, delta: {pct: pctChg(s0.images, pv.images), label: '较上期'}})}
      ${stat('估算费用', fmtCosts(s0.cost_by_currency || {}), d.unpriced_models.length ? `${d.unpriced_models.length} 个模型未配单价` : '全部模型已配单价', 'ti-coin', 'ok',
        {spark: SC, sparkLabel: `本区间${kB}费用`})}
      ${stat('平均 / P95 耗时', fmtMs(s0.avg_ms), `P95 ${fmtMs(s0.p95_ms)} · 最慢 ${fmtMs(s0.max_ms)}`, 'ti-stopwatch', '',
        {spark: SM, sparkLabel: `本区间${kB}平均耗时`})}`;

    const M = {requests:['n','请求量','#2f6bff'], images:['images','图片张数','#8b5cf6'], cost:['cost','费用（元）','#0ea5e9']}[u.metric];
    const pts = (d.series || []).map(x => ({
      label: x.ts != null ? new Date(x.ts*1000).toLocaleString('zh-CN',
        d.range.bucket === 'hour' ? {hour:'2-digit', minute:'2-digit', hour12:false} : {month:'2-digit', day:'2-digit'}) : x.label,
      n: x.requests, ok: x.success, images: x.images, cost: x.cost, avg_ms: x.avg_ms,
    }));
    $('#usageHint').textContent = `${d.range.bucket === 'hour' ? '按小时' : '按天'} · ${new Date(d.range.start*1000).toLocaleDateString('zh-CN')} → ${new Date(d.range.end*1000).toLocaleDateString('zh-CN')}`;
    if (pts.length) {
      const ds = [lineDS(M[1], pts.map(p => p[M[0]]), M[2])];
      if (u.metric === 'requests') ds.push(lineDS('成功数', pts.map(p => p.ok), '#16a34a', false));
      drawChart($('#usageChart'), pts.map(p => p.label), ds,
        {fmt: (v) => (u.metric === 'cost' ? '¥' + (Math.round(v*100)/100) : v),
         tooltip: {afterBody: (items) => {
           const p = pts[items[0].dataIndex];
           return [`请求 ${p.n}`, `成功 ${p.ok}`, `张数 ${p.images}`, `费用 ¥${(p.cost||0).toFixed(4)}`, `平均 ${fmtMs(p.avg_ms)}`];
         }}});
    } else $('#usageChart').innerHTML = emptyBox('这个时间范围没有数据', 'ti-trending-up');

    const DIMS = {provider:'渠道', model:'模型', operation:'接口路径', kind:'日志类型'};
    const rows = d.distributions[u.dim] || [];
    $('#usageTable').innerHTML = rows.length ? table(
      [DIMS[u.dim],'请求数','成功率','图片张数','估算费用','平均耗时'],
      rows.map(x => [`<span class="mono">${esc(x.name)}</span>`, x.n, ratePill(x.success_rate, x.n), x.images,
        `<span class="num">¥${(x.cost||0).toFixed(2)}</span>`, fmtMs(x.avg_ms)]))
      : emptyBox('没有数据');

    const prices = d.prices || [];
    $('#priceTable').innerHTML = table(
      ['模型','生效渠道','单价（元/张）','备注',''],
      prices.map(p => [`<span class="mono">${esc(p.model)}</span>`,
        p.provider === '*' ? pill('', '全局') : `<span class="chip mono">${esc(p.provider)}</span>`,
        `<span class="num">${(p.price||0).toFixed(4)}</span>${act.tierTag(p)}`, `<span class="hint">${esc(p.note||'')}</span>`,
        `<button class="btn btn-sm btn-outline-danger" onclick="act.delPrice(${p.id})">删除</button>`]))
      + `<div class="row mt-3">
           <input class="form-control form-control-sm" id="pModel" placeholder="模型名（* 为兜底）" style="width:230px">
           <input class="form-control form-control-sm" id="pProvider" placeholder="渠道（留空=全局）" style="width:170px">
           <input class="form-control form-control-sm" id="pPrice" type="number" step="0.0001" placeholder="元/张" style="width:120px">
           <input class="form-control form-control-sm" id="pNote" placeholder="备注" style="width:170px">
           <button class="btn btn-sm btn-primary" onclick="act.addPrice()"><i class="ti ti-plus"></i> 添加/更新</button>
           <button class="btn btn-sm btn-outline-secondary" onclick="act.prunePrices()"><i class="ti ti-eraser"></i> 清理孤儿价</button>
           <span class="hint">孤儿价 = 渠道被删掉/改名后遗留的专属价（删渠道时本服务已自动级联清理，这里是兜底）。</span>
         </div>`;
  },

  async addPrice() {
    const model = $('#pModel').value.trim();
    if (!model) return toast('模型名必填', true);
    const r = await api('/api/prices', {method:'POST', body: {model, provider: $('#pProvider').value.trim() || '*',
      price: parseFloat($('#pPrice').value || '0'), note: $('#pNote').value.trim()}});
    if (r && r.ok) { toast('已保存单价'); act.loadUsage(); } else toast('保存失败', true);
  },

  async prunePrices() {
    if (!(await UI.confirm('清理「渠道已不存在」的遗留单价行？', {okText: '清理'}))) return;
    const r = await api('/api/prices/prune', {method:'POST'});
    if (!r) return;
    const n = (r.data || {}).removed || 0;
    toast(n ? `已清理 ${n} 条孤儿单价` : '没有孤儿单价，都是干净的了');
    act.loadUsage();
  },

  async delPrice(id) {
    if (!(await UI.confirm('删除这条单价？', {okText: '删除'}))) return;
    await api('/api/prices/' + id, {method:'DELETE'});
    toast('已删除'); act.loadUsage();
  },

  /* ---- 模型目录：手动改价（写「客户端模型名 + 渠道」这一格，source=manual）---- */
  priceEdit(provider, model) {
    const m = (state._modelRows || []).find(x => x.provider === provider && x.model === model) || {};
    act.varState = act.varLoad(m);                    // 阶梯价表单状态（替代原来的 JSON 文本框）
    const cur = m.currency || 'USD';
    const srcLabel = act.priceSrcLabel(m);
    const now = m.price == null ? '<span class="hint">未定价</span>'
      : `<b class="num">${m.currency === 'USD' ? '$' : '¥'}${Number(m.price).toFixed(4)}</b>`;
    modal(`手动改价 · ${model}`, `
      <div class="row g-3">
        <div class="col-md-4"><label class="form-label">单价（每张）</label>
          <input class="form-control" id="mpPrice" type="number" step="0.0001" min="0"
                 value="${m.price == null ? '' : m.price}" placeholder="比如 0.06"></div>
        <div class="col-md-3"><label class="form-label">币种</label>
          <select class="form-select" id="mpCur">${['USD', 'CNY'].map(c =>
            `<option ${cur === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
          <div class="hint mt-1">只记币种，不做汇率换算</div></div>
        <div class="col-md-5"><label class="form-label">备注</label>
          <input class="form-control" id="mpNote" value="${esc(m.price_note || '')}"
                 placeholder="比如：Ozon 主图按 0.02 结算"></div>
      </div>
      <div class="row g-3 mt-1">
        <div class="col-12"><label class="form-label">阶梯价（可选）</label>
          <div class="row g-2 align-items-end">
            <div class="col-md-7">
              <div class="hint mb-1">维度（逗号分隔，如 <span class="mono">quality, resolution</span>）</div>
              <input class="form-control form-control-sm mono" id="mpVarDims"
                     value="${esc((act.varDimsOf(m) || []).join(', '))}"
                     placeholder="quality, resolution" oninput="act.varDimsChanged()">
            </div>
            <div class="col-md-5 text-end">
              <button class="btn btn-sm btn-outline-secondary" onclick="act.varAddRow()"><i class="ti ti-plus"></i> 加一档</button>
              <button class="btn btn-sm btn-outline-danger" onclick="act.varClear()"><i class="ti ti-eraser"></i> 清空阶梯</button>
            </div>
          </div>
          <div id="mpVarRows" class="mt-2"></div>
          <div class="hint mt-1">每行 = 一档：按上面的维度填值 + 单价。<b>维度值全部一致（大小写不敏感）才按这档算，没命中的请求回落上面的扁平单价</b>。
            没有档位 = 只有扁平单价。例：gpt-image-2-all 维度填 <span class="mono">quality, resolution</span>，共 9 档。</div>
        </div>
      </div>
      <div class="hint mt-2">渠道 <span class="mono">${esc(provider)}</span> · 模型 <span class="mono">${esc(model)}</span>
        · 当前：${now}（来源 ${esc(srcLabel)}）</div>
      <div class="hint mt-1"><i class="ti ti-info-circle"></i> 手工价<b>不会被「同步价格」覆盖</b>：
        同步会跳过它，并在结果里告诉你有几条被跳过。想回到上游价就点「清除手工价」。</div>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
       ${m.source === 'manual' && m.price_id ? `<button class="btn btn-outline-danger" onclick="act.priceClear(${m.price_id})"><i class="ti ti-eraser"></i> 清除手工价</button>` : ''}
       <button class="btn btn-primary" onclick="act.priceSave('${esc(provider)}','${esc(model)}')"><i class="ti ti-device-floppy"></i> 保存</button>`);
    act.varRender();
  },

  /* ---------- 阶梯价表单（维度列 + 每档一行，比裸 JSON 直观） ---------- */

  varState: {dims: [], rows: []},

  /* 把某一行的 variants（JSON 串 / 对象）读成表单初始状态 */
  varParse(v) {
    if (!v) return null;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return null; } }
    return v;
  },
  varDimsOf(m) {
    const v = act.varParse(m && m.variants);
    return (v && v.dimensions) || [];
  },
  varLoad(m) {
    const v = act.varParse(m && m.variants) || {};
    return {dims: v.dimensions || [], rows: (v.prices || []).map(e => ({params: (e && e.params) || {}, price: (e && e.price) == null ? '' : e.price}))};
  },
  /* DOM → 状态（增删行 / 保存前都要先同步，别丢用户刚敲的字） */
  varSyncFromDom() {
    const box = document.getElementById('mpVarRows');
    if (!box) return;
    const dimsEl = document.getElementById('mpVarDims');
    const dims = (dimsEl ? dimsEl.value : '').split(/[,，;；\s]+/).map(s => s.trim()).filter(Boolean);
    const rows = [];
    box.querySelectorAll('[data-var-row]').forEach(el => {
      const i = parseInt(el.getAttribute('data-var-row'), 10);
      rows[i] = rows[i] || {params: {}, price: ''};
      const d = el.getAttribute('data-var-dim');
      if (d) rows[i].params[d] = el.value.trim();
      else rows[i].price = el.value;
    });
    act.varState = {dims: dims, rows: rows.filter(Boolean)};
  },
  varRender() {
    const box = document.getElementById('mpVarRows');
    if (!box) return;
    const dims = act.varState.dims, rows = act.varState.rows;
    if (!dims.length) { box.innerHTML = '<div class="hint">先填「维度」再点「加一档」（例如维度 quality, resolution）。</div>'; return; }
    box.innerHTML = `<table class="table tb mb-0"><thead><tr>${dims.map(d => `<th>${esc(d)}</th>`).join('')}<th class="num-col">单价</th><th style="width:46px"></th></tr></thead><tbody>${
      rows.map((r, i) => `<tr>${dims.map(d => {
        const val = ((r.params || {})[d] == null ? '' : String((r.params || {})[d]));
        return `<td><input class="form-control form-control-sm mono" data-var-row="${i}" data-var-dim="${esc(d)}" value="${esc(val)}" placeholder="${esc(d)}"></td>`;
      }).join('')}<td><input class="form-control form-control-sm mono" type="number" step="0.0001" min="0" data-var-row="${i}" value="${esc(String(r.price == null ? '' : r.price))}" placeholder="单价"></td><td><button class="btn btn-sm btn-outline-danger" aria-label="删除这一档" onclick="act.varDelRow(${i})"><i class="ti ti-trash"></i></button></td></tr>`).join('')
    }</tbody></table>`;
  },
  varDimsChanged() { act.varSyncFromDom(); act.varRender(); },
  varAddRow() { act.varSyncFromDom(); act.varState.rows.push({params: {}, price: ''}); act.varRender(); },
  varDelRow(i) { act.varSyncFromDom(); act.varState.rows.splice(i, 1); act.varRender(); },
  varClear() {
    act.varState = {dims: [], rows: []};
    const d = document.getElementById('mpVarDims'); if (d) d.value = '';
    act.varRender();
  },
  /* 表单 → 提交用的 variants；没填任何档位返回 null（= 清掉阶梯价） */
  varBuild() {
    act.varSyncFromDom();
    const dims = act.varState.dims, rows = act.varState.rows;
    if (!dims.length || !rows.length) return {variants: null};
    const prices = [];
    for (const r of rows) {
      const p = {};
      for (const d of dims) {
        const v = String((r.params || {})[d] == null ? '' : (r.params || {})[d]).trim();
        if (!v) return {error: `有一档的「${d}」没填`};
        p[d] = v;
      }
      const price = parseFloat(r.price);
      if (!(price >= 0)) return {error: `「${dims.map(d => p[d]).join('·')}」这一档的单价没填或不是数字`};
      prices.push({params: p, price: price});
    }
    return {variants: {dimensions: dims, prices: prices}};
  },

  async priceSave(provider, model) {
    const v = parseFloat($('#mpPrice').value);
    if (!(v >= 0)) return toast('单价请填一个不小于 0 的数字（想取消定价就点「清除手工价」）', true);
    const vb = act.varBuild();
    if (vb.error) return toast(vb.error, true);
    const r = await api('/api/prices', {method: 'POST', body: {model, provider, price: v,
      currency: $('#mpCur').value, source: 'manual', note: $('#mpNote').value.trim(),
      variants: vb.variants, clear_variants: !vb.variants}});
    if (!r || !r.ok) return toast('保存失败', true);
    UI.closeModal();
    toast(`已保存手工单价 · ${model}`);
    act.loadModels();
  },

  async priceClear(pid) {
    UI.closeModal();
    if (!(await UI.confirm('清除这条手工价？清除后会回落到上游同步来的价（或「未定价」）。', {okText: '清除'}))) return;
    await api('/api/prices/' + pid, {method: 'DELETE'});
    toast('已清除手工价');
    act.loadModels();
  },

  /* -------------------- 渠道实例 -------------------- */
  async loadProviders() {
    const box = $('#providers');
    if (box && !state.providers.length) box.innerHTML = skelTable(10, 4);   // 首次加载先出骨架屏
    const r = await api('/api/providers');
    if (!r) return;
    state.providers = r.data;
    state._metaOpts = null;                 // 渠道/模型可能变了，令牌弹窗的候选集重新拉
    const opt = $('#logProvider');
    if (opt) opt.innerHTML = '<option value="">全部渠道</option>' + state.providers.map(p => `<option>${esc(p.key)}</option>`).join('');
    if (!state.pv) state.pv = {q: '', f: '', open: {}, sel: {}};
    act.renderProviders();
    act.renderRouteSummary();
  },

  pvSet(k, v, refocus) {
    state.pv[k] = v;
    act.renderProviders();
    if (refocus) { const el = $('#pvQ'); if (el) { el.focus(); el.setSelectionRange(v.length, v.length); } }
  },
  /* 浅色 / 深色切换（借鉴 Tabler：颜色全部走 CSS 变量，切换即刻生效并记忆） */
  themeToggle() { act.themeSet(!document.body.classList.contains('dark')); },
  themeSet(dark) {
    document.body.classList.toggle('dark', !!dark);
    try { localStorage.setItem('ql_theme', dark ? 'dark' : 'light'); } catch (e) {}
    const b = $('#themeBtn'); if (b) b.innerHTML = `<i class="ti ti-${dark ? 'sun' : 'moon'}"></i>`;
    if (_cm) _cm.setOption('theme', cmTheme());     // 插件编辑器开着时也跟着换主题
    const v = (location.hash.slice(1) || 'overview');
    if (v === 'overview' && act.loadOverview) act.loadOverview(1);
    else if (v === 'usage' && act.loadUsage) act.loadUsage();
  },

  pvToggleRow(key) { state.pv.open[key] = !state.pv.open[key]; act.renderProviders(); },

  copy(text) { copyText(text); },

  /* 日志详情：curl 视图切换（多行/严格）+ 复制当前视图 */
  curlMode(mode) {
    UI.$$('[data-curl]').forEach(el => { el.style.display = (el.dataset.curl === mode) ? '' : 'none'; });
    UI.$$('.seg[data-seg="curl"] button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  },

  copyCurl(target) {
    const el = UI.$$('[data-curl]').find(e => e.dataset.target === target && e.style.display !== 'none');
    if (el) copyText(el.textContent);
  },

  /* -------------------- 批量操作（勾选渠道实例） -------------------- */
  batchPick(key, on) {
    state.pvSel = state.pvSel || {};
    on ? state.pvSel[key] = 1 : delete state.pvSel[key];
    act.renderProviders();
  },
  batchAll(on) {
    state.pvSel = {};
    if (on) (state.pvShown || []).forEach(k => state.pvSel[k] = 1);
    act.renderProviders();
  },
  batchClear() { state.pvSel = {}; act.renderProviders(); },

  async batchPatch(enabled) {
    const keys = Object.keys(state.pvSel || {}).filter(k => state.pvSel[k]);
    if (!keys.length) return;
    for (const k of keys) await api(`/api/providers/${encodeURIComponent(k)}/patch`, {method: 'POST', body: {enabled: !!enabled}});
    toast(`已批量${enabled ? '启用' : '停用'} ${keys.length} 个渠道实例`);
    state.pvSel = {}; act.loadProviders();
  },

  async batchDelete() {
    const keys = Object.keys(state.pvSel || {}).filter(k => state.pvSel[k]);
    if (!keys.length) return;
    if (!(await UI.confirm(`确认删除这 ${keys.length} 个渠道实例？${keys.join('、')}。删除后 New API 里走这些实例的请求会失败，密钥池也一并删除。`, {okText: '全部删除'}))) return;
    for (const k of keys) await api('/api/providers/' + encodeURIComponent(k), {method: 'DELETE'});
    toast(`已删除 ${keys.length} 个渠道实例`);
    state.pvSel = {}; act.loadProviders();
  },

  /* -------------------- 路由规则：手工指定某个模型走哪条链 -------------------- */
  routeForm(model) {
    const r = (state.routes || []).find(x => x.model === model) || {};
    state._chainModel = model;
    state._chain = (r.explicit_chain && r.explicit_chain.length) ? [...r.explicit_chain] : (r.chain || []).map(c => c.provider || c.key || '').filter(Boolean);
    state._chainNote = r.note || '';
    act.chainRender();
  },

  chainRender() {
    const chain = state._chain || [];
    const addable = state.providers.filter(p => !chain.includes(p.key));
    modal(`路由规则 · ${state._chainModel}`, `
      <div class="hint mb-2">从上到下 = 依次尝试的顺序（前面失败才换下一个）。全部删空再保存 = 恢复「按优先级自动」。</div>
      <div class="chain-edit">
        ${chain.length ? chain.map((k, i) => `<div class="chain-row">
          <span class="chip mono">${i + 1}. ${esc(k)}</span><span class="spacer"></span>
          <button class="ibtn" title="上移" onclick="act.chainMove(${i},-1)" ${i === 0 ? 'disabled' : ''}><i class="ti ti-arrow-up"></i></button>
          <button class="ibtn" title="下移" onclick="act.chainMove(${i},1)" ${i === chain.length - 1 ? 'disabled' : ''}><i class="ti ti-arrow-down"></i></button>
          <button class="ibtn danger" title="移除" onclick="act.chainDel(${i})"><i class="ti ti-x"></i></button>
        </div>`).join('') : '<div class="hint">（空）保存后这个模型走「按优先级自动」</div>'}
      </div>
      ${addable.length ? `<div class="row mt-2">${addable.map(p => `<button class="btn btn-sm btn-outline-secondary" onclick="act.chainAdd('${esc(p.key)}')"><i class="ti ti-plus"></i> ${esc(p.label)}</button>`).join(' ')}</div>` : ''}
      <label class="form-label mt-3">备注（可选）</label>
      <input class="form-control" id="chainNote" value="${esc(state._chainNote || '')}" placeholder="为什么手工指定这条链">
    `, `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
        <button class="btn btn-primary" onclick="act.chainSave()">保存</button>`);
  },
  chainMove(i, d) { const c = state._chain, j = i + d; if (j < 0 || j >= c.length) return; [c[i], c[j]] = [c[j], c[i]]; act.chainRender(); },
  chainDel(i) { state._chain.splice(i, 1); act.chainRender(); },
  chainAdd(k) { state._chain.push(k); act.chainRender(); },
  async chainSave() {
    const note = (document.getElementById('chainNote') || {}).value || '';
    const r = await api('/api/routes', {method: 'POST', body: {model: state._chainModel, chain: state._chain, note}});
    if (!r) return;
    if (!r.ok) return toast(r.data.error || '保存失败', true);
    closeModal();
    toast(state._chain.length ? '已保存显式路由规则' : '已恢复自动路由');
    act.renderRouteSummary();
  },
  async routeReset(model) {
    const r = await api('/api/routes', {method: 'POST', body: {model, chain: []}});
    if (!r) return;
    if (r.ok) { toast('已恢复自动路由：' + model); act.renderRouteSummary(); }
    else toast(r.data.error || '操作失败', true);
  },

  renderProviders() {
    const pv = state.pv, q = (pv.q || '').toLowerCase();
    const rows = state.providers.filter(p => {
      if (pv.f === '1' && !p.enabled) return false;
      if (pv.f === '0' && p.enabled) return false;
      if (pv.f === 'err' && !(p.health && p.health.ok === 0)) return false;
      if (pv.f === 'auto' && !p.auto_disabled) return false;
      if (!q) return true;
      return (p.key + ' ' + p.label + ' ' + p.protocol + ' ' + (p.models || []).map(m => m.id + ' ' + m.upstream).join(' ')).toLowerCase().includes(q);
    });
    state.pvShown = rows.map(p => p.key);
    const selN = Object.keys(state.pvSel || {}).filter(k => state.pvSel[k]).length;
    const toolbar = `<div class="ptoolbar">
      <input class="form-control form-control-sm" id="pvQ" placeholder="搜索 显示名 / 实例名 / 模型" value="${esc(pv.q)}" oninput="act.pvSet('q', this.value, 1)">
      <div class="seg">${[['', '全部'], ['1', '启用'], ['0', '停用'], ['auto', '自动熔断'], ['err', '异常']].map(([v, t]) =>
        `<button class="${pv.f === v ? 'on' : ''}" onclick="act.pvSet('f', '${v}')">${t}</button>`).join('')}</div>
      <span class="spacer"></span>
      <span class="hint">${rows.length} / ${state.providers.length} 个实例</span>
      <button class="btn btn-sm btn-outline-secondary" title="零成本探活每个渠道的每个模型" onclick="act.batchTest()"><i class="ti ti-broadcast"></i> 全部探活</button>
      <button class="btn btn-sm btn-outline-secondary" title="重新拉取" onclick="act.loadProviders()"><i class="ti ti-refresh"></i> 刷新</button>
      <button class="btn btn-sm btn-primary" onclick="act.providerForm()"><i class="ti ti-plus"></i> 新建渠道实例</button>
    </div>
    ${selN ? `<div class="batchbar">
      <i class="ti ti-checkbox"></i> 已选 <b>${selN}</b> 个实例
      <span class="spacer"></span>
      <button class="btn btn-sm btn-outline-secondary" onclick="act.batchPatch(1)"><i class="ti ti-player-play"></i> 批量启用</button>
      <button class="btn btn-sm btn-outline-secondary" onclick="act.batchPatch(0)"><i class="ti ti-player-pause"></i> 批量停用</button>
      <button class="btn btn-sm btn-outline-secondary" onclick="act.batchTest()"><i class="ti ti-broadcast"></i> 批量探活</button>
      <button class="btn btn-sm btn-outline-danger" onclick="act.batchDelete()"><i class="ti ti-trash"></i> 批量删除</button>
      <button class="btn btn-sm btn-link" onclick="act.batchClear()">取消选择</button>
    </div>` : ''}`;
    if (!state.providers.length) {
      $('#providers').innerHTML = toolbar + emptyBox('还没有渠道实例：点上方「新建渠道实例」，先选渠道插件，再填 base_url 和 key', 'ti-plug');
      return;
    }
    $('#providers').innerHTML = toolbar + `<div class="table-wrap"><table class="tb ptable">
      <thead><tr>
        <th class="pick"><input type="checkbox" id="pvAll" title="全选当前筛选结果" ${selN && selN === rows.length ? 'checked' : ''}
          onclick="event.stopPropagation()" onchange="act.batchAll(this.checked)"></th>
        <th style="min-width:190px">显示名 / 实例名</th><th>渠道插件</th><th>状态</th>
        <th title="数字越大越优先">优先级</th><th title="同优先级内按权重分流">权重</th>
        <th>模型</th><th>密钥</th><th>健康</th><th>近 24h 调用</th><th class="ops-cell">操作</th>
      </tr></thead><tbody>${rows.map(p => {
        const open = !!pv.open[p.key];
        const h = p.health || {};
        const mh = p.model_health || [];
        const st = p.auto_disabled ? ['warn dot', '自动熔断']
          : (!p.enabled ? ['', '已停用'] : (h.ok === 0 ? ['err dot', '异常'] : (h.ok === 1 ? ['ok dot', '已启用'] : ['info dot', '已启用·未探测'])));
        const keys = p.keys || [];
        const aliased = (p.models || []).filter(m => m.aliased).length;
        const url = `http://qlikeapi-plugins:18673/up/${p.key}`;
        return `<tr class="prow ${open ? 'open' : ''}${state.pvSel && state.pvSel[p.key] ? ' picked' : ''}" onclick="act.pvToggleRow('${esc(p.key)}')">
          <td class="pick" onclick="event.stopPropagation()">
            <input type="checkbox" ${state.pvSel && state.pvSel[p.key] ? 'checked' : ''} onchange="act.batchPick('${esc(p.key)}', this.checked)"></td>
          <td><div class="pname"><i class="ti ti-chevron-${open ? 'down' : 'right'}"></i>${esc(p.label)}</div>
            <div class="hint mono">/up/${esc(p.key)}</div></td>
          <td><span class="chip mono">${esc(p.protocol)}</span><div class="hint">${esc(p.plugin_label)}</div></td>
          <td>${pill(st[0], st[1])}${p.disabled_reason ? `<div class="hint" title="${esc(p.disabled_reason)}" style="max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.disabled_reason)}</div>` : ''}</td>
          <td><input class="pinp" type="number" min="0" value="${p.priority || 0}" title="数字越大越优先"
                onclick="event.stopPropagation()" onchange="act.providerPriority('${esc(p.key)}', this.value)"></td>
          <td><input class="pinp" type="number" min="1" value="${p.weight || 1}" title="同优先级内按权重分流（1:3 就是三倍流量）"
                onclick="event.stopPropagation()" onchange="act.providerWeight('${esc(p.key)}', this.value)"></td>
          <td><span class="chip">${(p.models || []).length} 个</span>${aliased ? ` <span class="chip warn">${aliased} 条映射</span>` : ''}</td>
          <td>${keys.length ? `<span class="chip">${keys.length} 把</span>` +
              ((p.key_groups || []).some(g => g.labeled) ? ` <span class="chip info">${(p.key_groups || []).filter(g => g.labeled).length} 组</span>` : '') +
              ` <span class="hint mono">${esc(keys[0].masked)}</span>` : pill('err', '未配置')}</td>
          <td>${healthPill(h.ok)}<div class="hint">${h.ts ? timeAgo(h.ts) : '未探测'}${mh.length ? ` · 已探 ${mh.length}/${(p.models || []).length} 模型` : ''}</div></td>
          <td class="num">${(p.stats && p.stats.n) || 0}<div class="hint">成功 ${(p.stats && p.stats.ok) || 0} · 均 ${fmtMs(p.stats && p.stats.avg_ms)}</div></td>
          <td class="acts" onclick="event.stopPropagation()">
            ${p.auto_disabled ? `<button class="ibtn" title="解除自动熔断" onclick="act.providerUnfuse('${esc(p.key)}')"><i class="ti ti-shield-check"></i></button>` : ''}
            <button class="ibtn" title="零成本探活" onclick="act.providerTest('${esc(p.key)}', this)"><i class="ti ti-broadcast"></i></button>
            <button class="ibtn" title="预览转换（dry-run）" onclick="act.providerPreview('${esc(p.key)}')"><i class="ti ti-eye"></i></button>
            <button class="ibtn" title="编辑" onclick="act.providerForm('${esc(p.key)}')"><i class="ti ti-pencil"></i></button>
            <button class="ibtn danger" title="删除" onclick="act.providerDelete('${esc(p.key)}')"><i class="ti ti-trash"></i></button>
            <label class="sw" title="${p.enabled ? '点击停用' : '点击启用'}"><input type="checkbox" ${p.enabled ? 'checked' : ''}
              onchange="act.providerToggle('${esc(p.key)}', this.checked)"><span></span></label>
          </td></tr>
        <tr class="pdetail" ${open ? '' : 'hidden'}><td colspan="11">
          <div class="grid2">
            <div><div class="k">上游地址</div><code class="mono">${esc(p.base_url || '—')}</code></div>
            <div><div class="k">鉴权方式</div><span class="chip mono">${esc(p.auth_mode)}</span></div>
            <div><div class="k">New API 里填这个 base_url</div>
              <code class="mono">${esc(url)}</code>
              <button class="ibtn" onclick="act.copy('${esc(url)}')"><i class="ti ti-clipboard"></i></button></div>
            <div><div class="k">支持操作</div>${(p.operations || []).map(o => `<span class="chip">${o.operation} ${o.mode}</span>`).join(' ') || '<span class="hint">—</span>'}</div>
            <div><div class="k">分流与熔断</div>
              <span class="chip">权重 ${p.weight || 1}</span>
              <span class="chip">连续失败 ${p.fail_streak || 0} 次</span>
              ${p.auto_disabled ? `<span class="chip warn">已自动停用${p.cooldown_until ? '，' + Math.max(0, Math.round((p.cooldown_until - Date.now() / 1000) / 60)) + ' 分钟后自动恢复' : ''}</span>` : ''}
              ${p.site_name ? `<span class="chip">余额监控：${esc(p.site_name)}</span>` : '<span class="hint">未关联余额站点</span>'}
            </div>
          </div>
          <div class="k mt-2">模型（客户端名 → 上游真名）</div>
          <div class="row">${(p.models || []).map(m => `<span class="chip mono">${esc(m.id)}${m.aliased ? ' → ' + esc(m.upstream) : ''}</span>`).join(' ') || '<span class="hint">未配置模型</span>'}</div>
          ${mh.length ? `<div class="k mt-2">各模型健康（点 📡 探活后逐条更新）</div>
            <div class="row">${mh.map(m => `<span class="chip${m.ok ? '' : ' warn'}" title="${esc(m.message || '')}">${esc(m.model)} · ${m.ok ? '通' : '异常'}${m.upstream_status ? ' ' + m.upstream_status : ''} · ${fmtMs(m.ms)}</span>`).join(' ')}</div>` : ''}
          <div class="k mt-2">密钥池（换行分隔即多把；<b>分组标签::密钥</b> 可按上游分组区分，失败自动轮换 + 冷却）</div>
          <div class="row">${keys.map(k => `<span class="chip mono">${k.label ? `<b>${esc(k.label)}</b>::` : ''}#${k.index} ${esc(k.masked)}</span>`).join(' ') || '<span class="hint">未配置</span>'}</div>
          ${(p.key_groups || []).length ? `<div class="k mt-2">密钥分组（模型 → 用哪一组）</div>
            <div class="row">${(p.key_groups || []).map(g => `<span class="chip">${esc(g.label)} · ${g.keys} 把${g.models.length ? ' · ' + g.models.length + ' 个模型' : ''}</span>`).join(' ')}</div>
            ${(p.key_groups || []).filter(g => g.models.length).map(g => `<div class="hint">${esc(g.label)}：${g.models.map(m => `<span class="chip mono">${esc(m)}</span>`).join(' ')}</div>`).join('')}` : ''}
          <div class="k mt-1">参考图形态</div>
          <div>${esc(((p.options || {}).ref_prefer === 'inline' ? '强制内联 base64（不上传）'
            : ((p.options || {}).ref_prefer === 'url' ? '强制转公网直链（走图床）'
            : '按插件口径（' + ((state.plugins || []).find(x => x.id === p.protocol)?.ref_input_note || '—') + '）')))}</div>
          <div class="k mt-2">插件选项 options</div>
          <pre class="json">${esc(JSON.stringify(p.options || {}, null, 2))}</pre>
        </td></tr>`;
      }).join('')}</tbody></table></div>`;
  },

  async providerToggle(key, val) {
    const r = await api('/api/providers/' + encodeURIComponent(key) + '/patch', {method: 'POST', body: {enabled: !!val}});
    if (r && r.ok) { toast((val ? '已启用 ' : '已停用 ') + key); act.loadProviders(); }
    else toast((r && r.data.error) || '操作失败', true);
  },

  async providerWeight(key, val) {
    const r = await api('/api/providers/' + encodeURIComponent(key) + '/patch', {method: 'POST', body: {weight: parseInt(val, 10) || 1}});
    if (r && r.ok) { toast(`${key} 权重 → ${val}`); act.loadProviders(); }
    else toast((r && r.data.error) || '操作失败', true);
  },

  async providerUnfuse(key) {
    const r = await api('/api/providers/' + encodeURIComponent(key) + '/patch', {method: 'POST', body: {clear_auto: true}});
    if (r && r.ok) { toast(`已解除 ${key} 的自动熔断，并放回路由`); act.loadProviders(); }
    else toast((r && r.data.error) || '操作失败', true);
  },

  async providerPriority(key, val) {
    const r = await api('/api/providers/' + encodeURIComponent(key) + '/patch', {method: 'POST', body: {priority: parseInt(val, 10) || 0}});
    if (r && r.ok) { toast(`${key} 优先级 → ${val}`); act.loadProviders(); }
    else toast((r && r.data.error) || '操作失败', true);
  },

  /* -------------------- 访问令牌（借鉴 New API「令牌管理」） -------------------- */
  async loadTokens() {
    const r = await api('/api/tokens');
    if (!r) return;
    const d = r.data, ts = d.items || []; state.tokens = ts;
    const ok = ts.filter(t => t.enabled && !t.expired && !t.over_quota).length;
    const r7 = ts.reduce((a, t) => a + ((t.stats7d || {}).requests || 0), 0);
    const i7 = ts.reduce((a, t) => a + ((t.stats7d || {}).images || 0), 0);
    const c7 = ts.reduce((a, t) => a + ((t.stats7d || {}).cost || 0), 0);
    $('#tokenKpis').innerHTML = [
      stat('令牌数', ts.length, `可用 ${ok} · 停用/超限/过期 ${ts.length - ok}`, 'ti-key'),
      stat('近 7 天调用', r7, `出图 ${i7} 张`, 'ti-send'),
      stat('近 7 天费用', '¥' + c7.toFixed(2), '按令牌累计（估算）', 'ti-coin'),
      stat('内部主密钥', d.master_set ? '已启用' : '未设置', d.master_masked || '—', 'ti-shield-lock', d.master_set ? 'ok' : 'warn')
    ].join('');

    $('#tokens').innerHTML = ts.length ? table(['令牌 / 名称','状态','近 7 天','累计用量','限制','最近使用','操作'], ts.map(t => {
      const st = t.over_quota ? pill('err dot', '额度用尽') : (t.expired ? pill('warn dot', '已过期')
        : (t.enabled ? pill('ok dot', '可用') : pill('', '已停用')));
      const s7 = t.stats7d || {};
      const lim = [];
      if (!t.unlimited) lim.push(`额度 ¥${t.quota}`);
      lim.push(t.quota_currency === 'USD' ? '' : '');
      if (t.expires_at) lim.push('到期 ' + new Date(t.expires_at * 1000).toLocaleDateString('zh-CN'));
      if ((t.allowed_models || []).length) lim.push('限 ' + t.allowed_models.length + ' 个模型');
      if ((t.allowed_providers || []).length) lim.push('限 ' + t.allowed_providers.length + ' 个渠道');
      if ((t.ips || []).length) lim.push('限 IP ' + t.ips.length + ' 个');
      if (t.qps) lim.push(`${t.qps} QPS`);
      return [
        `<div><b>${esc(t.name)}</b></div>
         <div class="hint mono" id="tk-${t.id}">${esc(t.token_masked)}</div>
         <div class="hint" style="max-width:260px">${esc(t.note || '')}</div>`,
        st,
        `<span class="num">${s7.requests || 0}</span><div class="hint">出图 ${s7.images || 0} 张 · ¥${(s7.cost || 0).toFixed(2)}</div>`,
        `<span class="num">${t.used_requests || 0}</span><div class="hint">${t.unlimited ? '累计 ¥' + Number(t.used_cost || 0).toFixed(2) : '¥' + Number(t.used_cost || 0).toFixed(2) + ' / ¥' + t.quota}</div>`,
        `<span class="hint">${lim.filter(Boolean).join(' · ') || '无限制'}</span>`,
        `<span class="hint">${t.last_used ? timeAgo(t.last_used) : '从未使用'}</span>`,
        `<button class="ibtn" title="复制明文" onclick="act.copy('${esc(t.token)}')"><i class="ti ti-clipboard"></i></button>
         <button class="ibtn" title="查看明文" onclick="act.tokenReveal(${t.id}, this)"><i class="ti ti-eye"></i></button>
         <button class="ibtn" title="编辑" onclick="act.tokenForm(${t.id})"><i class="ti ti-pencil"></i></button>
         <button class="ibtn" title="用量清零（额度重新计算）" onclick="act.tokenReset(${t.id})"><i class="ti ti-arrow-back-up"></i></button>
         <button class="ibtn danger" title="删除" onclick="act.tokenDelete(${t.id})"><i class="ti ti-trash"></i></button>
         <label class="sw" title="${t.enabled ? '点击停用' : '点击启用'}"><input type="checkbox" ${t.enabled ? 'checked' : ''}
           onchange="act.tokenToggle(${t.id}, this.checked)"><span></span></label>`
      ];
    }), {hcls: [null, null, null, null, null, null, 'ops-cell'],
         ccls: [null, null, null, null, null, null, 'ops-cell']})
      : emptyBox('还没有访问令牌：点右上角「新建令牌」，把生成的 key 填到 New API 的渠道里（替代内部主密钥）', 'ti-key');

    $('#tokenNote').innerHTML = `<div class="note">
      <b>怎么用</b>：客户端调用 <code class="mono">http://qlikeapi-plugins:18673/v1</code> 时，用这里签发的令牌当 API key
      <button class="ibtn" onclick="act.copy('http://qlikeapi-plugins:18673/v1')"><i class="ti ti-clipboard"></i></button>
      <div class="hint mt-1">New API 渠道 #30 的密钥填某个令牌 → 日志里就能看到是哪个调用方在用；内部主密钥 <code class="mono">${esc(d.master_masked || '')}</code> 仍然有效（面板/内网自用）。</div>
      <div class="hint">限额方式：<b>额度</b>（累计费用上限，超了返回 402）、<b>到期时间</b>、<b>允许模型</b>、<b>允许渠道</b>、<b>IP 白名单</b>、<b>QPS</b>。</div>
    </div>`;
    const sel = $('#logToken'); if (sel) {
      sel.innerHTML = '<option value="">全部令牌</option>' + ts.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('') + '<option value="0">内部主密钥</option>';
    }
  },

  tokenReveal(id, btn) {
    const t = state.tokens.find(x => x.id === id); if (!t) return;
    const el = $('#tk-' + id);
    const show = el.dataset.show !== '1';
    el.dataset.show = show ? '1' : '0';
    el.textContent = show ? t.token : t.token_masked;
    btn.innerHTML = `<i class="ti ti-eye${show ? '-slash' : ''}"></i>`;
  },

  /** 模型/渠道候选集（给多选控件用）。渠道实例变动后由 loadProviders 失效重取。 */
  async metaOptions() {
    if (state._metaOpts) return state._metaOpts;
    const r = await api('/api/meta/options');
    if (!r || !r.ok) { toast((r && r.data.error) || '选项加载失败', true); return {models: [], providers: []}; }
    state._metaOpts = r.data;
    return state._metaOpts;
  },

  async tokenToggle(id, val) {
    const r = await api('/api/tokens/' + id + '/patch', {method: 'POST', body: {enabled: !!val}});
    if (r && r.ok) { toast(val ? '令牌已启用' : '令牌已停用'); act.loadTokens(); } else toast((r && r.data.error) || '操作失败', true);
  },

  async tokenReset(id) {
    if (!(await UI.confirm('把该令牌的累计用量与费用清零？（额度重新开始计算）', {okText: '清零'}))) return;
    const r = await api('/api/tokens/' + id + '/reset', {method: 'POST'});
    if (r && r.ok) { toast('已清零'); act.loadTokens(); }
  },

  async tokenDelete(id) {
    const t = state.tokens.find(x => x.id === id);
    if (!(await UI.confirm(`删除令牌「${t ? t.name : id}」？用它调用的客户端会立刻 401。`, {okText: '删除'}))) return;
    const r = await api('/api/tokens/' + id, {method: 'DELETE'});
    if (r && r.ok) { toast('已删除'); act.loadTokens(); } else toast((r && r.data.error) || '删除失败', true);
  },

  async tokenForm(id) {
    const t = id ? state.tokens.find(x => x.id === id) : null;
    const dtx = t && t.expires_at ? new Date(t.expires_at * 1000).toISOString().slice(0, 16) : '';
    const opt = await act.metaOptions();
    // 候选集来自真实配置：模型来自各渠道的模型映射，渠道来自渠道实例列表
    const mItems = (opt.models || []).map(m => ({value: m.id, label: m.id,
      hint: m.providers.length + ' 个渠道可用', group: m.aliased ? '统一模型名' : '上游原生模型名'}));
    const pItems = (opt.providers || []).map(p => ({value: p.key, label: p.label,
      hint: p.key + ' · ' + (p.enabled ? '启用' : '已停用') + ' · ' + (p.models || []).length + ' 模型',
      group: p.plugin_label || '其他插件'}));
    modal(t ? `编辑令牌 · ${t.name}` : '新建访问令牌', `
      <div class="row g-3">
        <div class="col-md-6"><label class="form-label">令牌名称（标识调用方）</label>
          <input class="form-control" id="tName" value="${esc(t?.name || '')}" placeholder="比如 集梦/作图工具/测试机"></div>
        <div class="col-md-3"><label class="form-label">状态</label><select class="form-select" id="tEnabled">
          <option value="1" ${!t || t.enabled ? 'selected' : ''}>启用</option>
          <option value="0" ${t && !t.enabled ? 'selected' : ''}>停用</option></select></div>
        <div class="col-md-3"><label class="form-label">QPS 上限（0=不限）</label>
          <input class="form-control" id="tQps" type="number" step="0.1" min="0" value="${t?.qps || 0}"></div>
        <div class="col-md-4"><label class="form-label">额度上限（累计费用，0=不限）</label>
          <input class="form-control" id="tQuota" type="number" step="0.01" min="0" value="${t?.quota || 0}"></div>
        <div class="col-md-4"><label class="form-label">额度币种</label><select class="form-select" id="tCur">
          ${['CNY', 'USD'].map(c => `<option ${((t?.quota_currency) || 'CNY') === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
          <div class="hint mt-1">与日志里的费用口径一致，不做汇率换算</div></div>
        <div class="col-md-4"><label class="form-label">到期时间（留空=永不过期）</label>
          <input class="form-control" id="tExp" type="datetime-local" value="${dtx}"></div>
        <div class="col-md-6"><label class="form-label">允许的模型<span class="hint"> · 不选=全部</span></label>
          <div id="pkModels"></div>
          <div class="hint mt-1">从「模型目录」里勾选，避免手输拼错模型名</div></div>
        <div class="col-md-6"><label class="form-label">允许的渠道<span class="hint"> · 不选=全部</span></label>
          <div id="pkProvs"></div>
          <div class="hint mt-1">限制该令牌只能走指定渠道（用于分渠道计费/隔离）</div></div>
        <div class="col-md-6"><label class="form-label">IP 白名单（逗号分隔，留空=不限）</label>
          <input class="form-control" id="tIps" value="${esc((t?.ips || []).join(', '))}" placeholder="10.0.0.5, 203.0.113.7"></div>
        <div class="col-md-6"><label class="form-label">备注</label>
          <input class="form-control" id="tNote" value="${esc(t?.note || '')}"></div>
      </div>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
       <button class="btn btn-primary" onclick="act.tokenSave(${id || 0})">${t ? '保存' : '创建并生成 key'}</button>`,
      () => {   // 弹窗显示后再挂载（否则控件尺寸为 0，下拉定位会错）
        state._pkModels = UI.picker('#pkModels', {items: mItems, selected: t?.allowed_models || [],
          placeholder: '全部模型（不限）', searchPlaceholder: '搜索模型名…'});
        state._pkProvs = UI.picker('#pkProvs', {items: pItems, selected: t?.allowed_providers || [],
          placeholder: '全部渠道（不限）', searchPlaceholder: '搜索渠道…'});
      });
  },

  async tokenSave(id) {
    const body = {
      id: id || undefined,
      name: $('#tName').value.trim(),
      enabled: $('#tEnabled').value === '1',
      qps: parseFloat($('#tQps').value || '0') || 0,
      quota: parseFloat($('#tQuota').value || '0') || 0,
      quota_currency: $('#tCur').value,
      expires_at: $('#tExp').value ? Math.floor(Date.parse($('#tExp').value) / 1000) : 0,
      allowed_models: state._pkModels ? state._pkModels.values : [],
      allowed_providers: state._pkProvs ? state._pkProvs.values : [],
      ip_whitelist: $('#tIps').value.split(/[,，\s]+/).filter(Boolean).join(','),
      note: $('#tNote').value.trim()
    };
    if (!body.name) return toast('令牌名称必填', true);
    const r = await api('/api/tokens', {method: 'POST', body});
    if (!r) return;
    if (!r.ok) return toast(r.data.error || '保存失败', true);
    if (!id && r.data.token) {
      const tk = r.data.token;
      modal('令牌已创建', `<div class="hint">这是明文的唯一一次展示，请立刻复制到 New API 渠道的密钥里（之后只显示打码）。</div>
        <pre class="json" style="max-height:none">${esc(tk)}</pre>
        <div class="note mt-3">客户端调用示例：<br><code class="mono">curl http://qlikeapi-plugins:18673/v1/images/generations -H "Authorization: Bearer ${esc(tk)}" -d '{"model":"gpt-image-2","prompt":"..."}'</code></div>`,
        `<button class="btn btn-primary" onclick="act.copy('${esc(tk)}')"><i class="ti ti-clipboard"></i> 复制令牌</button>
         <button class="btn btn-outline-secondary" data-bs-dismiss="modal">我知道了</button>`);
    } else { closeModal(); toast('已保存'); }
    act.loadTokens();
  },

  /* ---------- 模型 → 渠道（合并进渠道实例页，不再单开一页） ---------- */
  async renderRouteSummary() {
    const box = $('#pvRoutes');
    if (!box) return;
    const r = await api('/api/routes');
    if (!r) return;
    state.routes = r.data;
    const open = !!state.pvRoutes;
    box.innerHTML = `<div class="panel" style="box-shadow:none">
      <header>
        <h3><i class="ti ti-arrows-split-2"></i>模型 → 走哪个渠道
          <span class="hint">按优先级自动排序，同优先级按密钥轮换；改上面的「优先级」即可调顺序</span></h3>
        <div class="acts">
          <button class="btn btn-sm btn-outline-secondary" onclick="act.pvRoutesToggle()">
            <i class="ti ti-chevron-${open ? 'up' : 'down'}"></i> ${open ? '收起' : '展开'}</button>
        </div>
      </header>
      <div class="body" ${open ? '' : 'hidden'}>
        ${r.data.map(x => `<div class="rt">
          <div class="rt-model mono">${esc(x.model)}</div>
          <div class="rt-chain">${x.chain.length ? x.chain.map((c, i) => `
            <span class="rt-node ${c.healthy === 0 ? 'bad' : ''}">${i + 1}. ${esc(c.label)}
              <span class="hint">prio ${c.priority} · ${c.keys} key</span></span>
            ${i < x.chain.length - 1 ? '<i class="ti ti-arrow-right"></i>' : ''}`).join('') : '<span class="hint">无可用渠道</span>'}</div>
          <div class="rt-act">
            <span class="chip">${x.mode === 'explicit' ? '显式规则' : '自动'}</span>
            <button class="ibtn" title="改这条链" onclick="act.routeForm('${esc(x.model)}')"><i class="ti ti-pencil"></i></button>
            ${x.mode === 'explicit' ? `<button class="ibtn danger" title="恢复自动" onclick="act.routeReset('${esc(x.model)}')"><i class="ti ti-arrow-back-up"></i></button>` : ''}
          </div></div>`).join('') || '<span class="hint">还没有模型</span>'}
        <div class="note mt-3">
          <b>统一入口</b> <code class="mono">http://qlikeapi-plugins:18673/v1</code>
          <button class="ibtn" onclick="act.copy('http://qlikeapi-plugins:18673/v1')"><i class="ti ti-clipboard"></i></button>
          <div class="hint mt-1">New API 里只挂这一个渠道（渠道 #30，优先级 20），模型名照旧。</div>
          <div class="hint">切换规则：<b>429 / 402 / 5xx / 连不上</b> → 换下一家；<b>400 参数错</b> → 直接返回不切换；<b>超时</b>默认不切换（图片可能已生成，避免重复扣费）。</div>
        </div>
      </div></div>`;
  },

  pvRoutesToggle() { state.pvRoutes = !state.pvRoutes; act.renderRouteSummary(); },

  // 插件口径说明：谁家的协议就用谁家的名字 / 文档，避免把「形似协议」混为一谈
  protoInfoHtml(id) {
    const c = (state.plugins || []).find(x => x.id === (id || $('#fProto')?.value));
    if (!c) return '<span class="hint">选一个插件看它的协议口径</span>';
    const ops = (c.operations || []).map(o => `<span class="chip mono">${esc(o.operation)}: ${esc(o.mode)}</span>`).join(' ');
    return `<div class="d-flex align-items-center" style="gap:6px;flex-wrap:wrap">
        <b>${esc(c.label)}</b> <span class="chip mono">${esc(c.id)}</span>${c.vendor ? `<span class="pill">${esc(c.vendor)}</span>` : ''}
        ${c.docs ? `<a class="btn btn-sm btn-outline-secondary" href="${esc(c.docs)}" target="_blank" rel="noopener"><i class="ti ti-external-link"></i> 官方文档</a>` : ''}
        <span class="hint">${ops}</span></div>
      <div class="hint mt-1">参考图：${refChip(c)} <span class="hint">${esc(c.ref_input_note || '')}</span></div>
      <div class="hint mt-1">${esc(c.hint || '')}</div>
      ${c.note ? `<div class="hint">⚠ ${esc(c.note)}</div>` : ''}`;
  },

  protoInfo() {
    const el = $('#fProtoInfo');
    if (el) el.innerHTML = act.protoInfoHtml();
    const c = (state.plugins || []).find(x => x.id === $('#fProto')?.value);
    const b = $('#fBase');
    if (c && b && !b.value && c.default_base_url) b.value = c.default_base_url;
  },

  async providerForm(key) {
    const p = key ? state.providers.find(x => x.key === key) : null;
    if (!state.sites.length && p !== undefined) { const rs = await api('/api/sites'); if (rs && Array.isArray(rs.data)) state.sites = rs.data; }
    const siteOpts = `<option value="0">不关联（不做余额熔断）</option>` +
      state.sites.map(x => `<option value="${x.id}" ${p && p.site_id === x.id ? 'selected' : ''}>${esc(x.name)}（${esc(x.last_unit || 'USD')} ${x.last_balance == null ? '—' : Number(x.last_balance).toFixed(2)}）</option>`).join('');
    const opts = state.plugins.map(c => `<option value="${esc(c.id)}" ${p && p.protocol === c.id ? 'selected' : ''}>${esc(c.label)}（${esc(c.id)}）</option>`).join('');
    modal(p ? `编辑渠道实例 · ${p.key}` : '新建渠道实例', `
      <div class="row g-3">
        <div class="col-md-6"><label class="form-label">实例名（英文，用于 /up/&lt;实例名&gt;）</label>
          <input class="form-control" id="fKey" value="${esc(p?.key || '')}" ${p ? 'disabled' : ''} placeholder="qnaigc-sync"></div>
        <div class="col-md-6"><label class="form-label">显示名</label>
          <input class="form-control" id="fLabel" value="${esc(p?.label || '')}" placeholder="七牛 ModelInk 同步面"></div>
        <div class="col-md-6"><label class="form-label">渠道插件（协议类型）</label><select class="form-select" id="fProto" onchange="act.protoInfo()">${opts}</select></div>
        <div class="col-md-6"><label class="form-label">鉴权方式</label><select class="form-select" id="fAuth">
          ${['bearer','x-goog-api-key','fal_key'].map(a => `<option ${p?.auth_mode === a ? 'selected' : ''}>${a}</option>`).join('')}</select></div>
        <div class="col-12"><div id="fProtoInfo" class="note">${act.protoInfoHtml(p?.protocol || (state.plugins[0] || {}).id)}</div></div>
        <div class="col-12"><label class="form-label">上游 base_url</label>
          <input class="form-control" id="fBase" value="${esc(p?.base_url || '')}" placeholder="https://api.qnaigc.com"></div>
        <div class="col-12">
          <div class="d-flex align-items-center justify-content-between mb-1" style="gap:8px;flex-wrap:wrap">
            <label class="form-label mb-0">API key（多把 key 每行一个，自动轮换）</label>
            <div class="acts">
              <button class="btn btn-sm btn-outline-secondary" onclick="act.discoverGroups()"><i class="ti ti-key"></i> 探测各密钥分组</button>
            </div>
          </div>
          <textarea class="form-control" id="fKeys" placeholder="gemini::sk-xxxx&#10;gpt::sk-yyyy&#10;（没写标签的行＝通吃任何模型）"></textarea>
          <div class="hint mt-1">sub2api 系上游的 key 是<b>绑分组</b>的（gemini 与 gpt 常常不同组），写法 <code>分组标签::密钥</code>，
            路由会按模型自动挑对应分组的 key（同一渠道内多组并存，不用拆渠道）。没写标签的行＝通吃。
            ${p ? '留空则不改动现有 key；当前：' + (p.keys||[]).map(k => (k.label ? k.label + '::' : '') + k.masked).join(' / ') : ''}</div>
          <div id="grpOut" class="mt-2"></div></div>
        <div class="col-12">
          <label class="form-label">模型限制<span class="hint"> 可选；留空＝这个渠道的所有模型都放行</span></label>
          <div class="mtabs">
            <button type="button" class="mtab on" data-tab="white" onclick="act.mapTab('white')"><i class="ti ti-circle-check"></i> 模型白名单</button>
            <button type="button" class="mtab" data-tab="map" onclick="act.mapTab('map')"><i class="ti ti-arrows-exchange"></i> 模型映射</button>
          </div>
          <div id="mapWhite">
            <div id="mapPick"></div>
            <div class="mtools">
              <button class="btn btn-sm btn-outline-success" onclick="act.mapSyncUpstream(this)"><i class="ti ti-cloud-download"></i> 同步上游支持的模型</button>
              <button class="btn btn-sm btn-outline-danger" onclick="act.mapClear()"><i class="ti ti-eraser"></i> 清除所有模型</button>
            </div>
            <label class="form-label">自定义模型名称</label>
            <div class="row" style="gap:8px;margin:0">
              <input class="form-control" id="mapCustom" style="flex:1 1 auto" placeholder="输入自定义模型名称（回车即可填入）"
                     onkeydown="if(event.key===&#39;Enter&#39;){event.preventDefault();act.mapAddCustom();}">
              <button class="btn btn-primary" style="flex:0 0 auto" onclick="act.mapAddCustom()">填入</button>
            </div>
            <div class="mcount" id="mapCount"></div>
          </div>
          <div id="mapMap" hidden>
            <div class="mnote"><i class="ti ti-info-circle" style="margin-top:1px"></i>
              <span>将请求模型映射到实际模型，左边是请求的模型，右边是发送到 API 的实际模型。<br>
              左边支持通配符（<code>gemini-3*</code>，<code>*</code> 只能有一个且在末尾）；右边不能含通配符。</span></div>
            <div id="mapRows"></div>
            <button type="button" class="madd" onclick="act.mapAddRow()"><i class="ti ti-plus"></i> 添加映射</button>
          </div>
          <div id="upModels" class="mt-2"></div>
          <details class="mt-2"><summary class="hint" style="cursor:pointer">高级：直接编辑 JSON（与上面的可视化编辑等价）</summary>
            <textarea class="form-control mt-2" id="fModels" rows="6"></textarea>
            <div class="acts mt-2">
              <button class="btn btn-sm btn-outline-secondary" onclick="act.tidyModels()"><i class="ti ti-arrows-sort"></i> 整理去重</button>
              <button class="btn btn-sm btn-outline-secondary" onclick="act.mapResetFromJson()"><i class="ti ti-refresh"></i> 用 JSON 重置上面的编辑</button>
            </div>
          </details>
        </div>
        <div class="col-md-8"><label class="form-label">渠道微调 options（JSON，可选）</label>
          <textarea class="form-control" id="fOptions">${esc(JSON.stringify(p?.options || {}, null, 2))}</textarea>
          <div class="hint mt-1">drop_fields（支持点号路径，如 <code>generationConfig.thinkingConfig</code>）/ force_fields / generations_path / edits_path / image_size_override / drop_quality / gemini_size_policy（class|floor|nearest|ceil）/ size_mode（snap|passthrough）/ retry_on_4xx（true=上游 4xx 也换下一个渠道，用于「同一请求别家能成」的口径差异）/ key_groups（模型→分组规则，如 {"gemini-*": "gemini"}，优先级高于自动探测结果）</div></div>
        <div class="col-md-4">
          <label class="form-label">优先级<span class="hint"> 数字大者优先</span></label><input class="form-control mb-3" id="fPrio" type="number" value="${p?.priority ?? 0}">
          <label class="form-label">权重<span class="hint"> 同优先级内按权重分流</span></label><input class="form-control mb-3" id="fWeight" type="number" min="1" value="${p?.weight ?? 1}">
          <label class="form-label">并发上限<span class="hint"> 该渠道同时最多跑几个请求，0=不限</span></label><input class="form-control mb-3" id="fConc" type="number" min="0" value="${(p?.options || {}).max_concurrency || 0}">
          <label class="form-label">同档重试<span class="hint"> 失败先在本优先级重试几次再降档，0=直接降档</span></label><input class="form-control mb-3" id="fRetry" type="number" min="0" max="2" value="${(p?.options || {}).retry || 0}">
          <label class="form-label">参考图形态<span class="hint"> 默认=按插件声明的渠道口径；上游口径变了可以在这里强制</span></label>
          <select class="form-select mb-3" id="fRefPref">
            ${[['', '按插件默认（推荐）'], ['url', '强制转公网直链（走图床）'], ['inline', '强制内联 base64（不上传）']]
              .map(([v, t]) => `<option value="${v}" ${(((p?.options || {}).ref_prefer) || '') === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <label class="form-label">尺寸处理<span class="hint"> 客户端传的尺寸怎么发给上游</span></label><select class="form-select mb-3" id="fSizeMode">
            ${[['snap','按官方约束吸附（默认）'],['passthrough','原样透传（一个像素都不改）']].map(([v, t]) =>
              `<option value="${v}" ${(((p?.options || {}).size_mode) || 'snap') === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <label class="form-label">Gemini 档位策略<span class="hint"> Gemini 只能给「档位+比例」</span></label><select class="form-select mb-3" id="fGeminiPolicy">
            ${[['class','按档位分类（默认）'],['floor','向下取档（最省）'],['nearest','取最接近档'],['ceil','向上取档（不降级）']].map(([v, t]) =>
              `<option value="${v}" ${(((p?.options || {}).gemini_size_policy) || 'class') === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <label class="form-label">余额熔断站点<span class="hint"> 余额过低自动停用</span></label><select class="form-select mb-3" id="fSite">${siteOpts}</select>
          <label class="form-label">启用</label><select class="form-select" id="fEnabled">
            <option value="1" ${!p || p.enabled ? 'selected' : ''}>启用</option>
            <option value="0" ${p && !p.enabled ? 'selected' : ''}>停用</option></select>
        </div>
      </div>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
       <button class="btn btn-primary" onclick="act.providerSave('${esc(key || '')}')">保存</button>`);
    act.mapInit(p);
  },

  /* ==================== 模型限制（白名单 / 映射，逻辑与 UI 参照 sub2api） ====================

     sub2api 的存储是一个对象 {请求模型: 实际模型}，界面上分成两段：
       · from === to  → 属于「模型白名单」（精确放行这些模型）
       · from !== to  → 属于「模型映射」（把请求模型改写成实际发送的模型）
     我们的 model_map 结构完全一致，所以直接沿用同一套拆分/合并规则：
       拆分 splitModelMappingObject / 合并 buildModelMappingObject('combined', ...)
     额外保留 sub2api 的通配符能力：左边支持 `gemini-3*`（* 只能一个且在末尾），右边不能带 *。 */

  mapInit(p, fromJson) {
    const items = (p && p.models) || [];
    if (fromJson) {
      // 从 JSON 高级编辑区反向读回
      let mm = {};
      try { mm = JSON.parse($('#fModels').value || '{}'); } catch { return toast('JSON 不合法，没法重置', true); }
      const allowed = [], maps = [];
      Object.entries(mm).forEach(([k, v]) => {
        if (typeof v !== 'string' || !k.trim() || !v.trim()) return;
        (k.trim() === v.trim()) ? allowed.push(k.trim()) : maps.push({from: k.trim(), to: v.trim()});
      });
      state.map = {allowed, maps, plugin: state.map ? state.map.plugin : null, extra: state.map ? state.map.extra : [], picker: null};
    } else {
      state.map = {
        allowed: items.filter(m => !m.aliased && !m.wildcard).map(m => m.id),
        maps: items.filter(m => m.aliased || m.wildcard).map(m => ({from: m.id, to: m.upstream || m.id})),
        plugin: state.plugins.find(x => x.id === ((p && p.protocol) || '')) || null,
        extra: [],
        picker: null,
      };
    }
    act.mapTab('white');
    act.mapRender();
  },

  mapCandidates() {
    const s = state.map || {allowed: [], extra: []};
    const out = [], seen = new Set();
    const push = (v, hint) => {
      const k = String(v || '').trim();
      if (!k || seen.has(k.toLowerCase())) return;
      seen.add(k.toLowerCase());
      out.push({value: k, label: k, hint: hint || ''});
    };
    // 候选来源只有两个：上游同步过的（已同步）+ 当前已选 —— 不再混入插件自带的预置模型
    (s.extra || []).forEach(m => push(m, '已同步'));
    (s.allowed || []).forEach(m => push(m, ''));
    return out;
  },

  mapRender() {
    const s = state.map;
    if (!s || !$('#mapPick')) return;
    // 白名单多选下拉（复用组件库的 UI.picker）
    if (s.picker) { try { s.picker.close(); } catch (e) {} s.picker = null; }
    document.querySelectorAll('body > .pk-pop').forEach(e => e.remove());
    $('#mapPick').innerHTML = '';
    s.picker = UI.picker('#mapPick', {
      items: act.mapCandidates(), selected: s.allowed, maxChips: 24,
      placeholder: '点这里选择这个渠道支持的模型（留空＝支持所有模型）', searchPlaceholder: '搜索模型…',
      onChange: (v) => { state.map.allowed = v; act.mapSync(); },
    });
    // 映射行
    $('#mapRows').innerHTML = (s.maps || []).map((m, i) => `
      <div class="mrow ${UI.validWildcard(m.from) ? '' : 'bad'}">
        <input class="form-control form-control-sm" value="${esc(m.from)}" placeholder="请求模型"
               oninput="act.mapSet(${i},'from',this.value)">
        <i class="ti ti-arrow-right"></i>
        <input class="form-control form-control-sm" value="${esc(m.to)}" placeholder="实际模型"
               oninput="act.mapSet(${i},'to',this.value)">
        <button class="ibtn danger" title="删除" onclick="act.mapDelRow(${i})"><i class="ti ti-trash"></i></button>
      </div>`).join('') || '<span class="hint">还没有映射：点上面的「同步上游支持的模型」自动生成，或点下面的「添加映射」手填。</span>';
    act.mapSync();
  },

  mapSet(i, side, v) {
    if (!state.map || !state.map.maps[i]) return;
    state.map.maps[i][side] = v;
    // 左侧通配符格式不对时立刻把这一行标红（不整块重渲染，避免输入框失焦）
    if (side === 'from') {
      const row = document.querySelectorAll('#mapRows .mrow')[i];
      if (row) row.classList.toggle('bad', !UI.validWildcard(v));
    }
    act.mapSync();
  },
  mapAddRow() { state.map.maps.push({from: '', to: ''}); act.mapRender(); },
  mapDelRow(i) { state.map.maps.splice(i, 1); act.mapRender(); },
  mapAddCustom() {
    const v = ($('#mapCustom').value || '').trim();
    if (!v) return toast('先填模型名', true);
    if (v.includes('*')) return toast('白名单里不能放通配符，想用通配符请切到「模型映射」', true);
    if (state.map.allowed.some(x => x.toLowerCase() === v.toLowerCase())) return toast('已经在白名单里了', true);
    state.map.allowed.push(v);
    state.map.extra.push(v);
    $('#mapCustom').value = '';
    act.mapRender();
    toast('已加入 ' + v);
  },
  async mapSyncUpstream(btn, all) {
    const key = ($('#fKey').value || '').trim();
    if (!key) return toast('先填实例名并保存渠道，才能同步上游模型', true);
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/providers/' + encodeURIComponent(key) + '/fetch-models'
                          + (all ? '?all=1' : ''), { method: 'POST' });
      if (!r) return;
      if (!r.ok) return toast(r.data.error || '同步失败', true);
      const list = (r.data && r.data.models) || [];
      const n = act.mapAddUpstream(list);
      act.renderUpList(r.data);
      const nd = ((r.data && r.data.dropped) || []).length;
      toast(n ? ('已从上游同步 ' + n + ' 个新图片模型（上游共 ' + list.length + ' 个' + (act.groupHint(r.data) || '')
                 + (nd ? '，另过滤掉 ' + nd + ' 个非图片' : '') + '）')
              : ('上游 ' + list.length + ' 个图片模型均已在白名单/映射里' + (nd ? '（另过滤掉 ' + nd + ' 个非图片）' : '')));
    } finally { if (btn) btn.disabled = false; }
  },
  mapAddUpstream(list) {
    const s = state.map;
    let n = 0;
    (list || []).forEach(raw => {
      const up = String(raw || '').trim();
      if (!up) return;
      const bare = up.includes('/') ? up.split('/').pop() : up;      // fal-ai/xxx → xxx
      s.extra.push(bare);
      if (s.maps.some(m => m.from === bare)) return;                  // 已经是映射的键：别再加进白名单（保存时映射会覆盖白名单）
      if (up.includes('/')) {                                        // 带前缀的上游名 → 建一条映射
        if (!s.maps.some(m => m.from === bare && m.to === up)) { s.maps.push({from: bare, to: up}); n++; }
      } else if (!s.allowed.some(x => x.toLowerCase() === bare.toLowerCase())) { s.allowed.push(bare); n++; }
    });
    act.mapRender();
    return n;
  },
  groupHint(d) {
    const g = (d && d.groups) || {};
    const ks = Object.keys(g);
    if (ks.length < 2) return '';
    return '（' + ks.map(k => esc(k) + ' <b>' + ((g[k] || []).length) + '</b> 个').join(' + ') + '）';
  },
  renderUpList(d) {
    // 同步结果不再铺一大块预览：模型已经进白名单 chips，候选下拉里也标着「已同步」，再列一遍是重复。
    // 只在真的过滤掉非图片模型时留一行提示 + 一个「显示全部」的出口。
    const host = $('#upModels');
    if (!host) return;
    const dropped = (d && d.dropped) || [];
    host.innerHTML = dropped.length
      ? `<div class="hint">已过滤 <b>${dropped.length}</b> 个非图片模型（视频/对话等）
         <button class="btn btn-sm btn-link" onclick="act.mapSyncAll()">显示全部（含非图片）</button></div>`
      : '';
  },
  mapSyncAll() { return act.mapSyncUpstream(null, true); },
  mapClear() {
    UI.confirm('清除这个渠道的模型白名单与映射？（点保存后生效）', {okText: '清除'}).then(ok => {
      if (!ok) return;
      state.map.allowed = [];
      state.map.maps = [];
      act.mapRender();
      toast('已清除，记得点保存');
    });
  },
  mapTab(which) {
    if (!state.map) state.map = {allowed: [], maps: [], extra: [], picker: null};
    state.map.tab = which;
    UI.$$('.mtab').forEach(b => b.classList.toggle('on', b.dataset.tab === which));
    const w = $('#mapWhite'), m = $('#mapMap');
    if (w) w.hidden = which !== 'white';
    if (m) m.hidden = which !== 'map';
    if (which === 'white' && state.map.picker) { try { state.map.picker.close(); } catch (e) {} }
  },
  mapResetFromJson() { act.mapInit(null, true); toast('已按 JSON 重置编辑区'); },

  /** 把可视化编辑合并回 model_map（规则与 sub2api 的 buildModelMappingObject('combined') 一致）：
      白名单项写成 from=to、跳过通配符；映射项照写，右边禁带通配符；同一键后者覆盖前者。 */
  mapSync() {
    const s = state.map || {allowed: [], maps: []};
    const out = {};
    (s.allowed || []).forEach(m => {
      const v = String(m || '').trim();
      if (v && !v.includes('*')) out[v] = v;
    });
    (s.maps || []).forEach(({from, to}) => {
      const a = String(from || '').trim(), b = String(to || '').trim();
      if (a && b && !b.includes('*')) out[a] = b;
    });
    const el = $('#fModels');
    if (el) el.value = JSON.stringify(out, null, 2);
    const c = $('#mapCount');
    if (c) {
      const bad = (s.maps || []).filter(m => m.from && !UI.validWildcard(m.from)).length;
      c.innerHTML = `已选择 <b>${(s.allowed || []).length}</b> 个模型` +
        (s.maps && s.maps.length ? `　·　<b>${s.maps.length}</b> 条映射` : '') +
        (!(s.allowed || []).length && !(s.maps || []).length ? '　<span class="hint">（留空＝支持该渠道的全部模型）</span>' : '') +
        (bad ? `　<span class="t-err">有 ${bad} 条映射的通配符格式不对（* 只能一个且在末尾）</span>` : '');
    }
  },

  /* -------------------- 密钥分组：探测每把 key 属于哪个分组（零成本 GET /v1/models） -------------------- */

  async discoverGroups() {
    const key = ($('#fKey').value || '').trim();
    if (!key) return toast('先填实例名并保存一次，再探测分组', true);
    $('#grpOut').innerHTML = '<span class="hint">正在逐把读取上游 /v1/models（只读、零成本，不出图）…</span>';
    const r = await api(`/api/providers/${encodeURIComponent(key)}/discover-groups`, {method: 'POST'});
    if (!r) return;
    const d = r.data || {};
    const gs = Object.entries(d.groups || {});
    $('#grpOut').innerHTML = `<div class="panel" style="box-shadow:none;margin:0"><div class="body tight">
        <div class="k">密钥分组（已写入 options.key_models，路由会按模型自动挑 key）</div>
        ${gs.map(([label, models]) => `<div class="kvline"><span class="chip mono">${esc(label)}</span>
            ${models.map(m => `<span class="chip mono">${esc(m)}</span>`).join(' ')}</div>`).join('') || '<span class="hint">没读到任何分组</span>'}
        ${Object.keys(d.errors || {}).length ? `<div class="hint t-err">失败：${esc(JSON.stringify(d.errors))}</div>` : ''}
      </div></div>`;
    toast('分组已更新，保存渠道后生效');
  },

  /* -------------------- 上游模型列表（零成本 GET /v1/models，不出图） -------------------- */

  async fetchUpModels() { return act.mapSyncUpstream(); },

  /* 整理：去空白、去重复、按名字排序（JSON 解析天然去重同名 key，这里再清一遍空值/对象写法） */
  tidyModels() {
    let map = {};
    try { map = JSON.parse($('#fModels').value || '{}'); } catch { return toast('模型映射不是合法 JSON', true); }
    const out = {};
    let dropped = 0;
    Object.keys(map).forEach((k) => {
      const kk = String(k).trim();
      const raw = map[k];
      const vv = String(raw && typeof raw === 'object' ? (raw.upstream || '') : (raw == null ? '' : raw)).trim();
      if (!kk || !vv || kk in out) { dropped++; return; }
      out[kk] = vv;
    });
    const sorted = {};
    Object.keys(out).sort().forEach(k => { sorted[k] = out[k]; });
    $('#fModels').value = JSON.stringify(sorted, null, 2);
    toast(dropped ? `已整理：去掉 ${dropped} 条空值/重复项` : '已整理并排序');
  },

  async providerSave(existing) {
    const key = ($('#fKey').value || existing || '').trim();
    if (!key) return toast('实例名必填', true);
    act.mapSync();                                   // 保存前把可视化编辑同步回 JSON
    let model_map, options;
    try { model_map = JSON.parse($('#fModels').value || '{}'); } catch { return toast('模型映射不是合法 JSON', true); }
    const badWild = Object.keys(model_map).filter(k => !UI.validWildcard(k));
    if (badWild.length) return toast(`通配符格式不对（* 只能有一个且在末尾）：${badWild[0]}`, true);
    const badTo = Object.entries(model_map).find(([, v]) => String(v).includes('*'));
    if (badTo) return toast(`上游真实名不能含通配符：${badTo[0]} → ${badTo[1]}`, true);
    try { options = JSON.parse($('#fOptions').value || '{}'); } catch { return toast('options 不是合法 JSON', true); }
    const conc = parseInt($('#fConc')?.value || '0', 10) || 0;      // 阶段 1：并发闸门
    const rt = Math.min(2, parseInt($('#fRetry')?.value || '0', 10) || 0);  // 阶段 1：同档重试
    if (conc > 0) options.max_concurrency = conc; else delete options.max_concurrency;
    if (rt > 0) options.retry = rt; else delete options.retry;
    const gp = $('#fGeminiPolicy') ? $('#fGeminiPolicy').value : 'class';   // Gemini 档位策略
    if (gp && gp !== 'class') options.gemini_size_policy = gp; else delete options.gemini_size_policy;
    const sm = $('#fSizeMode') ? $('#fSizeMode').value : 'snap';            // 尺寸处理方式
    if (sm === 'passthrough') options.size_mode = sm; else delete options.size_mode;
    const rp = $('#fRefPref') ? $('#fRefPref').value : '';                  // 参考图形态（应急阀门）
    if (rp) options.ref_prefer = rp; else delete options.ref_prefer;
    const body = {key, label: $('#fLabel').value.trim() || key, protocol: $('#fProto').value,
      base_url: $('#fBase').value.trim(), auth_mode: $('#fAuth').value, model_map, options,
      priority: parseInt($('#fPrio').value || '0', 10), weight: Math.max(1, parseInt($('#fWeight').value || '1', 10)),
      site_id: parseInt($('#fSite').value || '0', 10), enabled: $('#fEnabled').value === '1'};
    const keys = $('#fKeys').value.trim();
    if (keys) body.api_key = keys;
    const r = await api('/api/providers', {method:'POST', body});
    if (!r) return;
    if (r.ok) {
      const s = (r.data && r.data.site) || {};
      closeModal();
      if (s.created) toast(`已保存；已同步站点余额条目「${s.name}」（${s.type}）——令牌 / id 到「站点余额」页手填`);
      else if (s.site_id) toast('已保存；已关联站点余额条目');
      else if (s.error) toast(`已保存；站点联动未完成：${s.error}`, true);
      else toast('已保存');
      act.loadProviders();
      state.sites = [];
      if (typeof act.loadSites === 'function') act.loadSites();
    } else toast(r.data.error || '保存失败', true);
  },

  async providerDelete(key) {
    if (!(await UI.confirm(`删除渠道实例 ${key}？`, {okText: '删除'}))) return;
    await api('/api/providers/' + encodeURIComponent(key), {method:'DELETE'});
    toast('已删除'); act.loadProviders();
  },

  /* -------------------- 零成本探活（逐模型进度，像 New API 那样） -------------------- */
  providerTest(key) {
    const p = state.providers.find(x => x.key === key);
    if (!p) return;
    const jobs = (p.models || []).map(m => ({key: p.key, label: p.label, model: m.id, upstream: m.upstream || m.id}));
    if (!jobs.length) return toast('这个渠道还没配模型，先编辑渠道加模型', true);
    act.probeRun(`渠道探活 · ${p.label}`, jobs);
  },

  /* 批量探活：勾选的渠道（不选则全部启用的渠道） */
  batchTest() {
    const keys = Object.keys(state.pvSel || {}).filter(k => state.pvSel[k]);
    const src = keys.length ? state.providers.filter(p => keys.includes(p.key)) : state.providers.filter(p => p.enabled);
    const jobs = [];
    src.forEach(p => (p.models || []).forEach(m => jobs.push({key: p.key, label: p.label, model: m.id, upstream: m.upstream || m.id})));
    if (!jobs.length) return toast('没有可探活的渠道（启用渠道里没有模型）', true);
    act.probeRun(`批量探活 · ${keys.length ? keys.length + ' 个勾选渠道' : src.length + ' 个启用渠道'}`, jobs);
  },
  testAll() { state.pvSel = {}; act.batchTest(); },

  /* 探活执行器：弹窗列出「渠道 · 模型」逐条探测，实时刷新进度 */
  probeRun(title, jobs) {
    const multi = new Set(jobs.map(j => j.key)).size > 1;
    modal(title, `
      <div class="hint mb-2"><b>零成本探活</b>：不带 prompt 打上游，只验证「网络 / 鉴权 / 模型名」是否通 ——
        <b>4xx = 链路通</b>（上游只是拒绝了空请求），<b>5xx / 连不上 = 上游异常</b>，<b>超时 = 上游挂起</b>。不会真的出图、不扣费。</div>
      <div class="pbar"><div class="pbar-fill" id="ptBar" style="width:0%"></div></div>
      <div class="hint mb-2" id="ptSum">准备探测 ${jobs.length} 个模型…</div>
      <div class="plist">
        ${jobs.map((j, i) => `<div class="plrow" id="pb-${i}">
          <div class="plmain"><span class="plname mono">${multi ? esc(j.label) + ' <i class="ti ti-arrow-right"></i> ' : ''}${esc(j.model)}</span>
            <span class="plst hint">等待中</span></div>
          <div class="pldt hint">上游真名 ${esc(j.upstream)}</div>
          <div class="plmsg hint"></div></div>`).join('')}
      </div>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">关闭</button>
       <button class="btn btn-primary" onclick="act.probeRetry()"><i class="ti ti-repeat"></i> 重新探活</button>`);
    state._probeJobs = jobs;
    act.probeExec(jobs);
  },

  probeRetry() { if (state._probeJobs) act.probeExec(state._probeJobs); },

  async probeExec(jobs) {
    let ok = 0, fail = 0, done = 0;
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      const row = document.getElementById('pb-' + i);
      if (!row) return;                                  // 弹窗被关掉就停
      row.className = 'plrow running';
      row.querySelector('.plst').innerHTML = '<span class="spin"></span> 探测中';
      const r = await api(`/api/providers/${encodeURIComponent(j.key)}/test?model=${encodeURIComponent(j.model)}`, {method: 'POST'});
      const d = (r && r.data) || {};
      const passed = !!(r && r.ok && d.ok !== false);
      passed ? ok++ : fail++;
      done++;
      const el = document.getElementById('pb-' + i);
      if (!el) return;
      el.className = 'plrow ' + (passed ? 'good' : 'bad');
      el.querySelector('.plst').innerHTML = passed ? '<i class="ti ti-circle-check-filled"></i> 通过'
                                                   : '<i class="ti ti-circle-x-filled"></i> 失败';
      el.querySelector('.pldt').innerHTML = `${d.ms != null ? d.ms + ' ms' : '—'} · 上游返回 ${d.upstream_status ?? '—'}`;
      el.querySelector('.plmsg').textContent = passed ? (d.note ? '' : '') : (d.error || d.upstream_message || '未知错误').slice(0, 200);
      const bar = document.getElementById('ptBar');
      if (bar) bar.style.width = Math.round(done / jobs.length * 100) + '%';
      const sum = document.getElementById('ptSum');
      if (sum) sum.innerHTML = `已探测 <b>${done}/${jobs.length}</b> · <span class="t-ok">通过 ${ok}</span> · <span class="t-err">失败 ${fail}</span>`;
    }
    const sum = document.getElementById('ptSum');
    if (sum) sum.innerHTML = `探活完成：共 ${jobs.length} 个模型 · <span class="t-ok">通过 <b>${ok}</b></span> · <span class="t-err">失败 <b>${fail}</b></span>`
      + (fail ? '　失败的看每行下面的上游返回' : '　链路全部正常');
    act.loadProviders();
    if (state.view === 'providers') act.renderRouteSummary();
  },

  async providerPreview(key) {
    const r = await api(`/up/${encodeURIComponent(key)}/v1/images/preview`, {method:'POST',
      body: {model: '', prompt: '（示例）一只橘猫宇航员，纯色背景', size: '1536x864', quality: 'standard', response_format: 'b64_json'}});
    if (!r) return;
    modal(`转换预览 · ${key}`, `<p class="hint">下面是本服务**将要发给上游**的请求（dry-run，不会真的发出去）</p>
      <pre class="json">${esc(JSON.stringify(r.data, null, 2))}</pre>`);
  },

  /* -------------------- 模型目录 -------------------- */
  // 三张表共用同一组列宽（table-layout:fixed + colgroup）—— 否则每张表各算各的列宽，
  // 「真实单价 / 价格来源」两列会上下错位（用户反馈的正是这个）。
  // 单价来源 → [pill 样式, 中文名]（表格与「手动改价」弹窗共用）
  SRC: {upstream: ['ok', '上游实测'], platform: ['info', '平台直读'], newapi: ['info', 'New API'], manual: ['', '手工']},

  /* 单价来源文案：渠道专属价 → 来源名；只有全局价 → 「全局价」；真没价 → 「未定价」。
     起因：price_row 会回落到全局价，于是出现「显示 ¥0.0300 却标着未定价」的自相矛盾。 */
  priceSrcLabel(m) {
    if (m.source) return (act.SRC[m.source] || ['', m.source])[1];
    if (m.price == null) return '未定价';
    return m.price_scope === 'global' ? '兜底价' : '全局价';
  },

  /* 阶梯价（variants）小标签：悬停能看到每一档；没有阶梯就返回空串。
     形状与上游站点 /api/pricing 的 variants 同构：{dimensions:[...], prices:[{params,price}]} */
  tierTag(row) {
    const v = row && row.variants ? (typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants) : null;
    const list = (v && v.prices) || [];
    if (!list.length) return '';
    const dims = (v.dimensions || []);
    const cur = row.currency === 'USD' ? '$' : '¥';
    const txt = list.map(e => dims.map(d => (e.params || {})[d] ?? '').join('·') +
      ' → ' + cur + Number(e.price || 0).toFixed(4)).join('\n');
    return ` <span class="chip" style="cursor:help" title="${esc(dims.join(' × ') + '\n' + txt)}">阶梯 ${list.length} 档</span>`;
  },

  DIRCOLS: {widths: ['19%', '24%', '11%', '28%', '9%', '9%'],
            hcls: ['', '', 'num-col', 'src-col', 'ctr', 'ctr'],
            ccls: ['', '', 'num-col', 'src-col', 'ctr', 'ctr'], cls: 'tb-dir'},

  async loadModels() {
    const r = await api('/api/models');
    if (!r) return;
    const grp = {};
    r.data.forEach(m => { (grp[m.provider] = grp[m.provider] || {label: m.provider_label, plugin: m.plugin_label, enabled: m.enabled, items: []}).items.push(m); });
    state._modelRows = r.data;                       // 「手动改价」弹窗要按 (渠道, 模型) 回查当前价
    $('#models').innerHTML = Object.keys(grp).length ? Object.entries(grp).map(([k, v]) => `
      <div class="panel" style="box-shadow:none;margin-bottom:14px">
        <header><h3><i class="ti ti-server-2"></i>${esc(v.label)} <span class="hint mono">/up/${esc(k)} · ${esc(v.plugin)}</span></h3>
          <div class="acts">${v.enabled ? pill('ok dot', '已启用') : pill('', '已停用')}
            ${v.priority ? pill('info', '优先级 ' + v.priority) : ''}
            <button class="btn btn-sm btn-outline-secondary" onclick="act.syncProviderPrices('${esc(k)}', this)"
                    title="只从这个渠道配置的平台直读真实单价（sub2api 用量反推 / newapi 平台报价），零成本不出图">
              <i class="ti ti-cloud-download"></i> 同步价格</button></div></header>
        <div class="body tight">${table(['客户端模型名','上游真实名','真实单价','价格来源','是否映射','支持操作'],
          v.items.map(m => {
            const src = [act.SRC[m.source] ? act.SRC[m.source][0] : '', act.priceSrcLabel(m)];
            const money = `<span class="price-cell">${m.price == null ? '<span class="hint">未定价</span>'
              : `<b class="num">${m.currency === 'USD' ? '$' : '¥'}${Number(m.price).toFixed(4)}</b><span class="hint"> /张</span>`}<button
                class="btn btn-sm btn-outline-secondary" title="手动改这一格的单价（手工价不会被「同步价格」覆盖）"
                aria-label="手动改价" onclick="act.priceEdit('${esc(k)}','${esc(m.model)}')"><i class="ti ti-pencil"></i></button>${act.tierTag(m)}</span>`;
            return [`<span class="mono" title="${esc(m.model)}">${esc(m.model)}</span>`,
              `<span class="mono" title="${esc(m.upstream)}">${esc(m.upstream)}</span>`,
              money, pill(src[0], src[1]) + (m.price_note ? `<span class="src-note" title="${esc(m.price_note)}">${esc(m.price_note)}</span>` : ''),
              m.aliased ? pill('warn', '是') : pill('', '否'),
              m.operations.map(o => `<span class="chip">${o}</span>`).join(' ')]
          }), act.DIRCOLS)}</div>
      </div>`).join('')
      + `<div class="panel" style="box-shadow:none">
           <header>
             <h3><i class="ti ti-ruler-measure"></i> 尺寸换算
               <span class="hint">填模型名 + 尺寸，看本服务最终发给上游什么</span></h3>
             <div class="acts">
               <span class="pill ok">零成本</span><span class="pill">不出图</span>
               <button class="btn btn-sm btn-outline-secondary" onclick="act.syncPrices(this)"
                       title="一次同步所有站点；只想同步某一个渠道，用该渠道标题栏里的「同步价格」">
                 <i class="ti ti-cloud-download"></i> 全部渠道同步</button>
             </div>
           </header>
           <div class="body">
             <div class="grid2">
               <div>
                 <label class="form-label">模型名</label>
                 <input class="form-control form-control-sm" id="spModel" list="spModels"
                        placeholder="如 gemini-3.1-flash-image">
                 <datalist id="spModels">${[...new Set(r.data.map(m => m.model))].map(x => `<option value="${esc(x)}"></option>`).join('')}</datalist>
                 <div class="hint mt-1">直接从上面表格里的模型名挑；GPT 系走「最小改动吸附」，Gemini 系只能给「档位 + 比例」</div>
               </div>
               <div>
                 <label class="form-label">客户端请求尺寸</label>
                 <div class="acts">
                   <input class="form-control form-control-sm mono" id="spSize" value="1920x1080">
                   <button class="btn btn-sm btn-primary" onclick="act.sizePlan()"><i class="ti ti-ruler-measure"></i> 换算</button>
                 </div>
                 <div class="hint mt-1">宽x高（如 1920x1080），也认 16:9 这种比例写法</div>
               </div>
               <div>
                 <label class="form-label">Gemini 档位策略</label>
                 <select class="form-select form-select-sm" id="spPolicy">
                   <option value="class">按档位分类（默认）</option><option value="floor">向下取档（最省）</option>
                   <option value="nearest">取最接近档</option><option value="ceil">向上取档（不降级）</option></select>
                 <div class="hint mt-1">只对 Gemini 系生效，OpenAI 系不看它</div>
               </div>
               <div>
                 <label class="form-label">尺寸处理</label>
                 <select class="form-select form-select-sm" id="spMode">
                   <option value="snap">按官方约束吸附</option><option value="passthrough">原样透传（不改）</option></select>
                 <div class="hint mt-1">「原样透传」= 一个像素都不动，直接交给上游</div>
               </div>
             </div>
             <div class="mt-2"><span class="hint">OpenAI 官方常用尺寸（点一下填进去）：</span>
               ${act.OFFICIAL_SIZES.map(([sz, lb]) => `<span class="chip mono" style="cursor:pointer" onclick="act.fillSize('${sz}')" title="${lb}">${sz} <span class="hint">${lb}</span></span>`).join(' ')}</div>
             <div id="spOut" class="note mt-2"><span class="hint">还没有换算。GPT 系走「最小改动吸附」（只修不合法的那一边，绝不放大一档）；Gemini 系只能给「档位 + 宽高比」，最终像素由上游档位表决定。</span></div>
           </div>
         </div>`
      : emptyBox('还没有配置任何模型', 'ti-sitemap');
  },

  // OpenAI 官方「常用尺寸」（与 app/utils.py 的 GPT_SIZES 对齐，tests/test_static.py 会校验一致性）
  OFFICIAL_SIZES: [['1024x1024', '1K 方'], ['1536x1024', '1K 横'], ['1024x1536', '1K 竖'],
                   ['2048x2048', '2K 方'], ['2048x1152', '2K 横'], ['1152x2048', '2K 竖'],
                   ['3840x2160', '4K 横'], ['2160x3840', '4K 竖']],

  fillSize(sz) { $('#spSize').value = sz; act.sizePlan(); },

  async sizePlan() {
    const model = ($('#spModel').value || '').trim();
    const size = ($('#spSize').value || '').trim();
    const policy = $('#spPolicy').value;
    const mode = $('#spMode') ? $('#spMode').value : 'snap';
    const r = await api(`/api/size-plan?model=${encodeURIComponent(model)}&size=${encodeURIComponent(size)}&policy=${policy}&mode=${mode}`);
    if (!r) return;
    const d = r.data || {};
    if (d.error) { $('#spOut').innerHTML = `<span class="t-err">${esc(d.error)}</span>`; return; }
    // Gemini：把官方档位表整张摊开（每个档位的真实像素 + token），一眼看清 2K/4K 到底是多少像素
    const tierTable = d.tiers ? `<div class="mt-1"><span class="hint">官方档位表（${esc(d.ratio)}，image_size 只能填 512px/1K/2K/4K）：</span><br>
        ${Object.entries(d.tiers).map(([t, px]) => {
          const tk = d.tokens_all && d.tokens_all[t] ? ` · ${d.tokens_all[t]} tokens` : '';
          const cur = t === d.tier;
          return `<span class="chip mono" style="${cur ? 'border-color:var(--brand);font-weight:600' : ''}">${t} = ${px}${tk}${cur ? ' ← 本次' : ''}</span>`;
        }).join(' ')}</div>` : '';
    // GPT 自由尺寸：官方常用尺寸 + 离请求最近的那一个
    const official = d.official ? `<div class="mt-1"><span class="hint">OpenAI 官方常用尺寸：</span>
        ${d.official.map(o => `<span class="chip mono" style="cursor:pointer" onclick="act.fillSize('${o.size}')">${o.size}${o.label ? ' <span class="hint">' + o.label + '</span>' : ''}</span>`).join(' ')}</div>
      <div class="hint">离你这次请求最近的官方尺寸：<b class="mono">${esc(d.nearest_official.size)}</b> ${esc(d.nearest_official.label || '')}</div>` : '';
    $('#spOut').innerHTML = `<div class="kvline">${pill(d.changed ? 'warn' : 'ok', d.changed ? '会被换算' : '原样透传')}
        <span class="mono">${esc(d.size)}</span> <i class="ti ti-arrow-right"></i> <b class="mono">${esc(d.final)}</b>
        ${d.tier ? pill('info', `${esc(d.ratio)} · ${esc(d.tier)}${d.tokens ? ' · ' + d.tokens + ' tokens' : ''}`) : ''}
        ${d.mode === 'passthrough' ? pill('warn', '该渠道已关闭吸附') : ''}</div>
      <div class="hint mt-1">${esc(d.note || '')}</div>
      ${tierTable}
      ${official}
      ${d.rules ? `<div class="hint">GPT 自由尺寸规则：宽高均为 16 的倍数 · 长短边比 ≤ 3:1 · 任一边 ≤ 3840 · 总像素 655,360~8,294,400（出处：OpenAI《Image generation》/ Azure OpenAI《GPT image models》）；官方 4K = <b>3840x2160</b>（不是 4096x4096，边长上限就是 3840，所以方形最大 2880x2880）；> 2560x1440 属实验档。</div>` : ''}
      ${d.source ? `<div class="hint">${esc(d.source)}</div>` : ''}
      ${d.allowed ? `<div class="hint">该模型只接受：${d.allowed.map(x => `<span class="chip mono">${x}</span>`).join(' ')}</div>` : ''}`;
  },

  /* -------------------- 渠道插件 -------------------- */
  async loadPlugins() {
    const r = await api('/api/plugins');
    if (!r) return;
    const d = r.data || {}, files = d.files || [], errs = d.errors || {};
    state.pluginFiles = files;                        // 全部文件（含停用/装载失败）
    state.plugins = files.filter(f => f.loaded && f.enabled);   // 能选的插件（渠道实例弹窗用）
    const errHTML = Object.keys(errs).length
      ? `<div class="p-3">${Object.entries(errs).map(([k, v]) => pill('err', `插件 ${k} 装载失败：${v}`)).join(' ')}</div>` : '';
    const srcPill = (f) => (f.builtin ? pill('', '内置') : pill('info', '上传'));
    const stPill = (f) => (!f.enabled ? pill('warn', '停用') : (f.loaded ? pill('ok', '已装载') : pill('err', '装载失败')));
    const opsHTML = (f) => (f.operations || []).map(o => `<span class="chip">${esc(o.operation)} ${esc(o.mode)}</span>`).join(' ') || '—';
    const refHTML = (f) => {
      const faces = f.ref_input_faces || {};
      if (Object.keys(faces).length)
        return Object.entries(faces).map(([k, v]) => `<span class="chip mono">${esc(k)} ${esc(v)}</span>`).join(' ');
      return f.ref_input ? `<span class="chip mono">${esc(f.ref_input)}</span>` : '<span class="hint">—</span>';
    };
    const modelHTML = (f) => {
      const m = f.models || [];
      if (!m.length) return '<span class="hint">—</span>';
      return m.slice(0, 4).map(x => `<span class="chip mono">${esc(x)}</span>`).join(' ')
        + (m.length > 4 ? ` <span class="hint">+${m.length - 4}</span>` : '');
    };
    const actsHTML = (f) => {
      const b = [];
      if (f.editable) {
        b.push(`<button class="btn btn-sm btn-outline-secondary" onclick="act.pluginEdit('${esc(f.file)}')" title="改代码"><i class="ti ti-pencil"></i> 编辑</button>`);
        b.push(f.enabled
          ? `<button class="btn btn-sm btn-outline-secondary" onclick="act.pluginToggle('${esc(f.file)}',false)" title="停用后不再装载，可随时启用"><i class="ti ti-player-pause"></i> 停用</button>`
          : `<button class="btn btn-sm btn-outline-secondary" onclick="act.pluginToggle('${esc(f.file)}',true)"><i class="ti ti-player-play"></i> 启用</button>`);
        b.push(`<button class="btn btn-sm btn-outline-danger" onclick="act.pluginDelete('${esc(f.file)}')" title="删除插件文件"><i class="ti ti-trash"></i> 删除</button>`);
      } else {
        b.push(`<button class="btn btn-sm btn-outline-secondary" onclick="act.pluginView('${esc(f.file)}')" title="内置插件只读"><i class="ti ti-eye"></i> 查看</button>`);
      }
      return `<div class="ops-row">${b.join('')}</div>`;
    };
    $('#plugins').innerHTML = errHTML + (files.length ? table(
      ['插件', '来源', '状态', '支持操作', '参考图', '预置模型', '说明', '操作'],
      files.map(f => [
        `<span class="mono">${esc(f.id)}</span>`
          + (f.label ? `<div class="hint">${esc(f.label)}</div>` : '')
          + (f.load_error ? `<div class="hint">${esc(f.load_error)}</div>` : '')
          + (f.used_by && f.used_by.length ? `<div class="hint">实例：${esc(f.used_by.join('、'))}</div>` : ''),
        srcPill(f), stPill(f), opsHTML(f), refHTML(f), modelHTML(f),
        `<span class="hint">${esc(f.hint || '')}</span>`, actsHTML(f)]),
      { hcls: [null, null, null, null, null, null, null, 'ops-cell'],
        ccls: [null, null, null, null, null, null, null, 'ops-cell'] })
      + `<div class="p-3 hint">插件目录 <code>${esc(d.plugin_dir || '')}</code>：面板安装的插件落在这里（挂载卷，重建容器不丢）。
         新增一个渠道 = 装插件 → 去「渠道实例」新建实例选它；改完即时生效，不用重启容器。</div>`
      : emptyBox('没有插件', 'ti-puzzle'));

    const s = await api('/api/sysinfo');
    if (s) {
      const e = s.data.enc || {};
      const encBad = (e.broken ? 1 : 0) + (e.plaintext ? 1 : 0);
      const et = $('#encTag');
      if (et) {
        et.innerHTML = `<i class="ti ${encBad ? 'ti-shield-exclamation' : 'ti-shield-lock'}"></i> ${e.broken ? '密钥解不开 ' + e.broken : (e.plaintext ? '明文残留 ' + e.plaintext : '密钥已加密')}`;
        et.title = `加密来源：${e.source || '—'}｜已加密 ${e.encrypted || 0} 条｜明文 ${e.plaintext || 0}｜解不开 ${e.broken || 0}`;
      }
      // 左下角只显示数量：插件会越装越多，逐个列名字会把底栏撑爆（全名放 title，悬停可见）
      const pn = s.data.plugins || [];
      const pt = $('#pluginTag');
      if (pt) {
        pt.innerHTML = pn.length ? `<i class="ti ti-puzzle"></i> 插件 ${pn.length}` : '';
        pt.title = pn.length ? `已装载插件 ${pn.length} 个：${pn.join('、')}` : '';
      }
    }
  },

  async reloadPlugins(btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 重载中';
    const r = await api('/api/channels/reload', {method: 'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    const e = r.data.errors || {};
    toast(Object.keys(e).length ? '重载完成，但有插件报错' : `重载成功：${(r.data.loaded || []).join(', ')}`, Object.keys(e).length > 0);
    act.loadPlugins();
  },

  /* -------------------- 渠道插件：增 / 删 / 改 -------------------- */
  pluginNew() { act.openPluginEditor('', '', true); },

  async pluginEdit(file) {
    const r = await api('/api/plugins/source?file=' + encodeURIComponent(file));
    if (!r || !r.ok) { toast((r && r.data && r.data.error) || '读不到源码', true); return; }
    act.openPluginEditor(r.data.file, r.data.source, false);
  },

  async pluginView(file) {
    const r = await api('/api/plugins/source?file=' + encodeURIComponent(file));
    if (!r || !r.ok) { toast((r && r.data && r.data.error) || '读不到源码', true); return; }
    modal(`插件源码 · ${r.data.file}`,
      `<p class="hint">内置插件是只读的（随镜像走，下次构建会被覆盖）。要改就照它另写一个：文件名换成别的，<code>id</code> 也要换。</p>
       <pre class="pg-src" id="pgSrcBox">${esc(r.data.source)}</pre>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">关闭</button>
       <button class="btn btn-primary" onclick="copyText($('#pgSrcBox').textContent)"><i class="ti ti-copy"></i> 复制源码</button>`);
  },

  openPluginEditor(file, source, isNew) {
    modal(isNew ? '添加插件' : `编辑插件 · ${file}`,
      `<div class="row g-2 align-items-end">
         <div class="col-md-4">
           <label class="form-label">文件名</label>
           <input id="pgFile" class="form-control mono" value="${esc(file)}" placeholder="my_relay.py" ${isNew ? '' : 'readonly'}>
         </div>
         <div class="col-md-8"><div class="hint">文件名就是模块名：小写字母开头，只能小写字母/数字/下划线（如 <code>my_relay.py</code>）。
           中文名写在代码里的 <code>label</code>。${isNew ? '' : '文件名不可改，要改名就新建一个。'}</div></div>
       </div>
       <div class="d-flex flex-wrap gap-2 align-items-center my-3">
         <button class="btn btn-sm btn-outline-secondary" onclick="act.pluginTemplate()"><i class="ti ti-file-code"></i> 插入模板</button>
         <button class="btn btn-sm btn-outline-secondary" onclick="act.pluginValidate()"><i class="ti ti-checkup-list"></i> 校验</button>
         <span id="pgHint" class="hint"></span>
       </div>
       <div id="pgEditor" class="cm-host"></div>
       <div id="pgReport" class="pg-report"></div>
       <div class="form-check mt-3">
         <input class="form-check-input" type="checkbox" id="pgAgree">
         <label class="form-check-label" for="pgAgree">我确认：插件是可执行代码，等同于在本服务上安装程序；我只安装可信来源的插件。</label>
       </div>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
       <button class="btn btn-primary" onclick="act.pluginSave(this)"><i class="ti ti-device-floppy"></i> 校验并安装</button>`,
      () => cmOpen(source || ''));
  },

  async pluginTemplate() {
    const r = await api('/api/plugins/template');
    if (!r) return;
    if (cmValue().trim()) {
      const ok = await UI.confirm('编辑器里已经有内容，用模板覆盖掉？', {okText: '覆盖', danger: false});
      if (!ok) return;
    }
    cmSet(r.data.source);
    toast('已插入模板：把末尾 CHANNEL 那行的注释去掉，再点「校验」');
  },

  async pluginValidate() {
    const file = ($('#pgFile').value || '').trim();
    const r = await api('/api/plugins/validate', {method: 'POST', body: {file, source: cmValue()}});
    if (!r) return;
    renderPluginReport(r.data.report);
  },

  async pluginSave(btn) {
    if (!$('#pgAgree').checked) { toast('请先勾选下面那句确认（插件是可执行代码）', true); return; }
    const file = ($('#pgFile').value || '').trim(), source = cmValue();
    const old = btn.innerHTML; btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 校验并安装';
    let r = await api('/api/plugins/save', {method: 'POST', body: {file, source}});
    if (r && r.status === 400 && r.data && r.data.need_overwrite) {
      const ok = await UI.confirm(`${file} 已存在，覆盖它？`, {okText: '覆盖'});
      if (!ok) { btn.disabled = false; btn.innerHTML = old; return; }
      r = await api('/api/plugins/save', {method: 'POST', body: {file, source, overwrite: true}});
    }
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    if (r.ok) {
      toast(`已安装：${r.data.id}（已热重载，不用重启容器）`);
      closeModal(); act.loadPlugins();
    } else {
      renderPluginReport((r.data || {}).report);
      toast((r.data || {}).error || '没通过校验', true);
    }
  },

  async pluginToggle(file, enabled) {
    const r = await api('/api/plugins/toggle', {method: 'POST', body: {file, enabled}});
    if (!r) return;
    toast(r.ok ? `${file} 已${enabled ? '启用' : '停用'}` : ((r.data || {}).error || '操作失败'), !r.ok);
    act.loadPlugins();
  },

  async pluginDelete(file) {
    const ok = await UI.confirm(`删除插件 ${file}？文件会被移除，用它的渠道实例会失效。`, {okText: '删除'});
    if (!ok) return;
    const r = await api('/api/plugins?file=' + encodeURIComponent(file), {method: 'DELETE'});
    if (!r) return;
    toast(r.ok ? `已删除 ${file}` : ((r.data || {}).error || '删除失败'), !r.ok);
    act.loadPlugins();
  },

  async pluginDoc() {
    const r = await api('/api/plugins/authoring-doc');
    if (!r) return;
    modal('给 AI 的插件编写说明',
      `<p class="hint">把这份说明<b>整段</b>粘给 AI，再把中转站的接口文档附在后面，让它产出一个 <code>.py</code> 文件。
        拿到代码后贴进「添加插件」→「校验」，有报错连行号一起回给 AI 改。</p>
       <pre class="pg-doc" id="pgDocBox">${esc(r.data.doc || '')}</pre>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">关闭</button>
       <button class="btn btn-outline-secondary" onclick="act.pluginDocDownload()"><i class="ti ti-download"></i> 下载 .md</button>
       <button class="btn btn-primary" onclick="copyText($('#pgDocBox').textContent, '说明已复制，粘给 AI 即可')"><i class="ti ti-copy"></i> 复制全文</button>`);
  },

  pluginDocDownload() {
    const box = $('#pgDocBox');
    if (!box) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([box.textContent], {type: 'text/markdown'}));
    a.download = 'PLUGIN-AUTHORING.md';
    a.click();
    URL.revokeObjectURL(a.href);
    toast('已下载 PLUGIN-AUTHORING.md');
  },

  /* -------------------- 生成日志（图片 + 视频，统一时间轴） -------------------- */
  logSource(v) {
    state.logs.source = v || 'all';
    state.logs.cursor = ''; state.logs.stack = []; state.logs.next = ''; state.logs.page = 0;
    $$('[data-seg="logsrc"] button').forEach(b => b.classList.toggle('on', b.dataset.src === state.logs.source));
    act.loadLogs();
  },
  logsSize(v) {
    state.logs.size = Number(v) || 50;
    state.logs.cursor = ''; state.logs.stack = []; state.logs.next = ''; state.logs.page = 0;
    act.loadLogs();
  },
  logsNext() {
    if (!state.logs.next) return;
    state.logs.stack.push(state.logs.cursor || '');
    state.logs.cursor = state.logs.next;
    act.loadLogs();
  },
  logsPrev() {
    if (!state.logs.stack.length) return;
    state.logs.cursor = state.logs.stack.pop() || '';
    act.loadLogs();
  },
  vidStatus(s) {
    return {SUCCESS: ['ok', '成功'], FAILURE: ['err', '失败'], NOT_START: ['', '排队中'],
            SUBMITTED: ['warn', '进行中'], IN_PROGRESS: ['warn', '进行中'],
            QUEUED: ['', '排队中'], RUNNING: ['warn', '进行中']}[s] || ['', s || '—'];
  },

  /* 一行 = 图片（本机）或视频（New API）；字段名两边尽量对齐 */
  logRow(l, KIND) {
    const t = `<span class="hint">${fmtTime(l.ts)}</span>`;
    if (l.src === 'video') {
      const st = act.vidStatus(l.status);
      const bad = l.status && l.status !== 'SUCCESS';
      return [t, pill('warn', '视频'),
        `${pill(st[0], st[1])}${l.refunded ? ' ' + pill('info', '已退款') : ''}`
          + (bad && l.fail_reason ? `<div class="hint" title="${esc(l.fail_reason)}">${esc(String(l.fail_reason).slice(0, 22))}</div>` : ''),
        `${esc(l.provider || '—')}<div class="hint">${esc((l.plugin && l.plugin.name) || '')} ${esc((l.plugin && l.plugin.version) || '')}</div>`,
        `<span class="mono">${esc(l.model || '')}</span>`
          + (l.upstream_model && l.upstream_model !== l.model ? `<div class="hint">上游 ${esc(l.upstream_model)}</div>` : ''),
        `<span class="hint mono">${esc(l.request_path || '')}</span>`,
        st[0] ? pill(st[0], st[1]) : `<span class="chip">${esc(st[1])}</span>`,
        l.token ? `<span class="chip">${esc(l.token)}</span>` : '<span class="hint">内部</span>',
        fmtMs(l.ms),
        l.cost != null ? `<span class="mono">$${(+l.cost).toFixed(2)}</span>${l.refunded ? '<div class="hint">已退</div>' : ''}` : '<span class="hint">—</span>',
        `<button class="btn btn-sm btn-outline-secondary" onclick="act.logDetailVideo('${esc(l.task_id)}')">详情</button>`];
    }
    const k = KIND[l.kind] || ['', l.kind || ''];
    return [t, pill('info', '图片'), pill(k[0], k[1]), esc(l.provider),
      `<span class="mono">${esc(l.model || '')}</span>`,
      `<span class="hint mono">${esc(l.public_path || '')}</span>`,
      l.http_status < 400 ? pill('ok', 'HTTP ' + l.http_status) : pill('err', 'HTTP ' + l.http_status),
      l.token ? `<span class="chip">${esc(l.token)}</span>` : '<span class="hint">内部</span>',
      fmtMs(l.ms),
      l.cost != null ? `<span class="mono">${esc(l.cost_currency || '$')}${(+l.cost).toFixed(2)}</span>` : '<span class="hint">—</span>',
      `<button class="btn btn-sm btn-outline-secondary" onclick="act.logDetail(${String(l.id).replace(/^i/, '')})">详情</button>`];
  },

  async loadLogs() {
    const size = state.logs.size, src = state.logs.source;
    const el = (id) => (($(id) || {}).value) || '';
    const q = new URLSearchParams({source: src, limit: size, cursor: state.logs.cursor || '',
      status: el('#logStatus'), q: el('#logQ'), token: el('#logToken'), days: el('#logDays') || 30,
      kind: src === 'video' ? '' : el('#logKind'),
      provider: src === 'video' ? '' : el('#logProvider'),
      channel: src === 'image' ? '' : el('#logChannel'),
      model: el('#logModel')});
    $('#logs').innerHTML = skelTable(11, 8);
    const r = await api('/api/genlogs?' + q);
    if (!r) return;
    const res = (r.data && r.data.data) ? r.data : {data: []};   // 载荷：{data, next_cursor, counts, video}
    const rows = res.data || [];
    state.logs.next = rows.length >= size ? (res.next_cursor || '') : '';
    const KIND = {relay: ['info', '转发'], router: ['info', '路由'], client: ['warn', '本地校验'], probe: ['', '探活']};
    const head = {all: '图片 + 视频（统一时间轴）', image: '图片（本网关）', video: '视频（New API 任务型）'}[src] || '';
    let note = '';
    if (res.video && res.video.available === false) {
      note = `<div class="hint mb-2"><i class="ti ti-plug-connected-x"></i> 视频数据源未接通：${esc(res.video.note || '')}（图片日志不受影响）</div>`;
    } else if (src !== 'image') {
      note = `<div class="hint mb-2"><i class="ti ti-video"></i> 视频行只读直连 New API 库：含客户端请求快照、上游模型、计费与退款；`
        + `参考图转换明细在 <a href="javascript:void(0)" onclick="act.goMaterial()">素材日志</a>。</div>`;
    }
    if (state.mats.parent) state.mats.parent = '';   // 从日志跳素材后回到这里，清掉那次筛选
    $('#logs').innerHTML = note + (rows.length ? table(
      ['时间', '分类', '类型', '渠道 / 插件', '模型', '路径', '状态', '令牌', '耗时', '费用', '操作'],
      rows.map(l => act.logRow(l, KIND)),
      {hcls: [null, null, null, null, null, null, null, null, null, null, 'ops-cell'],
       ccls: [null, null, null, null, null, null, null, null, null, null, 'ops-cell']})
      : emptyBox('没有匹配的记录', 'ti-notebook'));
    $('#logs').innerHTML += `<div class="pager">
      <span class="hint">${esc(head)} · 本页 ${rows.length} 条（图片 <b>${res.counts ? res.counts.image : 0}</b> / 视频 <b>${res.counts ? res.counts.video : 0}</b>）</span>
      <span class="spacer"></span>
      <select class="form-select form-select-sm" style="width:96px" onchange="act.logsSize(this.value)">
        ${[20, 50, 100, 200].map(n => `<option value="${n}" ${size === n ? 'selected' : ''}>${n} 条/页</option>`).join('')}</select>
      <button class="btn btn-sm btn-outline-secondary" ${state.logs.stack.length ? '' : 'disabled'} onclick="act.logsPrev()"><i class="ti ti-chevron-left"></i> 上一页</button>
      <button class="btn btn-sm btn-outline-secondary" ${state.logs.next ? '' : 'disabled'} onclick="act.logsNext()">下一页 <i class="ti ti-chevron-right"></i></button>
    </div>`;
  },

  /* 生成日志 → 素材日志（带 parent 筛选，只看这一次生成里的转换） */
  goMaterial(parentId) {
    state.mats.parent = parentId ? String(parentId) : '';
    state.mats.page = 0;
    if ((location.hash.slice(1) || 'overview') === 'materials') act.loadMaterials();
    else location.hash = '#materials';
  },

  /* 视频生成详情：客户端请求快照 + 上游信息 + 结果 + 计费（对比图片日志 #466 的排面） */
  async logDetailVideo(taskId) {
    const r = await api('/api/genlogs/video/' + encodeURIComponent(taskId));
    if (!r) return;
    const l = (r.data && r.data.data) || {}, d = l.client_request || {}, up = l.upstream_request || {};
    const BS = String.fromCharCode(92);
    const qt = (s) => "'" + String(s == null ? '' : s).replace(/'/g, "'" + BS + BS + "'") + "'";
    const st = act.vidStatus(l.status);
    const submit = Object.assign({}, d);
    const cliCurl = ['curl ' + qt(location.origin + (l.request_path || '/v1/videos')) + ' ' + BS,
      '  --request POST ' + BS,
      '  --header ' + qt('Authorization: Bearer YOUR_QLIKE_TOKEN') + ' ' + BS,
      '  --header ' + qt('Content-Type: application/json') + ' ' + BS,
      '  --data ' + qt(JSON.stringify(submit, null, 2))].join('\n');
    const queryCurl = ['curl ' + qt(location.origin + '/v1/videos/' + l.task_id) + ' ' + BS,
      '  --header ' + qt('Authorization: Bearer YOUR_QLIKE_TOKEN')].join('\n');
    const refs = (l.reference_images || []).map(u =>
      `<a class="mono" href="${esc(u)}" target="_blank" rel="noopener">${esc(String(u).slice(0, 78))}</a>`).join('<br>')
      || '<span class="hint">（无参考图）</span>';
    const results = (l.result_urls || []).map(u =>
      `<a class="mono" href="${esc(u)}" target="_blank" rel="noopener">${esc(String(u).slice(0, 78))}</a>`).join('<br>')
      || '<span class="hint">（还没有结果 / 失败无结果）</span>';
    // ④ 上游报文：插件补写的真报文（__outbound）优先；没有就退回「回执的上游侧事实」
    const hasUp = up.payload != null;
    const upFacts = {
      上游模型: up.upstream_model || '（日志里未记）',
      上游任务号: up.upstream_task_id || '（日志里未记）',
      请求路径: up.request_path || '',
      插件: up.plugin || '',
    };
    const upCurl = hasUp ? ['curl ' + qt(up.payload_url || '（上游提交地址）') + ' ' + BS,
      '  --request ' + (up.payload_method || 'POST') + ' ' + BS,
      '  --header ' + qt('Authorization: Bearer ***') + ' ' + BS,
      '  --header ' + qt('Content-Type: application/json') + ' ' + BS,
      '  --data ' + qt(typeof up.payload === 'string' ? up.payload : JSON.stringify(up.payload, null, 2))]
      .join('\n') : '';
    const box = (id, title, txt) => `
      <div class="curl-head mb-1"><label class="form-label mb-0">${title}</label>
        <div class="acts"><button class="btn btn-sm btn-outline-secondary" onclick="act.matCopy('${id}','已复制')"><i class="ti ti-clipboard"></i> 复制</button></div></div>
      <pre class="json mb-3" id="${id}">${esc(txt)}</pre>`;
    modal('视频生成 · ' + esc(l.task_id), `
      <div class="row mb-3">
        ${pill('warn', '视频')} ${pill(st[0], st[1])}
        ${l.refunded ? pill('info', '已退款') : ''}
        ${l.provider ? pill('info', l.provider) : ''}
        <span class="chip mono">${esc(l.model || '')}</span>
        ${l.upstream_model ? `<span class="chip mono">上游 ${esc(l.upstream_model)}</span>` : ''}
        ${(l.plugin && l.plugin.name) ? `<span class="chip">${esc(l.plugin.name)} ${esc(l.plugin.version || '')}</span>` : ''}
        ${pill('', fmtMs(l.ms))}
        ${l.cost != null ? `<span class="chip mono">$${(+l.cost).toFixed(2)}/次</span>` : ''}
        ${l.token ? `<span class="chip">${esc(l.token)}</span>` : '<span class="hint">内部</span>'}
        ${l.username ? `<span class="hint">用户 ${esc(l.username)}</span>` : ''}
      </div>
      ${l.fail_reason ? `<label class="form-label">失败原因</label><pre class="json mb-3">${esc(l.fail_reason)}</pre>` : ''}
      <div class="hint mb-3"><i class="ti ti-info-circle"></i> 视频不经过本网关（客户端 → New API → 任务插件 → 上游）。
        下面是 New API 任务表里<b>插件写入的请求快照</b>（客户端请求 + 插件的上游报文）、上游侧信息与计费（面板只读直连库取数）。</div>
      ${act.rawBox('① 客户端请求（New API 入库快照）', d, JSON.stringify(d, null, 2))}
      ${box('vidCli', '② 还原成可执行 curl（提交同一个任务）', cliCurl)}
      ${box('vidQuery', '③ 查询任务状态', queryCurl)}
      <label class="form-label">参考图</label><div class="mb-3">${refs}</div>
      <label class="form-label">④ 上游请求（${hasUp ? '插件补写的真报文 · 已脱敏' : '仅插件回执的上游侧事实'}）</label>
      <div class="row mb-2">
        ${hasUp ? pill('ok', '插件补写') : pill('warn', '仅回执事实')}
        ${up.snapshot_plugin ? `<span class="chip">快照 ${esc(up.snapshot_plugin)}</span>` : ''}
        ${hasUp && up.payload_method ? `<span class="chip mono">${esc(up.payload_method)}</span>` : ''}
        ${hasUp && up.payload_url ? `<span class="chip mono">${esc(String(up.payload_url).slice(0, 64))}</span>` : ''}
        ${hasUp && up.payload_bytes ? `<span class="chip mono">${esc(String(up.payload_bytes))} 字节</span>` : ''}
      </div>
      ${up.note ? `<div class="hint mb-2"><i class="ti ti-info-circle"></i> ${esc(up.note)}</div>` : ''}
      ${up.payload_omitted ? `<div class="hint mb-2">${esc(up.payload_omitted)}</div>` : ''}
      ${up.plugin_error ? `<div class="hint mb-2">插件未能复算上游报文：${esc(up.plugin_error)}</div>` : ''}
      ${hasUp ? box('vidUp', '即将发给上游的 JSON（脱敏：base64/超长值折叠、密钥打码）', JSON.stringify(up.payload, null, 2)) : ''}
      ${upCurl ? box('vidUpCurl', '复现上游调用的 curl（*** 换成你自己的上游 Key）', upCurl) : ''}
      <label class="form-label">上游侧事实（New API 日志 · 与上面对照）</label>
      <pre class="json mb-3">${esc(JSON.stringify(upFacts, null, 2))}</pre>
      <label class="form-label">⑤ 结果直链</label><div class="mb-3">${results}</div>
      <label class="form-label">⑥ 计费（New API）</label>
      <pre class="json">${esc(JSON.stringify(l.billing || {}, null, 2))}</pre>`);
  },

  imagehostNote(raw) {
    // 参考图形态转换说明：两个方向都显示，且都写清「从什么 → 到什么」
    //   · 渠道只认 base64（如 aicost）← 客户端给的是 URL：URL → 内联 base64
    //   · 渠道只认公网 URL ← 客户端给的是 base64：内联 base64 → 图床直链
    try {
      const ns = JSON.parse(raw || '[]') || [];
      return ns.map(n => {
        const kb = Math.max(1, Math.round((n.bytes || 0) / 1024));
        if (n.mode === 'inline') return `URL → 内联 base64（约 ${kb}KB）`;
        if (n.host) return `内联 base64（约 ${kb}KB）→ 图床直链（${n.host}）`;
        if (n.fallback) return '图床中转失败，已按原样转发（上游可能拒收）';
        return '';
      }).filter(Boolean).join('；');
    } catch (e) { return ''; }
  },
  refNote(raw, reqTxt, upTxt) {
    // 参考图说明：有转换就报转换（两个方向）；没转换但请求里带着 base64 参考图，也要说清楚「直传、网关没动它」。
    // 之前只在转换过时才显示，导致 base64 直传的请求（用户日常流量）这一行整个不出现，看着像没做。
    const conv = this.imagehostNote(raw);
    if (conv) return conv;
    const m = /<参考图 base64 数据，约 (\d+)KB>/.exec(String(upTxt || '') + String(reqTxt || ''));
    return m ? `base64 直传（约 ${m[1]}KB，网关未转换）` : '';
  },
  /* 长报文块：上面给可折叠 JSON 树（看结构：哪一层有什么键），
     下面折一份原始文本（要照抄 / 要精确到标点时用）—— 两样都在，不用来回切视图。
     解析不了的话 UI.jsonTree 会自己退回 <pre>，所以这里不用判断。 */
  rawBox(title, raw, txt) {
    return `<label class="form-label">${title}</label>
      <div class="mb-3">${UI.jsonTree(raw, {open: 1})}
        <details class="jt-raw"><summary class="hint">看原始报文（可照抄）</summary>
          <pre class="json mb-0">${esc(txt)}</pre></details></div>`;
  },

  async logDetail(id) {
    const r = await api('/api/logs/' + id);
    if (!r) return;
    const l = r.data;
    const parse = (x) => { try { return JSON.parse(x); } catch { return null; } };
    // JSON 文本：multi=true 把字符串里的 \n 还原成真实换行（只看好读）；false 保持严格 JSON（可直接跑）
    const jsonTxt = (x, multi) => {
      let t;
      try { t = JSON.stringify(JSON.parse(x), null, 2); } catch { t = x || '（空）'; }
      return multi ? t.replace(/\\n/g, '\n').replace(/\\t/g, '  ') : t;
    };
    const q = (t) => "'" + String(t).replace(/'/g, "'\\''") + "'";     // shell 单引号转义
    const curlOf = (url, method, headers, body) => {
      const out = ['curl ' + q(url) + ' \\', '  --request ' + method];
      Object.keys(headers).forEach((k) => {
        out[out.length - 1] += ' \\';
        out.push('  --header ' + q(k + ': ' + headers[k]));
      });
      out[out.length - 1] += ' \\';
      out.push('  --data ' + q(body));
      return out.join('\n');
    };
    const upUrl = l.upstream_url || '（老日志没记上游地址，升级后的新请求才有）';
    const upHeaders = parse(l.upstream_headers) || {};
    const upRead = curlOf(upUrl, l.upstream_method || 'POST', upHeaders, jsonTxt(l.upstream_request, true));
    const upStrict = curlOf(upUrl, l.upstream_method || 'POST', upHeaders, jsonTxt(l.upstream_request, false));
    const path = l.public_path || '/v1/images/generations';
    const cliPath = /\/(generations|edits)$/.test(path) ? path : path + '/generations';
    const cliHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer YOUR_QLIKE_TOKEN' };
    const cliRead = curlOf(location.origin + cliPath, 'POST', cliHeaders, jsonTxt(l.request_json, true));
    const cliStrict = curlOf(location.origin + cliPath, 'POST', cliHeaders, jsonTxt(l.request_json, false));
    const seg = `<div class="seg" data-seg="curl">
        <button class="on" data-mode="readable" onclick="act.curlMode('readable')">提示词多行</button>
        <button data-mode="strict" onclick="act.curlMode('strict')">严格 JSON</button></div>`;
    const curlBox = (target, title, read, strict) => `
      <div class="curl-head mb-1">
        <label class="form-label mb-0">${title}</label>
        <div class="acts">${seg}
          <button class="btn btn-sm btn-outline-secondary" onclick="act.copyCurl('${target}')"><i class="ti ti-clipboard"></i> 复制</button></div>
      </div>
      <pre class="json mb-3" data-curl="readable" data-target="${target}">${esc(read)}</pre>
      <pre class="json mb-3" data-curl="strict" data-target="${target}" style="display:none">${esc(strict)}</pre>`;
    modal(`日志 #${id}`, `
      <div class="row mb-3">
        ${l.http_status < 400 ? pill('ok', 'HTTP ' + l.http_status) : pill('err', 'HTTP ' + l.http_status)}
        ${pill('', '上游 ' + (l.upstream_status ?? '—'))} ${pill('', fmtMs(l.ms))}
        ${pill('info', l.provider)} <span class="chip mono">${esc(l.model || '')}</span>
        ${l.attempts ? pill('warn', '尝试 ' + l.attempts + ' 次') : ''}
        ${l.key_index != null ? `<span class="chip mono">key #${l.key_index}</span>` : ''}
        <span class="chip mono">${esc(l.public_path || '')}</span>
      </div>
      ${l.error ? `<label class="form-label">错误</label><pre class="json mb-3">${esc(l.error)}</pre>` : ''}
      ${act.refNote(l.imagehost, l.request_json, l.upstream_request) ? `<div class="hint mb-3"><i class="ti ti-arrows-exchange"></i>
        ${act.imagehostNote(l.imagehost) ? '参考图转换' : '参考图'}：${act.refNote(l.imagehost, l.request_json, l.upstream_request)}</div>` : ''}
      ${act.imagehostNote(l.imagehost) ? `<div class="hint mb-3"><i class="ti ti-cloud-upload"></i>
        这次生成里的素材转换已归到素材日志：
        <a href="javascript:void(0)" onclick="closeModal();act.goMaterial(${l.id})">看转换明细 →</a></div>` : ''}
      ${curlBox('cli', '① 完整请求 · 客户端 → 本网关', cliRead, cliStrict)}
      ${curlBox('up', '② 完整请求 · 本网关 → 上游', upRead, upStrict)}
      <div class="hint mb-3">① 是客户端发来的入口形态（凭据已换成 YOUR_QLIKE_TOKEN）；② 是翻译后真正发给上游的报文
        （凭据已换成 YOUR_API_KEY，可直接复制去实测）。「提示词多行」把 JSON 字符串里的 \\n 还原成真实换行，方便读；要直接粘贴执行请切「严格 JSON」。</div>
      ${act.rawBox('① 客户端请求（原始报文）', l.request_json, jsonTxt(l.request_json, false))}
      ${act.rawBox('② 发给上游的请求（翻译后 · 原始报文）', l.upstream_request, jsonTxt(l.upstream_request, false))}
      <label class="form-label">响应片段</label>
      <div>${UI.jsonTree(l.response_snippet, {open: 1})}
        <details class="jt-raw"><summary class="hint">看原始报文（可照抄）</summary>
          <pre class="json mb-0">${esc(jsonTxt(l.response_snippet, false))}</pre></details></div>`);
  },

  /* -------------------- 素材日志（图片 / 视频 / 音频 → 公网直链） -------------------- */
  matsSize(v) { state.mats.size = Number(v) || 50; state.mats.page = 0; act.loadMaterials(); },
  matsPage(d) { state.mats.page = Math.max(0, state.mats.page + d); act.loadMaterials(); },

  matTrace(l) { try { return JSON.parse(l.imagehost || '{}') || {}; } catch (e) { return {}; } },
  matKindLabel(k) { return {image: '图片', video: '视频', audio: '音频', file: '其它'}[k] || (k || '—'); },
  matSourceLabel(s) {
    return {multipart: '文件上传', value: 'base64 / data URI', bytes: '裸字节',
            url: '链接透传', selfcheck: '面板自检', auto: '生成时自动转换'}[s] || (s || '—');
  },
  /* 来源大类：客户端主动上传 vs 生成时自动转换（用户要求两类分开） */
  matOrigin(t) {
    if (t.mode === 'convert') return ['auto', '生成时自动转换'];
    if (t.source === 'selfcheck') return ['', '面板自检'];
    return ['up', '客户端上传'];
  },
  matSource() { state.mats.page = 0; state.mats.parent = ''; act.loadMaterials(); },

  /* 客户端怎么接（页面顶部那张说明卡，只画一次） */
  matHowto() {
    const box = $('#matHowto');
    if (!box || box.dataset.done) return;
    box.dataset.done = '1';
    const url = location.origin + '/v1/files';
    box.innerHTML = `
      <p class="hint mb-2">客户端（作图 / 视频工具，如 盐值AI）在「<b>参考素材中转 → 自定义上传接口</b>」填下面这个地址，
        本地文件与 Base64 会被自动转成公网直链；也可以自己先调它拿直链，再填进视频任务的素材字段。</p>
      <div class="curl-head mb-1">
        <label class="form-label mb-0">素材上传接口（POST）</label>
        <div class="acts"><button class="btn btn-sm btn-outline-secondary" onclick="copyText('${url}','地址已复制')"><i class="ti ti-clipboard"></i> 复制地址</button></div>
      </div>
      <pre class="json mb-2">${esc(url)}</pre>
      <div class="hint mb-0">鉴权 <span class="mono">Authorization: Bearer &lt;令牌&gt;</span>（也支持 <span class="mono">?token=</span>）；
        指定落地站点加 <span class="mono">?target=sudashui|jiasu|imgbb|uguu</span>；只回纯文本直链加 <span class="mono">?format=text</span>；
        细节与限额见 <a href="/api-docs" target="_blank" rel="noopener">接口文档 §8</a>。</div>`;
  },

  async loadMaterials() {
    const size = state.mats.size, off = state.mats.page * size;
    const srcFilter = ($('#matSource') || {}).value || '';
    const q = new URLSearchParams({limit: size, offset: off,
      kinds: srcFilter === 'upload' ? 'upload' : (srcFilter === 'convert' ? 'convert' : 'upload,convert'),
      status: $('#matStatus').value, q: $('#matQ').value, days: 0,
      parent: state.mats.parent || '',
      token: ($('#matToken') || {}).value || ''});
    $('#materials').innerHTML = skelTable(10, 8);
    const r = await api('/api/logs?' + q);
    if (!r) return;
    let rows = r.data || [];
    if (!Array.isArray(rows)) rows = (rows && rows.data) || [];
    act.matHowto();
    act.matFill(rows);
    const pin = state.mats.parent
      ? `<div class="hint mb-2"><i class="ti ti-filter"></i> 只看生成日志 <b>#${esc(state.mats.parent)}</b> 那次请求的转换
          <a href="javascript:void(0)" onclick="act.goMaterial()">清除筛选</a></div>` : '';
    const wantKind = $('#matKind').value, wantHost = $('#matHost').value;
    if (wantKind) rows = rows.filter(l => (act.matTrace(l).kind_of || '') === wantKind);
    if (wantHost) rows = rows.filter(l => (act.matTrace(l).host || '') === wantHost);
    $('#materials').innerHTML = pin + (rows.length ? table(
      ['时间', '类型', '素材', '大小', '来源', '站点', '状态', '直链', '令牌', '操作'],
      rows.map(l => {
        const t = act.matTrace(l);
        const kb = t.bytes ? fmtBytes(t.bytes) : (t.passthrough ? '<span class="hint">未转存</span>' : '—');
        const link = t.url ? `<a class="mono" href="${esc(t.url)}" target="_blank" rel="noopener">${esc(String(t.url).slice(0, 46))}…</a>` : '<span class="hint">—</span>';
        return [`<span class="hint">${fmtTime(l.ts)}</span>`,
          `<span class="chip">${act.matKindLabel(t.kind_of)}</span>`,
          t.mode === 'convert'
            ? `<span class="mono">${esc(t.filename || '参考图')}</span><div class="hint">${esc(t.direction || '')}</div>`
            : `<span class="mono">${esc(t.filename || '—')}</span><div class="hint">${esc(t.mime || '')}</div>`,
          kb,
          (() => { const o = act.matOrigin(t);
            return `<span class="chip">${esc(o[1])}</span>`
              + (o[0] === 'auto' ? `<div class="hint">${esc(t.direction || '')}</div>`
                                 : `<div class="hint">${esc(act.matSourceLabel(t.source))}</div>`); })(),
          t.host === 'passthrough' ? '<span class="chip">原样透传</span>' : `<span class="chip">${esc(t.host_label || t.host || '—')}</span>`,
          l.http_status < 400 ? pill('ok', l.http_status) : pill('err', l.http_status),
          link,
          l.token ? `<span class="chip">${esc(l.token)}</span>` : '<span class="hint">内部</span>',
          `<button class="btn btn-sm btn-outline-secondary" onclick="act.matDetail(${l.id})">详情</button>`];
      }),
      {hcls: [null, null, null, null, null, null, null, null, null, 'ops-cell'],
       ccls: [null, null, null, null, null, null, null, null, null, 'ops-cell']})
      : emptyBox(state.mats.page ? '这一页没有素材记录了，试试上一页' : '还没有素材记录（客户端调 /v1/files，或生成时自动转换）', 'ti-cloud-upload'));
    $('#materials').innerHTML += `<div class="pager">
      <span class="hint">第 <b>${state.mats.page + 1}</b> 页 · 本页 ${rows.length} 条${off ? ` · 跳过前 ${off} 条` : ''}</span>
      <span class="spacer"></span>
      <select class="form-select form-select-sm" style="width:96px" onchange="act.matsSize(this.value)">
        ${[20, 50, 100, 200].map(n => `<option value="${n}" ${size === n ? 'selected' : ''}>${n} 条/页</option>`).join('')}</select>
      <button class="btn btn-sm btn-outline-secondary" ${state.mats.page ? '' : 'disabled'} onclick="act.matsPage(-1)"><i class="ti ti-chevron-left"></i> 上一页</button>
      <button class="btn btn-sm btn-outline-secondary" ${rows.length < size ? 'disabled' : ''} onclick="act.matsPage(1)">下一页 <i class="ti ti-chevron-right"></i></button>
    </div>`;
  },

  /* 用本页数据把「站点 / 令牌」下拉补全（保持用户已选项） */
  matFill(rows) {
    const hosts = {}, toks = {};
    rows.forEach(l => { const t = act.matTrace(l); if (t.host) hosts[t.host] = t.host_label || t.host; if (l.token) toks[l.token] = 1; });
    const sel = $('#matHost');
    if (sel) {
      const cur = sel.value;
      const opts = Object.keys(hosts).map(k => `<option value="${esc(k)}">${esc(hosts[k])}</option>`).join('');
      sel.innerHTML = '<option value="">全部站点</option>' + opts;
      if (hosts[cur]) sel.value = cur;
    }
    const tsel = $('#matToken');
    if (tsel && !tsel.dataset.filled) {
      api('/api/tokens').then(r => {
        if (!r || !r.data) return;
        tsel.dataset.filled = '1';
        const cur = tsel.value;
        tsel.innerHTML = '<option value="">全部令牌</option><option value="0">内部（无令牌）</option>'
          + ((r.data.items || r.data) || []).map(t => `<option value="${t.id}">${esc(t.name || ('令牌#' + t.id))}</option>`).join('');
        tsel.value = cur;
      });
    }
  },

  /* 生成时自动转换的明细（图片生成的参考图 base64 ↔ 直链） */
  matDetailConvert(l, t) {
    const items = t.items || [];
    const rows = items.map((n, i) => {
      if (n.mode === 'inline') {
        return [`<span class="hint">${i + 1}</span>`, pill('info', 'URL → 内联 base64'),
          `<span class="mono">${esc(String(n.from || '').slice(0, 64))}</span>`,
          n.bytes ? fmtBytes(n.bytes) : '—', '<span class="hint">—</span>'];
      }
      if (n.host) {
        return [`<span class="hint">${i + 1}</span>`, pill('ok', 'base64 → 公网直链'),
          `<span class="chip">${esc(n.host)}</span>`, n.bytes ? fmtBytes(n.bytes) : '—',
          n.url ? `<a class="mono" href="${esc(n.url)}" target="_blank" rel="noopener">${esc(String(n.url).slice(0, 64))}</a>` : '—'];
      }
      return [`<span class="hint">${i + 1}</span>`, pill('err', '转换失败 / 已按原样转发'),
        `<span class="hint">${esc((n.warnings || []).join('；'))}</span>`, '—', '—'];
    });
    modal('素材转换 · 生成时自动 · #' + l.id, `
      <div class="row mb-3">
        ${l.http_status < 400 ? pill('ok', 'HTTP ' + l.http_status) : pill('err', 'HTTP ' + l.http_status)}
        <span class="chip">生成时自动转换</span>
        <span class="chip mono">${esc(t.direction || '')}</span>
        ${t.count ? `<span class="chip">${t.count} 张</span>` : ''}
        ${t.bytes ? `<span class="chip mono">${fmtBytes(t.bytes)}</span>` : ''}
        ${l.provider ? pill('info', l.provider) : ''}
        ${l.model ? `<span class="chip mono">${esc(l.model)}</span>` : ''}
      </div>
      <div class="hint mb-3"><i class="ti ti-arrows-exchange"></i> 这是<b>图片生成时</b>网关自动做的参考图形态转换
        （客户端给 base64、渠道只认 URL → 转公网直链；渠道只认 base64 → 下载内联）。生成日志里只留一个入口，明细在这里。
        ${t.parent_log_id ? `<a href="javascript:void(0)" onclick="closeModal();act.logDetail(${t.parent_log_id})">回到生成日志 #${t.parent_log_id} →</a>` : ''}</div>
      ${rows.length ? table(['#', '方向', '来源 / 站点', '大小', '结果直链'], rows,
        {hcls: [null, null, null, null, null], ccls: [null, null, null, null, null]})
        : '<div class="hint">（无明细）</div>'}
      <label class="form-label mt-3">原始明细（JSON）</label>
      <pre class="json">${esc(JSON.stringify(t, null, 2))}</pre>`);
  },

  matCopy(id, msg) {
    const el = document.getElementById(id);
    if (el) copyText(el.textContent, msg || '已复制');
  },

  /* 素材转换详情：完整还原「客户端 → 网关 → 站点」的转换过程 */
  async matDetail(id) {
    const r = await api('/api/logs/' + id);
    if (!r) return;
    const l = r.data, t = act.matTrace(l);
    if (t.mode === 'convert') return act.matDetailConvert(l, t);
    const BS = String.fromCharCode(92);
    const parse = (x) => { try { return JSON.parse(x); } catch (e) { return null; } };
    const jsonTxt = (x) => { try { return JSON.stringify(JSON.parse(x), null, 2); } catch (e) { return x || '（空）'; } };
    const qt = (s) => "'" + String(s == null ? '' : s).replace(/'/g, "'" + BS + BS + "'") + "'";
    const mime = t.mime || 'application/octet-stream';
    const fname = t.filename || '素材';
    const qs = (t.target && t.target !== 'auto') ? '?target=' + encodeURIComponent(t.target) : '';
    const endpoint = location.origin + '/v1/files' + qs;
    const req = parse(l.request_json) || {};
    // ① 客户端 → 网关：文件上传写法（最常用）
    const cliForm = ['curl ' + qt(endpoint) + ' ' + BS, '  --request POST ' + BS,
      '  --header ' + qt('Authorization: Bearer YOUR_QLIKE_TOKEN') + ' ' + BS,
      '  --form ' + qt('file=@' + fname + ';type=' + mime)].join('\n');
    // ①' 客户端 → 网关：base64 写法（Base64 内容已省略）
    const cliJson = ['curl ' + qt(endpoint) + ' ' + BS, '  --request POST ' + BS,
      '  --header ' + qt('Authorization: Bearer YOUR_QLIKE_TOKEN') + ' ' + BS,
      '  --header ' + qt('Content-Type: application/json') + ' ' + BS,
      '  --data ' + qt(JSON.stringify({data_url: 'data:' + mime + ';base64,<素材 base64 内容已省略>'}))].join('\n');
    // ③ 网关 → 站点（按真实出站请求还原；凭据一律换成占位符）
    const up = parse(l.upstream_request) || {};
    const upHeaders = parse(l.upstream_headers) || up.headers || {};
    let upCurl = '';
    if (l.upstream_url) {
      const out = ['curl ' + qt(l.upstream_url) + ' ' + BS, '  --request ' + (l.upstream_method || 'POST')];
      Object.keys(upHeaders).forEach(k => { out[out.length - 1] += ' ' + BS; out.push('  --header ' + qt(k + ': ' + upHeaders[k])); });
      ((up.multipart) || []).forEach(m => { out[out.length - 1] += ' ' + BS;
        out.push('  --form ' + qt(m.field + '=@' + (m.filename || '素材') + (m.content_type ? ';type=' + m.content_type : ''))); });
      Object.keys(up.data || {}).forEach(k => { out[out.length - 1] += ' ' + BS; out.push('  --form ' + qt(k + '=' + up.data[k])); });
      upCurl = out.join('\n');
    }
    const attempts = t.attempts || [];
    const attemptTable = attempts.length ? table(
      ['顺序', '站点', '结果', '耗时', '直链 / 失败原因'],
      attempts.map((a, i) => [`<span class="hint">${i + 1}</span>`,
        `<b>${esc(a.label || a.host)}</b>` + (a.limit_mb ? `<div class="hint">上限 ${a.limit_mb}MB</div>` : ''),
        a.ok ? pill('ok', '成功') : pill('err', a.error && /上限/.test(a.error) ? '跳过' : '失败'),
        a.ms != null ? fmtMs(a.ms) : '—',
        a.ok ? `<a class="mono" href="${esc(a.url || '')}" target="_blank" rel="noopener">${esc(String(a.url || '').slice(0, 80))}</a>`
             : `<span class="hint">${esc(a.error || '')}</span>`])) : '<div class="hint">（直接透传，未经过任何站点）</div>';
    const box = (id, title, txt) => `
      <div class="curl-head mb-1"><label class="form-label mb-0">${title}</label>
        <div class="acts"><button class="btn btn-sm btn-outline-secondary" onclick="act.matCopy('${id}','已复制')"><i class="ti ti-clipboard"></i> 复制</button></div></div>
      <pre class="json mb-3" id="${id}">${esc(txt)}</pre>`;
    modal(`素材转换 #${id}`, `
      <div class="row mb-3">
        ${l.http_status < 400 ? pill('ok', 'HTTP ' + l.http_status) : pill('err', 'HTTP ' + l.http_status)}
        <span class="chip">${act.matKindLabel(t.kind_of)}</span>
        ${t.bytes ? `<span class="chip mono">${fmtBytes(t.bytes)}</span>` : ''}
        ${t.host ? `<span class="chip">${esc(t.host_label || t.host)}</span>` : ''}
        <span class="chip">${act.matSourceLabel(t.source)}</span>
        ${t.target && t.target !== 'auto' ? `<span class="chip">指定 ${esc(t.target)}</span>` : ''}
        ${l.token ? `<span class="chip">${esc(l.token)}</span>` : '<span class="hint">内部调用</span>'}
        ${pill('', fmtMs(l.ms))}
      </div>
      ${l.error ? `<label class="form-label">错误</label><pre class="json mb-3">${esc(l.error)}</pre>` : ''}
      <div class="hint mb-3"><i class="ti ti-arrows-exchange"></i> 素材：<span class="mono">${esc(fname)}</span>
        （${esc(mime)}${t.bytes ? ' · ' + fmtBytes(t.bytes) : ''}）→
        ${t.url ? `<a class="mono" href="${esc(t.url)}" target="_blank" rel="noopener">${esc(String(t.url).slice(0, 70))}</a>` : '未产出直链'}
        ${t.expires ? ` <span class="chip">有效期 ${esc(t.expires)}</span>` : ''}</div>
      <label class="form-label">① 客户端 → 网关（文件上传，可直接复制执行）</label>
      <pre class="json mb-3" id="matCliForm">${esc(cliForm)}</pre>
      <label class="form-label">② 客户端 → 网关（Base64 写法 · 内容已省略）</label>
      <pre class="json mb-3" id="matCliJson">${esc(cliJson)}</pre>
      <div class="curl-head mb-1"><label class="form-label mb-0">③ 网关 → 站点（真实出站请求 · 凭据已掩码）</label>
        <div class="acts">${upCurl ? `<button class="btn btn-sm btn-outline-secondary" onclick="act.matCopy('matUpCurl','已复制')"><i class="ti ti-clipboard"></i> 复制</button>` : ''}</div></div>
      <pre class="json mb-3" id="matUpCurl">${esc(upCurl || '（本次没有出站请求：素材已是公网直链，原样透传）')}</pre>
      <label class="form-label">转换链路（${attempts.length} 个候选，按顺序尝试，第一个成功即用）</label>
      ${attemptTable}
      <label class="form-label mt-3">原始报文 · 客户端请求</label>
      <pre class="json mb-3">${esc(jsonTxt(l.request_json))}</pre>
      <label class="form-label">原始报文 · 出站请求</label>
      <pre class="json mb-3">${esc(jsonTxt(l.upstream_request))}</pre>
      <label class="form-label">响应片段（结果直链）</label>
      <pre class="json">${esc(jsonTxt(l.response_snippet) || '（空）')}</pre>`);
  },

  /* -------------------- 设置 · 素材中转 -------------------- */
  matTable(d) {
    const cfg = (d || {}).cfg || {}, chain = (cfg.chain || []).slice();
    const ids = (d.hosts || []).map(h => h.id);
    const order = chain.concat(ids.filter(id => !chain.includes(id)));
    const byId = {}; (d.hosts || []).forEach(h => byId[h.id] = h);
    return `<div class="table-wrap mt-2"><table class="tb ih-tb">
      <thead><tr><th>启用</th><th>站点</th><th>接受类型</th><th>上限</th><th>有效期</th><th>上传地址</th><th class="ih-act">操作</th></tr></thead>
      <tbody>${order.map(id => {
        const h = byId[id] || {id: id, label: id, ttl: '', note: '', endpoint: ''};
        const on = chain.includes(id);
        const kinds = (h.kinds || ['image']).map(k => act.matKindLabel(k)).join(' / ');
        const lim = h.limit_mb_by_kind && Object.keys(h.limit_mb_by_kind).length
          ? Object.keys(h.limit_mb_by_kind).map(k => `${act.matKindLabel(k)} ${h.limit_mb_by_kind[k]}MB`).join('、')
          : (h.limit_mb ? h.limit_mb + 'MB' : '—');
        const noKey = h.needs_key && !h.key_set;
        return `<tr>
          <td><div class="form-check form-switch ih-sw">
            <input class="form-check-input" type="checkbox" role="switch" data-mh="${esc(id)}"
                   title="${on ? '点击停用' : '点击启用'} ${esc(h.label)}"
                   aria-label="${on ? '停用' : '启用'} ${esc(h.label)}" ${on ? 'checked' : ''}
                   onchange="act.matToggle('${esc(id)}', this.checked)"></div></td>
          <td><b>${esc(h.label)}</b> ${on ? pill('ok dot', '已启用') : '<span class="chip">已停用</span>'}
            ${noKey ? ' <span class="chip warn">未配 Key → 自动跳过</span>' : ''}${h.station ? ' <span class="chip">上游自托管</span>' : ''}
            ${h.custom ? `<span class="chip" title="已自定义：${esc((h.custom_fields || []).join('、'))}">已自定义</span>` : ''}
            <span class="ih-note">${esc(h.note)}</span></td>
          <td><span class="hint">${esc(kinds)}</span></td>
          <td><span class="hint">${esc(lim)}</span></td>
          <td><span class="chip">${esc(h.ttl)}</span></td>
          <td class="ih-ep">${esc(h.endpoint)}</td>
          <td class="ih-act">
            <button class="btn btn-sm btn-outline-secondary" title="上移" aria-label="上移" onclick="act.matMove('${esc(id)}',-1)"><i class="ti ti-arrow-up"></i></button>
            <button class="btn btn-sm btn-outline-secondary" title="下移" aria-label="下移" onclick="act.matMove('${esc(id)}',1)"><i class="ti ti-arrow-down"></i></button>
            <button class="btn btn-sm btn-outline-secondary" title="编辑站点：名称 / 上传地址 / Key / 接受类型 / 上限 / 有效期" onclick="act.matEdit('${esc(id)}')"><i class="ti ti-pencil"></i> 编辑</button>
            <button class="btn btn-sm btn-outline-secondary" title="上传 1×1 自检图" onclick="act.matTest('${esc(id)}')">自检</button>
          </td></tr>`; }).join('')}</tbody>
    </table></div>`;
  },

  matRefreshTable() { const w = $('#matTableWrap'); if (w && state.mat) w.innerHTML = act.matTable(state.mat); },

  async loadMedia() {
    const box = $('#matBox'); if (!box) return;
    const r = await api('/api/settings/media');
    if (!r || !r.ok || !r.data) { box.innerHTML = '<div class="hint">读取失败</div>'; return; }
    const d = r.data, cfg = d.cfg || {}, pm = d.params || {};
    state.mat = d;
    $('#matState').innerHTML = cfg.enabled ? pill('ok', '已启用') : '<span class="pill">未启用</span>';
    box.innerHTML = `
      <div class="form-check form-switch mb-2">
        <input class="form-check-input" type="checkbox" id="matEnabled" ${cfg.enabled ? 'checked' : ''}>
        <label class="form-check-label" for="matEnabled">启用素材中转（<span class="mono">POST /v1/files</span>：图片 / 视频 / 音频 → 公网直链）</label>
      </div>
      <div class="hint">候选顺序：从上到下依次尝试，第一个成功即用。<b>每行的开关点一下立刻生效</b>（不用再点保存）。
        视频 / 音频会自动跳过只收图片的站点；超过某站上限的素材会跳过并注明原因。
        需要填 <b>Key / 上传地址</b> 的站点（速搭水文件站、佳速素材 CDN 等），点该行 <b>「编辑」</b> 填即可。</div>
      <div id="matTableWrap">${act.matTable(d)}</div>
      <div class="set-sec-t mt-4"><i class="ti ti-adjustments"></i>参数</div>
      <div class="row g-2 align-items-end">
        <div class="col-md-3"><label class="form-label">最大体积 MB</label>
          <input id="matMb" class="form-control" type="number" min="1" max="200" value="${esc(pm.max_mb)}"></div>
        <div class="col-md-3"><label class="form-label">上传超时 s</label>
          <input id="matTo" class="form-control" type="number" min="5" max="180" value="${esc(pm.timeout_s)}"></div>
        <div class="col-md-3"><label class="form-label">Litterbox 有效期</label>
          <select id="matTtl" class="form-select">${['1h', '12h', '24h', '72h'].map(t =>
            `<option ${pm.litterbox_time === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="col-md-3"><div class="form-check form-switch mb-1">
          <input class="form-check-input" type="checkbox" id="matRef" ${d.ref_enabled ? 'checked' : ''}>
          <label class="form-check-label" for="matRef">参考图 base64 → 直链</label></div>
          <div class="hint">生图渠道只认公网 URL 时才转</div></div>
      </div>
      <div class="hint mt-2"><i class="ti ti-shield-lock"></i> 各站 Key 加密落库、只在服务端使用，面板只回掩码；
        素材不落本机磁盘，直链就在对应站点的 CDN 上。</div>
      <div class="d-flex gap-2 mt-3 align-items-center flex-wrap">
        <button class="btn btn-primary" onclick="act.matSave()"><i class="ti ti-device-floppy"></i> 保存</button>
        <button class="btn btn-outline-secondary" onclick="act.matTest('')"><i class="ti ti-upload"></i> 按链路自检</button>
        <span class="hint">自检=真上传一张 1×1 像素图（不调用任何生成接口、不花钱）</span>
      </div>
      <div class="hint mt-2" id="matMsg"></div>`;
  },

  async matSave() {
    const on = $$('#matBox input[data-mh]').filter(x => x.checked).map(x => x.dataset.mh);
    const order = $$('#matBox [data-mh]').map(x => x.dataset.mh);
    const body = {enabled: $('#matEnabled').checked, chain: order.filter(id => on.includes(id)),
                  max_mb: +$('#matMb').value, timeout_s: +$('#matTo').value,
                  litterbox_time: $('#matTtl').value, ref_enabled: $('#matRef').checked};
    const r = await api('/api/settings/media', {method: 'POST', body});
    if (r && r.ok) { toast('素材中转设置已保存'); act.loadMedia(); }
    else toast((r && r.data && r.data.error && r.data.error.message) || '保存失败', true);
  },

  async matToggle(id, on) {
    const d = state.mat; if (!d) return;
    const chain = (d.cfg.chain || []).slice();
    const ids = (d.hosts || []).map(h => h.id);
    const order = chain.concat(ids.filter(x => !chain.includes(x)));
    const next = order.filter(x => (x === id ? on : chain.includes(x)));
    const r = await api('/api/settings/media', {method: 'POST', body: {chain: next}});
    if (!r || !r.ok || !r.data) { toast('切换失败，请重试', true); act.loadMedia(); return; }
    state.mat = r.data; act.matRefreshTable();
    const h = (d.hosts || []).find(x => x.id === id) || {};
    toast(`${on ? '已启用' : '已停用'} ${h.label || id}`);
  },

  async matMove(id, dir) {
    const d = state.mat; if (!d) return;
    const chain = (d.cfg.chain || []).slice();
    const ids = (d.hosts || []).map(h => h.id);
    const order = chain.concat(ids.filter(x => !chain.includes(x)));
    const i = order.indexOf(id), k = i + dir;
    if (i < 0 || k < 0 || k >= order.length) return;
    [order[i], order[k]] = [order[k], order[i]];
    const on = $$('#matBox input[data-mh]').filter(x => x.checked).map(x => x.dataset.mh);
    const r = await api('/api/settings/media', {method: 'POST', body: {chain: order.filter(x => on.includes(x))}});
    if (r && r.ok && r.data) { state.mat = r.data; act.matRefreshTable(); } else toast('调整顺序失败', true);
  },

  async matTest(host) {
    const msg = $('#matMsg');
    if (msg) msg.textContent = '上传中…（最长 40 秒）';
    const r = await api('/api/settings/media/test', {method: 'POST', body: host ? {host: host} : {}});
    if (!r || !r.ok) {
      const m = (r && r.data && r.data.error && r.data.error.message) || '自检失败';
      if (msg) msg.innerHTML = '<span class="chip warn">' + esc(m) + '</span>';
      return toast(m, true);
    }
    const d = r.data;
    if (msg) msg.innerHTML = `✅ <b>${esc(d.host_label || d.host)}</b> 可用 → <a class="mono" href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.url)}</a>`
      + (d.verified ? '' : ` <span class="chip warn">回读未通过：${esc(d.verify_note || '')}</span>`)
      + (d.warnings && d.warnings.length ? ` <span class="hint">（前面失败：${esc(d.warnings.join('；'))}）</span>` : '');
    toast('素材中转自检通过：' + (d.host_label || d.host));
  },

  /* 站点「编辑」：名称 / 上传地址 / Key / 接受类型 / 上限 / 有效期 / 备注 / 上传字段名
     —— 只渲染该站点允许改的字段（免费图床的接口地址由内置适配器固定，不给改，免得改了不生效）。 */
  async matEdit(id) {
    const d = state.mat || {};
    const h = (d.hosts || []).find(x => x.id === id) || {};
    const ed = h.editable || ['label', 'ttl', 'note', 'limit_mb'];
    const has = f => ed.indexOf(f) > -1;
    const kinds = (h.kinds || ['image']);
    const cell = (f, html) => has(f) ? html : '';
    const kindsHtml = has('kinds') ? `<div class="col-12"><label class="form-label d-block">接受类型</label>
        <div id="meKinds">${['image', 'video', 'audio'].map(k => `<label class="form-check form-check-inline">
          <input class="form-check-input" type="checkbox" data-mk="${k}" ${kinds.indexOf(k) > -1 ? 'checked' : ''}>
          <span class="form-check-label">${act.matKindLabel(k)}</span></label>`).join('')}</div></div>` : '';
    modal(`编辑站点 · ${h.label || id}`, `
      <div class="row g-3">
        ${cell('label', `<div class="col-md-6"><label class="form-label">站点名称</label>
          <input id="meLabel" class="form-control" value="${esc(h.label || '')}"></div>`)}
        ${cell('endpoint', `<div class="col-md-6"><label class="form-label">上传地址</label>
          <input id="meEp" class="form-control mono" value="${esc(h.endpoint || '')}" placeholder="https://…"></div>`)}
        ${cell('key', `<div class="col-md-6"><label class="form-label">API Key
            ${h.key_set ? `（已配置 <span class="mono">${esc(h.key_masked || '')}</span>，留空=不改）` : '（不填则该站自动跳过）'}</label>
          <input id="meKey" class="form-control" autocomplete="off" placeholder="${h.key_set ? '••••••••' : '粘贴 Key'}"></div>`)}
        ${cell('field', `<div class="col-md-6"><label class="form-label">上传字段名</label>
          <input id="meField" class="form-control mono" value="${esc(h.field || 'file')}" placeholder="file"></div>`)}
        ${cell('limit_mb', `<div class="col-md-6"><label class="form-label">最大体积 MB</label>
          <input id="meLimit" class="form-control" type="number" min="1" max="500" value="${esc(h.limit_mb)}"></div>`)}
        ${cell('ttl', `<div class="col-md-6"><label class="form-label">有效期说明</label>
          <input id="meTtl" class="form-control" value="${esc(h.ttl || '')}" placeholder="例如：上游自托管（长期）"></div>`)}
        ${cell('note', `<div class="col-12"><label class="form-label">备注说明</label>
          <input id="meNote" class="form-control" value="${esc(h.note || '')}" placeholder="例如：POST multipart（字段 file）+ Bearer Key"></div>`)}
        ${kindsHtml}
      </div>
      <div class="hint mt-3">保存后<b>立即生效</b>；「恢复默认」只清掉这一行的自定义（<b>Key 不会被清</b>）。
        ${h.station ? '自托管文件站：地址、Key、字段名都能改。' : (has('endpoint') ? '' : '该站的接口地址由内置适配器固定，只改展示类字段。')}</div>
    `, `
      <button class="btn btn-outline-secondary" onclick="act.matReset('${esc(id)}')"><i class="ti ti-rotate"></i> 恢复默认</button>
      <button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
      <button class="btn btn-primary" onclick="act.matEditSave('${esc(id)}')"><i class="ti ti-device-floppy"></i> 保存</button>
    `);
  },

  async matEditSave(id) {
    const val = sel => { const e = $(sel); return e ? e.value.trim() : null; };
    const patch = {};
    const put = (sel, key, cast) => { const v = val(sel); if (v !== null) patch[key] = cast ? cast(v) : v; };
    put('#meLabel', 'label'); put('#meEp', 'endpoint'); put('#meField', 'field');
    put('#meTtl', 'ttl'); put('#meNote', 'note'); put('#meLimit', 'limit_mb', v => (v === '' ? null : +v));
    const k = val('#meKey'); if (k) patch.key = k;
    const kb = $('#meKinds');
    if (kb) {
      const ks = $$('#meKinds input[data-mk]').filter(x => x.checked).map(x => x.dataset.mk);
      if (ks.length) patch.kinds = ks;
    }
    Object.keys(patch).forEach(x => { if (patch[x] === null || patch[x] === undefined) delete patch[x]; });
    const r = await api('/api/settings/media', {method: 'POST', body: {hosts: {[id]: patch}}});
    if (r && r.ok) { closeModal(); toast('已保存：' + id); act.loadMedia(); }
    else toast((r && r.data && r.data.error && r.data.error.message) || '保存失败', true);
  },

  async matReset(id) {
    const r = await api('/api/settings/media', {method: 'POST', body: {hosts: {[id]: {_reset: true}}}});
    if (r && r.ok) { closeModal(); toast('已恢复默认：' + id); act.loadMedia(); }
    else toast('恢复默认失败', true);
  },

  /* -------------------- 对象存储（R2） -------------------- */
  async loadStorage() {
    const box = $('#r2Box'); if (!box) return;
    const r = await api('/api/settings/storage');
    if (!r || !r.ok || !r.data) { box.innerHTML = '<div class="hint">读取失败</div>'; return; }
    state.storage = r.data;
    box.innerHTML = act.r2Table(r.data);
    const note = $('#r2Note');
    if (note) note.innerHTML = `
      <p class="hint mb-2">异步生图结果（<span class="mono">tasks/…</span>）与参考素材（<span class="mono">uploads/…</span>）都存在这里；
        <b>配了多个存储时按列表顺序轮询上传</b>，某家失败自动换下一家；对象 3 天到期由桶的生命周期规则清理。</p>
      <p class="hint mb-2">凭据填法：Cloudflare 控制台 → R2 → Manage API Tokens → 建 Object Read &amp; Write 令牌，
        <span class="mono">Access Key ID</span> 填令牌 ID，<span class="mono">Secret Access Key</span> 填令牌值的 SHA-256（不是面板上那串）。</p>
      <p class="hint mb-0">公网域名：bucket 绑了自定义域名才填（如 <span class="mono">https://cdn.example.com</span>）；不填就继续走网关签名直链。</p>`;
  },

  r2Table(d) {
    const stores = d.stores || [], stats = d.stats || {};
    if (!stores.length) return emptyBox('还没有配置 R2 存储（点右上角「添加存储」，或继续用环境变量那一套）', 'ti-database');
    return `<div class="table-wrap mt-2"><table class="tb ih-tb">
      <thead><tr><th>启用</th><th>名称 / Bucket</th><th>公网域名</th><th>账号 ID</th><th>最近 3 天</th><th class="ih-act">操作</th></tr></thead>
      <tbody>${stores.map(s => {
        const st = stats[s.id] || {};
        const mb = (st.bytes || 0) / 1048576;
        const bad = !s.complete;
        return `<tr>
          <td><div class="form-check form-switch ih-sw"><input class="form-check-input" type="checkbox" role="switch"
               aria-label="${s.enabled ? '停用' : '启用'} ${esc(s.label)}" ${s.enabled ? 'checked' : ''}
               onchange="act.r2Toggle('${esc(s.id)}', this.checked)"></div></td>
          <td><b>${esc(s.label)}</b> ${s.enabled ? pill('ok dot', '已启用') : '<span class="chip">已停用</span>'}
            ${bad ? ' <span class="chip warn">配置不完整</span>' : ''}${d.using_env ? ' <span class="chip">来自环境变量</span>' : ''}
            <span class="ih-note">bucket <span class="mono">${esc(s.bucket || '—')}</span> · 前缀 <span class="mono">${esc(s.prefix || '')}</span></span></td>
          <td class="ih-ep">${s.public_base ? `<a href="${esc(s.public_base)}" target="_blank" rel="noopener">${esc(s.public_base)}</a>` : '<span class="hint">—（走网关直链）</span>'}</td>
          <td class="ih-ep">${esc(s.account_id || '—')}</td>
          <td><span class="hint">${st.objects || 0} 个 · ${mb.toFixed(1)} MB</span></td>
          <td class="ih-act">
            <button class="btn btn-sm btn-outline-secondary" title="上移" aria-label="上移" onclick="act.r2Move('${esc(s.id)}',-1)"><i class="ti ti-arrow-up"></i></button>
            <button class="btn btn-sm btn-outline-secondary" title="下移" aria-label="下移" onclick="act.r2Move('${esc(s.id)}',1)"><i class="ti ti-arrow-down"></i></button>
            <button class="btn btn-sm btn-outline-secondary" title="PUT / GET / DELETE 探针自检" onclick="act.r2Test('${esc(s.id)}')"><i class="ti ti-plug-connected"></i> 测试</button>
            <button class="btn btn-sm btn-outline-secondary" onclick="act.r2Form('${esc(s.id)}')"><i class="ti ti-pencil"></i> 编辑</button>
            <button class="btn btn-sm btn-outline-secondary" title="删除" aria-label="删除" onclick="act.r2Delete('${esc(s.id)}')"><i class="ti ti-trash"></i></button>
          </td></tr>`; }).join('')}</tbody></table></div>
      <div class="hint mt-2" id="r2Msg"></div>`;
  },

  async r2Save(stores) {
    const r = await api('/api/settings/storage', {method: 'POST', body: {stores}});
    if (r && r.ok && r.data) {
      state.storage = r.data;
      const box = $('#r2Box'); if (box) box.innerHTML = act.r2Table(r.data);
      toast('存储配置已保存');
      return true;
    }
    toast((r && r.data && r.data.error && r.data.error.message) || '保存失败', true);
    return false;
  },

  async r2Toggle(id, on) {
    const d = state.storage; if (!d) return;
    await act.r2Save((d.stores || []).map(s => ({...s, enabled: s.id === id ? on : s.enabled})));
  },

  async r2Move(id, dir) {
    const d = state.storage; if (!d) return;
    const stores = (d.stores || []).slice();
    const i = stores.findIndex(s => s.id === id), k = i + dir;
    if (i < 0 || k < 0 || k >= stores.length) return;
    [stores[i], stores[k]] = [stores[k], stores[i]];
    await act.r2Save(stores);
  },

  async r2Delete(id) {
    const d = state.storage; if (!d) return;
    const s = (d.stores || []).find(x => x.id === id) || {};
    if (!confirm(`删除存储「${s.label || id}」？已存的对象不会被删，只是网关不再往它写。`)) return;
    await act.r2Save((d.stores || []).filter(x => x.id !== id));
  },

  r2Form(id) {
    const d = state.storage || {};
    const s = (d.stores || []).find(x => x.id === id) ||
      {id: '', label: '', account_id: '', bucket: '', access_key: '', public_base: '', prefix: 'tasks/', endpoint: '', enabled: true, secret_set: false, secret_masked: ''};
    modal(id ? `编辑存储 · ${s.label || id}` : '添加 R2 存储', `
      <div class="row g-3">
        <div class="col-md-6"><label class="form-label">名称</label>
          <input id="r2Label" class="form-control" value="${esc(s.label || '')}" placeholder="例如：账号 A（主）"></div>
        <div class="col-md-6"><label class="form-label">Cloudflare Account ID</label>
          <input id="r2Acct" class="form-control mono" value="${esc(s.account_id || '')}" placeholder="32 位十六进制"></div>
        <div class="col-md-6"><label class="form-label">Bucket 名</label>
          <input id="r2Bucket" class="form-control mono" value="${esc(s.bucket || '')}" placeholder="qlike-images"></div>
        <div class="col-md-6"><label class="form-label">公网域名（可选）</label>
          <input id="r2Pub" class="form-control mono" value="${esc(s.public_base || '')}" placeholder="https://cdn.example.com"></div>
        <div class="col-md-6"><label class="form-label">Access Key ID</label>
          <input id="r2Ak" class="form-control mono" value="${esc(s.access_key || '')}" autocomplete="off"></div>
        <div class="col-md-6"><label class="form-label">Secret Access Key ${s.secret_set ? `（已配置 <span class="mono">${esc(s.secret_masked || '')}</span>，留空=不改）` : ''}</label>
          <input id="r2Sk" class="form-control" type="password" autocomplete="new-password" placeholder="${s.secret_set ? '••••••••' : '粘贴 Secret Access Key'}"></div>
        <div class="col-md-6"><label class="form-label">对象前缀</label>
          <input id="r2Prefix" class="form-control mono" value="${esc(s.prefix || 'tasks/')}" placeholder="tasks/"></div>
        <div class="col-md-6"><label class="form-label">S3 端点（可选）</label>
          <input id="r2Ep" class="form-control mono" value="${esc(s.endpoint || '')}" placeholder="默认 https://<account>.r2.cloudflarestorage.com"></div>
        <div class="col-12"><div class="form-check form-switch">
          <input class="form-check-input" type="checkbox" id="r2Enabled" ${s.enabled ? 'checked' : ''}>
          <label class="form-check-label" for="r2Enabled">启用这个存储（参与上传轮询）</label></div></div>
      </div>
      <div class="hint mt-3" id="r2FormMsg">多个存储按列表顺序轮询；某家失败自动换下一家。保存后<b>立即生效</b>。</div>
    `, `
      <button class="btn btn-outline-secondary" onclick="act.r2FormTest('${esc(s.id || '')}')"><i class="ti ti-plug-connected"></i> 测试连接</button>
      <button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
      <button class="btn btn-primary" onclick="act.r2FormSave('${esc(s.id || '')}')"><i class="ti ti-device-floppy"></i> 保存</button>
    `);
  },

  r2FormRead() {
    const v = sel => { const e = $(sel); return e ? e.value.trim() : ''; };
    return {id: '', label: v('#r2Label'), account_id: v('#r2Acct'), bucket: v('#r2Bucket'),
            public_base: v('#r2Pub'), access_key: v('#r2Ak'), secret_key: v('#r2Sk'),
            prefix: v('#r2Prefix'), endpoint: v('#r2Ep'), enabled: $('#r2Enabled').checked};
  },

  async r2FormTest(id) {
    const msg = $('#r2FormMsg');
    const st = act.r2FormRead(); st.id = id || '';
    if (msg) msg.textContent = '探针上传中…';
    const r = await api('/api/settings/storage/test', {method: 'POST', body: {store: st}});
    if (!r || !r.ok) {
      const m = (r && r.data && r.data.error && r.data.error.message) || '测试失败';
      if (msg) msg.innerHTML = '<span class="chip warn">' + esc(m) + '</span>';
      return toast(m, true);
    }
    const d = r.data;
    if (msg) msg.innerHTML = `✅ 探针通过（${d.ms} ms）` + (d.public_url ? ` · <a class="mono" href="${esc(d.public_url)}" target="_blank" rel="noopener">${esc(d.public_url)}</a>` : '');
    toast('连接测试通过');
  },

  async r2FormSave(id) {
    const d = state.storage || {stores: []};
    const f = act.r2FormRead();
    const stores = (d.stores || []).map(s => ({...s}));
    if (id) {
      const i = stores.findIndex(s => s.id === id);
      if (i >= 0) stores[i] = {...stores[i], ...f, id}; else stores.push({...f, id});
    } else {
      stores.push(f);
    }
    if (await act.r2Save(stores)) closeModal();
  },

  async r2Test(id) {
    const msg = $('#r2Msg');
    if (msg) msg.textContent = '探针上传中…';
    const r = await api('/api/settings/storage/test', {method: 'POST', body: {id}});
    if (!r || !r.ok) {
      const m = (r && r.data && r.data.error && r.data.error.message) || '测试失败';
      if (msg) msg.innerHTML = '<span class="chip warn">' + esc(m) + '</span>';
      return toast(m, true);
    }
    const d = r.data;
    if (msg) msg.innerHTML = `✅ <b>${esc(id)}</b> 探针通过（${d.ms} ms）` + (d.public_url ? ` · <a class="mono" href="${esc(d.public_url)}" target="_blank" rel="noopener">${esc(d.public_url)}</a>` : '');
    toast('连接测试通过：' + id);
  },

  /* -------------------- 异步任务 -------------------- */
  async loadJobs() {
    const r = await api('/api/jobs?limit=100');
    if (!r) return;
    const MODE2 = {queue:['info','队列'], poll:['warn','任务轮询']};
    $('#jobs').innerHTML = r.data.length ? table(
      ['任务号','渠道','方式','模型','状态','提交','耗时','结果 / 错误'],
      r.data.map(j => {
        const m = MODE2[j.mode] || ['', '—'];
        const sec = (j.finish_at && j.submit_at) ? `${Math.max(0, j.finish_at - j.submit_at)}s` : '—';
        return [`<span class="mono">${esc(j.request_id)}</span>`, esc(j.provider),
          m[1] === '—' ? '<span class="hint">—</span>' : pill(m[0], m[1]),
          `<span class="mono">${esc(j.model||'')}</span>`,
          pill(j.status === 'DONE' ? 'ok' : j.status === 'RUNNING' ? 'warn' : 'err', j.status),
          `<span class="hint">${fmtTime(j.submit_at)}</span>`, `<span class="hint">${sec}</span>`,
          `<span class="hint">${esc((j.result || j.error || '').slice(0, 140))}</span>`];
      })
    ) : emptyBox('还没有异步任务（fal 队列、或上游回任务号再轮询的渠道都会记在这里）', 'ti-hourglass');
  },

  // 单渠道价格同步：只动这一个渠道的价，从它自己配置的平台直读
  async syncProviderPrices(key, btn) {
    const old = btn.innerHTML; btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 同步中';
    const r = await api(`/api/providers/${encodeURIComponent(key)}/prices/sync`, {method:'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    const d = r.data || {};
    if (d.error) { toast(`${key}：${d.error}`, true); return; }
    const n = (d.prices || []).length, sk = (d.skipped || []).length;
    toast(`${key}：直读 ${n} 条单价（${d.source === 'pricing' ? '平台报价' : '用量反推'}）`
      + (sk ? `；${sk} 条手工价已跳过` : ''), n === 0 && !sk);
    act.loadModels();
  },

  async syncPrices(btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 同步中';
    const r = await api('/api/prices/sync', {method:'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    const synced = r.data.synced || [];
    const n = synced.reduce((a, x) => a + (x.prices || []).length, 0);
    const errs = synced.filter(x => x.error);
    const sk = synced.reduce((a, x) => a + (x.skipped || []).length, 0);
    toast(`已同步 ${n} 条单价` + (sk ? `；${sk} 条手工价已跳过` : '')
      + (errs.length ? `；${errs.length} 个站点失败：${errs[0].site}（${errs[0].error}）` : ''), n === 0 && !sk);
    act.loadModels();
  },

  /* -------------------- 站点余额 -------------------- */
  async loadBalances() {
    if (!state.siteTypes.length) { const t = await api('/api/sites/types'); if (t) state.siteTypes = t.data; }
    const r = await api('/api/sites');
    if (!r) return;
    state.sites = r.data;
    const byCur = {}; let low = 0, bad = 0;
    state.sites.forEach(s => {
      if (s.last_error && !(s.type === 'manual' && s.last_balance == null)) bad++;
      if (s.low) low++;
      if (s.last_balance != null && !s.last_error) { const k = s.last_unit || 'USD'; byCur[k] = (byCur[k]||0) + Number(s.last_balance); }
    });
    const totals = Object.entries(byCur).map(([k, v]) => money(v, k)).join(' + ') || '—';
    $('#balanceKpis').innerHTML = `
      ${stat('站点数', state.sites.length, `已启用 ${state.sites.filter(s => s.enabled).length}`, 'ti-server-2')}
      ${stat('可用余额合计', totals, '按币种分别合计', 'ti-cash', 'ok')}
      ${stat('低余额预警', low, '低于各自设定阈值', 'ti-bell', low ? 'warn' : '')}
      ${stat('查询异常', bad, '网络/鉴权失败，点刷新重试', 'ti-alert-octagon', bad ? 'err' : '')}`;

    $('#sites').innerHTML = state.sites.length ? table(
      ['站点', '类型', '余额', '已用', '套餐/账号', '最近检查', '状态', '操作'],
      state.sites.map(s => [`<div><b>${esc(s.name)}</b></div>${s.base_url ? `<div class="hint mono">${esc(s.base_url)}</div>` : ''}`,
        `<span class="chip">${esc(s.type_label || s.type)}</span>`,
        `<span class="num" style="font-size:var(--fs-lg)">${money(s.last_balance, s.last_unit)}</span>${s.low ? ' ' + pill('warn', '低') : ''}`,
        `<span class="num hint">${s.last_used == null ? '—' : money(s.last_used, s.last_unit)}</span>`,
        `<span class="hint">${esc(s.last_plan || '—')}</span>`, `<span class="hint">${fmtTime(s.last_checked)}</span>`,
        (s.type === 'manual' && s.last_balance == null) ? pill('info', '待填余额')
          : (s.last_error ? pill('err', '失败') : (s.last_checked ? pill('ok dot', '正常') : pill('', '未查询'))),
        `<div class="acts"><button class="btn btn-sm btn-primary" onclick="act.checkSite(${s.id}, this)"><i class="ti ti-refresh"></i> 刷新</button>
          <button class="btn btn-sm btn-outline-secondary" onclick="act.siteForm(${s.id})"><i class="ti ti-pencil"></i> 编辑</button>
          <button class="btn btn-sm btn-outline-danger" onclick="act.delSite(${s.id})"><i class="ti ti-trash"></i> 删除</button></div>`]),
      {hcls: [null, null, null, null, null, null, null, 'ops-cell'],
       ccls: [null, null, null, null, null, null, null, 'ops-cell']})
      : emptyBox('还没有站点。可点「从 .env 导入」或「新增站点」', 'ti-wallet');
  },

  async checkSite(id, btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
    const r = await api(`/api/sites/${id}/check`, {method:'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    const d = r.data;
    toast(d.error ? `${d.name || ''} 查询失败：${d.error.slice(0,90)}` : `${d.name || '站点'} 余额 ${money(d.balance, d.unit)}`, !!d.error);
    act.loadBalances();
  },

  async checkAllSites(btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 刷新中';
    const r = await api('/api/sites/check', {method:'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    toast(r.data.failed ? `刷新完成：${r.data.ran} 个，${r.data.failed} 个失败` : `刷新完成：${r.data.ran} 个全部正常`, r.data.failed > 0);
    act.loadBalances();
  },

  async importSites(btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> 导入中';
    const r = await api('/api/sites/import-env', {method:'POST'});
    btn.disabled = false; btn.innerHTML = old;
    if (!r) return;
    if (r.data.error) return toast(r.data.error, true);
    toast(`导入完成：新增 ${(r.data.added||[]).length} 个`);
    act.loadBalances();
  },

  siteForm(id) {
    const s = id ? state.sites.find(x => x.id === id) : null;
    const types = state.siteTypes.map(t => `<option value="${esc(t.type)}" ${s && s.type === t.type ? 'selected' : ''}>${esc(t.label)}（${esc(t.need)}）</option>`).join('');
    modal(s ? `编辑站点 · ${s.name}` : '新增站点', `
      <div class="row g-3">
        <div class="col-md-6"><label class="form-label">站点名</label><input class="form-control" id="sName" value="${esc(s?.name || '')}" placeholder="change2pro"></div>
        <div class="col-md-6"><label class="form-label">取数器类型</label><select class="form-select" id="sType">${types}</select></div>
        <div class="col-12"><label class="form-label">站点地址 base_url</label><input class="form-control" id="sBase" value="${esc(s?.base_url || '')}" placeholder="https://api.change2pro.com"></div>
        <div class="col-md-6"><label class="form-label">token / API key / Cookie</label>
          <input class="form-control" id="sToken" placeholder="${s?.token_masked ? '已配置 ' + esc(s.token_masked) + '（留空不改）' : '粘贴凭据'}"></div>
        <div class="col-md-6"><label class="form-label">用户 ID（仅 New API 系需要）</label><input class="form-control" id="sUid" value="${esc(s?.uid || '')}"></div>
        <div class="col-md-6"><label class="form-label">余额预警线（低于它 → 自动停用关联渠道）</label>
          <input class="form-control" id="sThr" type="number" step="0.01" value="${esc((s?.extra || {}).threshold ?? '')}" placeholder="留空=不启用余额熔断">
          <div class="hint mt-1">渠道实例页里把「关联站点」选上，才会跟着余额一起熔断</div></div>
        <div class="col-12"><label class="form-label">extra（JSON）</label>
          <textarea class="form-control" id="sExtra">${esc(JSON.stringify(s?.extra || {}, null, 2))}</textarea>
          <div class="hint mt-1">预警 <code>{"threshold": 5}</code> ｜ 手工记账 <code>{"manual_balance": 88.5, "unit": "CNY"}</code> ｜
            自定义 <code>{"url": "...", "auth": "cookie", "headers": {"X-Foo":"1"}, "jsonpath": {"balance": "data.credit"}}</code></div></div>
        <div class="col-12"><label class="form-label">启用</label><select class="form-select" id="sEnabled">
          <option value="1" ${!s || s.enabled ? 'selected' : ''}>启用</option>
          <option value="0" ${s && !s.enabled ? 'selected' : ''}>停用</option></select></div>
      </div>`,
      `<button class="btn btn-outline-secondary" data-bs-dismiss="modal">取消</button>
       <button class="btn btn-primary" onclick="act.saveSite(${id || 'null'})">保存</button>`);
  },

  async saveSite(id) {
    let extra;
    try { extra = JSON.parse($('#sExtra').value || '{}'); } catch { return toast('extra 不是合法 JSON', true); }
    const thr = ($('#sThr')?.value || '').trim();          // 余额预警线：空 = 关闭熔断
    if (thr === '') { delete extra.threshold; } else { extra.threshold = Number(thr) || 0; }
    const body = {name: $('#sName').value.trim(), type: $('#sType').value, base_url: $('#sBase').value.trim(),
      uid: $('#sUid').value.trim(), extra, enabled: $('#sEnabled').value === '1'};
    const tok = $('#sToken').value.trim();
    if (tok) body.token = tok;
    if (id) body.id = id;
    const r = await api('/api/sites', {method:'POST', body});
    if (r && r.ok) { closeModal(); toast('已保存'); act.loadBalances(); } else toast((r && r.data.error) || '保存失败', true);
  },

  async delSite(id) {
    if (!(await UI.confirm('删除这个站点？', {okText: '删除'}))) return;
    await api('/api/sites/' + id, {method:'DELETE'});
    toast('已删除'); act.loadBalances();
  },

  /* -------------------- 设置 -------------------- */
  async loadSettings() {
    act.loadMedia();
    const r = await api('/api/sysinfo');
    if (!r) return;
    const d = r.data, enc = d.enc || {}, counts = d.counts || {}, g = d.gate || {};
    const errN = Object.keys(d.plugin_errors || {}).length;
    const chips = (arr) => (arr || []).map(x => `<span class="chip mono">${esc(x)}</span>`).join(' ') || '<span class="hint">—</span>';
    const tiles = [
      stat('版本', esc(d.version), esc(d.webui || '图片协议转换网关'), 'ti-tag'),
      stat('已装载插件', (d.plugins || []).length, errN ? `<span class="chip warn">${errN} 个装载失败</span>` : '全部装载正常',
        'ti-puzzle', errN ? 'warn' : 'ok'),
      stat('数据量', Object.values(counts).reduce((a, b) => a + (b || 0), 0),
        Object.entries(counts).map(([k, v]) => `${esc(k)} ${v}`).join(' · ') || '—', 'ti-database'),
      stat('密钥加密', enc.encrypted || 0,
        enc.broken ? `<span class="chip warn">解不开 ${enc.broken}</span>`
          : enc.plaintext ? `<span class="chip warn">明文残留 ${enc.plaintext}</span>`
            : `来源 ${esc(enc.source || '—')}`,
        enc.broken ? 'ti-shield-exclamation' : 'ti-shield-lock',
        enc.broken ? 'err' : (enc.plaintext ? 'warn' : 'ok')),
    ].join('');
    // 服务器信息（只读探测，零网络）：/api/sysinfo 的 server 字段
    // 「服务器 + 资源」共用一张四列键值表（行线天然对齐 + 底部一条分隔线），右半由 serverLiveTick 实时刷新
    const sv = d.server || {};
    const serverBlock = sv.hostname
      ? pairBlock('服务器', 'ti-cpu', '资源', 'ti-activity', serverCells(sv), resourceCells(sv), 'srvLive')
      : '';
    const envCells = [
      ['数据库', `<span class="mono">${esc(d.db)}</span>`],
      ['已装载插件', chips(d.plugins)],
      ['内部主密钥', d.master_token_set
        ? pill('ok', '已设置') + ' <span class="mono">' + esc(d.master_token_masked) + '</span>'
        : pill('err', '未设置')],
      d.enc ? ['密钥加密', `${pill('ok', '已开启')} <span class="chip mono">来源 ${esc(enc.source)}</span>`
        + ` <span class="chip">已加密 ${enc.encrypted}</span>`
        + (enc.plaintext ? ` <span class="chip warn">明文残留 ${enc.plaintext}（保存一次即自动加密）</span>` : '')
        + (enc.broken ? ` <span class="chip warn">解不开 ${enc.broken}（QLIKEAPI_SECRET 变过？重新填一次密钥）</span>` : '')] : null,
      errN ? ['插件错误', `<span class="hint">${Object.entries(d.plugin_errors).map(([k, v]) => esc(k) + ' → ' + esc(v)).join('；')}</span>`] : null,
      d.webui ? ['界面', esc(d.webui)] : null,
    ].filter(Boolean);
    const policyCells = [
      d.gate ? ['并发闸门', `全局上限 <b>${g.global_limit || '不限'}</b> · 排队等待 <b>${g.queue_wait}s</b> · 队列上限 <b>${g.max_waiting}</b>`
        + `<br>当前占用 ${Object.keys(g.busy || {}).length ? Object.entries(g.busy).map(([k, v]) => `<span class="chip mono">${esc(k)} ${v}</span>`).join(' ') : '—'}`
        + ` · 排队中 <b>${g.waiting}</b> · 累计拒绝 <b>${g.rejected}</b>`] : null,
      d.router ? ['路由决策', `一条请求最多打 <b>${d.router.max_attempts}</b> 次上游`
        + ` · 可重试状态码 <span class="mono">${(d.router.retryable || []).join(' ')}</span>`] : null,
      d.breaker ? ['自动熔断', `连续失败 <b>${d.breaker.after}</b> 次 → 自动停用并放回兜底；`
        + `<b>${Math.round(d.breaker.cooldown / 60)}</b> 分钟后自动恢复（探活通过才恢复）`] : null,
      ['余额熔断', '站点余额低于「预警线」→ 自动停用关联渠道（在渠道实例里选「关联站点」才会跟余额联动）'],
    ].filter(Boolean);
    $('#sysinfo').innerHTML = `
      <div class="cards">${tiles}</div>
      ${serverBlock}
      ${pairBlock('环境', 'ti-server-2', '运行策略', 'ti-adjustments-alt', envCells, policyCells, '')}
      <div class="hint mt-1">渠道级并发上限在「渠道实例 → 编辑 → 并发上限」里配；全局上限用环境变量
        <code class="mono">QLIKEAPI_MAX_CONCURRENCY</code>（0=不限）。逐请求对账看响应头
        <span class="mono">X-QLike-Provider / -Failover / -Chain / -Attempt / -Degrade / -Queue-Ms</span>。</div>`;
  },

  async changePw() {
    const oldv = ($('#pwOld') || {}).value || '', newv = ($('#pwNew') || {}).value || '';
    if (!oldv || !newv) return toast('请先填写原密码和新密码', true);
    if (newv.length < 6) return toast('新密码至少 6 位', true);
    const r = await api('/api/password', {method:'POST', body:{old: oldv, new: newv}});
    if (!r) return;
    if (r.ok) { toast('已改密，请重新登录'); setTimeout(() => location.href = '/login', 1200); }
    else toast(r.data.error || '修改失败', true);
  },
};

/* ---------------- 小工具 ---------------- */
/* 环比：本期 vs 上期（**两期必须等长才可比**）。上期为 0 → 返回 null，卡片就不显示环比标，
   宁可少一个数字，也不拿 ÷0 算出来的假涨幅糊弄人。 */
function pctChg(cur, base) {
  if (!(base > 0)) return null;
  return Math.round((cur - base) / base * 1000) / 10;
}
function fmtCosts(byCur) {
  const parts = Object.entries(byCur || {}).filter(([, v]) => v > 0)
    .map(([c, v]) => (c === 'USD' ? '$' : '¥') + Number(v).toFixed(2));
  return parts.length ? parts.join(' + ') : '—';
}
const stat = UI.stat;
function healthPill(ok) {
  if (ok == null) return pill('', '未探测');
  return ok == 1 ? pill('ok dot', '链路可达') : pill('err dot', '异常');
}
const table = UI.table;

const skelTable = UI.skelTable;   // 骨架屏占位（加载中）


/* ---------------- 启动 ---------------- */
(async () => {
  // 启动即恢复上次的主题（默认浅色）
  let dark = false;
  try { dark = localStorage.getItem('ql_theme') === 'dark'; } catch (e) {}
  if (dark) {
    document.body.classList.add('dark');
    const tb = $('#themeBtn'); if (tb) tb.innerHTML = '<i class="ti ti-sun"></i>';
  }
  const me = await api('/api/me');
  if (!me) return;
  $('#who').textContent = me.data.username;
  await act.loadPlugins();
  await act.loadProviders();
  show(location.hash.slice(1) || 'overview');
  setInterval(() => {
    if (!state.auto) return;
    const v = location.hash.slice(1) || 'overview';
    if (v === 'settings') return;                       // 设置页有更快的「只刷服务器/资源」定时器，别整页重画
    if (act[LOADERS[v]]) act[LOADERS[v]]();
  }, 30000);
  setInterval(serverLiveTick, 5000);                    // 设置页：CPU / 负载 / 内存 / 磁盘 / 运行时长 实时刷新
})();
