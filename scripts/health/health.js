const ico = (body) => `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const WRENCH_ICO = ico(`<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>`);
const KPI_ICONS = {
  complexity: ico(`<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>`),
  total: ico(`<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>`),
  tests: ico(`<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/>`),
  testSec: ico(`<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M10 2h4"/>`),
  mass20: ico(`<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>`),
  churnRate: ico(`<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>`),
  bigFiles: ico(`<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/>`),
  reworkRate: WRENCH_ICO,
  fixRate: WRENCH_ICO,
};

let DATA = INLINE_DATA;
let AUTHOR_MAP = {};

const fmtSignedK = (v) => (v == null || Number.isNaN(v) ? "—" : `${v > 0 ? "+" : ""}${Math.abs(v) >= 1000 ? (v / 1000).toFixed(1) + "k" : Math.round(v)}`);
const fmtSec = (s) => {
  if (s == null) return "—";
  if (s >= 60) { const m = Math.floor(s / 60), rem = Math.round(s % 60); return rem > 0 ? `${m}m${String(rem).padStart(2, "0")}s` : `${m}m`; }
  return `${Math.round(s)}s`;
};
const signOf = (d) => (d > 0 ? "+" : "");
const intFmt = (unit = "") => ({
  fmt: (v) => (v == null ? "—" : `${v}${unit}`),
  fmtShort: (v) => String(Math.round(v)),
  fmtDelta: (d) => `${signOf(d)}${Math.round(d)}`,
});
const fixedFmt = (dec, unit = "", shortDec = dec, deltaDec = dec, shortUnit = unit, deltaUnit = unit) => ({
  fmt: (v) => (v == null ? "—" : v.toFixed(dec) + unit),
  fmtShort: (v) => (v ?? 0).toFixed(shortDec) + shortUnit,
  fmtDelta: (d) => signOf(d) + d.toFixed(deltaDec) + deltaUnit,
});

const KPI_METRICS = [
  {
    key: "complexity", short: "综合指数", name: "系统复杂度", color: "#84259c", threshold: 1.8, thresholdLabel: "1.8x 过载线",
    higherIsWorse: true, hasFactors: true, ...fixedFmt(2, "x"),
    desc: "AI 认知税结构指数（加权文件长 × 超长函数 × 跨包耦合 × 开机规则几何均值，1.0x 健康基线）",
    sub: (c) => `单次 ~${c.cogTokK}k tok · 加权 ${c.wFileLoc} 行`,
  },
  {
    key: "total", name: "代码总量", color: "#2383e2", higherIsWorse: false,
    desc: "Go 业务 + Go 测试 + 前端 TS/TSX/CSS",
    fmt: (v) => (v == null ? "—" : v.toLocaleString("zh-CN")),
    fmtShort: (v) => (v >= 10000 ? (v / 1000).toFixed(0) + "k" : String(v)),
    fmtDelta: (d) => signOf(d) + d.toLocaleString("zh-CN"),
    sub: (c) => `业务 ${((c.goBiz + c.webBiz) / 1000).toFixed(1)}k · 测试 ${c.testRatio}% · 重复 ${(c.dupRate ?? 0).toFixed(1)}%`,
  },
  {
    key: "tests", name: "测试总数", color: "#0f7b6c", higherIsGood: true,
    desc: "Go Test 函数 + 前端 Vitest 用例",
    fmt: (v) => (v == null ? "—" : v.toLocaleString("zh-CN")), fmtShort: (v) => String(v), fmtDelta: (d) => signOf(d) + d,
    sub: (c) => `Go ${c.goTests} · 前端 ${c.webTests}`,
  },
  {
    key: "testSec", name: "CI 测试耗时", color: "#c47f17", sparse: true, threshold: 240, thresholdLabel: "4m 警戒线", higherIsWorse: true,
    desc: "GitHub Actions 实测（Go -race + 前端 Vitest，两步累计·非墙钟）",
    fmt: fmtSec, fmtShort: fmtSec, fmtDelta: (d) => `${signOf(d)}${Math.round(d)}s`,
    sub: (_c, m) => {
      if (!m) return "暂无 CI 实测记录";
      const goStr = m.goTestSec != null ? fmtSec(m.goTestSec) : "未采集";
      const webStr = m.webTestSec != null ? fmtSec(m.webTestSec) : "未采集";
      const note = m.goTestSec != null && m.webTestSec != null ? " · 两步累计" : "";
      const link = m.ciRunId ? ` · <a class="perf-cov-link" href="https://github.com/${DATA.repo || "zts212653/clowder-ai"}/actions/runs/${m.ciRunId}" target="_blank" rel="noopener">Run ↗</a>` : "";
      return `Go ${goStr} · Web ${webStr}${note}${link}`;
    },
  },
  {
    key: "mass20", short: "20提交扩容", name: "扩容质量 · 20提交", color: "#d94343", threshold: 12000, thresholdLabel: "12k 爆发线",
    higherIsWorse: true, allowNegative: true, fmt: fmtSignedK, fmtShort: fmtSignedK, fmtDelta: fmtSignedK,
    desc: "守恒量：近 20 次提交全语言非测试源码净增行数（含 Go/TS/ObjC/JS 等，切文件与换语言均无法规避）",
    sub: (c) => `表面积 ${c.surface ?? "—"} (路由 ${c.routes ?? 0} · 表 ${c.tables}) · 改红线 ${c.adrChanges20 ?? 0}`,
  },
  {
    key: "churnRate", short: "物理覆写率", name: "物理短期覆写率", color: "#84684c", threshold: 25, thresholdLabel: "25% 返工线",
    higherIsWorse: true, ...fixedFmt(1, "%", 0, 1),
    desc: "守恒量：近 20 次提交对 15 次提交内刚改过的非测试源码文件的删改行 ÷ 同期新增行（不看 commit 标题，不被 Squash 洗绿）",
    sub: (c) => {
      const debt = typeof c.codeDebt === "number" ? `债务 ${c.codeDebt} · 跳过 ${c.testSkips ?? 0}` : `债务 ${c.debt ?? 0}`;
      return typeof c.reworkRate === "number" ? `标题重复 ${c.reworkRate.toFixed(0)}% · ${debt}` : debt;
    },
  },
];

const COMPLEXITY_FACTORS = [
  { ...KPI_METRICS[0], desc: "加权文件长 × 超长函数 × 跨包耦合 × 开机规则（1.0x 健康基线）" },
  {
    key: "wFileLoc", short: "加权文件长", name: "加权平均文件长", color: "#84259c", threshold: 600, thresholdLabel: "600 行基线", higherIsWorse: true,
    desc: "ΣL²/ΣL：模型随机踩进业务代码某一行时所在文件的期望行数（基线 600 行）",
    fmt: (v) => v.toLocaleString("zh-CN") + " 行", fmtShort: (v) => String(Math.round(v)), fmtDelta: (d) => `${signOf(d)}${Math.round(d)} 行`,
  },
  {
    key: "longFuncs", short: "超长函数", name: "全仓超长函数数（≥200 行）", color: "#bd3b1a", threshold: 80, thresholdLabel: "80 个基线", higherIsWorse: true,
    desc: "单作用域 ≥200 行的 Go 与前端 TS/TSX 业务函数总数，越长越消耗模型状态推演预算（基线 80）", ...intFmt(" 个"),
  },
  {
    key: "coupling", short: "净跨模块耦合", name: "全仓净跨模块耦合边", color: "#2383e2", threshold: 16, thresholdLabel: "16 边基线", higherIsWorse: true,
    desc: "Go internal/* 与前端 web/src/* 排除总装入口与共享底座后的横向/反向依赖边总数（基线 16）", ...intFmt(" 边"),
  },
  {
    key: "bootKB", short: "开机规则税", name: "开机规则文档体积", color: "#c47f17", threshold: 24, thresholdLabel: "24 KB 基线", higherIsWorse: true,
    desc: "AGENTS.md + DESIGN.md + CONTRIBUTING.md 体积，每个会话无条件吃掉的规则上下文（基线 24 KB）",
    ...fixedFmt(1, " KB", 0, 1, "K", "KB"),
  },
  {
    key: "cogTokK", short: "单次认知负荷", name: "单次作业估算认知负荷", color: "#0f7b6c", threshold: 40, thresholdLabel: "40k 参考线", higherIsWorse: true,
    desc: "开机规则 token + 近 20 次提交触碰源码整文件字节数中位数换算（估算 k tokens / 次）", ...fixedFmt(1, "k", 0, 1),
  },
  {
    key: "dupRate", short: "相似重复", name: "跨文件相似重复率", color: "#d94343", threshold: 5, thresholdLabel: "5% 警戒线", higherIsWorse: true,
    desc: "归一化 12 行滑窗跨文件重复占比（剥离注释/字符串/数字字面量，过滤通用样板），用来区分真肥肉与健康扩容",
    ...fixedFmt(1, "%", 1, 2),
  },
  {
    key: "bigFiles", short: "巨石文件", name: "巨石文件 ≥1k", color: "#d94343", threshold: 40, thresholdLabel: "40 个红线", higherIsWorse: true,
    desc: "超过 1,000 行的非测试源码文件数", ...intFmt(" 个"),
  },
];

const CONSERVED_FACTORS = [
  { ...KPI_METRICS[4], name: "近期扩容质量（近 20 提交净增）", desc: "近 20 次提交全语言非测试业务源码净增行数（拆文件/换语言均守恒，不被历史总行数稀释）" },
  {
    key: "surface", short: "公共表面积", name: "公共表面积（HTTP 路由 + SQLite 表）", color: "#84259c", higherIsWorse: true,
    desc: "后端唯一 HTTP 路由数 + SQLite 表数之和：每增一个常驻接口或表必然 +1，无法通过拆文件隐藏", ...intFmt(),
  },
  {
    key: "routes", short: "HTTP 路由", name: "HTTP API 路由总数", color: "#2383e2", higherIsWorse: true,
    desc: "internal/server/* 非测试代码中注册的唯一 HTTP 路由总数（同时覆盖直接 HandleFunc 与路由表）", ...intFmt(" 条"),
  },
  { ...KPI_METRICS[5], name: "物理短期覆写率（近 20 提交）", desc: "对近 15 次提交内刚改过文件的删除行数 ÷ 同期新增业务行数（不看 commit 标题，Squash 洗不掉）" },
  {
    key: "adrChanges20", short: "红线/ADR 变动", name: "近 20 提交红线/ADR 变动次数", color: "#c47f17", threshold: 3, thresholdLabel: "3 次留意线", higherIsWorse: true,
    desc: "近 20 次提交中改动 AGENTS.md 或 docs/ADR.md 的次数（防止规则与安全边界被悄悄放宽）", ...intFmt(" 次"),
  },
];

const ALL_METRICS = {
  ...Object.fromEntries([...KPI_METRICS, ...COMPLEXITY_FACTORS, ...CONSERVED_FACTORS].map((m) => [m.key, m])),
  tables: { key: "tables", name: "SQLite 表数", color: "#84259c", higherIsWorse: true, ...intFmt() },
  reworkRate: {
    key: "reworkRate", name: "标题重复修复占比", color: "#84684c", neutral: true, ...fixedFmt(0, "%"),
    desc: "近 20 次先序提交中触碰前 20 次已改非测试源码文件的修复提交占比（受 Squash 标题影响，仅供参考）",
  },
  fixRate: {
    key: "fixRate", name: "修复提交占比（观察）", color: "#bd3b1a", higherIsWorse: true, ...fixedFmt(0, "%", 0, 1),
    desc: "近 20 次提交中 fix 标题占比（仅作观察线索，不设惩罚红灯）",
  },
};
const FACTOR_KEYS = new Set(COMPLEXITY_FACTORS.map((f) => f.key));
const CONSERVED_KEYS = new Set(CONSERVED_FACTORS.map((f) => f.key));

const state = {
  cabin: location.hash === "#perf" ? "perf" : location.hash === "#evo" ? "evo" : "struct",
  axis: "commit", range: "180", authorFilter: null, metric: "complexity", compare: null,
  showAvatars: true, selectedIdx: 0, brush: null, leftTab: "hotspots",
  perfMetric: "perfIdx", perfFromIdx: 0, perfToIdx: -1,
};

const goCpu = (k, name) => ({ id: `${k}:ns`, group: "后端 CPU", name, color: "#2383e2", read: (r) => (r.go?.[k]?.ns ? r.go[k].ns / 1e6 : null), fmt: (v) => v.toFixed(2) + " ms" });
const goMem = (k, name, kb = false) => ({ id: `${k}:bytes`, group: "后端内存", name, color: "#84259c", read: (r) => (r.go?.[k]?.bytes ? r.go[k].bytes / (kb ? 1024 : 1048576) : null), fmt: (v) => v.toFixed(kb ? 1 : 2) + (kb ? " KB" : " MB") });
const webItem = (k, name, color, fmt) => ({ id: `web:${k}`, group: "前端体感", name, color, read: (r) => (typeof r.web?.[k] === "number" ? r.web[k] : null), fmt });
const idxItem = (id, name, color) => ({ id, group: "综合", name, color, read: (r) => (typeof r[id] === "number" ? r[id] : null), fmt: (v) => v.toFixed(2) + "x" });

const PERF_ITEMS = [
  goCpu("BuildSummary3000Calls", "用量页 3000 条汇总"),
  goCpu("ACPParserLongReply", "ACP 2.8MB 长回复解析"),
  goCpu("HTTPListMessagesPageHeavyTools", "切重话题拉 20 条消息"),
  goCpu("ListTopics300", "300 话题列表查询"),
  goCpu("SearchFTS3000Messages", "3000 消息 FTS 搜索"),
  goMem("BuildSummary3000Calls", "用量汇总堆分配"),
  goMem("ACPParserLongReply", "ACP 长回复内存分配"),
  goMem("HTTPListMessagesPageHeavyTools", "重消息 HTTP 序列化"),
  goMem("ListTopics300", "300 话题列表堆分配"),
  goMem("HTTPListTopics300", "HTTP 300 话题列表堆分配"),
  goMem("ListAttentionTopics300", "收件箱关注列表堆分配", true),
  goMem("HTTPInbox300", "HTTP 收件箱堆分配", true),
  goMem("SearchFTS3000Messages", "3000 消息 FTS 堆分配", true),
  webItem("streamTtftMs", "4路流式首字上屏 TTFT", "#0f7b6c", (v) => v.toFixed(1) + " ms"),
  webItem("streamScriptMs", "4路流式 JS 脚本耗时", "#0f7b6c", (v) => v.toFixed(0) + " ms"),
  webItem("streamHeapPeakMB", "4路流式 JS 堆峰值", "#c47f17", (v) => v.toFixed(2) + " MB"),
  webItem("bootDomNodes", "首屏 DOM 节点数", "#c47f17", (v) => Math.round(v).toLocaleString("zh-CN")),
  idxItem("perfIdx", "性能总指数", "#0f7b6c"),
  idxItem("memIdx", "后端内存指数", "#84259c"),
  idxItem("memWorstRatio", "后端内存最差单项", "#c44536"),
];

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const measurePillWidth = (text) => Math.ceil([...String(text)].reduce((w, ch) => w + (ch.charCodeAt(0) > 127 ? 11.2 : 6.4), 0)) + 32;
const onClickAll = (root, sel, fn) => root.querySelectorAll(sel).forEach((el) => el.addEventListener("click", (e) => fn(el, e)));

function fmtDate(ts, withTime = false) {
  if (!ts) return "";
  const d = new Date(ts * 1000), p = (n) => String(n).padStart(2, "0");
  const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
}

function avatarHtml(authorId, cls = "") {
  const a = AUTHOR_MAP[authorId] || { name: authorId, color: "#666", initials: "?", avatar: "", handle: "" };
  const img = a.avatar ? `<img src="${a.avatar}" alt="${escapeHtml(a.name)}" loading="lazy" onerror="this.remove()" />` : "";
  return `<span class="av ${cls}" style="background:${a.color}" title="${escapeHtml(a.name)} (${escapeHtml(a.handle)})">${escapeHtml(a.initials)}${img}</span>`;
}

function deltaBadge(metric, delta) {
  if (delta == null || Number.isNaN(delta)) return `<span class="badge badge-neutral mono">—</span>`;
  if (Math.abs(delta) < 1e-6) return `<span class="badge badge-neutral mono">0</span>`;
  const cls = metric.neutral ? "badge-neutral"
    : metric.higherIsWorse ? (delta > 0 ? "badge-red" : "badge-green")
    : metric.higherIsGood ? (delta > 0 ? "badge-green" : "badge-red")
    : (delta > 0 ? "badge-blue" : "badge-green");
  return `<span class="badge ${cls} mono">${metric.fmtDelta(delta)}</span>`;
}

function getWindowCommits() {
  const all = DATA.commits;
  return state.range === "all" ? all : all.slice(Math.max(0, all.length - parseInt(state.range, 10)));
}

function buildXScale(list, padL, innerW) {
  const n = list.length;
  if (n <= 1) return () => padL + innerW / 2;
  if (state.axis === "commit") return (_c, idx) => padL + (idx / (n - 1)) * innerW;
  const t0 = list[0].ts, span = Math.max(1, list[n - 1].ts - t0);
  return (c) => padL + ((c.ts - t0) / span) * innerW;
}

// --- author-run-pins:start ---
function findPrevMeasuredIn(commits, beforeIdx, key) {
  for (let i = Math.min(beforeIdx, commits.length - 1); i >= 0; i--) {
    if (commits[i][key] != null) return commits[i];
  }
  return null;
}

function pinLabelForRun(m, item, a) {
  const endVal = item.c[m.key];
  let deltaText;
  if (item.delta == null) deltaText = m.fmtShort ? m.fmtShort(endVal) : String(endVal);
  else if (Math.abs(item.delta) < 1e-6) deltaText = "0";
  else if (m.key === "total") {
    const d = item.delta;
    deltaText = Math.abs(d) >= 1000 ? `${d > 0 ? "+" : ""}${(d / 1000).toFixed(1)}k` : `${d > 0 ? "+" : ""}${Math.round(d)}`;
  } else deltaText = m.fmtDelta(item.delta);

  const isGood = item.delta != null && Math.abs(item.delta) > 1e-6
    ? (m.higherIsGood ? item.delta > 0 : item.delta < 0)
    : false;
  return { text: `${a.name} ${deltaText}`, deltaText, isGood };
}

function buildAuthorRunPins(list, allCommits, m, xAt, ySpan, authorFilter = null) {
  if (!list?.length) return [];
  const runs = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i].a;
    if (!runs.length || runs.at(-1).authorId !== a) runs.push({ authorId: a, localStart: i, localEnd: i, count: 1 });
    else { runs.at(-1).localEnd = i; runs.at(-1).count++; }
  }
  const span = Math.max(1e-6, ySpan || 1), pins = [];
  for (const run of runs) {
    if (authorFilter && run.authorId !== authorFilter) continue;
    let anchorLocalIdx = -1;
    for (let j = run.localEnd; j >= run.localStart; j--) if (list[j][m.key] != null) { anchorLocalIdx = j; break; }
    if (anchorLocalIdx < 0) continue;

    const endCommit = list[anchorLocalIdx];
    const baseGlobalIdx = list[run.localStart].i - 2;
    const baseCommit = baseGlobalIdx < 0 ? null
      : m.sparse ? findPrevMeasuredIn(allCommits, baseGlobalIdx, m.key)
      : (baseGlobalIdx < allCommits.length ? allCommits[baseGlobalIdx] : null);
    const endVal = endCommit[m.key], baseVal = baseCommit ? baseCommit[m.key] : null;
    const delta = baseVal != null && endVal != null ? Number((endVal - baseVal).toFixed(2)) : null;
    const score = (delta != null ? Math.abs(delta) / span : 0.35) + (run.count / Math.max(1, list.length)) * 0.4 + (run.localEnd === list.length - 1 ? 0.08 : 0);

    pins.push({
      authorId: run.authorId, localStart: run.localStart, localEnd: run.localEnd, anchorLocalIdx, count: run.count,
      c: endCommit, startCommit: list[run.localStart], baseCommit, baseGlobalIdx, endGlobalIdx: endCommit.i - 1,
      delta, score, x: xAt(endCommit, anchorLocalIdx),
    });
  }
  return pins;
}

function layoutAvatarPins(pins, ptByLocal, m, authorMap, padL, W, padR, measureFn) {
  const candidates = [];
  for (const p of pins) {
    const pt = ptByLocal[p.anchorLocalIdx];
    if (!pt || pt.y == null) continue;
    const a = authorMap[p.authorId] || { name: p.authorId, color: "#666", initials: "?", avatar: "" };
    const { text: valLabel, deltaText, isGood } = pinLabelForRun(m, p, a);
    const pillW = Math.max(76, measureFn(valLabel));
    const pillX = Math.max(padL + 2, Math.min(W - padR - 2 - pillW, pt.x - pillW / 2));
    candidates.push({ p, a, pt, valLabel, deltaText, isGood, pillW, pillX, mode: "dot" });
  }
  const placedPills = [];
  for (const item of [...candidates].sort((u, v) => v.p.score - u.p.score || v.p.anchorLocalIdx - u.p.anchorLocalIdx)) {
    const x0 = item.pillX - 4, x1 = item.pillX + item.pillW + 4;
    if (item.pillW <= Math.max(0, W - padL - padR - 4) && !placedPills.some(([b0, b1]) => !(x1 < b0 || x0 > b1))) {
      item.mode = "pill";
      placedPills.push([x0, x1]);
    }
  }
  return candidates.sort((u, v) => u.p.anchorLocalIdx - v.p.anchorLocalIdx);
}
// --- author-run-pins:end ---

function renderHeader() {
  const repoUrl = `https://github.com/${DATA.repo}`, latest = DATA.commits.at(-1);
  document.getElementById("brandMeta").innerHTML = `<a href="${repoUrl}" target="_blank" rel="noopener">${escapeHtml(DATA.repo)}</a><span>·</span><span>${DATA.commits.length} commits</span><span>·</span><span>更新于 ${fmtDate(DATA.generatedAt, true)}</span>`;
  const repoBtn = document.getElementById("repoLinkBtn");
  if (repoBtn) repoBtn.href = repoUrl;

  const chip = document.getElementById("healthChip");
  if (chip && latest) {
    const over = latest.complexity >= 1.8;
    chip.classList.toggle("is-warn", over);
    chip.innerHTML = `<span class="health-chip-dot"></span>${over ? `警戒 · ${latest.complexity.toFixed(2)}x` : `状态健康 · ${latest.complexity.toFixed(2)}x / 1.80x`}`;
  }
  const footer = document.getElementById("siteFooter");
  if (footer && latest) {
    footer.innerHTML = `<div class="footer-brand"><img src="./icon-192.png" alt="" onerror="this.src='./favicon.svg';this.onerror=null;" /><span>猫咖防腐化监控 · 每次提交自动采样与棘轮守门</span></div><div class="mono">main @ ${latest.h} · ${DATA.commits.length} commits · ${DATA.ciMeasuredCount} CI 实测</div>`;
  }

  const el = document.getElementById("globalAuthors");
  el.innerHTML = DATA.authors.map((a) => `
    <button class="avatar-btn ${state.authorFilter === null || state.authorFilter === a.id ? "is-active" : ""}" data-author="${a.id}" title="${escapeHtml(a.name)} (${escapeHtml(a.handle)}) · 点击筛选">
      ${avatarHtml(a.id)}<span class="av-dot" style="background:${a.color}"></span>
    </button>`).join("");
  onClickAll(el, "[data-author]", (btn) => { state.authorFilter = state.authorFilter === btn.dataset.author ? null : btn.dataset.author; renderAll(); });

  const isDark = document.documentElement.dataset.theme === "dark";
  document.getElementById("themeColorMeta")?.setAttribute("content", isDark ? "#100f0e" : "#1b1917");
  document.getElementById("themeBtn").innerHTML = isDark
    ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`
    : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
}

function renderPerfDeltaPill(oldVal, newVal) {
  if (oldVal == null || newVal == null || !oldVal) return `<span class="perf-delta-pill perf-delta-flat num">—</span>`;
  const pct = ((newVal - oldVal) / oldVal) * 100;
  if (Math.abs(pct) < 0.5) return `<span class="perf-delta-pill perf-delta-flat num">0.0%</span>`;
  return `<span class="perf-delta-pill ${pct < 0 ? "perf-delta-good" : "perf-delta-bad"} num">${signOf(pct)}${pct.toFixed(1)}%</span>`;
}
const fmtBenchNs = (ns) => (!ns ? "—" : ns >= 1e6 ? (ns / 1e6).toFixed(2) + " ms" : ns >= 1e3 ? (ns / 1e3).toFixed(1) + " µs" : Math.round(ns) + " ns");
const fmtBenchBytes = (b) => (b == null ? "—" : b >= 1048576 ? (b / 1048576).toFixed(2) + " MB" : b >= 1024 ? (b / 1024).toFixed(1) + " KB" : Math.round(b) + " B");

function buildPerfTrendSVG(records, item, fromIdx, toIdx) {
  const ptsData = records.map((r, idx) => ({ idx, r, v: item.read(r) })).filter((p) => p.v !== null);
  if (!ptsData.length) return `<div class="perf-empty-card">当前采样集暂缺「${escapeHtml(item.name)}」数据</div>`;
  const W = 760, H = 296, pad = { t: 34, r: 22, b: 34, l: 58 }, plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
  let minV = Math.min(...ptsData.map((p) => p.v)), maxV = Math.max(...ptsData.map((p) => p.v));
  if (minV === maxV) { minV *= 0.8; maxV = maxV * 1.2 || 1; }
  const span = maxV - minV;
  minV = Math.max(0, minV - span * 0.14); maxV += span * 0.14;

  const minTs = ptsData[0].r.ts || 0, maxTs = ptsData.at(-1).r.ts || minTs + 1;
  const xAt = (p, pos) => ptsData.length === 1 ? pad.l + plotW / 2
    : state.axis === "time" && maxTs > minTs ? pad.l + (((p.r.ts || minTs) - minTs) / (maxTs - minTs)) * plotW
    : pad.l + (pos / (ptsData.length - 1)) * plotW;
  const yAt = (v) => pad.t + plotH - ((v - minV) / (maxV - minV || 1)) * plotH;

  let grid = "";
  for (let g = 0; g <= 4; g++) {
    const val = minV + ((maxV - minV) * g) / 4, y = yAt(val);
    grid += `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="var(--grid-line)" stroke-width="1" />` +
      `<text x="${pad.l - 8}" y="${y + 4}" text-anchor="end" fill="var(--axis-ink)" font-size="11" class="num">${escapeHtml(item.fmt(val))}</text>`;
  }
  const coords = ptsData.map((p, pos) => ({ ...p, x: xAt(p, pos), y: yAt(p.v) }));
  const fromPt = coords.find((c) => c.idx === fromIdx), toPt = coords.find((c) => c.idx === toIdx);
  const shade = fromPt && toPt && fromPt !== toPt
    ? `<rect x="${Math.min(fromPt.x, toPt.x)}" y="${pad.t}" width="${Math.max(4, Math.abs(toPt.x - fromPt.x))}" height="${plotH}" fill="${item.color}" fill-opacity="0.08" rx="4" />` : "";
  const lineD = coords.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaD = coords.length > 1 ? `${lineD} L${coords.at(-1).x.toFixed(1)},${pad.t + plotH} L${coords[0].x.toFixed(1)},${pad.t + plotH} Z` : "";

  const labelStep = Math.max(1, Math.ceil(coords.length / 8));
  let labels = "", markers = "";
  coords.forEach((p, pos) => {
    const isTo = p.idx === toIdx, isFrom = p.idx === fromIdx;
    const lbl = state.axis === "commit" ? (p.r.tag || p.r.hash.slice(0, 7)) : fmtDate(p.r.ts);
    if (pos % labelStep === 0 || pos === coords.length - 1 || isTo) {
      labels += `<text x="${p.x}" y="${H - 9}" text-anchor="middle" fill="${isTo ? "var(--ink-strong)" : "var(--axis-ink)"}" font-size="11" font-weight="${isTo ? 600 : 400}" class="mono">${escapeHtml(lbl)}</text>`;
    }
    if (isTo) markers += `<line x1="${p.x}" y1="${pad.t}" x2="${p.x}" y2="${pad.t + plotH}" stroke="var(--crosshair)" stroke-dasharray="3 3" />`;
    markers += `<circle data-perf-node="${p.idx}" cx="${p.x}" cy="${p.y}" r="${isTo ? 5.5 : isFrom ? 4.5 : 3.5}" fill="var(--card)" stroke="${item.color}" stroke-width="${isTo ? 2.6 : 2}" style="cursor:pointer" />` +
      `<rect data-perf-node="${p.idx}" x="${p.x - 24}" y="${pad.t}" width="48" height="${plotH}" fill="transparent" style="cursor:pointer" />`;
    if (p.r.tag && (isTo || isFrom || coords.length <= 10)) {
      const tw = Math.max(46, p.r.tag.length * 7 + 16);
      const tx = Math.min(W - pad.r - tw / 2 - 2, Math.max(pad.l + tw / 2 + 4, p.x));
      markers += `<g transform="translate(${tx.toFixed(1)}, ${Math.max(16, p.y - 16).toFixed(1)})"><rect x="${-tw / 2}" y="-10" width="${tw}" height="18" rx="9" fill="var(--card)" stroke="var(--hairline)" /><text y="2.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${item.color}">${escapeHtml(p.r.tag)}</text></g>`;
    }
  });
  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" style="height:${H}px">
      <defs>
        <linearGradient id="perfGradMain" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${item.color}" stop-opacity="0.18" />
          <stop offset="100%" stop-color="${item.color}" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${grid}${shade}
      ${areaD ? `<path d="${areaD}" fill="url(#perfGradMain)" />` : ""}
      ${coords.length > 1 ? `<path d="${lineD}" fill="none" stroke="${item.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />` : ""}
      ${labels}${markers}
    </svg>`;
}

const emptyCard = (title, body) => `<div class="card perf-empty-card"><div style="font-size:15px;font-weight:600;color:var(--ink-strong);margin-bottom:6px">${title}</div><div style="font-size:13px">${body}</div></div>`;

function renderPerfCabin() {
  const host = document.getElementById("perfCabin");
  const records = Array.isArray(DATA.benchHistory) ? DATA.benchHistory : [];
  if (!records.length) { host.innerHTML = emptyCard("尚未采集到性能基准历史", "在仓库执行 <code>make bench-record</code>。"); return; }

  if (state.perfToIdx < 0 || state.perfToIdx >= records.length) state.perfToIdx = records.length - 1;
  if (state.perfFromIdx < 0 || state.perfFromIdx >= records.length) state.perfFromIdx = 0;
  const fromC = records[state.perfFromIdx], toC = records[state.perfToIdx];
  const hasWeb = records.some((r) => r.web && Object.keys(r.web).length > 0);
  const fwdDir = state.perfToIdx >= state.perfFromIdx ? 1 : -1;

  const resolvePair = (getter) => {
    let ov = getter(records[state.perfFromIdx]);
    if (ov === null) {
      for (let i = state.perfFromIdx + fwdDir; fwdDir > 0 ? i <= state.perfToIdx : i >= state.perfToIdx; i += fwdDir) {
        if ((ov = getter(records[i])) !== null) break;
      }
    }
    let nv = getter(records[state.perfToIdx]);
    if (nv === null) for (let i = state.perfToIdx - 1; i >= 0; i--) if ((nv = getter(records[i])) !== null) break;
    return { ov, nv };
  };
  const resolveRec = (idx, pred, dir = -1) => {
    if (pred(records[idx])) return records[idx];
    for (let i = idx + dir; i >= 0 && i < records.length; i += dir) if (pred(records[i])) return records[i];
    return records[idx];
  };

  const hasGoObj = (r) => r.go && Object.keys(r.go).length > 0, hasWebObj = (r) => r.web && Object.keys(r.web).length > 0;
  const fromGoRec = resolveRec(state.perfFromIdx, hasGoObj, fwdDir), toGoRec = resolveRec(state.perfToIdx, hasGoObj, -1);
  const fromWebRec = resolveRec(state.perfFromIdx, hasWebObj, fwdDir), toWebRec = resolveRec(state.perfToIdx, hasWebObj, -1);
  const numPair = (fn) => resolvePair((r) => { const v = fn(r); return typeof v === "number" ? v : null; });
  const pIdxPair = numPair((r) => r.perfIdx), mIdxPair = numPair((r) => r.memIdx), mWorstPair = numPair((r) => r.memWorstRatio);
  const ttftPair = numPair((r) => r.web?.streamTtftMs), domPair = numPair((r) => r.web?.bootDomNodes);
  const worstMemAlert = Array.isArray(toC.memRegressions) && toC.memRegressions.length ? toC.memRegressions[0] : null;
  const goMeasuredCount = records.filter(hasGoObj).length, webMeasuredCount = records.filter(hasWebObj).length;
  const webIsCarried = hasWeb && toWebRec && toWebRec.hash !== toC.hash;

  const kpiCards = [
    {
      id: "perfIdx", name: "性能总指数", color: "#0f7b6c",
      val: pIdxPair.nv !== null ? pIdxPair.nv.toFixed(2) + "x" : "—", oldV: pIdxPair.ov, newV: pIdxPair.nv,
      sub: pIdxPair.nv !== null ? `Go ${goMeasuredCount}/${records.length} · Web ${webMeasuredCount}/${records.length}` : "等待核心基准",
      pct: pIdxPair.nv !== null ? Math.min(100, pIdxPair.nv * 75) : 0,
    },
    {
      id: worstMemAlert ? "memWorstRatio" : "memIdx",
      name: worstMemAlert ? "后端内存最差单项" : "后端内存指数",
      color: worstMemAlert ? "#c44536" : "#84259c",
      val: worstMemAlert ? `${worstMemAlert.ratio.toFixed(2)}x` : (mIdxPair.nv !== null ? mIdxPair.nv.toFixed(2) + "x" : "—"),
      oldV: worstMemAlert ? mWorstPair.ov : mIdxPair.ov, newV: worstMemAlert ? worstMemAlert.ratio : mIdxPair.nv,
      sub: worstMemAlert
        ? `告警 ${worstMemAlert.key} +${worstMemAlert.deltaPct.toFixed(1)}% · 均值 ${mIdxPair.nv !== null ? mIdxPair.nv.toFixed(2) + "x" : "—"}`
        : (toGoRec.go?.BuildSummary3000Calls ? `用量 ${fmtBenchBytes(toGoRec.go.BuildSummary3000Calls.bytes)} · 列表 ${fmtBenchBytes(toGoRec.go?.ListTopics300?.bytes)}` : "Go 核心热路径分配"),
      pct: Math.min(100, (worstMemAlert ? worstMemAlert.ratio : (mIdxPair.nv ?? 0)) * 75),
    },
    hasWeb && ttftPair.nv !== null
      ? {
          id: "web:streamTtftMs", name: "4路流式首字 TTFT", color: "#2383e2", val: ttftPair.nv.toFixed(1) + " ms",
          oldV: ttftPair.ov, newV: ttftPair.nv, pct: Math.min(100, (ttftPair.nv / 80) * 100),
          sub: `${toWebRec.web?.streamFps != null ? `${toWebRec.web.streamFps} fps` : "fps 未采集"} · P95 ${toWebRec.web?.streamFrameP95Ms ?? "—"} ms · TBT ${toWebRec.web?.streamTbtMs != null ? `${toWebRec.web.streamTbtMs} ms` : "未采集"}${webIsCarried ? ` · 采样自 ${toWebRec.hash}` : ""}`,
        }
      : {
          id: "BuildSummary3000Calls:ns", name: "用量页 3000 条汇总", color: "#2383e2", val: fmtBenchNs(toGoRec.go?.BuildSummary3000Calls?.ns),
          oldV: fromGoRec.go?.BuildSummary3000Calls?.ns ?? null, newV: toGoRec.go?.BuildSummary3000Calls?.ns ?? null,
          sub: `${(toGoRec.go?.BuildSummary3000Calls?.allocs || 0).toLocaleString("zh-CN")} allocs/op`,
          pct: Math.min(100, ((toGoRec.go?.BuildSummary3000Calls?.ns || 0) / 60e6) * 100),
        },
    hasWeb && domPair.nv !== null
      ? {
          id: "web:bootDomNodes", name: "首屏 DOM / 流式堆峰", color: "#c47f17", val: Math.round(domPair.nv).toLocaleString("zh-CN"),
          oldV: domPair.ov, newV: domPair.nv, pct: Math.min(100, (domPair.nv / 15000) * 100),
          sub: `流式堆峰 ${toWebRec.web?.streamHeapPeakMB ?? "—"} MB · 空转 ${toWebRec.web?.idleScriptMs ?? "—"} ms`,
        }
      : {
          id: "ACPParserLongReply:ns", name: "ACP 2.8MB 长回复解析", color: "#c47f17", val: fmtBenchNs(toGoRec.go?.ACPParserLongReply?.ns),
          oldV: fromGoRec.go?.ACPParserLongReply?.ns ?? null, newV: toGoRec.go?.ACPParserLongReply?.ns ?? null,
          sub: `${fmtBenchBytes(toGoRec.go?.ACPParserLongReply?.bytes)} · ${toGoRec.go?.ACPParserLongReply?.mbps ?? "—"} MB/s`,
          pct: Math.min(100, ((toGoRec.go?.ACPParserLongReply?.ns || 0) / 25e6) * 100),
        },
  ];

  const activeItem = PERF_ITEMS.find((x) => x.id === state.perfMetric) || PERF_ITEMS[0];
  const pickIndices = records.length <= 5 ? records.map((_, i) => i)
    : [...new Set([0, Math.floor(records.length / 2), records.length - 3, records.length - 2, records.length - 1])].filter((i) => i >= 0 && i < records.length);

  const magpieHtml = ["后端 CPU", "后端内存", ...(hasWeb ? ["前端体感"] : [])].map((g) => {
    const rows = PERF_ITEMS.filter((it) => it.group === g).map((it) => {
      const { ov, nv } = resolvePair(it.read);
      if (ov === null && nv === null) return "";
      const pct = ov && nv !== null ? ((nv - ov) / ov) * 100 : null;
      const ratio = ov && nv !== null ? Math.min(100, Math.max(3, (nv / ov) * 100)) : 100;
      const pctCls = pct === null || Math.abs(pct) < 0.5 ? "color:var(--ink-3)" : pct < 0 ? "color:var(--green-ink)" : "color:var(--danger-ink)";
      return `
        <div class="magpie-row ${state.perfMetric === it.id ? "is-active" : ""}" data-perf-metric="${it.id}">
          <span class="magpie-name">${escapeHtml(it.name)}</span>
          <div class="magpie-track"><div class="magpie-fill ${pct !== null && pct > 1.5 ? "is-regressed" : ""}" style="width:${ratio.toFixed(1)}%"></div></div>
          <span class="magpie-nums mono">${ov !== null ? escapeHtml(it.fmt(ov)) : "—"} → <strong>${nv !== null ? escapeHtml(it.fmt(nv)) : "—"}</strong></span>
          <span class="magpie-pct num" style="${pctCls}">${pct === null ? "—" : `${signOf(pct)}${pct.toFixed(1)}%`}</span>
        </div>`;
    }).filter(Boolean).join("");
    return rows ? `<div class="magpie-group-title">${g}</div>${rows}` : "";
  }).join("");

  const goKeys = Object.keys(toGoRec.go || {});
  const goRowsHtml = goKeys.map((k) => {
    const cur = toGoRec.go[k], prev = fromGoRec.go?.[k], metricId = `${k}:ns`;
    const attrs = PERF_ITEMS.some((x) => x.id === metricId) ? `data-perf-metric="${metricId}" style="cursor:pointer"` : "";
    return `
      <div class="clean-row" ${attrs}>
        <div class="file-main"><span class="file-path">${escapeHtml(k)}</span></div>
        <span class="mono" style="font-size:12px;color:var(--ink-strong)">${fmtBenchNs(cur.ns)}</span>
        <span class="mono" style="font-size:12px;color:var(--ink-2);min-width:68px;text-align:right">${fmtBenchBytes(cur.bytes)}</span>
        ${renderPerfDeltaPill(prev?.ns ?? null, cur.ns)}
      </div>`;
  }).join("");

  const WEB_ROW_SPECS = [
    ["冷启到可交互", "bootInteractiveMs", " ms"], ["重话题切换（5次中位数）", "topicSwitchMedianMs", " ms"],
    ["4路流式首字 TTFT", "streamTtftMs", " ms"], ["4路流式 JS 脚本耗时", "streamScriptMs", " ms"],
    ["4路流式 JS 堆峰值", "streamHeapPeakMB", " MB"], ["流式结束后堆内存 (GC)", "streamHeapAfterGcMB", " MB"],
    ["首屏 DOM 节点数", "bootDomNodes", ""],
  ];
  const webCardRows = hasWeb && hasWebObj(toWebRec)
    ? WEB_ROW_SPECS.map(([label, key, unit]) => {
        const ov = fromWebRec.web?.[key], nv = toWebRec.web[key];
        const valStr = typeof nv === "number" ? (unit ? `${nv}${unit}` : Math.round(nv).toLocaleString("zh-CN")) : "—";
        return `<div class="clean-row"><span style="flex:1;min-width:0;font-size:12.5px;color:var(--ink-strong)">${label}</span><span class="mono" style="font-size:12.5px;font-weight:600;color:var(--ink-strong)">${valStr}</span>${renderPerfDeltaPill(typeof ov === "number" ? ov : null, typeof nv === "number" ? nv : null)}</div>`;
      }).join("")
    : `<div class="perf-empty-card" style="padding:18px 8px">尚未采集前端基准（Web ${webMeasuredCount}/${records.length}）。可在本地运行 <code>make bench-record RUN_WEB=1</code>。</div>`;

  const curActiveVal = activeItem.read(toC);
  const pickerRow = (label, attr, curIdx, cls) => `<div class="perf-commit-row"><span class="perf-commit-row-label">${label}</span>${pickIndices.map((i) => `<button class="perf-commit-pill ${curIdx === i ? cls : ""}" ${attr}="${i}">${escapeHtml(records[i].tag || records[i].hash.slice(0, 7))}</button>`).join("")}</div>`;

  host.innerHTML = `
    <div class="perf-kpi-strip">${kpiCards.map((k) => `
      <button class="perf-kpi-tile ${state.perfMetric === k.id ? "is-selected" : ""}" data-perf-metric="${k.id}">
        <div class="perf-kpi-head"><span class="perf-kpi-name"><span class="perf-kpi-dot" style="background:${k.color}"></span>${k.name}</span>${renderPerfDeltaPill(k.oldV, k.newV)}</div>
        <div class="perf-kpi-val num">${k.val}</div><div class="perf-kpi-sub">${escapeHtml(k.sub)}</div>
        <div class="perf-kpi-meter"><div class="perf-kpi-meter-fill" style="width:${k.pct.toFixed(0)}%;background:${k.color}"></div></div>
      </button>`).join("")}</div>
    <div class="grid-perf-main">
      <div class="card chart-card" style="margin-bottom:0">
        <div class="chart-toolbar"><div class="chart-title-wrap"><span class="chart-title">${escapeHtml(activeItem.name)} · 演化趋势</span><span class="chart-subtitle">对比区间 ${escapeHtml(fromC.tag || fromC.hash)} → ${escapeHtml(toC.tag || toC.hash)} · 点击节点切换目标</span></div></div>
        <div class="chart-stage">${buildPerfTrendSVG(records, activeItem, state.perfFromIdx, state.perfToIdx)}</div>
        <div class="inspector-bar">
          <span class="insp-title"><span class="badge badge-blue mono">${escapeHtml(toC.hash)}</span>${toC.tag ? `<span class="badge badge-green">${escapeHtml(toC.tag)}</span>` : ""}<span>${escapeHtml(toC.msg || "性能基准采样")}</span></span>
          <span class="mono" style="font-size:12px;color:var(--ink-2)">${escapeHtml(toC.env || "")}${curActiveVal !== null ? ` · 当前 <strong style="color:var(--ink-strong)">${escapeHtml(activeItem.fmt(curActiveVal))}</strong>` : ""}</span>
        </div>
      </div>
      <div class="card card-pad">
        <div class="section-head"><span class="section-title">区间前后实测对比</span><span class="section-sub">点击任意行切左侧趋势</span></div>
        <div class="perf-commit-picker">${pickerRow("基准", "data-perf-from", state.perfFromIdx, "is-from")}${pickerRow("目标", "data-perf-to", state.perfToIdx, "is-to")}</div>
        ${magpieHtml}
      </div>
    </div>
    <div class="grid-2">
      <div class="card card-pad"><div class="section-head"><span class="section-title">Go 核心热路径明细（${goKeys.length} 项）</span><span class="section-sub mono">${escapeHtml(toC.hash)} · ${escapeHtml(toC.env || "Go benchmem")}</span></div><div class="clean-list">${goRowsHtml || `<div class="perf-empty-card" style="padding:16px">无 Go 基准项</div>`}</div></div>
      <div class="card card-pad"><div class="section-head"><span class="section-title">前端渲染体感明细（Chrome CDP）</span><span class="section-sub mono">Web ${webMeasuredCount}/${records.length}${webIsCarried ? ` · 采样自 ${escapeHtml(toWebRec.hash)}` : ""}</span></div><div class="clean-list">${webCardRows}</div></div>
    </div>`;

  onClickAll(host, "[data-perf-metric]", (el) => { state.perfMetric = el.dataset.perfMetric; renderPerfCabin(); });
  onClickAll(host, "[data-perf-from]", (el) => { state.perfFromIdx = Number(el.dataset.perfFrom); renderPerfCabin(); });
  onClickAll(host, "[data-perf-to], [data-perf-node]", (el) => { state.perfToIdx = Number(el.dataset.perfTo ?? el.dataset.perfNode); renderPerfCabin(); });
}

function renderEvoPathHtml(filePath) {
  const parts = String(filePath || "").split("/"), file = parts.pop() || "", dir = parts.length ? parts.join("/") + "/" : "";
  return `<span class="evo-path-wrap mono" title="${escapeHtml(filePath)}">${dir ? `<span class="evo-path-dir">${escapeHtml(dir)}</span>` : ""}<span class="evo-path-file">${escapeHtml(file)}</span></span>`;
}

function renderEvoCabin() {
  const host = document.getElementById("evoCabin");
  if (!host) return;
  const rsi = DATA.rsi, latest = (DATA.commits || []).at(-1) || {};
  const commitRef = latest.hash || "main", blobBase = `https://github.com/${DATA.repo || "zts212653/clowder-ai"}/blob/${commitRef}`;
  if (!rsi) { host.innerHTML = emptyCard("进化闭环摘要尚未生成", "在本地运行 <code>node scripts/health/collect.mjs</code>。"); return; }

  const r = rsi.ratchet || {}, meta = rsi.meta || {};
  const targets = Array.isArray(rsi.targets) ? rsi.targets : [], hotspots = Array.isArray(rsi.fixHotspots) ? rsi.fixHotspots : [], rFiles = Array.isArray(r.files) ? r.files : [];
  const quietMsg = (txt) => `<div style="font-size:12.5px;color:var(--ink-3);padding:10px 0">${txt}</div>`;

  const fileRowsHtml = rFiles.length
    ? rFiles.map((f) => {
        const pct = f.limit > 0 ? Math.min(100, Math.round((f.loc / f.limit) * 100)) : 100;
        const cls = f.headroom <= 0 ? "is-over" : f.headroom <= 15 ? "is-tight" : "";
        return `
          <div class="clean-row evo-row">
            <a class="evo-row-main" href="${blobBase}/${encodeURI(f.path)}" target="_blank" rel="noopener">${renderEvoPathHtml(f.path)}</a>
            <div class="evo-row-meta">
              <div class="evo-headroom-bar" title="${pct}% (${f.loc}/${f.limit})"><div class="evo-headroom-fill ${cls}" style="width:${pct}%"></div></div>
              <span class="mono" style="font-size:12px;color:var(--ink-2);min-width:86px;text-align:right;font-variant-numeric:tabular-nums">${f.loc.toLocaleString("zh-CN")}/${f.limit.toLocaleString("zh-CN")}</span>
              <span class="badge ${f.headroom <= 0 ? "badge-red" : f.headroom <= 15 ? "badge-amber" : "badge-green"} mono" style="min-width:68px;justify-content:center">${f.headroom <= 0 ? `超 ${Math.abs(f.headroom)} 行` : `余 ${f.headroom} 行`}</span>
            </div>
          </div>`;
      }).join("")
    : quietMsg("当前无超长豁免文件 🎉");

  const kindBadge = { monolith: ["badge-amber", "豁免紧绷"], rework_hotspot: ["badge-blue", "高频修复"], duplicate: ["badge-purple", "相似重复"] };
  const targetRowsHtml = targets.length
    ? targets.map((t) => {
        const [bCls, bLabel] = kindBadge[t.kind] || ["badge-blue", t.kind || "靶点"];
        return `
          <div class="clean-row evo-row">
            <span class="badge ${bCls}" style="flex-shrink:0">${bLabel}</span>
            <a class="evo-row-main" href="${blobBase}/${encodeURI(t.path)}${t.line > 1 ? `#L${t.line}` : ""}" target="_blank" rel="noopener">
              ${renderEvoPathHtml(t.path)}
              <div style="font-size:11.5px;color:var(--ink-3);margin-top:1px">${escapeHtml(t.reason || "")}</div>
            </a>
            <div class="evo-row-meta">
              <span class="mono" style="font-size:12px;color:var(--ink-strong);text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(t.metric || "")}</span>
            </div>
          </div>`;
      }).join("")
    : quietMsg("暂无明显进化靶点");

  const targetPaths = new Set(targets.map((t) => t.path));
  const displayHotspots = hotspots.filter((h) => !targetPaths.has(h.path));
  const hotspotRowsHtml = (displayHotspots.length ? displayHotspots : hotspots.slice(0, 5)).map((h) => `
    <div class="clean-row evo-row">
      <a class="evo-row-main" href="${blobBase}/${encodeURI(h.path)}" target="_blank" rel="noopener">${renderEvoPathHtml(h.path)}</a>
      <div class="evo-row-meta">
        <span class="mono" style="font-size:12px;color:var(--ink-strong);min-width:62px;text-align:right;font-variant-numeric:tabular-nums">修复 ${h.fixCount} 次</span>
        <span class="mono" style="font-size:11.5px;color:var(--ink-3);min-width:54px;text-align:right;font-variant-numeric:tabular-nums">共改 ${h.totalCount}</span>
        <span class="mono" style="font-size:11.5px;color:var(--ink-3);min-width:56px;text-align:right;font-variant-numeric:tabular-nums">${(h.loc || 0).toLocaleString("zh-CN")} 行</span>
      </div>
    </div>`
  ).join("") || quietMsg("近 100 次提交无高频修复聚集");

  const statCards = [
    ["豁免文件已毕业", r.graduated ?? 0, `当前豁免中 ${r.exemptFiles ?? 0} 份`],
    ["巨石文件 ≥1k", r.monoliths ?? 0, `余量 ≤5 行：${r.headroomZero ?? 0} 份`],
    ["历史棘轮更新", r.tightenCount100 ?? 0, `业务债务上限 ${r.maxCodeDebtMarkers ?? 0}`],
    ["守卫规则 / 复盘", `${meta.guardRules ?? 0} / ${meta.postmortems ?? 0}`, "check.mjs + Guard · postmortem"],
    ["Web 基准覆盖率", `${meta.webBenchCoverage ?? 0}%`, meta.benchTotal > 0 ? `${meta.webBenchCount ?? 0}/${meta.benchTotal} (${meta.webBenchCoverage ?? 0}%)` : "0/0"],
  ];

  host.innerHTML = `
    <div class="evo-summary-grid">${statCards.map(([label, val, sub]) => `<div class="evo-stat-card"><div class="evo-stat-label">${label}</div><div class="evo-stat-val">${val}</div><div class="evo-stat-sub">${sub}</div></div>`).join("")}</div>
    <div class="grid-2" style="margin-bottom:14px">
      <div class="card card-pad"><div class="section-head"><span class="section-title">棘轮毕业与豁免余量</span><span class="section-sub mono">缓冲 +${r.fileBuffer ?? 50} 行 · 源码固定 ${escapeHtml(commitRef.slice(0, 7))}</span></div><div class="clean-list">${fileRowsHtml}</div></div>
      <div class="card card-pad"><div class="section-head"><span class="section-title">下一进化靶点 Top ${targets.length}</span><span class="section-sub">确定性只读筛选 · 无综合假总分</span></div><div class="clean-list">${targetRowsHtml}</div></div>
    </div>
    <div class="grid-2">
      <div class="card card-pad"><div class="section-head"><span class="section-title">高频修复热点 Top ${hotspots.length}（近 100 提交）</span><span class="section-sub">仅统计非测试源码</span></div><div class="clean-list">${hotspotRowsHtml}</div></div>
      <div class="card card-pad"><div class="section-head"><span class="section-title">守卫与复盘 · 公私闭环边界</span><span class="section-sub">0 新表 · 物理隔离</span></div>
        <div class="evo-boundary-grid">
          <div class="evo-boundary-box"><div class="evo-boundary-title"><span class="badge badge-green">公开只读真源</span></div><ul class="evo-boundary-list"><li>仓库结构、棘轮水位、公开 CI 与基准趋势</li><li>所有靶点直链对应 commit 源码行号</li><li>不含本机 Token、费用、会话或私有记忆</li></ul></div>
          <div class="evo-boundary-box"><div class="evo-boundary-title"><span class="badge badge-blue">本机零出机 L3 闭环</span></div><ul class="evo-boundary-list"><li>确定性探针低噪筛选（无命中 0 Token）</li><li>命中经 <code>clowder ask</code> 人工拍板后开 worktree</li><li>验收通过后由 <code>make health-ratchet</code> 单向收紧</li></ul></div>
        </div>
      </div>
    </div>`;
}

function renderAll() {
  renderHeader();
  document.querySelectorAll("#cabinSeg [data-cabin]").forEach((b) => {
    const active = b.dataset.cabin === state.cabin;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-selected", String(active));
  });
  const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? "" : "none"; };
  show("structCabin", state.cabin === "struct"); show("perfCabin", state.cabin === "perf"); show("evoCabin", state.cabin === "evo");
  show("rangeSeg", state.cabin === "struct"); show("globalAuthors", state.cabin === "struct");
  if (state.cabin === "perf") { renderPerfCabin(); return; }
  if (state.cabin === "evo") { renderEvoCabin(); return; }

  const list = getWindowCommits(), latest = list.at(-1), first = list[0];
  if (state.selectedIdx < first.i - 1 || state.selectedIdx > latest.i - 1) state.selectedIdx = latest.i - 1;
  const measuredInWindow = list.filter((c) => c.testSec !== null || c.goTestSec !== null || c.webTestSec !== null);
  const latestMeasured = measuredInWindow.at(-1) || null, firstMeasured = measuredInWindow[0] || null;

  const strip = document.getElementById("kpiStrip");
  strip.innerHTML = KPI_METRICS.map((m) => {
    const curVal = m.sparse
      ? (latestMeasured ? (latestMeasured[m.key] ?? latestMeasured.goTestSec ?? latestMeasured.webTestSec ?? null) : null)
      : latest[m.key];
    const diff = m.sparse
      ? (latestMeasured && firstMeasured && latestMeasured !== firstMeasured && latestMeasured[m.key] != null && firstMeasured[m.key] != null ? Number((latestMeasured[m.key] - firstMeasured[m.key]).toFixed(1)) : null)
      : (typeof curVal === "number" && typeof first[m.key] === "number" ? Number((curVal - first[m.key]).toFixed(2)) : null);
    const isSel = state.metric === m.key || (m.key === "complexity" && FACTOR_KEYS.has(state.metric)) || (m.key === "mass20" && CONSERVED_KEYS.has(state.metric) && state.metric !== "churnRate");
    const warn = m.threshold && curVal != null && curVal >= m.threshold;
    const pct = m.threshold && curVal != null ? Math.min(100, Math.max(4, Math.round((Math.max(0, curVal) / m.threshold) * 100))) : 100;
    const railCol = m.threshold && curVal != null ? (warn ? "var(--danger)" : pct >= 78 ? "var(--amber)" : m.color) : m.color;
    return `
      <button class="kpi-tile ${isSel ? "is-selected" : ""} ${state.compare === m.key ? "is-compare" : ""}" data-metric="${m.key}">
        <div class="kpi-head"><span class="kpi-label">${m.name}</span><span style="color:${warn ? "var(--danger)" : m.color};display:inline-flex;">${KPI_ICONS[m.key] || `<span class="kpi-dot" style="background:${warn ? "var(--danger)" : m.color}"></span>`}</span></div>
        <div class="kpi-val-row"><span class="kpi-val num">${m.fmt(curVal)}</span>${deltaBadge(m, diff)}</div>
        <div class="kpi-sub">${m.sub(latest, latestMeasured)}</div>
        <div class="kpi-rail" ${m.threshold && curVal != null ? `title="相对红线 ${m.thresholdLabel}：${pct}%"` : `style="opacity:0.45"`}><div class="kpi-rail-fill" style="width:${pct}%;background:${railCol};opacity:${m.threshold && curVal != null ? 0.78 : 0.25}"></div></div>
      </button>`;
  }).join("");
  onClickAll(strip, ".kpi-sub a", (_a, e) => e.stopPropagation());
  onClickAll(strip, "[data-metric]", (btn, e) => {
    const k = btn.dataset.metric;
    if (state.compare && k === state.compare) state.compare = null;
    else if (e.shiftKey && k !== state.metric) state.compare = k;
    else { if (state.compare === k) state.compare = null; state.metric = k; }
    renderAll();
  });

  const factorBar = document.getElementById("factorBar");
  const activeFactors = FACTOR_KEYS.has(state.metric) ? COMPLEXITY_FACTORS : CONSERVED_KEYS.has(state.metric) ? CONSERVED_FACTORS : null;
  factorBar.classList.toggle("is-show", Boolean(activeFactors));
  if (activeFactors) {
    factorBar.innerHTML = activeFactors.map((f) => `<button class="factor-btn ${state.metric === f.key ? "is-active" : ""}" data-factor="${f.key}"><span>${f.short}</span><span class="factor-val mono">${f.fmt(latest[f.key])}</span></button>`).join("");
    onClickAll(factorBar, "[data-factor]", (btn) => { state.metric = btn.dataset.factor; renderAll(); });
  }

  document.getElementById("toggleAvatars").classList.toggle("is-on", state.showAvatars);
  const cmpBtn = document.getElementById("toggleCompare");
  cmpBtn.classList.toggle("is-on", Boolean(state.compare));
  cmpBtn.innerHTML = state.compare
    ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg> 对比：${ALL_METRICS[state.compare].name}`
    : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg> 叠加对比`;

  const m1 = ALL_METRICS[state.metric], m2 = state.compare ? ALL_METRICS[state.compare] : null;
  document.getElementById("chartTitle").textContent = m2 ? `${m1.name} vs ${m2.name}` : m1.name;
  document.getElementById("chartSub").textContent = m1.desc + (m1.sparse ? ` · 窗口内实测 ${measuredInWindow.length} 次` : "") + (state.authorFilter ? ` · 仅高亮 ${AUTHOR_MAP[state.authorFilter].name}` : "");
  document.getElementById("chartLegend").innerHTML = `<span class="badge badge-neutral" style="gap:5px;"><span class="kpi-dot" style="background:${m1.color}"></span>${m1.name}</span>` +
    (m2 ? `<span class="badge badge-neutral" style="gap:5px;"><span class="kpi-dot" style="background:${m2.color}"></span>${m2.name}（右轴）</span>` : "");

  drawHeroChart(list, m1, m2);
  renderInspector(list);
  renderBottomTables(list);
}

function drawHeroChart(list, m1, m2) {
  const svg = document.getElementById("heroSvg"), stage = document.getElementById("chartStage"), tooltip = document.getElementById("tooltip");
  const W = Math.max(320, stage.clientWidth || 960), H = 328, padL = 58, padR = m2 ? 56 : 24, padT = 46, padB = 34;
  const innerW = W - padL - padR, innerH = H - padT - padB;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const xAt = buildXScale(list, padL, innerW);
  const [gridStroke, axisInk, crossInk, pinBg, pinBorder, inkStrong, greenInk] = ["--grid-line", "--axis-ink", "--crosshair", "--pin-bg", "--pin-border", "--ink-strong", "--green-ink"].map(cssVar);
  const metricValOf = (c, key) => (key === "testSec" ? (c.testSec ?? c.goTestSec ?? c.webTestSec ?? null) : c[key]);
  const valid1 = list.map((c, idx) => ({ idx, c, v: metricValOf(c, m1.key) })).filter((p) => p.v != null);
  if (!valid1.length) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="${axisInk}" font-size="13">当前窗口内暂无 ${m1.name} 实测记录，可切换“全量”查看</text>`;
    return;
  }

  const calcRange = (vals, m) => {
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (m.allowNegative) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (m.threshold) { hi = Math.max(hi, m.threshold * 1.04); lo = Math.min(lo, m.allowNegative ? lo : m.threshold * 0.96); }
    if (lo === hi) { lo -= 0.5; hi += 0.5; }
    const padY = (hi - lo) * 0.13;
    return [m.allowNegative ? lo - padY : Math.max(0, lo - padY), hi + padY];
  };
  const [min1, max1] = calcRange(valid1.map((p) => p.v), m1);
  const y1At = (v) => padT + innerH - ((v - min1) / (max1 - min1)) * innerH;
  const baseLineY1 = m1.allowNegative && min1 < 0 && max1 > 0 ? y1At(0) : padT + innerH;

  const validPts1 = valid1.map((p) => ({ ...p, x: xAt(p.c, p.idx), y: y1At(p.v) }));
  const linePath1 = validPts1.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath1 = `${linePath1} L${validPts1.at(-1).x.toFixed(1)},${baseLineY1.toFixed(1)} L${validPts1[0].x.toFixed(1)},${baseLineY1.toFixed(1)} Z`;
  const ptByLocal = list.map((c, idx) => { const v = metricValOf(c, m1.key); return { x: xAt(c, idx), y: v != null ? y1At(v) : null, c }; });

  let linePath2 = "", min2 = 0, max2 = 1;
  if (m2) {
    const valid2 = list.map((c, idx) => ({ idx, c, v: c[m2.key] })).filter((p) => p.v != null);
    if (valid2.length) {
      [min2, max2] = calcRange(valid2.map((p) => p.v), { allowNegative: m2.allowNegative });
      const y2At = (v) => padT + innerH - ((v - min2) / (max2 - min2)) * innerH;
      linePath2 = valid2.map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.c, p.idx).toFixed(1)},${y2At(p.v).toFixed(1)}`).join(" ");
    }
  }

  let gridHtml = "";
  for (let t = 0; t <= 4; t++) {
    const frac = t / 4, y = padT + innerH * (1 - frac), v = min1 + (max1 - min1) * frac;
    gridHtml += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${gridStroke}" stroke-dasharray="${t === 0 ? "" : "2,3"}" />` +
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${axisInk}" font-size="11" class="mono">${m1.fmtShort(m1.key === "complexity" ? v : Math.round(v))}</text>`;
    if (m2 && linePath2) {
      const v2 = min2 + (max2 - min2) * frac;
      gridHtml += `<text x="${W - padR + 8}" y="${(y + 4).toFixed(1)}" text-anchor="start" fill="${m2.color}" font-size="11" opacity="0.82" class="mono">${m2.fmtShort(m2.key === "complexity" ? v2 : Math.round(v2))}</text>`;
    }
  }

  let xAxisHtml = "";
  const xTicks = W < 520 ? 3 : 6;
  for (let t = 0; t <= xTicks; t++) {
    const idx = Math.round((t / xTicks) * (list.length - 1)), c = list[idx];
    const label = state.axis === "commit" ? `#${c.i} (${fmtDate(c.ts)})` : fmtDate(c.ts, true);
    xAxisHtml += `<text x="${xAt(c, idx).toFixed(1)}" y="${H - 10}" text-anchor="${t === 0 ? "start" : t === xTicks ? "end" : "middle"}" fill="${axisInk}" font-size="11" class="mono">${label}</text>`;
  }

  let threshHtml = "";
  if (m1.allowNegative && min1 < 0 && max1 > 0) {
    threshHtml += `<line x1="${padL}" y1="${y1At(0).toFixed(1)}" x2="${W - padR}" y2="${y1At(0).toFixed(1)}" stroke="${axisInk}" stroke-width="1" stroke-dasharray="3,3" opacity="0.5" />`;
  }
  if (m1.threshold && m1.threshold >= min1 && m1.threshold <= max1) {
    const ty = y1At(m1.threshold);
    threshHtml += `<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#d94343" stroke-width="1.2" stroke-dasharray="5,4" opacity="0.72" /><rect x="${W - padR - 88}" y="${(ty - 19).toFixed(1)}" width="86" height="16" rx="4" fill="rgba(217,67,67,0.12)" /><text x="${W - padR - 45}" y="${(ty - 7).toFixed(1)}" text-anchor="middle" fill="#d94343" font-size="10.5" font-weight="600">${m1.thresholdLabel}</text>`;
  }

  let dotsHtml = "";
  if (m1.sparse) {
    for (const p of validPts1) {
      dotsHtml += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.6" fill="${(AUTHOR_MAP[p.c.a] || { color: m1.color }).color}" stroke="${pinBg}" stroke-width="1.4" opacity="${state.authorFilter && p.c.a !== state.authorFilter ? 0.25 : 1}" />`;
    }
  } else {
    const showAdrMarks = CONSERVED_KEYS.has(m1.key);
    for (let i = 0; i < list.length; i++) {
      const c = list[i], pt = ptByLocal[i];
      if (pt.y === null) continue;
      if (showAdrMarks && c.adrChanged) dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="4.2" fill="#d94343" stroke="${pinBg}" stroke-width="1.5"><title>改动了 AGENTS.md / docs/ADR.md</title></circle>`;
      else if (state.authorFilter && c.a === state.authorFilter) dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.2" fill="${(AUTHOR_MAP[c.a] || { color: "#888" }).color}" stroke="${pinBg}" stroke-width="1.2" />`;
      else if ((i > 0 && m1.higherIsWorse && c[m1.key] < list[i - 1][m1.key] && (m1.key !== "complexity" || list[i - 1].complexity - c.complexity >= 0.02)) || c.net < -300) {
        dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.1" fill="#0f7b6c" stroke="${pinBg}" stroke-width="1.2" />`;
      }
    }
  }

  let defsHtml = `<linearGradient id="aAreaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${m1.color}" stop-opacity="0.16" /><stop offset="100%" stop-color="${m1.color}" stop-opacity="0.01" /></linearGradient>`;
  let pinsHtml = "";
  if (state.showAvatars) {
    const pins = buildAuthorRunPins(list, DATA.commits, m1, xAt, max1 - min1, state.authorFilter);
    const laidOut = layoutAvatarPins(pins, ptByLocal, m1, AUTHOR_MAP, padL, W, padR, measurePillWidth);
    const dotItems = laidOut.filter((it) => it.mode === "dot"), pillItems = laidOut.filter((it) => it.mode === "pill");
    let clipSeq = 0;
    const renderAvatarCircle = (cx, cy, r, a, clipId) => {
      defsHtml += `<clipPath id="${clipId}"><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" /></clipPath>`;
      return `
        <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${a.color}" />
        <text x="${cx.toFixed(1)}" y="${(cy + r * 0.37).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="${r > 8 ? 8.8 : 8.2}" font-weight="600">${escapeHtml(a.initials)}</text>
        ${a.avatar ? `<image href="${a.avatar}" x="${(cx - r).toFixed(1)}" y="${(cy - r).toFixed(1)}" width="${r * 2}" height="${r * 2}" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice" />` : ""}`;
    };
    const metaOf = ({ p, a, deltaText }) => {
      const summary = `${a.name} · 本批 ${p.count > 1 ? `#${p.startCommit.i}–#${p.c.i}（${p.count} 笔）` : `#${p.c.i}（1 笔）`} · ${m1.name} ${deltaText}`;
      return { summary, attrs: `data-gidx="${p.endGlobalIdx}" data-base-gidx="${p.baseGlobalIdx}" data-count="${p.count}" data-run-summary="${escapeHtml(summary)}"` };
    };
    for (const item of dotItems) {
      const { a, pt, isGood } = item, { summary, attrs } = metaOf(item);
      pinsHtml += `<g class="pin-node pin-dot" ${attrs} style="cursor:pointer"><title>${escapeHtml(summary)}</title><circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="10.2" fill="${pinBg}" stroke="${isGood ? "#0f7b6c" : a.color}" stroke-width="1.5" />${renderAvatarCircle(pt.x, pt.y, 8, a, `clip-a-${clipSeq++}`)}</g>`;
    }
    for (const item of pillItems) {
      const { a, pt, valLabel, isGood, pillW, pillX } = item, { summary, attrs } = metaOf(item);
      let pinY = Math.max(19, Math.min(pt.y - 28, padT + innerH - 36));
      for (const d of dotItems) if (d.pt.x >= pillX - 10 && d.pt.x <= pillX + pillW + 10 && Math.abs(pinY - d.pt.y) < 22) pinY = Math.max(14, Math.min(pinY, d.pt.y - 24));
      const ringColor = isGood ? "#0f7b6c" : a.color;
      pinsHtml += `
        <g class="pin-node pin-pill" ${attrs} style="cursor:pointer">
          <title>${escapeHtml(summary)}</title>
          <line x1="${pt.x.toFixed(1)}" y1="${(pinY + 12).toFixed(1)}" x2="${pt.x.toFixed(1)}" y2="${pt.y.toFixed(1)}" stroke="${ringColor}" stroke-width="1" stroke-dasharray="2,2" opacity="0.55" />
          <circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.6" fill="${ringColor}" stroke="${pinBg}" stroke-width="1.5" />
          <rect x="${pillX.toFixed(1)}" y="${(pinY - 12).toFixed(1)}" width="${pillW.toFixed(1)}" height="24" rx="12" fill="${pinBg}" stroke="${pinBorder}" stroke-width="1" />
          ${renderAvatarCircle(pillX + 12, pinY, 9, a, `clip-a-${clipSeq++}`)}
          <text x="${(pillX + 25).toFixed(1)}" y="${(pinY + 3.6).toFixed(1)}" fill="${isGood ? greenInk : inkStrong}" font-size="10.5" font-weight="600" class="num">${escapeHtml(valLabel)}</text>
        </g>`;
    }
  }

  let brushHtml = "";
  if (state.brush) {
    const i0 = Math.max(0, state.brush.startGlobalIdx - (list[0].i - 1)), i1 = Math.min(list.length - 1, state.brush.endGlobalIdx - (list[0].i - 1));
    if (i1 > i0) brushHtml = `<rect x="${xAt(list[i0], i0).toFixed(1)}" y="${padT}" width="${(xAt(list[i1], i1) - xAt(list[i0], i0)).toFixed(1)}" height="${innerH}" fill="rgba(35,131,226,0.10)" stroke="rgba(35,131,226,0.45)" stroke-width="1" rx="3" />`;
  }
  const selPt = ptByLocal[Math.max(0, Math.min(list.length - 1, state.selectedIdx - (list[0].i - 1)))];

  svg.innerHTML = `
    <defs>${defsHtml}</defs>
    ${gridHtml}${xAxisHtml}${threshHtml}${brushHtml}
    <path d="${areaPath1}" fill="url(#aAreaGrad)" />
    <path d="${linePath1}" fill="none" stroke="${m1.color}" stroke-width="2" stroke-linejoin="round" />
    ${linePath2 ? `<path d="${linePath2}" fill="none" stroke="${m2.color}" stroke-width="1.8" stroke-dasharray="4,3" stroke-linejoin="round" opacity="0.88" />` : ""}
    ${dotsHtml}
    <line x1="${selPt.x.toFixed(1)}" y1="${padT}" x2="${selPt.x.toFixed(1)}" y2="${padT + innerH}" stroke="${crossInk}" stroke-width="1" />
    ${selPt.y !== null ? `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="5" fill="${m1.color}" stroke="${pinBg}" stroke-width="2" />` : ""}
    <g id="hoverLayer" style="display:none;pointer-events:none">
      <line id="hoverLine" y1="${padT}" y2="${padT + innerH}" stroke="${crossInk}" stroke-width="1" stroke-dasharray="3,2" />
      <circle id="hoverDot" r="5" fill="${m1.color}" stroke="${pinBg}" stroke-width="2" />
    </g>
    <rect id="dragRect" y="${padT}" height="${innerH}" fill="rgba(35,131,226,0.12)" stroke="rgba(35,131,226,0.5)" stroke-width="1" style="display:none;pointer-events:none" />
    <rect id="hitRect" x="${padL}" y="${padT - 20}" width="${innerW}" height="${innerH + 24}" fill="transparent" style="cursor:crosshair" />
    ${pinsHtml}`;

  onClickAll(svg, ".pin-node", (g, e) => {
    e.stopPropagation();
    const endG = parseInt(g.dataset.gidx, 10), baseG = parseInt(g.dataset.baseGidx, 10);
    state.brush = parseInt(g.dataset.count, 10) > 1 && baseG >= 0 ? { startGlobalIdx: baseG, endGlobalIdx: endG } : null;
    state.selectedIdx = endG;
    renderAll();
  });

  const hit = document.getElementById("hitRect"), hoverLayer = document.getElementById("hoverLayer");
  const hoverLine = document.getElementById("hoverLine"), hoverDot = document.getElementById("hoverDot"), dragRect = document.getElementById("dragRect");
  const findNearest = (clientX) => {
    const rect = svg.getBoundingClientRect(), mx = ((clientX - rect.left) / rect.width) * W;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < ptByLocal.length; i++) {
      if (m1.sparse && ptByLocal[i].y === null) continue;
      const d = Math.abs(ptByLocal[i].x - mx);
      if (d < bestD) { bestD = d; best = i; }
    }
    return { localIdx: best, mx };
  };

  let dragging = false, dragStartLocal = 0;
  hit.addEventListener("mousedown", (e) => {
    dragging = true; dragStartLocal = findNearest(e.clientX).localIdx;
    window.addEventListener("mouseup", (ue) => {
      if (!dragging) return;
      dragging = false; dragRect.style.display = "none";
      const endLocal = findNearest(ue.clientX).localIdx;
      if (Math.abs(endLocal - dragStartLocal) >= 2) {
        const lo = Math.min(dragStartLocal, endLocal), hi = Math.max(dragStartLocal, endLocal);
        state.brush = { startGlobalIdx: list[lo].i - 1, endGlobalIdx: list[hi].i - 1 };
        state.selectedIdx = list[hi].i - 1;
      } else { state.brush = null; state.selectedIdx = list[endLocal].i - 1; }
      renderAll();
    }, { once: true });
  });

  const kvRow = (k, v, style = "") => `<div class="tt-kv"><span class="tt-k">${k}</span><span class="tt-v mono"${style ? ` style="${style}"` : ""}>${v}</span></div>`;
  svg.onmousemove = (e) => {
    const pinEl = e.target?.closest?.(".pin-node");
    const rectSvg = svg.getBoundingClientRect(), mx = ((e.clientX - rectSvg.left) / rectSvg.width) * W;
    if (!pinEl && (mx < padL - 10 || mx > W - padR + 10)) { hoverLayer.style.display = "none"; tooltip.classList.remove("is-show"); return; }
    const localIdx = pinEl ? Math.max(0, Math.min(list.length - 1, parseInt(pinEl.dataset.gidx, 10) - (list[0].i - 1))) : findNearest(e.clientX).localIdx;
    const c = list[localIdx], prev = m1.sparse ? findPrevMeasuredIn(list, localIdx - 1, m1.key) : list[Math.max(0, localIdx - 1)], pt = ptByLocal[localIdx];

    hoverLayer.style.display = "block";
    hoverLine.setAttribute("x1", pt.x); hoverLine.setAttribute("x2", pt.x);
    hoverDot.style.display = pt.y !== null ? "block" : "none";
    if (pt.y !== null) { hoverDot.setAttribute("cx", pt.x); hoverDot.setAttribute("cy", pt.y); }
    if (dragging && Math.abs(localIdx - dragStartLocal) >= 2) {
      dragRect.style.display = "block";
      dragRect.setAttribute("x", Math.min(ptByLocal[dragStartLocal].x, pt.x));
      dragRect.setAttribute("width", Math.abs(pt.x - ptByLocal[dragStartLocal].x));
    }

    const a = AUTHOR_MAP[c.a] || { name: c.a };
    const dm1 = prev && c[m1.key] != null && prev[m1.key] != null ? Number((c[m1.key] - prev[m1.key]).toFixed(2)) : null;
    const netColor = `color:${c.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}`;
    let extraRows;
    if (CONSERVED_KEYS.has(m1.key)) {
      const bn = c.bizNet ?? c.net, flags = [c.adrChanged && "改红线/ADR", c.innerFixes > 0 && `内含 ${c.innerFixes} fix`].filter(Boolean);
      extraRows = kvRow("本次业务净增", `${fmtSignedK(bn)} 行 (20次 ${fmtSignedK(c.mass20)})`, `color:${bn >= 800 ? "var(--danger-ink)" : bn >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}`) +
        kvRow("公共表面积", `${c.surface ?? "—"} (路由 ${c.routes ?? 0} · 表 ${c.tables})`) +
        kvRow("物理短期覆写", `${(c.churnRate ?? 0).toFixed(1)}% (标题重复 ${(c.reworkRate ?? 0).toFixed(0)}%)`) +
        kvRow("审校线索", flags.length ? flags.join(" · ") : "无特殊触发");
    } else if (FACTOR_KEYS.has(m1.key)) {
      extraRows = kvRow("加权文件 / 规则", `${c.wFileLoc}行 / ${c.bootKB}KB`) +
        kvRow("长函数 / 净耦合", `${c.longFuncs}${c.webLongFuncs !== undefined ? ` (Go ${c.goLongFuncs}+Web ${c.webLongFuncs})` : ""} / ${c.coupling}${c.webCoupling !== undefined ? ` (Go ${c.goCoupling}+Web ${c.webCoupling})` : (c.totalCoupling ? ` (总${c.totalCoupling})` : "")}`) +
        kvRow("相似重复 / 工作集", `${(c.dupRate ?? 0).toFixed(1)}% · ${c.wsKB}KB`) +
        kvRow("本次增删", `+${c.add} / -${c.del}`, netColor);
    } else {
      const fourth = c.testSec !== null || c.goTestSec !== null || c.webTestSec !== null
        ? kvRow("Go / Web", `${c.goTestSec != null ? fmtSec(c.goTestSec) : "未采集"} / ${c.webTestSec != null ? fmtSec(c.webTestSec) : "未采集"}`)
        : kvRow("复杂度", `${c.complexity.toFixed(2)}x (~${c.cogTokK}k)`);
      extraRows = kvRow(m1.name, `${m1.fmt(c[m1.key])}${dm1 !== null ? ` (${m1.fmtDelta(dm1)})` : ""}`) +
        kvRow("本次增删", `+${c.add} / -${c.del}`, netColor) + kvRow("触碰范围", `${c.files} 文件 · ${c.mods} 模块`) + fourth;
    }

    tooltip.innerHTML = `
      <div class="tt-top">
        ${avatarHtml(c.a, "av-sm")}
        <span class="tt-author">${escapeHtml(a.name)}</span>
        <span class="tt-meta mono">#${c.i} · ${c.h} · ${fmtDate(c.ts, true)}</span>
      </div>
      <div class="tt-subj">${escapeHtml(c.s)}</div>
      <div class="tt-grid">${extraRows}</div>
      ${pinEl?.dataset.runSummary ? `<div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--hairline);font-size:11.5px;color:var(--ink-2);">${escapeHtml(pinEl.dataset.runSummary)}</div>` : ""}`;
    tooltip.classList.add("is-show");
    const rect = stage.getBoundingClientRect();
    let left = (pt.x / W) * rect.width + 14;
    if (left + 324 > rect.width) left = (pt.x / W) * rect.width - 330;
    tooltip.style.left = Math.max(8, left) + "px";
    tooltip.style.top = Math.max(6, Math.min((pt.y ?? padT + innerH / 2) - 24, H - 150)) + "px";
  };
  svg.onmouseleave = () => { hoverLayer.style.display = "none"; tooltip.classList.remove("is-show"); };
}

function renderInspector(list) {
  const el = document.getElementById("inspector"), repoBase = `https://github.com/${DATA.repo}`;
  const inspList = ["complexity", "mass20", "surface", "churnRate", "total", "tests", "bigFiles"].map((k) => ALL_METRICS[k]);
  const renderDeltas = (baseC, curC, showArrow) => `<div class="insp-deltas">${inspList.map((m) => {
    const v0 = baseC[m.key], v1 = curC[m.key], d = v0 != null && v1 != null ? Number((v1 - v0).toFixed(2)) : null;
    return `<div class="delta-chip"><span class="dk">${m.short || m.name}</span><span class="dv mono">${showArrow ? `${m.fmt(v0)} → ${m.fmt(v1)}` : m.fmt(v1)}</span>${deltaBadge(m, d)}</div>`;
  }).join("")}</div>`;

  if (state.brush) {
    const c0 = DATA.commits[state.brush.startGlobalIdx], c1 = DATA.commits[state.brush.endGlobalIdx];
    const slice = DATA.commits.slice(state.brush.startGlobalIdx + 1, state.brush.endGlobalIdx + 1);
    const byAuthor = {};
    let spanBizNet = 0, spanAdr = 0, spanInnerFix = 0;
    for (const c of slice) { byAuthor[c.a] = (byAuthor[c.a] || 0) + 1; spanBizNet += c.bizNet ?? c.net ?? 0; if (c.adrChanged) spanAdr++; spanInnerFix += c.innerFixes || 0; }
    const dRoutes = (c1.routes ?? 0) - (c0.routes ?? 0);
    const signals = [
      `<span class="badge ${spanBizNet >= 2000 ? "badge-red" : spanBizNet < 0 ? "badge-green" : "badge-blue"} mono">业务净增 ${fmtSignedK(spanBizNet)}</span>`,
      dRoutes !== 0 && `<span class="badge ${dRoutes > 0 ? "badge-amber" : "badge-green"} mono">路由 ${signOf(dRoutes)}${dRoutes}</span>`,
      spanAdr > 0 && `<span class="badge badge-red mono">改红线 ${spanAdr} 次</span>`,
      spanInnerFix > 0 && `<span class="badge badge-amber mono">内含 ${spanInnerFix} fix</span>`,
    ].filter(Boolean).join("");
    const authorChips = Object.entries(byAuthor).sort((a, b) => b[1] - a[1]).map(([aid, cnt]) => `<span style="display:inline-flex;align-items:center;gap:5px;">${avatarHtml(aid, "av-sm")}<span class="num" style="font-size:12px;">${escapeHtml(AUTHOR_MAP[aid].name)} ${cnt} 次</span></span>`).join("");
    el.innerHTML = `
      <div class="insp-head">
        <span class="badge badge-blue">区间对比</span>
        <span class="insp-title mono"><a href="${repoBase}/compare/${c0.hash}...${c1.hash}" target="_blank" rel="noopener">#${c0.i} (${c0.h}) → #${c1.i} (${c1.h}) · 共 ${slice.length} 次提交 ↗</a></span>
        ${signals}
        <div style="display:flex;align-items:center;gap:10px;">${authorChips}</div>
        <button class="pill-btn" id="clearBrush">清除框选</button>
      </div>
      ${renderDeltas(c0, c1, true)}`;
    document.getElementById("clearBrush").addEventListener("click", () => { state.brush = null; renderAll(); });
    return;
  }

  const c = DATA.commits[state.selectedIdx], prev = DATA.commits[Math.max(0, state.selectedIdx - 1)], a = AUTHOR_MAP[c.a] || { name: c.a };
  const minGlobal = list[0].i - 1, maxGlobal = list.at(-1).i - 1;
  const ciFailed = Boolean(c.ciConclusion && c.ciConclusion !== "success");
  const ciBadgeVal = ciFailed ? `失败 (${c.ciConclusion})` : c.testSec != null ? fmtSec(c.testSec) : c.goTestSec != null ? `Go ${fmtSec(c.goTestSec)} · Web 未采集` : c.webTestSec != null ? `Go 未采集 · Web ${fmtSec(c.webTestSec)}` : "—";
  const ciLink = c.ciRunId ? `<a class="badge ${ciFailed ? "badge-red" : "badge-amber"} mono" href="${repoBase}/actions/runs/${c.ciRunId}" target="_blank" rel="noopener" title="${ciFailed ? `CI ${c.ciConclusion}${c.ciFailedJobs?.length ? ` (${c.ciFailedJobs.join(", ")})` : ""}，点击查看日志` : "查看 GitHub Actions 实测日志"}">CI ${ciBadgeVal} ↗</a>` : "";
  const dRoutes = (c.routes ?? 0) - (prev.routes ?? 0), bizNet = c.bizNet ?? c.net ?? 0;
  const signals = [
    c.adrChanged && `<span class="badge badge-red mono" title="本次提交改动了 AGENTS.md 或 docs/ADR.md">改红线/ADR</span>`,
    bizNet >= 800 && `<span class="badge badge-amber mono" title="单次非测试业务代码净增 ≥800 行，建议独立语义审校">大净增 ${fmtSignedK(bizNet)}</span>`,
    dRoutes >= 2 && `<span class="badge badge-amber mono" title="单次新增 ≥2 条 HTTP 路由">+${dRoutes} 路由</span>`,
    c.innerFixes > 0 && `<span class="badge badge-amber mono" title="Squash 提交正文包含 fix 子提交记录">内含 ${c.innerFixes} fix</span>`,
  ].filter(Boolean).join("");

  el.innerHTML = `
    <div class="insp-head">
      ${avatarHtml(c.a)}
      <span style="font-weight:600;color:var(--ink-strong);">${escapeHtml(a.name)}</span>
      <a class="mono" style="font-size:12px;color:var(--ink-3);" href="${repoBase}/commit/${c.hash}" target="_blank" rel="noopener" title="在 GitHub 查看该次提交 diff">#${c.i} · ${c.h} · ${fmtDate(c.ts, true)} ↗</a>
      <a class="insp-title" href="${repoBase}/commit/${c.hash}" target="_blank" rel="noopener">${escapeHtml(c.s)}</a>
      <span class="badge ${c.net < 0 ? "badge-green" : "badge-blue"} mono">+${c.add} / -${c.del}</span>
      <span class="badge badge-neutral mono">${c.files} 文件 · 工作集 ${c.wsKB} KB</span>
      ${signals}${ciLink}
      <div class="insp-nav">
        <button class="icon-btn" id="prevCommit" ${state.selectedIdx <= minGlobal ? "disabled" : ""} title="上一条 commit (←)"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6"/></svg></button>
        <button class="icon-btn" id="nextCommit" ${state.selectedIdx >= maxGlobal ? "disabled" : ""} title="下一条 commit (→)"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg></button>
      </div>
    </div>
    ${renderDeltas(prev, c, false)}`;
  document.getElementById("prevCommit").addEventListener("click", () => { if (state.selectedIdx > minGlobal) { state.selectedIdx--; renderAll(); } });
  document.getElementById("nextCommit").addEventListener("click", () => { if (state.selectedIdx < maxGlobal) { state.selectedIdx++; renderAll(); } });
}

function renderBottomTables(list) {
  const repoBase = `https://github.com/${DATA.repo}`, branch = DATA.branch || "main", latest = DATA.commits.at(-1);
  document.querySelectorAll("#leftListTabs [data-ltab]").forEach((btn) => btn.classList.toggle("is-active", btn.dataset.ltab === state.leftTab));
  const leftSub = document.getElementById("leftListSub"), leftBody = document.getElementById("leftListBody");
  const barRow = ({ href, title, badgeCls, badgeText, pathText, symText, pct, barCol, valCol, valText }) => `
    <a class="clean-row" href="${href}" target="_blank" rel="noopener"${title ? ` title="${escapeHtml(title)}"` : ""}>
      <span class="badge ${badgeCls}">${escapeHtml(badgeText)}</span>
      <div class="file-main">
        <span class="file-path" title="${escapeHtml(pathText)}">${escapeHtml(pathText)}</span>
        ${symText ? `<span class="file-sym">${escapeHtml(symText)}</span>` : ""}
      </div>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${barCol}"></div></div>
      <span class="loc-num mono" style="color:${valCol}">${escapeHtml(valText)}</span>
    </a>`;

  if (state.leftTab === "hotspots") {
    const spots = DATA.complexityHotspots || [], maxScore = spots[0]?.score || 1;
    const funcSub = latest.webLongFuncs !== undefined ? `长函数 ${latest.longFuncs} 个 (Go ${latest.goLongFuncs} + Web ${latest.webLongFuncs})` : `Go 长函数 ${latest.longFuncs} 个`;
    const coupSub = latest.webCoupling !== undefined ? `净耦合 ${latest.coupling} 边 (Go ${latest.goCoupling}·深${latest.maxChainDepth || 0} / Web ${latest.webCoupling}·环${latest.webCycleNodes || 0})` : `净耦合 ${latest.coupling} 边`;
    leftSub.textContent = `${funcSub} · ${coupSub}`;
    leftBody.innerHTML = spots.map((h) => barRow({
      href: `${repoBase}/blob/${branch}/${encodeURI(h.path)}${h.line > 1 ? `#L${h.line}` : ""}`,
      badgeCls: h.kind.startsWith("Go") ? "badge-blue" : "badge-purple", badgeText: h.kind,
      pathText: h.path, symText: h.kind.endsWith("函数") ? h.label : "",
      pct: Math.round((h.score / maxScore) * 100),
      barCol: h.severity === "high" ? "var(--danger)" : "var(--amber)",
      valCol: h.severity === "high" ? "var(--danger-ink)" : "var(--ink-strong)", valText: h.metric,
    })).join("");
  } else if (state.leftTab === "subsystems") {
    const scopeSlice = state.brush ? DATA.commits.slice(state.brush.startGlobalIdx + 1, state.brush.endGlobalIdx + 1) : list;
    const scopeLabel = state.brush ? `框选 #${DATA.commits[state.brush.startGlobalIdx].i}→#${DATA.commits[state.brush.endGlobalIdx].i}` : `当前窗口（近 ${list.length} 提交）`;
    const subMap = new Map(); let totalBizDelta = 0;
    for (const c of scopeSlice) {
      totalBizDelta += c.bizNet ?? c.net ?? 0;
      for (const [sub, dv] of Object.entries(c.modDelta || {})) subMap.set(sub, (subMap.get(sub) || 0) + dv);
    }
    const curLocs = DATA.subsystemLocs || {};
    const items = [...subMap.entries()].filter(([, dv]) => dv !== 0).map(([sub, dv]) => {
      const cur = curLocs[sub] || 0, base = Math.max(0, cur - dv);
      return { sub, dv, cur, pct: base >= 50 ? Math.round((dv / base) * 100) : null };
    }).sort((a, b) => (b.dv > 0 ? b.dv : -1e9 + b.dv) - (a.dv > 0 ? a.dv : -1e9 + a.dv)).slice(0, 12);
    const maxAbs = Math.max(1, ...items.map((x) => Math.abs(x.dv)));
    leftSub.textContent = `${scopeLabel} · 全语言业务净增 ${fmtSignedK(totalBizDelta)} 行`;
    leftBody.innerHTML = items.length ? items.map((it) => {
      const kind = it.sub.startsWith("web/") ? "Web" : it.sub.startsWith("cmd/") ? "Cmd" : it.sub.startsWith("scripts/") ? "Tool" : "Go";
      return barRow({
        href: `${repoBase}/tree/${branch}/${encodeURI(it.sub)}`, title: `当前总计 ${it.cur.toLocaleString("zh-CN")} 行`,
        badgeCls: kind === "Web" ? "badge-purple" : kind === "Cmd" ? "badge-amber" : "badge-blue", badgeText: kind,
        pathText: it.sub, symText: `现 ${it.cur.toLocaleString("zh-CN")} 行`,
        pct: Math.max(4, Math.round((Math.abs(it.dv) / maxAbs) * 100)),
        barCol: it.dv <= 0 ? "var(--green-ink)" : it.dv >= 1500 ? "var(--danger)" : "var(--amber)",
        valCol: it.dv <= 0 ? "var(--green-ink)" : it.dv >= 1500 ? "var(--danger-ink)" : "var(--ink-strong)",
        valText: `${signOf(it.dv)}${it.dv.toLocaleString("zh-CN")}${it.pct !== null ? ` (${signOf(it.pct)}${it.pct}%)` : ""}`,
      });
    }).join("") : `<div class="clean-row" style="color:var(--ink-3);font-size:12.5px;">该区间无显著子系统增量（单次变化 ≥20 行）</div>`;
  } else if (state.leftTab === "duplicates") {
    const dups = (DATA.topDuplicates || []).slice(0, 12), maxDup = dups[0]?.dupLines || 1;
    leftSub.textContent = `跨文件重复率 ${(latest.dupRate ?? 0).toFixed(1)}% · 共 ${(latest.dupLines ?? 0).toLocaleString("zh-CN")} 行（12 行滑窗）`;
    leftBody.innerHTML = dups.length ? dups.map((d) => {
      const danger = d.dupLines >= 80 || d.similarity >= 45;
      const link = (f, s, e, cls = "", pre = "") => `<a class="dup-link ${cls}" href="${repoBase}/blob/${branch}/${encodeURI(f)}#L${s}-L${e}" target="_blank" rel="noopener" title="${escapeHtml(f)}:${s}-${e}">${pre}${escapeHtml(f)}<span class="dup-line">L${s}-${e}</span></a>`;
      return `
        <div class="clean-row">
          <span class="badge ${d.kind === "Go" ? "badge-blue" : "badge-purple"}">${escapeHtml(d.kind)}</span>
          <div class="dup-pair">${link(d.fileA, d.sampleLineA, d.sampleEndA)}${link(d.fileB, d.sampleLineB, d.sampleEndB, "is-peer", "↔ ")}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.round((d.dupLines / maxDup) * 100)}%;background:${danger ? "var(--danger)" : "var(--amber)"}"></div></div>
          <span class="loc-num mono" style="color:${danger ? "var(--danger-ink)" : "var(--ink-strong)"}">${d.dupLines} 行 · ${d.similarity}%</span>
        </div>`;
    }).join("") : `<div class="clean-row" style="color:var(--ink-3);font-size:12.5px;">暂无跨文件相似结构热点</div>`;
  } else {
    const maxLoc = DATA.topBigFiles[0]?.loc || 1;
    leftSub.textContent = `共 ${latest.bigFiles} 个文件 ≥ 1,000 行`;
    leftBody.innerHTML = DATA.topBigFiles.slice(0, 12).map((f) => barRow({
      href: `${repoBase}/blob/${branch}/${encodeURI(f.path)}`,
      badgeCls: f.kind === "Go" ? "badge-blue" : "badge-purple", badgeText: f.kind, pathText: f.path, symText: "",
      pct: Math.round((f.loc / maxLoc) * 100),
      barCol: f.loc >= 3000 ? "var(--danger)" : "var(--amber)",
      valCol: f.loc >= 3000 ? "var(--danger-ink)" : "var(--ink-strong)", valText: `${f.loc.toLocaleString("zh-CN")} 行`,
    })).join("");
  }

  const stats = Object.fromEntries(DATA.authors.map((a) => [a.id, { id: a.id, commits: 0, net: 0, slim: 0, fixes: 0, dComplex: 0 }]));
  for (const c of list) {
    const s = stats[c.a];
    if (!s) continue;
    s.commits++; s.net += c.net;
    if (c.net < -80) s.slim++;
    if (c.isFix) s.fixes++;
    const prevGlobal = c.i >= 2 ? DATA.commits[c.i - 2] : null;
    if (prevGlobal) s.dComplex += c.complexity - prevGlobal.complexity;
  }
  const ledger = document.getElementById("authorLedger");
  ledger.innerHTML = Object.values(stats).filter((s) => s.commits > 0).sort((a, b) => b.commits - a.commits).map((s) => {
    const a = AUTHOR_MAP[s.id], dc = Number(s.dComplex.toFixed(2));
    return `
      <div class="author-row ${state.authorFilter === s.id ? "is-active" : ""}" data-aid="${s.id}">
        ${avatarHtml(s.id, "av-lg")}
        <div>
          <div class="author-name">${escapeHtml(a.name)}</div>
          <div class="author-sub mono">${s.commits} 次提交 · 减法瘦身 ${s.slim} 次</div>
        </div>
        <div class="author-stats">
          <div class="stat-col"><span class="sv mono" style="color:${dc > 0.01 ? "var(--danger-ink)" : dc < -0.01 ? "var(--green-ink)" : "var(--ink-strong)"}">${signOf(dc)}${dc.toFixed(2)}x</span><span class="sk">复杂度影响</span></div>
          <div class="stat-col"><span class="sv mono" style="color:${s.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}">${signOf(s.net)}${(s.net / 1000).toFixed(1)}k</span><span class="sk">净增代码</span></div>
          <div class="stat-col"><span class="sv mono">${Math.round((s.fixes / s.commits) * 100)}%</span><span class="sk">fix 占比</span></div>
        </div>
      </div>`;
  }).join("");
  onClickAll(ledger, "[data-aid]", (row) => { state.authorFilter = state.authorFilter === row.dataset.aid ? null : row.dataset.aid; renderAll(); });
}

function initWithData(payload) {
  DATA = payload;
  AUTHOR_MAP = Object.fromEntries(DATA.authors.map((a) => [a.id, a]));
  state.selectedIdx = DATA.commits.length - 1;
  state.perfFromIdx = 0;
  state.perfToIdx = Math.max(0, (Array.isArray(DATA.benchHistory) ? DATA.benchHistory.length : 0) - 1);
  renderAll();
}

onClickAll(document, "#cabinSeg [data-cabin]", (btn) => {
  state.cabin = btn.dataset.cabin;
  history.replaceState?.(null, "", state.cabin === "perf" ? "#perf" : state.cabin === "evo" ? "#evo" : "#");
  renderAll();
});
try { if (localStorage.getItem("clowder-health-theme") === "dark") document.documentElement.dataset.theme = "dark"; } catch {}
document.getElementById("themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  if (next === "dark") document.documentElement.dataset.theme = "dark"; else delete document.documentElement.dataset.theme;
  try { localStorage.setItem("clowder-health-theme", next); } catch {}
  renderAll();
});
onClickAll(document, "[data-axis]", (btn) => {
  state.axis = btn.dataset.axis;
  document.querySelectorAll("[data-axis]").forEach((b) => b.classList.toggle("is-active", b.dataset.axis === state.axis));
  renderAll();
});
onClickAll(document, "[data-range]", (btn) => {
  state.range = btn.dataset.range; state.brush = null;
  document.querySelectorAll("[data-range]").forEach((b) => b.classList.toggle("is-active", b.dataset.range === state.range));
  renderAll();
});
document.getElementById("toggleAvatars").addEventListener("click", () => { state.showAvatars = !state.showAvatars; renderAll(); });
document.getElementById("toggleCompare").addEventListener("click", () => { state.compare = state.compare ? null : (state.metric === "tests" ? "complexity" : "tests"); renderAll(); });
onClickAll(document, "#leftListTabs [data-ltab]", (btn) => { state.leftTab = btn.dataset.ltab; renderAll(); });

window.addEventListener("keydown", (e) => {
  if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
  const list = getWindowCommits();
  if (e.key === "ArrowLeft" && state.selectedIdx > list[0].i - 1) { state.brush = null; state.selectedIdx--; renderAll(); }
  else if (e.key === "ArrowRight" && state.selectedIdx < list.at(-1).i - 1) { state.brush = null; state.selectedIdx++; renderAll(); }
});

let resizeRaf = 0;
window.addEventListener("resize", () => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; if (DATA) renderAll(); });
});

const isHttp = location.protocol === "http:" || location.protocol === "https:";
if (INLINE_DATA) {
  initWithData(INLINE_DATA);
  if (isHttp) {
    fetch("./metrics.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null))
      .then((fresh) => { if (fresh && Array.isArray(fresh.commits) && fresh.generatedAt > (DATA.generatedAt || 0)) initWithData(fresh); })
      .catch(() => {});
  }
} else if (isHttp) {
  fetch("./metrics.json", { cache: "no-cache" }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((fresh) => { if (fresh && Array.isArray(fresh.commits)) initWithData(fresh); })
    .catch((err) => { const h = document.getElementById("structCabin"); if (h) h.innerHTML = emptyCard("加载 metrics.json 失败", escapeHtml(String(err.message || err))); });
} else {
  const h = document.getElementById("structCabin");
  if (h) h.innerHTML = emptyCard("当前为本地 file:// 拆分模式", "浏览器出于安全限制不允许直接读取 <code>./metrics.json</code>。请通过 HTTP 服务打开，或运行 <code>make health-report</code>（<code>--inline</code>）生成单文件离线版。");
}
