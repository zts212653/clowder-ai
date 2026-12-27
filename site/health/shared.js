const ico = (body) => `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
export const KPI_ICONS = {
  complexity: ico(`<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>`),
  total: ico(`<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>`),
  tests: ico(`<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/>`),
  testSec: ico(`<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M10 2h4"/>`),
  mass20: ico(`<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>`),
  churnRate: ico(`<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>`),
};

export const ctx = { data: null, authorMap: {} };

export const state = {
  cabin: typeof location !== "undefined" ? (location.hash === "#perf" ? "perf" : location.hash === "#evo" ? "evo" : "struct") : "struct",
  axis: "commit", range: "180", authorFilter: null, metric: "complexity", compare: null,
  showAvatars: true, selectedIdx: 0, brush: null, leftTab: "hotspots",
  perfMetric: "perfIdx", perfFromIdx: 0, perfToIdx: -1,
};

export const fmtSignedK = (v) => (v == null || Number.isNaN(v) ? "—" : `${v > 0 ? "+" : ""}${Math.abs(v) >= 1000 ? (v / 1000).toFixed(1) + "k" : Math.round(v)}`);
export const fmtSec = (s) => {
  if (s == null) return "—";
  if (s >= 60) { const m = Math.floor(s / 60), rem = Math.round(s % 60); return rem > 0 ? `${m}m${String(rem).padStart(2, "0")}s` : `${m}m`; }
  return `${Math.round(s)}s`;
};
export const signOf = (d) => (d > 0 ? "+" : "");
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

export const KPI_METRICS = [
  {
    key: "complexity", short: "综合指数", name: "系统复杂度", color: "#84259c", threshold: 1.5, thresholdLabel: "1.5x 过载线",
    higherIsWorse: true, hasFactors: true, ...fixedFmt(3, "x", 2, 3),
    desc: "守恒型系统认知复杂度（公共表面积 + 全仓控制流分支 + 细粒度依赖边 + 开机规则均值，1.0x 健康基线）",
    sub: (c) => `表面积 ${c.surface ?? "—"} · 分支 ${c.branches != null ? (c.branches / 1000).toFixed(1) + "k" : "—"} · 细依赖 ${c.depEdges ?? "—"}`,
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
    key: "tests", name: "测试总数（静态估算）", color: "#0f7b6c", higherIsGood: true,
    desc: "Go Test 函数 + 前端 node --test 用例静态声明数（与 CI 实跑分离）",
    fmt: (v) => (v == null ? "—" : v.toLocaleString("zh-CN")), fmtShort: (v) => String(v), fmtDelta: (d) => signOf(d) + d,
    sub: (c) => {
      const ci = ctx.data?.ciCounts;
      const run = !ci || ci.status === "missing" ? "CI 实跑未采" : ci.status === "error" ? "CI 采集失败"
        : `CI Go ${ci.goPassed ?? "—"}(跳${ci.goSkipped ?? "—"}) · Web ${ci.webPassed ?? "—"}(跳${ci.webSkipped ?? "—"})${ci.stale ? " · 滞后" : ""}`;
      return `静态 Go ${c.goTests} · Web ${c.webTests} · ${run}`;
    },
  },
  {
    key: "testSec", name: "CI 测试耗时", color: "#c47f17", sparse: true, threshold: 240, thresholdLabel: "4m 警戒线", higherIsWorse: true,
    desc: "GitHub Actions 实测总工作量（Go -race 全分片累加 + 前端单测与构建，对齐本机单机负荷）",
    fmt: fmtSec, fmtShort: fmtSec, fmtDelta: (d) => `${signOf(d)}${Math.round(d)}s`,
    sub: (_c, m) => {
      if (!m) return "暂无 CI 实测记录";
      const goStr = m.goTestSec != null ? fmtSec(m.goTestSec) : "未采集";
      const webStr = m.webTestSec != null ? fmtSec(m.webTestSec) : "未采集";
      const note = m.goTestSec != null && m.webTestSec != null ? " · 全分片总工作量" : "";
      const link = m.ciRunId ? ` · <a class="perf-cov-link" href="https://github.com/${ctx.data?.repo || "zts212653/clowder-ai"}/actions/runs/${m.ciRunId}" target="_blank" rel="noopener">Run ↗</a>` : "";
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

export const COMPLEXITY_FACTORS = [
  { ...KPI_METRICS[0], desc: "公共表面积 + 全仓分支熵 + 细粒度依赖边 + 开机规则均值（1.0x 健康基线，拆文件无法洗白）" },
  {
    key: "branches", short: "全仓分支", name: "全仓业务控制流分支总数", color: "#bd3b1a", threshold: 60000, thresholdLabel: "60k 警戒线", higherIsWorse: true,
    desc: "Go AST 与前端 TS/TSX 业务代码的 if/for/switch/case/? 决策点总数（拆函数守恒，减法真删分支立降）",
    fmt: (v) => (v == null ? "—" : v.toLocaleString("zh-CN")), fmtShort: (v) => (v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(Math.round(v))), fmtDelta: (d) => signOf(d) + Math.round(d).toLocaleString("zh-CN"),
  },
  {
    key: "depEdges", short: "细粒度依赖", name: "跨文件 / 跨包依赖边总数", color: "#2383e2", threshold: 4200, thresholdLabel: "4.2k 警戒线", higherIsWorse: true,
    desc: "Go 文件→internal 包引用与前端文件→业务文件 import 总边数（反映变更爆炸半径，乱拆文件反而上升）",
    fmt: (v) => (v == null ? "—" : v.toLocaleString("zh-CN") + " 边"), fmtShort: (v) => String(Math.round(v)), fmtDelta: (d) => `${signOf(d)}${Math.round(d)} 边`,
  },
  {
    key: "surface", short: "公共表面积", name: "公共表面积（HTTP 路由 + SQLite 表）", color: "#84259c", threshold: 525, thresholdLabel: "525 警戒线", higherIsWorse: true,
    desc: "后端唯一 HTTP 路由数 + SQLite 表数之和：每增一个常驻接口或表必然 +1，无法通过拆文件隐藏", ...intFmt(),
  },
  {
    key: "cycleRate", short: "模块成环率", name: "外层模块成环率（Tarjan SCC）", color: "#0f7b6c", threshold: 10, thresholdLabel: "硬红线 0%", higherIsWorse: true,
    desc: "外层模块（Go 包 + Web 子模块）卷入循环依赖的比例：拆文件无法洗白，现役门禁硬锁死 0%", ...fixedFmt(1, "%", 0, 1),
  },
  {
    key: "bootKB", short: "开机规则税", name: "开机规则文档体积", color: "#c47f17", threshold: 24, thresholdLabel: "24 KB 红线", higherIsWorse: true,
    desc: "AGENTS.md + DESIGN.md + CONTRIBUTING.md 体积，每个会话无条件吃掉的规则上下文（基线 20 KB）",
    ...fixedFmt(1, " KB", 0, 1, "K", "KB"),
  },
  {
    key: "cogTokK", short: "单次认知负荷", name: "单次作业估算认知负荷", color: "#0f7b6c", threshold: 40, thresholdLabel: "40k 参考线", higherIsWorse: true,
    desc: "开机规则 token + 近 20 次提交触碰源码整文件字节数中位数换算（估算 k tokens / 次）", ...fixedFmt(1, "k", 0, 1),
  },
  {
    key: "wFileLoc", short: "加权文件长", name: "加权平均文件长", color: "#84684c", threshold: 600, thresholdLabel: "600 行基线", higherIsWorse: true,
    desc: "ΣL²/ΣL：模型随机踩进业务代码某一行时所在文件的期望行数（基线 600 行）",
    fmt: (v) => v.toLocaleString("zh-CN") + " 行", fmtShort: (v) => String(Math.round(v)), fmtDelta: (d) => `${signOf(d)}${Math.round(d)} 行`,
  },
  {
    key: "dupRate", short: "相似重复", name: "跨文件相似重复率", color: "#d94343", threshold: 5, thresholdLabel: "5% 警戒线", higherIsWorse: true,
    desc: "归一化 12 行滑窗跨文件重复占比（剥离注释/字符串/数字字面量，过滤通用样板），用来区分真肥肉与健康扩容",
    ...fixedFmt(1, "%", 1, 2),
  },
];

export const CONSERVED_FACTORS = [
  { ...KPI_METRICS[4], name: "近期扩容质量（近 20 提交净增）", desc: "近 20 次提交全语言非测试业务源码净增行数（拆文件/换语言均守恒，不被历史总行数稀释）" },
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

export const ALL_METRICS = Object.fromEntries([...KPI_METRICS, ...COMPLEXITY_FACTORS, ...CONSERVED_FACTORS].map((m) => [m.key, m]));
export const FACTOR_KEYS = new Set(COMPLEXITY_FACTORS.map((f) => f.key));
export const CONSERVED_KEYS = new Set(CONSERVED_FACTORS.map((f) => f.key));

export const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
export const measurePillWidth = (text) => Math.ceil([...String(text)].reduce((w, ch) => w + (ch.charCodeAt(0) > 127 ? 11.2 : 6.4), 0)) + 32;
export const onClickAll = (root, sel, fn) => root.querySelectorAll(sel).forEach((el) => el.addEventListener("click", (e) => fn(el, e)));
export const emptyCard = (title, body) => `<div class="card perf-empty-card"><div style="font-size:15px;font-weight:600;color:var(--ink-strong);margin-bottom:6px">${title}</div><div style="font-size:13px">${body}</div></div>`;

export function fmtDate(ts, withTime = false) {
  if (!ts) return "";
  const d = new Date(ts * 1000), p = (n) => String(n).padStart(2, "0");
  const day = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
}

export function avatarHtml(authorId, cls = "") {
  const a = ctx.authorMap[authorId] || { name: authorId, color: "#666", initials: "?", avatar: "", handle: "" };
  const img = a.avatar ? `<img src="${a.avatar}" alt="${escapeHtml(a.name)}" loading="lazy" onerror="this.remove()" />` : "";
  return `<span class="av ${cls}" style="background:${a.color}" title="${escapeHtml(a.name)} (${escapeHtml(a.handle)})">${escapeHtml(a.initials)}${img}</span>`;
}

export function deltaBadge(metric, delta) {
  if (delta == null || Number.isNaN(delta)) return `<span class="badge badge-neutral mono">—</span>`;
  if (Math.abs(delta) < 1e-6) return `<span class="badge badge-neutral mono">0</span>`;
  const cls = metric.neutral ? "badge-neutral"
    : metric.higherIsWorse ? (delta > 0 ? "badge-red" : "badge-green")
    : metric.higherIsGood ? (delta > 0 ? "badge-green" : "badge-red")
    : (delta > 0 ? "badge-blue" : "badge-green");
  return `<span class="badge ${cls} mono">${metric.fmtDelta(delta)}</span>`;
}

export function getWindowCommits() {
  const all = ctx.data.commits;
  return state.range === "all" ? all : all.slice(Math.max(0, all.length - parseInt(state.range, 10)));
}

export function buildXScale(list, padL, innerW) {
  const n = list.length;
  if (n <= 1) return () => padL + innerW / 2;
  if (state.axis === "commit") return (_c, idx) => padL + (idx / (n - 1)) * innerW;
  const t0 = list[0].ts, span = Math.max(1, list[n - 1].ts - t0);
  return (c) => padL + ((c.ts - t0) / span) * innerW;
}

export function findPrevMeasuredIn(commits, beforeIdx, key) {
  for (let i = Math.min(beforeIdx, commits.length - 1); i >= 0; i--) {
    if (commits[i][key] != null) return commits[i];
  }
  return null;
}

export function pinLabelForRun(m, item, a) {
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

export function buildAuthorRunPins(list, allCommits, m, xAt, ySpan, authorFilter = null) {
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
    const endCommit = list[anchorLocalIdx], baseGlobalIdx = list[run.localStart].i - 2;
    const baseCommit = baseGlobalIdx < 0 ? null
      : m.sparse ? findPrevMeasuredIn(allCommits, baseGlobalIdx, m.key)
      : (baseGlobalIdx < allCommits.length ? allCommits[baseGlobalIdx] : null);
    const endVal = endCommit[m.key], baseVal = baseCommit ? baseCommit[m.key] : null;
    const delta = baseVal != null && endVal != null ? Number((endVal - baseVal).toFixed(3)) : null;
    const score = (delta != null ? Math.abs(delta) / span : 0.35) + (run.count / Math.max(1, list.length)) * 0.4 + (run.localEnd === list.length - 1 ? 0.08 : 0);
    pins.push({
      authorId: run.authorId, localStart: run.localStart, localEnd: run.localEnd, anchorLocalIdx, count: run.count,
      c: endCommit, startCommit: list[run.localStart], baseCommit, baseGlobalIdx, endGlobalIdx: endCommit.i - 1,
      delta, score, x: xAt(endCommit, anchorLocalIdx),
    });
  }
  return pins;
}

export function layoutAvatarPins(pins, ptByLocal, m, authorMap, padL, W, padR, measureFn) {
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
