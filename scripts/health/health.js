const KPI_ICONS = {
  complexity: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>`,
  total: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
  tests: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/></svg>`,
  testSec: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M10 2h4"/></svg>`,
  mass20: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>`,
  churnRate: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`,
  bigFiles: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`,
  reworkRate: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>`,
  fixRate: `<svg class="kpi-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>`,
};

function fmtSignedK(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const sign = v > 0 ? "+" : "";
  if (Math.abs(v) >= 1000) return `${sign}${(v / 1000).toFixed(1)}k`;
  return `${sign}${Math.round(v)}`;
}

let DATA = INLINE_DATA;
let AUTHOR_MAP = {};

function fmtSec(s) {
  if (s === null || s === undefined) return "—";
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const rem = Math.round(s % 60);
    return rem > 0 ? `${m}m${String(rem).padStart(2, "0")}s` : `${m}m`;
  }
  return `${Math.round(s)}s`;
}

// Primary 6 KPI cards
const KPI_METRICS = [
  {
    key: "complexity",
    name: "系统复杂度",
    color: "#84259c",
    desc: "AI 认知税结构指数（加权文件长 × 超长函数 × 跨包耦合 × 开机规则几何均值，1.0x 健康基线）",
    threshold: 1.8,
    thresholdLabel: "1.8x 过载线",
    higherIsWorse: true,
    hasFactors: true,
    fmt: v => v === null ? "—" : v.toFixed(2) + "x",
    fmtShort: v => v.toFixed(2) + "x",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(2) + "x",
    sub: c => `单次 ~${c.cogTokK}k tok · 加权 ${c.wFileLoc} 行`
  },
  {
    key: "total",
    name: "代码总量",
    color: "#2383e2",
    desc: "Go 业务 + Go 测试 + 前端 TS/TSX/CSS",
    higherIsWorse: false,
    fmt: v => v === null ? "—" : v.toLocaleString("zh-CN"),
    fmtShort: v => v >= 10000 ? (v / 1000).toFixed(0) + "k" : String(v),
    fmtDelta: d => (d > 0 ? "+" : "") + d.toLocaleString("zh-CN"),
    sub: c => `业务 ${((c.goBiz + c.webBiz) / 1000).toFixed(1)}k · 测试 ${c.testRatio}% · 重复 ${(c.dupRate ?? 0).toFixed(1)}%`
  },
  {
    key: "tests",
    name: "测试总数",
    color: "#0f7b6c",
    desc: "Go Test 函数 + 前端 Vitest 用例",
    higherIsGood: true,
    fmt: v => v === null ? "—" : v.toLocaleString("zh-CN"),
    fmtShort: v => String(v),
    fmtDelta: d => (d > 0 ? "+" : "") + d,
    sub: c => `Go ${c.goTests} · 前端 ${c.webTests}`
  },
  {
    key: "testSec",
    name: "CI 测试耗时",
    color: "#c47f17",
    desc: "GitHub Actions 实测（Go -race + 前端 Vitest，两步累计·非墙钟）",
    sparse: true,
    threshold: 240,
    thresholdLabel: "4m 警戒线",
    higherIsWorse: true,
    fmt: v => fmtSec(v),
    fmtShort: v => fmtSec(v),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d) + "s",
    sub: (c, latestMeasured) => {
      if (!latestMeasured) return "暂无 CI 实测记录";
      const goStr = latestMeasured.goTestSec != null ? fmtSec(latestMeasured.goTestSec) : "未采集";
      const webStr = latestMeasured.webTestSec != null ? fmtSec(latestMeasured.webTestSec) : "未采集";
      const note = latestMeasured.goTestSec != null && latestMeasured.webTestSec != null ? " · 两步累计" : "";
      const repoSlug = DATA.repo || "zts212653/clowder-ai";
      const runLink = latestMeasured.ciRunId
        ? ` · <a class="perf-cov-link" href="https://github.com/${repoSlug}/actions/runs/${latestMeasured.ciRunId}" target="_blank" rel="noopener">Run ↗</a>`
        : "";
      return `Go ${goStr} · Web ${webStr}${note}${runLink}`;
    }
  },
  {
    key: "mass20",
    name: "扩容质量 · 20提交",
    color: "#d94343",
    desc: "守恒量：近 20 次提交全语言非测试源码净增行数（含 Go/TS/ObjC/JS 等，切文件与换语言均无法规避）",
    threshold: 12000,
    thresholdLabel: "12k 爆发线",
    higherIsWorse: true,
    allowNegative: true,
    fmt: v => fmtSignedK(v),
    fmtShort: v => fmtSignedK(v),
    fmtDelta: d => fmtSignedK(d),
    sub: c => `表面积 ${c.surface ?? "—"} (路由 ${c.routes ?? 0} · 表 ${c.tables}) · 改红线 ${c.adrChanges20 ?? 0}`
  },
  {
    key: "churnRate",
    name: "物理短期覆写率",
    color: "#84684c",
    desc: "守恒量：近 20 次提交对 15 次提交内刚改过的非测试源码文件的删改行 ÷ 同期新增行（不看 commit 标题，不被 Squash 洗绿）",
    threshold: 25,
    thresholdLabel: "25% 返工线",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : v.toFixed(1) + "%",
    fmtShort: v => (v ?? 0).toFixed(0) + "%",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(1) + "%",
    sub: c => {
      const debtText = typeof c.codeDebt === "number"
        ? `债务 ${c.codeDebt} · 跳过 ${c.testSkips ?? 0}`
        : `债务 ${c.debt ?? 0}`;
      const rwObs = typeof c.reworkRate === "number" ? `标题重复 ${c.reworkRate.toFixed(0)}%` : "";
      return rwObs ? `${rwObs} · ${debtText}` : debtText;
    }
  }
];

// Drill-down sub-factors under "系统复杂度"
const COMPLEXITY_FACTORS = [
  {
    key: "complexity",
    short: "综合指数",
    name: "系统复杂度",
    color: "#84259c",
    desc: "加权文件长 × 超长函数 × 跨包耦合 × 开机规则（1.0x 健康基线）",
    threshold: 1.8,
    thresholdLabel: "1.8x 过载线",
    higherIsWorse: true,
    fmt: v => v.toFixed(2) + "x",
    fmtShort: v => v.toFixed(2) + "x",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(2) + "x",
  },
  {
    key: "wFileLoc",
    short: "加权文件长",
    name: "加权平均文件长",
    color: "#84259c",
    desc: "ΣL²/ΣL：模型随机踩进业务代码某一行时所在文件的期望行数（基线 600 行）",
    threshold: 600,
    thresholdLabel: "600 行基线",
    higherIsWorse: true,
    fmt: v => v.toLocaleString("zh-CN") + " 行",
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d) + " 行",
  },
  {
    key: "longFuncs",
    short: "超长函数",
    name: "全仓超长函数数（≥200 行）",
    color: "#bd3b1a",
    desc: "单作用域 ≥200 行的 Go 与前端 TS/TSX 业务函数总数，越长越消耗模型状态推演预算（基线 80）",
    threshold: 80,
    thresholdLabel: "80 个基线",
    higherIsWorse: true,
    fmt: v => String(v) + " 个",
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d),
  },
  {
    key: "coupling",
    short: "净跨模块耦合",
    name: "全仓净跨模块耦合边",
    color: "#2383e2",
    desc: "Go internal/* 与前端 web/src/* 排除总装入口与共享底座后的横向/反向依赖边总数（基线 16）",
    threshold: 16,
    thresholdLabel: "16 边基线",
    higherIsWorse: true,
    fmt: v => String(v) + " 边",
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d),
  },
  {
    key: "bootKB",
    short: "开机规则税",
    name: "开机规则文档体积",
    color: "#c47f17",
    desc: "AGENTS.md + DESIGN.md + CONTRIBUTING.md 体积，每个会话无条件吃掉的规则上下文（基线 24 KB）",
    threshold: 24,
    thresholdLabel: "24 KB 基线",
    higherIsWorse: true,
    fmt: v => v.toFixed(1) + " KB",
    fmtShort: v => v.toFixed(0) + "K",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(1) + "KB",
  },
  {
    key: "cogTokK",
    short: "单次认知负荷",
    name: "单次作业估算认知负荷",
    color: "#0f7b6c",
    desc: "开机规则 token + 近 20 次提交触碰源码整文件字节数中位数换算（估算 k tokens / 次）",
    threshold: 40,
    thresholdLabel: "40k 参考线",
    higherIsWorse: true,
    fmt: v => v.toFixed(1) + "k",
    fmtShort: v => v.toFixed(0) + "k",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(1) + "k",
  },
  {
    key: "dupRate",
    short: "相似重复",
    name: "跨文件相似重复率",
    color: "#d94343",
    desc: "归一化 12 行滑窗跨文件重复占比（剥离注释/字符串/数字字面量，过滤通用样板），用来区分真肥肉与健康扩容",
    threshold: 5,
    thresholdLabel: "5% 警戒线",
    higherIsWorse: true,
    fmt: v => (v ?? 0).toFixed(1) + "%",
    fmtShort: v => (v ?? 0).toFixed(1) + "%",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(2) + "%",
  },
  {
    key: "bigFiles",
    short: "巨石文件",
    name: "巨石文件 ≥1k",
    color: "#d94343",
    desc: "超过 1,000 行的非测试源码文件数",
    threshold: 40,
    thresholdLabel: "40 个红线",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : String(v) + " 个",
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d),
  },
];

// Drill-down conserved physical quantities under "扩容质量" / "短期覆写率"
const CONSERVED_FACTORS = [
  {
    key: "mass20",
    short: "20提交扩容",
    name: "近期扩容质量（近 20 提交净增）",
    color: "#d94343",
    desc: "近 20 次提交全语言非测试业务源码净增行数（拆文件/换语言均守恒，不被历史总行数稀释）",
    threshold: 12000,
    thresholdLabel: "12k 爆发线",
    higherIsWorse: true,
    allowNegative: true,
    fmt: v => fmtSignedK(v),
    fmtShort: v => fmtSignedK(v),
    fmtDelta: d => fmtSignedK(d),
  },
  {
    key: "surface",
    short: "公共表面积",
    name: "公共表面积（HTTP 路由 + SQLite 表）",
    color: "#84259c",
    desc: "后端唯一 HTTP 路由数 + SQLite 表数之和：每增一个常驻接口或表必然 +1，无法通过拆文件隐藏",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : String(v),
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d),
  },
  {
    key: "routes",
    short: "HTTP 路由",
    name: "HTTP API 路由总数",
    color: "#2383e2",
    desc: "internal/server/* 非测试代码中注册的唯一 HTTP 路由总数（同时覆盖直接 HandleFunc 与路由表）",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : String(v) + " 条",
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d),
  },
  {
    key: "churnRate",
    short: "物理覆写率",
    name: "物理短期覆写率（近 20 提交）",
    color: "#84684c",
    desc: "对近 15 次提交内刚改过文件的删除行数 ÷ 同期新增业务行数（不看 commit 标题，Squash 洗不掉）",
    threshold: 25,
    thresholdLabel: "25% 返工线",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : v.toFixed(1) + "%",
    fmtShort: v => (v ?? 0).toFixed(0) + "%",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(1) + "%",
  },
  {
    key: "adrChanges20",
    short: "红线/ADR 变动",
    name: "近 20 提交红线/ADR 变动次数",
    color: "#c47f17",
    desc: "近 20 次提交中改动 AGENTS.md 或 docs/ADR.md 的次数（防止规则与安全边界被悄悄放宽）",
    threshold: 3,
    thresholdLabel: "3 次留意线",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : String(v) + " 次",
    fmtShort: v => String(Math.round(v)),
    fmtDelta: d => (d > 0 ? "+" : "") + Math.round(d),
  },
];

// Extra metrics for inspector & compare
const EXTRA_METRICS = {
  tables: {
    key: "tables", name: "SQLite 表数", color: "#84259c", higherIsWorse: true,
    fmt: v => String(v), fmtShort: v => String(v), fmtDelta: d => (d > 0 ? "+" : "") + d
  },
  reworkRate: {
    key: "reworkRate",
    name: "标题重复修复占比",
    color: "#84684c",
    desc: "近 20 次先序提交中触碰前 20 次已改非测试源码文件的修复提交占比（受 Squash 标题影响，仅供参考）",
    neutral: true,
    fmt: v => v === null || v === undefined ? "—" : v.toFixed(0) + "%",
    fmtShort: v => (v ?? 0).toFixed(0) + "%",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(0) + "%",
  }
};

const ALL_METRICS = {
  ...Object.fromEntries(KPI_METRICS.map(m => [m.key, m])),
  ...Object.fromEntries(COMPLEXITY_FACTORS.map(m => [m.key, m])),
  ...Object.fromEntries(CONSERVED_FACTORS.map(m => [m.key, m])),
  ...EXTRA_METRICS,
  fixRate: {
    key: "fixRate",
    name: "修复提交占比（观察）",
    color: "#bd3b1a",
    desc: "近 20 次提交中 fix 标题占比（仅作观察线索，不设惩罚红灯）",
    higherIsWorse: true,
    fmt: v => v === null || v === undefined ? "—" : v.toFixed(0) + "%",
    fmtShort: v => (v ?? 0).toFixed(0) + "%",
    fmtDelta: d => (d > 0 ? "+" : "") + d.toFixed(1) + "%",
  },
};
const FACTOR_KEYS = new Set(COMPLEXITY_FACTORS.map(f => f.key));
const CONSERVED_KEYS = new Set(CONSERVED_FACTORS.map(f => f.key));

const state = {
  cabin: location.hash === "#perf" ? "perf" : location.hash === "#evo" ? "evo" : "struct",
  axis: "commit",
  range: "180",
  authorFilter: null,
  metric: "complexity",
  compare: null,
  showAvatars: true,
  selectedIdx: 0,
  brush: null,
  leftTab: "hotspots", // hotspots | bigfiles
  perfMetric: "perfIdx",
  perfFromIdx: 0,
  perfToIdx: -1,
};

const PERF_ITEMS = [
  { id: "BuildSummary3000Calls:ns", group: "后端 CPU", name: "用量页 3000 条汇总", color: "#2383e2", read: r => r.go?.BuildSummary3000Calls?.ns ? r.go.BuildSummary3000Calls.ns / 1e6 : null, fmt: v => v.toFixed(2) + " ms" },
  { id: "ACPParserLongReply:ns", group: "后端 CPU", name: "ACP 2.8MB 长回复解析", color: "#2383e2", read: r => r.go?.ACPParserLongReply?.ns ? r.go.ACPParserLongReply.ns / 1e6 : null, fmt: v => v.toFixed(2) + " ms" },
  { id: "HTTPListMessagesPageHeavyTools:ns", group: "后端 CPU", name: "切重话题拉 20 条消息", color: "#2383e2", read: r => r.go?.HTTPListMessagesPageHeavyTools?.ns ? r.go.HTTPListMessagesPageHeavyTools.ns / 1e6 : null, fmt: v => v.toFixed(2) + " ms" },
  { id: "ListTopics300:ns", group: "后端 CPU", name: "300 话题列表查询", color: "#2383e2", read: r => r.go?.ListTopics300?.ns ? r.go.ListTopics300.ns / 1e6 : null, fmt: v => v.toFixed(2) + " ms" },
  { id: "SearchFTS3000Messages:ns", group: "后端 CPU", name: "3000 消息 FTS 搜索", color: "#2383e2", read: r => r.go?.SearchFTS3000Messages?.ns ? r.go.SearchFTS3000Messages.ns / 1e6 : null, fmt: v => v.toFixed(2) + " ms" },
  { id: "BuildSummary3000Calls:bytes", group: "后端内存", name: "用量汇总堆分配", color: "#84259c", read: r => r.go?.BuildSummary3000Calls?.bytes ? r.go.BuildSummary3000Calls.bytes / 1048576 : null, fmt: v => v.toFixed(2) + " MB" },
  { id: "ACPParserLongReply:bytes", group: "后端内存", name: "ACP 长回复内存分配", color: "#84259c", read: r => r.go?.ACPParserLongReply?.bytes ? r.go.ACPParserLongReply.bytes / 1048576 : null, fmt: v => v.toFixed(2) + " MB" },
  { id: "HTTPListMessagesPageHeavyTools:bytes", group: "后端内存", name: "重消息 HTTP 序列化", color: "#84259c", read: r => r.go?.HTTPListMessagesPageHeavyTools?.bytes ? r.go.HTTPListMessagesPageHeavyTools.bytes / 1048576 : null, fmt: v => v.toFixed(2) + " MB" },
  { id: "ListTopics300:bytes", group: "后端内存", name: "300 话题列表堆分配", color: "#84259c", read: r => r.go?.ListTopics300?.bytes ? r.go.ListTopics300.bytes / 1048576 : null, fmt: v => v.toFixed(2) + " MB" },
  { id: "HTTPListTopics300:bytes", group: "后端内存", name: "HTTP 300 话题列表堆分配", color: "#84259c", read: r => r.go?.HTTPListTopics300?.bytes ? r.go.HTTPListTopics300.bytes / 1048576 : null, fmt: v => v.toFixed(2) + " MB" },
  { id: "ListAttentionTopics300:bytes", group: "后端内存", name: "收件箱关注列表堆分配", color: "#84259c", read: r => r.go?.ListAttentionTopics300?.bytes ? r.go.ListAttentionTopics300.bytes / 1024 : null, fmt: v => v.toFixed(1) + " KB" },
  { id: "HTTPInbox300:bytes", group: "后端内存", name: "HTTP 收件箱堆分配", color: "#84259c", read: r => r.go?.HTTPInbox300?.bytes ? r.go.HTTPInbox300.bytes / 1024 : null, fmt: v => v.toFixed(1) + " KB" },
  { id: "SearchFTS3000Messages:bytes", group: "后端内存", name: "3000 消息 FTS 堆分配", color: "#84259c", read: r => r.go?.SearchFTS3000Messages?.bytes ? r.go.SearchFTS3000Messages.bytes / 1024 : null, fmt: v => v.toFixed(1) + " KB" },
  { id: "web:streamTtftMs", group: "前端体感", name: "4路流式首字上屏 TTFT", color: "#0f7b6c", read: r => typeof r.web?.streamTtftMs === "number" ? r.web.streamTtftMs : null, fmt: v => v.toFixed(1) + " ms" },
  { id: "web:streamScriptMs", group: "前端体感", name: "4路流式 JS 脚本耗时", color: "#0f7b6c", read: r => typeof r.web?.streamScriptMs === "number" ? r.web.streamScriptMs : null, fmt: v => v.toFixed(0) + " ms" },
  { id: "web:streamHeapPeakMB", group: "前端体感", name: "4路流式 JS 堆峰值", color: "#c47f17", read: r => typeof r.web?.streamHeapPeakMB === "number" ? r.web.streamHeapPeakMB : null, fmt: v => v.toFixed(2) + " MB" },
  { id: "web:bootDomNodes", group: "前端体感", name: "首屏 DOM 节点数", color: "#c47f17", read: r => typeof r.web?.bootDomNodes === "number" ? r.web.bootDomNodes : null, fmt: v => Math.round(v).toLocaleString("zh-CN") },
  { id: "perfIdx", group: "综合", name: "性能总指数", color: "#0f7b6c", read: r => typeof r.perfIdx === "number" ? r.perfIdx : null, fmt: v => v.toFixed(2) + "x" },
  { id: "memIdx", group: "综合", name: "后端内存指数", color: "#84259c", read: r => typeof r.memIdx === "number" ? r.memIdx : null, fmt: v => v.toFixed(2) + "x" },
  { id: "memWorstRatio", group: "综合", name: "后端内存最差单项", color: "#c44536", read: r => typeof r.memWorstRatio === "number" ? r.memWorstRatio : null, fmt: v => v.toFixed(2) + "x" },
];

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function measurePillWidth(text) {
  let w = 0;
  for (const ch of String(text)) {
    w += ch.charCodeAt(0) > 127 ? 11.2 : 6.4;
  }
  return Math.ceil(w) + 32;
}

function fmtDate(ts, withTime = false) {
  const d = new Date(ts * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  if (!withTime) return `${mm}-${dd}`;
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function avatarHtml(authorId, cls = "") {
  const a = AUTHOR_MAP[authorId] || { name: authorId, color: "#666", initials: "?", avatar: "" };
  const img = a.avatar ? `<img src="${a.avatar}" alt="${escapeHtml(a.name)}" loading="lazy" onerror="this.remove()" />` : "";
  return `<span class="av ${cls}" style="background:${a.color}" title="${escapeHtml(a.name)} (${escapeHtml(a.handle)})">${escapeHtml(a.initials)}${img}</span>`;
}

function deltaBadge(metric, delta) {
  if (delta === null || delta === undefined || Number.isNaN(delta)) {
    return `<span class="badge badge-neutral mono">—</span>`;
  }
  if (Math.abs(delta) < 1e-6) return `<span class="badge badge-neutral mono">0</span>`;
  let cls = "badge-neutral";
  if (metric.neutral) cls = "badge-neutral";
  else if (metric.higherIsWorse) cls = delta > 0 ? "badge-red" : "badge-green";
  else if (metric.higherIsGood) cls = delta > 0 ? "badge-green" : "badge-red";
  else cls = delta > 0 ? "badge-blue" : "badge-green";
  return `<span class="badge ${cls} mono">${metric.fmtDelta(delta)}</span>`;
}

function getWindowCommits() {
  const all = DATA.commits;
  if (state.range === "all") return all;
  const n = parseInt(state.range, 10);
  return all.slice(Math.max(0, all.length - n));
}

function buildXScale(list, padL, innerW) {
  const n = list.length;
  if (n <= 1) return () => padL + innerW / 2;
  if (state.axis === "commit") {
    return (c, localIdx) => padL + (localIdx / (n - 1)) * innerW;
  }
  const t0 = list[0].ts;
  const t1 = list[n - 1].ts;
  const span = Math.max(1, t1 - t0);
  return (c) => padL + ((c.ts - t0) / span) * innerW;
}

function findPrevMeasured(list, localIdx, key) {
  for (let i = localIdx - 1; i >= 0; i--) {
    if (list[i][key] !== null && list[i][key] !== undefined) return list[i];
  }
  return null;
}

// --- author-run-pins:start ---
function findPrevMeasuredIn(commits, beforeIdx, key) {
  for (let i = Math.min(beforeIdx, commits.length - 1); i >= 0; i--) {
    const v = commits[i][key];
    if (v !== null && v !== undefined) return commits[i];
  }
  return null;
}

function pinLabelForRun(m, item, a) {
  const endVal = item.c[m.key];
  let deltaText;
  if (item.delta === null || item.delta === undefined) {
    deltaText = m.fmtShort ? m.fmtShort(endVal) : String(endVal);
  } else if (Math.abs(item.delta) < 1e-6) {
    deltaText = "0";
  } else if (m.key === "total") {
    const d = item.delta;
    deltaText = Math.abs(d) >= 1000
      ? (d > 0 ? "+" : "") + (d / 1000).toFixed(1) + "k"
      : (d > 0 ? "+" : "") + Math.round(d);
  } else {
    deltaText = m.fmtDelta(item.delta);
  }

  let isGood = false;
  if (item.delta !== null && item.delta !== undefined && Math.abs(item.delta) > 1e-6) {
    if (m.higherIsWorse) isGood = item.delta < 0;
    else if (m.higherIsGood) isGood = item.delta > 0;
    else isGood = item.delta < 0;
  }
  return { text: `${a.name} ${deltaText}`, deltaText, isGood };
}

function buildAuthorRunPins(list, allCommits, m, xAt, ySpan, authorFilter = null) {
  if (!list || list.length === 0) return [];
  const runs = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i].a;
    if (runs.length === 0 || runs[runs.length - 1].authorId !== a) {
      runs.push({ authorId: a, localStart: i, localEnd: i, count: 1 });
    } else {
      runs[runs.length - 1].localEnd = i;
      runs[runs.length - 1].count++;
    }
  }

  const span = Math.max(1e-6, ySpan || 1);
  const pins = [];
  for (const run of runs) {
    if (authorFilter && run.authorId !== authorFilter) continue;
    let anchorLocalIdx = -1;
    for (let j = run.localEnd; j >= run.localStart; j--) {
      const v = list[j][m.key];
      if (v !== null && v !== undefined) {
        anchorLocalIdx = j;
        break;
      }
    }
    if (anchorLocalIdx < 0) continue;

    const endCommit = list[anchorLocalIdx];
    const startGlobalIdx = list[run.localStart].i - 1;
    const baseGlobalIdx = startGlobalIdx > 0 ? startGlobalIdx - 1 : -1;
    let baseCommit = null;
    if (m.sparse) {
      baseCommit = baseGlobalIdx >= 0 ? findPrevMeasuredIn(allCommits, baseGlobalIdx, m.key) : null;
    } else if (baseGlobalIdx >= 0 && baseGlobalIdx < allCommits.length) {
      baseCommit = allCommits[baseGlobalIdx];
    }

    const endVal = endCommit[m.key];
    const baseVal = baseCommit ? baseCommit[m.key] : null;
    const delta = (baseVal !== null && baseVal !== undefined && endVal !== null && endVal !== undefined)
      ? Number((endVal - baseVal).toFixed(2))
      : null;

    const mag = delta !== null ? Math.abs(delta) / span : 0.35;
    const sizeBoost = (run.count / Math.max(1, list.length)) * 0.4;
    const tailBoost = run.localEnd === list.length - 1 ? 0.08 : 0;

    pins.push({
      authorId: run.authorId,
      localStart: run.localStart,
      localEnd: run.localEnd,
      anchorLocalIdx,
      count: run.count,
      c: endCommit,
      startCommit: list[run.localStart],
      baseCommit,
      baseGlobalIdx,
      endGlobalIdx: endCommit.i - 1,
      delta,
      score: mag + sizeBoost + tailBoost,
      x: xAt(endCommit, anchorLocalIdx),
    });
  }
  return pins;
}

function layoutAvatarPins(pins, ptByLocal, m, authorMap, padL, W, padR, measureFn) {
  const candidates = [];
  for (const p of pins) {
    const pt = ptByLocal[p.anchorLocalIdx];
    if (!pt || pt.y === null || pt.y === undefined) continue;
    const a = authorMap[p.authorId] || { name: p.authorId, color: "#666", initials: "?", avatar: "" };
    const { text: valLabel, deltaText, isGood } = pinLabelForRun(m, p, a);
    const pillW = Math.max(76, measureFn(valLabel));
    let pillX = pt.x - pillW / 2;
    if (pillX < padL + 2) pillX = padL + 2;
    if (pillX + pillW > W - padR - 2) pillX = W - padR - 2 - pillW;
    candidates.push({ p, a, pt, valLabel, deltaText, isGood, pillW, pillX, mode: "dot" });
  }

  const placedPills = [];
  const byPriority = [...candidates].sort((u, v) => v.p.score - u.p.score || v.p.anchorLocalIdx - u.p.anchorLocalIdx);
  for (const item of byPriority) {
    const canFitWidth = item.pillW <= Math.max(0, W - padL - padR - 4);
    const x0 = item.pillX - 4;
    const x1 = item.pillX + item.pillW + 4;
    if (canFitWidth && !placedPills.some(([b0, b1]) => !(x1 < b0 || x0 > b1))) {
      item.mode = "pill";
      placedPills.push([x0, x1]);
    } else {
      item.mode = "dot";
    }
  }
  candidates.sort((u, v) => u.p.anchorLocalIdx - v.p.anchorLocalIdx);
  return candidates;
}
// --- author-run-pins:end ---

function renderHeader() {
  const meta = document.getElementById("brandMeta");
  const repoUrl = `https://github.com/${DATA.repo}`;
  const latest = DATA.commits[DATA.commits.length - 1];
  meta.innerHTML = `<a href="${repoUrl}" target="_blank" rel="noopener">${escapeHtml(DATA.repo)}</a><span>·</span><span>${DATA.commits.length} commits</span><span>·</span><span>更新于 ${fmtDate(DATA.generatedAt, true)}</span>`;

  const repoBtn = document.getElementById("repoLinkBtn");
  if (repoBtn) repoBtn.href = repoUrl;

  const chip = document.getElementById("healthChip");
  if (chip && latest) {
    const isOver = latest.complexity >= 1.8;
    chip.classList.toggle("is-warn", isOver);
    chip.innerHTML = `<span class="health-chip-dot"></span>${isOver ? `警戒 · ${latest.complexity.toFixed(2)}x` : `状态健康 · ${latest.complexity.toFixed(2)}x / 1.80x`}`;
  }

  const footer = document.getElementById("siteFooter");
  if (footer && latest) {
    footer.innerHTML = `
      <div class="footer-brand">
        <img src="./icon-192.png" alt="" onerror="this.src='./favicon.svg';this.onerror=null;" />
        <span>猫咖防腐化监控 · 每次提交自动采样与棘轮守门</span>
      </div>
      <div class="mono">main @ ${latest.h} · ${DATA.commits.length} commits · ${DATA.ciMeasuredCount} CI 实测</div>
    `;
  }

  const el = document.getElementById("globalAuthors");
  el.innerHTML = DATA.authors.map(a => {
    const active = state.authorFilter === null || state.authorFilter === a.id;
    return `
      <button class="avatar-btn ${active ? "is-active" : ""}" data-author="${a.id}" title="${escapeHtml(a.name)} (${escapeHtml(a.handle)}) · 点击筛选">
        ${avatarHtml(a.id)}
        <span class="av-dot" style="background:${a.color}"></span>
      </button>
    `;
  }).join("");
  el.querySelectorAll("[data-author]").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.author;
      state.authorFilter = state.authorFilter === id ? null : id;
      renderAll();
    });
  });

  const isDark = document.documentElement.dataset.theme === "dark";
  const themeMeta = document.getElementById("themeColorMeta");
  if (themeMeta) themeMeta.setAttribute("content", isDark ? "#100f0e" : "#1b1917");
  document.getElementById("themeBtn").innerHTML = isDark
    ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`
    : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
}

function renderPerfDeltaPill(oldVal, newVal) {
  if (oldVal === null || newVal === null || !oldVal) {
    return `<span class="perf-delta-pill perf-delta-flat num">—</span>`;
  }
  const pct = ((newVal - oldVal) / oldVal) * 100;
  if (Math.abs(pct) < 0.5) return `<span class="perf-delta-pill perf-delta-flat num">0.0%</span>`;
  const cls = pct < 0 ? "perf-delta-good" : "perf-delta-bad";
  return `<span class="perf-delta-pill ${cls} num">${pct > 0 ? "+" : ""}${pct.toFixed(1)}%</span>`;
}

function fmtBenchDate(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fmtBenchNs(ns) {
  if (!ns) return "—";
  if (ns >= 1e6) return (ns / 1e6).toFixed(2) + " ms";
  if (ns >= 1e3) return (ns / 1e3).toFixed(1) + " µs";
  return Math.round(ns) + " ns";
}

function fmtBenchBytes(b) {
  if (!b && b !== 0) return "—";
  if (b >= 1048576) return (b / 1048576).toFixed(2) + " MB";
  if (b >= 1024) return (b / 1024).toFixed(1) + " KB";
  return Math.round(b) + " B";
}

function buildPerfTrendSVG(records, item, fromIdx, toIdx) {
  const ptsData = records.map((r, idx) => ({ idx, r, v: item.read(r) })).filter(p => p.v !== null);
  if (ptsData.length === 0) {
    return `<div class="perf-empty-card">当前采样集暂缺「${escapeHtml(item.name)}」数据</div>`;
  }
  const W = 760, H = 296;
  const pad = { t: 34, r: 22, b: 34, l: 58 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const vals = ptsData.map(p => p.v);
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);
  if (minV === maxV) { minV *= 0.8; maxV = maxV * 1.2 || 1; }
  const span = maxV - minV;
  minV = Math.max(0, minV - span * 0.14);
  maxV = maxV + span * 0.14;

  const minTs = ptsData[0].r.ts || 0;
  const maxTs = ptsData[ptsData.length - 1].r.ts || minTs + 1;
  const xAt = (p, pos) => {
    if (ptsData.length === 1) return pad.l + plotW / 2;
    if (state.axis === "time" && maxTs > minTs) {
      return pad.l + (((p.r.ts || minTs) - minTs) / (maxTs - minTs)) * plotW;
    }
    return pad.l + (pos / (ptsData.length - 1)) * plotW;
  };
  const yAt = v => pad.t + plotH - ((v - minV) / (maxV - minV || 1)) * plotH;

  let grid = "";
  for (let g = 0; g <= 4; g++) {
    const val = minV + ((maxV - minV) * g) / 4;
    const y = yAt(val);
    grid += `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="var(--grid-line)" stroke-width="1" />`;
    grid += `<text x="${pad.l - 8}" y="${y + 4}" text-anchor="end" fill="var(--axis-ink)" font-size="11" class="num">${escapeHtml(item.fmt(val))}</text>`;
  }

  const coords = ptsData.map((p, pos) => ({ ...p, x: xAt(p, pos), y: yAt(p.v) }));
  const fromPt = coords.find(c => c.idx === fromIdx);
  const toPt = coords.find(c => c.idx === toIdx);
  let shade = "";
  if (fromPt && toPt && fromPt !== toPt) {
    const x1 = Math.min(fromPt.x, toPt.x);
    const x2 = Math.max(fromPt.x, toPt.x);
    shade = `<rect x="${x1}" y="${pad.t}" width="${Math.max(4, x2 - x1)}" height="${plotH}" fill="${item.color}" fill-opacity="0.08" rx="4" />`;
  }

  const lineD = coords.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaD = coords.length > 1
    ? `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${pad.t + plotH} L${coords[0].x.toFixed(1)},${pad.t + plotH} Z`
    : "";

  const labelStep = Math.max(1, Math.ceil(coords.length / 8));
  let labels = "";
  let markers = "";
  coords.forEach((p, pos) => {
    const isTo = p.idx === toIdx;
    const isFrom = p.idx === fromIdx;
    const lbl = state.axis === "commit" ? (p.r.tag || p.r.hash.slice(0, 7)) : fmtBenchDate(p.r.ts);
    if (pos % labelStep === 0 || pos === coords.length - 1 || isTo) {
      labels += `<text x="${p.x}" y="${H - 9}" text-anchor="middle" fill="${isTo ? "var(--ink-strong)" : "var(--axis-ink)"}" font-size="11" font-weight="${isTo ? 600 : 400}" class="mono">${escapeHtml(lbl)}</text>`;
    }
    if (isTo) {
      markers += `<line x1="${p.x}" y1="${pad.t}" x2="${p.x}" y2="${pad.t + plotH}" stroke="var(--crosshair)" stroke-dasharray="3 3" />`;
    }
    markers += `<circle data-perf-node="${p.idx}" cx="${p.x}" cy="${p.y}" r="${isTo ? 5.5 : isFrom ? 4.5 : 3.5}" fill="var(--card)" stroke="${item.color}" stroke-width="${isTo ? 2.6 : 2}" style="cursor:pointer" />`;
    markers += `<rect data-perf-node="${p.idx}" x="${p.x - 24}" y="${pad.t}" width="48" height="${plotH}" fill="transparent" style="cursor:pointer" />`;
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
      ${grid}
      ${shade}
      ${areaD ? `<path d="${areaD}" fill="url(#perfGradMain)" />` : ""}
      ${coords.length > 1 ? `<path d="${lineD}" fill="none" stroke="${item.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />` : ""}
      ${labels}
      ${markers}
    </svg>`;
}

function renderPerfCabin() {
  const host = document.getElementById("perfCabin");
  const records = Array.isArray(DATA.benchHistory) ? DATA.benchHistory : [];
  if (records.length === 0) {
    host.innerHTML = `
      <div class="card perf-empty-card">
        <div style="font-size:15px;font-weight:600;color:var(--ink-strong);margin-bottom:6px">尚未采集到性能基准历史</div>
        <div style="font-size:13px">在仓库执行 <code>make bench-record</code>。</div>
      </div>`;
    return;
  }

  if (state.perfToIdx < 0 || state.perfToIdx >= records.length) state.perfToIdx = records.length - 1;
  if (state.perfFromIdx < 0 || state.perfFromIdx >= records.length) state.perfFromIdx = 0;
  const fromC = records[state.perfFromIdx];
  const toC = records[state.perfToIdx];
  const hasWeb = records.some(r => r.web && Object.keys(r.web).length > 0);

  // Resolve sparse Go/Web snapshots cleanly: baseline looks forward inside [from..to], target carries forward from <= to.
  const resolvePair = (getter) => {
    let ov = getter(records[state.perfFromIdx]);
    if (ov === null) {
      const step = state.perfToIdx >= state.perfFromIdx ? 1 : -1;
      for (let i = state.perfFromIdx + step; step > 0 ? i <= state.perfToIdx : i >= state.perfToIdx; i += step) {
        const v = getter(records[i]);
        if (v !== null) { ov = v; break; }
      }
    }
    let nv = getter(records[state.perfToIdx]);
    if (nv === null) {
      for (let i = state.perfToIdx - 1; i >= 0; i--) {
        const v = getter(records[i]);
        if (v !== null) { nv = v; break; }
      }
    }
    return { ov, nv };
  };
  const resolveRec = (idx, pred, dir = -1) => {
    if (pred(records[idx])) return records[idx];
    for (let i = idx + dir; i >= 0 && i < records.length; i += dir) {
      if (pred(records[i])) return records[i];
    }
    return records[idx];
  };
  const fromGoRec = resolveRec(state.perfFromIdx, r => r.go && Object.keys(r.go).length > 0, state.perfToIdx >= state.perfFromIdx ? 1 : -1);
  const toGoRec = resolveRec(state.perfToIdx, r => r.go && Object.keys(r.go).length > 0, -1);
  const fromWebRec = resolveRec(state.perfFromIdx, r => r.web && Object.keys(r.web).length > 0, state.perfToIdx >= state.perfFromIdx ? 1 : -1);
  const toWebRec = resolveRec(state.perfToIdx, r => r.web && Object.keys(r.web).length > 0, -1);

  const pIdxPair = resolvePair(r => typeof r.perfIdx === "number" ? r.perfIdx : null);
  const mIdxPair = resolvePair(r => typeof r.memIdx === "number" ? r.memIdx : null);
  const mWorstPair = resolvePair(r => typeof r.memWorstRatio === "number" ? r.memWorstRatio : null);
  const ttftPair = resolvePair(r => typeof r.web?.streamTtftMs === "number" ? r.web.streamTtftMs : null);
  const domPair = resolvePair(r => typeof r.web?.bootDomNodes === "number" ? r.web.bootDomNodes : null);
  const latestMemRegressions = Array.isArray(toC.memRegressions) ? toC.memRegressions : [];
  const worstMemAlert = latestMemRegressions.length > 0 ? latestMemRegressions[0] : null;

  const goMeasuredCount = records.filter(r => r.go && Object.keys(r.go).length > 0).length;
  const webMeasuredCount = records.filter(r => r.web && Object.keys(r.web).length > 0).length;
  const webIsCarried = hasWeb && toWebRec && toWebRec.hash !== toC.hash;

  const kpiCards = [
    {
      id: "perfIdx", name: "性能总指数", color: "#0f7b6c",
      val: pIdxPair.nv !== null ? pIdxPair.nv.toFixed(2) + "x" : "—",
      oldV: pIdxPair.ov, newV: pIdxPair.nv,
      sub: pIdxPair.nv !== null ? `Go ${goMeasuredCount}/${records.length} · Web ${webMeasuredCount}/${records.length}` : "等待核心基准",
      pct: pIdxPair.nv !== null ? Math.min(100, pIdxPair.nv * 75) : 0,
    },
    {
      id: worstMemAlert ? "memWorstRatio" : "memIdx",
      name: worstMemAlert ? "后端内存最差单项" : "后端内存指数",
      color: worstMemAlert ? "#c44536" : "#84259c",
      val: worstMemAlert
        ? `${worstMemAlert.ratio.toFixed(2)}x`
        : (mIdxPair.nv !== null ? mIdxPair.nv.toFixed(2) + "x" : "—"),
      oldV: worstMemAlert ? mWorstPair.ov : mIdxPair.ov,
      newV: worstMemAlert ? worstMemAlert.ratio : mIdxPair.nv,
      sub: worstMemAlert
        ? `告警 ${worstMemAlert.key} +${worstMemAlert.deltaPct.toFixed(1)}% · 均值 ${mIdxPair.nv !== null ? mIdxPair.nv.toFixed(2) + "x" : "—"}`
        : (toGoRec.go?.BuildSummary3000Calls ? `用量 ${fmtBenchBytes(toGoRec.go.BuildSummary3000Calls.bytes)} · 列表 ${fmtBenchBytes(toGoRec.go?.ListTopics300?.bytes)}` : "Go 核心热路径分配"),
      pct: worstMemAlert
        ? Math.min(100, worstMemAlert.ratio * 75)
        : (mIdxPair.nv !== null ? Math.min(100, mIdxPair.nv * 75) : 0),
    },
    hasWeb && ttftPair.nv !== null
      ? {
          id: "web:streamTtftMs", name: "4路流式首字 TTFT", color: "#2383e2",
          val: ttftPair.nv.toFixed(1) + " ms",
          oldV: ttftPair.ov,
          newV: ttftPair.nv,
          sub: `${toWebRec.web?.streamFps != null ? `${toWebRec.web.streamFps} fps` : "fps 未采集"} · P95 ${toWebRec.web?.streamFrameP95Ms ?? "—"} ms · TBT ${toWebRec.web?.streamTbtMs != null ? `${toWebRec.web.streamTbtMs} ms` : "未采集"}${webIsCarried ? ` · 采样自 ${toWebRec.hash}` : ""}`,
          pct: Math.min(100, (ttftPair.nv / 80) * 100),
        }
      : {
          id: "BuildSummary3000Calls:ns", name: "用量页 3000 条汇总", color: "#2383e2",
          val: fmtBenchNs(toGoRec.go?.BuildSummary3000Calls?.ns),
          oldV: fromGoRec.go?.BuildSummary3000Calls?.ns ?? null,
          newV: toGoRec.go?.BuildSummary3000Calls?.ns ?? null,
          sub: `${(toGoRec.go?.BuildSummary3000Calls?.allocs || 0).toLocaleString("zh-CN")} allocs/op`,
          pct: Math.min(100, ((toGoRec.go?.BuildSummary3000Calls?.ns || 0) / 60e6) * 100),
        },
    hasWeb && domPair.nv !== null
      ? {
          id: "web:bootDomNodes", name: "首屏 DOM / 流式堆峰", color: "#c47f17",
          val: Math.round(domPair.nv).toLocaleString("zh-CN"),
          oldV: domPair.ov,
          newV: domPair.nv,
          sub: `流式堆峰 ${toWebRec.web?.streamHeapPeakMB ?? "—"} MB · 空转 ${toWebRec.web?.idleScriptMs ?? "—"} ms`,
          pct: Math.min(100, (domPair.nv / 15000) * 100),
        }
      : {
          id: "ACPParserLongReply:ns", name: "ACP 2.8MB 长回复解析", color: "#c47f17",
          val: fmtBenchNs(toGoRec.go?.ACPParserLongReply?.ns),
          oldV: fromGoRec.go?.ACPParserLongReply?.ns ?? null,
          newV: toGoRec.go?.ACPParserLongReply?.ns ?? null,
          sub: `${fmtBenchBytes(toGoRec.go?.ACPParserLongReply?.bytes)} · ${toGoRec.go?.ACPParserLongReply?.mbps ?? "—"} MB/s`,
          pct: Math.min(100, ((toGoRec.go?.ACPParserLongReply?.ns || 0) / 25e6) * 100),
        },
  ];

  const activeItem = PERF_ITEMS.find(x => x.id === state.perfMetric) || PERF_ITEMS[0];
  const pickIndices = records.length <= 5
    ? records.map((_, i) => i)
    : [...new Set([0, Math.floor(records.length / 2), records.length - 3, records.length - 2, records.length - 1])].filter(i => i >= 0 && i < records.length);

  const magpieGroups = ["后端 CPU", "后端内存", ...(hasWeb ? ["前端体感"] : [])];
  const magpieHtml = magpieGroups.map(g => {
    const rows = PERF_ITEMS.filter(it => it.group === g).map(it => {
      const { ov, nv } = resolvePair(it.read);
      if (ov === null && nv === null) return "";
      const pct = (ov && nv !== null) ? ((nv - ov) / ov) * 100 : null;
      const ratio = (ov && nv !== null) ? Math.min(100, Math.max(3, (nv / ov) * 100)) : 100;
      const regressed = pct !== null && pct > 1.5;
      const pctCls = pct === null || Math.abs(pct) < 0.5 ? "color:var(--ink-3)" : pct < 0 ? "color:var(--green-ink)" : "color:var(--danger-ink)";
      return `
        <div class="magpie-row ${state.perfMetric === it.id ? "is-active" : ""}" data-perf-metric="${it.id}">
          <span class="magpie-name">${escapeHtml(it.name)}</span>
          <div class="magpie-track"><div class="magpie-fill ${regressed ? "is-regressed" : ""}" style="width:${ratio.toFixed(1)}%"></div></div>
          <span class="magpie-nums mono">${ov !== null ? escapeHtml(it.fmt(ov)) : "—"} → <strong>${nv !== null ? escapeHtml(it.fmt(nv)) : "—"}</strong></span>
          <span class="magpie-pct num" style="${pctCls}">${pct === null ? "—" : `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`}</span>
        </div>`;
    }).filter(Boolean).join("");
    return rows ? `<div class="magpie-group-title">${g}</div>${rows}` : "";
  }).join("");

  const goKeys = Object.keys(toGoRec.go || {});
  const goRowsHtml = goKeys.map(k => {
    const cur = toGoRec.go[k];
    const prev = fromGoRec.go?.[k];
    const metricId = `${k}:ns`;
    const isSelectable = PERF_ITEMS.some(x => x.id === metricId);
    return `
      <div class="clean-row" ${isSelectable ? `data-perf-metric="${metricId}" style="cursor:pointer"` : ""}>
        <div class="file-main"><span class="file-path">${escapeHtml(k)}</span></div>
        <span class="mono" style="font-size:12px;color:var(--ink-strong)">${fmtBenchNs(cur.ns)}</span>
        <span class="mono" style="font-size:12px;color:var(--ink-2);min-width:68px;text-align:right">${fmtBenchBytes(cur.bytes)}</span>
        ${renderPerfDeltaPill(prev?.ns ?? null, cur.ns)}
      </div>`;
  }).join("");

  const webCardRows = hasWeb && toWebRec.web && Object.keys(toWebRec.web).length > 0
    ? [
        ["冷启到可交互", typeof toWebRec.web.bootInteractiveMs === "number" ? `${toWebRec.web.bootInteractiveMs} ms` : "—", fromWebRec.web?.bootInteractiveMs, toWebRec.web.bootInteractiveMs],
        ["重话题切换（5次中位数）", typeof toWebRec.web.topicSwitchMedianMs === "number" ? `${toWebRec.web.topicSwitchMedianMs} ms` : "—", fromWebRec.web?.topicSwitchMedianMs, toWebRec.web.topicSwitchMedianMs],
        ["4路流式首字 TTFT", typeof toWebRec.web.streamTtftMs === "number" ? `${toWebRec.web.streamTtftMs} ms` : "—", fromWebRec.web?.streamTtftMs, toWebRec.web.streamTtftMs],
        ["4路流式 JS 脚本耗时", typeof toWebRec.web.streamScriptMs === "number" ? `${toWebRec.web.streamScriptMs} ms` : "—", fromWebRec.web?.streamScriptMs, toWebRec.web.streamScriptMs],
        ["4路流式 JS 堆峰值", typeof toWebRec.web.streamHeapPeakMB === "number" ? `${toWebRec.web.streamHeapPeakMB} MB` : "—", fromWebRec.web?.streamHeapPeakMB, toWebRec.web.streamHeapPeakMB],
        ["流式结束后堆内存 (GC)", typeof toWebRec.web.streamHeapAfterGcMB === "number" ? `${toWebRec.web.streamHeapAfterGcMB} MB` : "—", fromWebRec.web?.streamHeapAfterGcMB, toWebRec.web.streamHeapAfterGcMB],
        ["首屏 DOM 节点数", typeof toWebRec.web.bootDomNodes === "number" ? Math.round(toWebRec.web.bootDomNodes).toLocaleString("zh-CN") : "—", fromWebRec.web?.bootDomNodes, toWebRec.web.bootDomNodes],
      ].map(([label, valStr, ov, nv]) => `
        <div class="clean-row">
          <span style="flex:1;min-width:0;font-size:12.5px;color:var(--ink-strong)">${label}</span>
          <span class="mono" style="font-size:12.5px;font-weight:600;color:var(--ink-strong)">${valStr}</span>
          ${renderPerfDeltaPill(typeof ov === "number" ? ov : null, typeof nv === "number" ? nv : null)}
        </div>`).join("")
    : `<div class="perf-empty-card" style="padding:18px 8px">尚未采集前端基准（Web ${webMeasuredCount}/${records.length}）。可在本地运行 <code>make bench-record RUN_WEB=1</code>。</div>`;

  const curActiveVal = activeItem.read(toC);
  host.innerHTML = `
    <div class="perf-kpi-strip">
      ${kpiCards.map(k => `
        <button class="perf-kpi-tile ${state.perfMetric === k.id ? "is-selected" : ""}" data-perf-metric="${k.id}">
          <div class="perf-kpi-head">
            <span class="perf-kpi-name"><span class="perf-kpi-dot" style="background:${k.color}"></span>${k.name}</span>
            ${renderPerfDeltaPill(k.oldV, k.newV)}
          </div>
          <div class="perf-kpi-val num">${k.val}</div>
          <div class="perf-kpi-sub">${escapeHtml(k.sub)}</div>
          <div class="perf-kpi-meter"><div class="perf-kpi-meter-fill" style="width:${k.pct.toFixed(0)}%;background:${k.color}"></div></div>
        </button>`).join("")}
    </div>

    <div class="grid-perf-main">
      <div class="card chart-card" style="margin-bottom:0">
        <div class="chart-toolbar">
          <div class="chart-title-wrap">
            <span class="chart-title">${escapeHtml(activeItem.name)} · 演化趋势</span>
            <span class="chart-subtitle">对比区间 ${escapeHtml(fromC.tag || fromC.hash)} → ${escapeHtml(toC.tag || toC.hash)} · 点击节点切换目标</span>
          </div>
        </div>
        <div class="chart-stage">${buildPerfTrendSVG(records, activeItem, state.perfFromIdx, state.perfToIdx)}</div>
        <div class="inspector-bar">
          <span class="insp-title">
            <span class="badge badge-blue mono">${escapeHtml(toC.hash)}</span>
            ${toC.tag ? `<span class="badge badge-green">${escapeHtml(toC.tag)}</span>` : ""}
            <span>${escapeHtml(toC.msg || "性能基准采样")}</span>
          </span>
          <span class="mono" style="font-size:12px;color:var(--ink-2)">
            ${escapeHtml(toC.env || "")}${curActiveVal !== null ? ` · 当前 <strong style="color:var(--ink-strong)">${escapeHtml(activeItem.fmt(curActiveVal))}</strong>` : ""}
          </span>
        </div>
      </div>

      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">区间前后实测对比</span>
          <span class="section-sub">点击任意行切左侧趋势</span>
        </div>
        <div class="perf-commit-picker">
          <div class="perf-commit-row">
            <span class="perf-commit-row-label">基准</span>
            ${pickIndices.map(i => `<button class="perf-commit-pill ${state.perfFromIdx === i ? "is-from" : ""}" data-perf-from="${i}">${escapeHtml(records[i].tag || records[i].hash.slice(0, 7))}</button>`).join("")}
          </div>
          <div class="perf-commit-row">
            <span class="perf-commit-row-label">目标</span>
            ${pickIndices.map(i => `<button class="perf-commit-pill ${state.perfToIdx === i ? "is-to" : ""}" data-perf-to="${i}">${escapeHtml(records[i].tag || records[i].hash.slice(0, 7))}</button>`).join("")}
          </div>
        </div>
        ${magpieHtml}
      </div>
    </div>

    <div class="grid-2">
      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">Go 核心热路径明细（${goKeys.length} 项）</span>
          <span class="section-sub mono">${escapeHtml(toC.hash)} · ${escapeHtml(toC.env || "Go benchmem")}</span>
        </div>
        <div class="clean-list">${goRowsHtml || `<div class="perf-empty-card" style="padding:16px">无 Go 基准项</div>`}</div>
      </div>
      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">前端渲染体感明细（Chrome CDP）</span>
          <span class="section-sub mono">Web ${webMeasuredCount}/${records.length}${webIsCarried ? ` · 采样自 ${escapeHtml(toWebRec.hash)}` : ""}</span>
        </div>
        <div class="clean-list">${webCardRows}</div>
      </div>
    </div>`;

  host.querySelectorAll("[data-perf-metric]").forEach(el => {
    el.addEventListener("click", () => {
      state.perfMetric = el.dataset.perfMetric;
      renderPerfCabin();
    });
  });
  host.querySelectorAll("[data-perf-from]").forEach(el => {
    el.addEventListener("click", () => {
      state.perfFromIdx = Number(el.dataset.perfFrom);
      renderPerfCabin();
    });
  });
  host.querySelectorAll("[data-perf-to], [data-perf-node]").forEach(el => {
    el.addEventListener("click", () => {
      state.perfToIdx = Number(el.dataset.perfTo ?? el.dataset.perfNode);
      renderPerfCabin();
    });
  });
}

function splitPathParts(filePath) {
  const parts = String(filePath || "").split("/");
  if (parts.length <= 1) return { dir: "", file: parts[0] || "" };
  const file = parts.pop();
  return { dir: parts.join("/") + "/", file };
}

function renderEvoPathHtml(filePath) {
  const { dir, file } = splitPathParts(filePath);
  return `<span class="evo-path-wrap mono" title="${escapeHtml(filePath)}">${dir ? `<span class="evo-path-dir">${escapeHtml(dir)}</span>` : ""}<span class="evo-path-file">${escapeHtml(file)}</span></span>`;
}

function renderEvoCabin() {
  const host = document.getElementById("evoCabin");
  if (!host) return;
  const rsi = DATA.rsi;
  const commits = Array.isArray(DATA.commits) ? DATA.commits : [];
  const latest = commits[commits.length - 1] || {};
  const repoSlug = DATA.repo || "zts212653/clowder-ai";
  const commitRef = latest.hash || "main";
  const blobBase = `https://github.com/${repoSlug}/blob/${commitRef}`;

  if (!rsi) {
    host.innerHTML = `<div class="card perf-empty-card"><div style="font-size:15px;font-weight:600;color:var(--ink-strong);margin-bottom:6px">进化闭环摘要尚未生成</div><div style="font-size:13px">在本地运行 <code>node scripts/health/collect.mjs</code>。</div></div>`;
    return;
  }

  const r = rsi.ratchet || {};
  const meta = rsi.meta || {};
  const targets = Array.isArray(rsi.targets) ? rsi.targets : [];
  const hotspots = Array.isArray(rsi.fixHotspots) ? rsi.fixHotspots : [];
  const rFiles = Array.isArray(r.files) ? r.files : [];

  const fileRowsHtml = rFiles.length > 0
    ? rFiles.map(f => {
        const pct = f.limit > 0 ? Math.min(100, Math.round((f.loc / f.limit) * 100)) : 100;
        const cls = f.headroom <= 0 ? "is-over" : f.headroom <= 15 ? "is-tight" : "";
        const headroomLabel = f.headroom <= 0 ? `超 ${Math.abs(f.headroom)} 行` : `余 ${f.headroom} 行`;
        return `
          <div class="clean-row evo-row">
            <a class="evo-row-main" href="${blobBase}/${encodeURI(f.path)}" target="_blank" rel="noopener">${renderEvoPathHtml(f.path)}</a>
            <div class="evo-row-meta">
              <div class="evo-headroom-bar" title="${pct}% (${f.loc}/${f.limit})"><div class="evo-headroom-fill ${cls}" style="width:${pct}%"></div></div>
              <span class="mono" style="font-size:12px;color:var(--ink-2);min-width:86px;text-align:right;font-variant-numeric:tabular-nums">${f.loc.toLocaleString("zh-CN")}/${f.limit.toLocaleString("zh-CN")}</span>
              <span class="badge ${f.headroom <= 0 ? "badge-red" : f.headroom <= 15 ? "badge-amber" : "badge-green"} mono" style="min-width:68px;justify-content:center">${headroomLabel}</span>
            </div>
          </div>`;
      }).join("")
    : `<div style="font-size:12.5px;color:var(--ink-3);padding:10px 0">当前无超长豁免文件 🎉</div>`;

  const kindBadge = {
    monolith: ["badge-amber", "豁免紧绷"],
    rework_hotspot: ["badge-blue", "高频修复"],
    duplicate: ["badge-purple", "相似重复"],
  };
  const targetRowsHtml = targets.length > 0
    ? targets.map(t => {
        const [bCls, bLabel] = kindBadge[t.kind] || ["badge-blue", t.kind || "靶点"];
        const lineSuffix = t.line && t.line > 1 ? `#L${t.line}` : "";
        return `
          <div class="clean-row evo-row">
            <span class="badge ${bCls}" style="flex-shrink:0">${bLabel}</span>
            <a class="evo-row-main" href="${blobBase}/${encodeURI(t.path)}${lineSuffix}" target="_blank" rel="noopener">
              ${renderEvoPathHtml(t.path)}
              <div style="font-size:11.5px;color:var(--ink-3);margin-top:1px">${escapeHtml(t.reason || "")}</div>
            </a>
            <div class="evo-row-meta">
              <span class="mono" style="font-size:12px;color:var(--ink-strong);text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(t.metric || "")}</span>
            </div>
          </div>`;
      }).join("")
    : `<div style="font-size:12.5px;color:var(--ink-3);padding:10px 0">暂无明显进化靶点</div>`;

  const targetPathSet = new Set(targets.map(t => t.path));
  const extraHotspots = hotspots.filter(h => !targetPathSet.has(h.path));
  const displayHotspots = extraHotspots.length > 0 ? extraHotspots : hotspots.slice(0, 5);
  const hotspotRowsHtml = displayHotspots.length > 0
    ? displayHotspots.map(h => `
        <div class="clean-row evo-row">
          <a class="evo-row-main" href="${blobBase}/${encodeURI(h.path)}" target="_blank" rel="noopener">${renderEvoPathHtml(h.path)}</a>
          <div class="evo-row-meta">
            <span class="mono" style="font-size:12px;color:var(--ink-strong);min-width:62px;text-align:right;font-variant-numeric:tabular-nums">修复 ${h.fixCount} 次</span>
            <span class="mono" style="font-size:11.5px;color:var(--ink-3);min-width:54px;text-align:right;font-variant-numeric:tabular-nums">共改 ${h.totalCount}</span>
            <span class="mono" style="font-size:11.5px;color:var(--ink-3);min-width:56px;text-align:right;font-variant-numeric:tabular-nums">${(h.loc || 0).toLocaleString("zh-CN")} 行</span>
          </div>
        </div>`).join("")
    : `<div style="font-size:12.5px;color:var(--ink-3);padding:10px 0">近 100 次提交无高频修复聚集</div>`;

  const webCovStr = meta.benchTotal > 0 ? `${meta.webBenchCount ?? 0}/${meta.benchTotal} (${meta.webBenchCoverage ?? 0}%)` : "0/0";
  host.innerHTML = `
    <div class="evo-summary-grid">
      <div class="evo-stat-card">
        <div class="evo-stat-label">豁免文件已毕业</div>
        <div class="evo-stat-val">${r.graduated ?? 0}</div>
        <div class="evo-stat-sub">当前豁免中 ${r.exemptFiles ?? 0} 份</div>
      </div>
      <div class="evo-stat-card">
        <div class="evo-stat-label">巨石文件 ≥1k</div>
        <div class="evo-stat-val">${r.monoliths ?? 0}</div>
        <div class="evo-stat-sub">余量 ≤5 行：${r.headroomZero ?? 0} 份</div>
      </div>
      <div class="evo-stat-card">
        <div class="evo-stat-label">历史棘轮更新</div>
        <div class="evo-stat-val">${r.tightenCount100 ?? 0}</div>
        <div class="evo-stat-sub">业务债务上限 ${r.maxCodeDebtMarkers ?? 0}</div>
      </div>
      <div class="evo-stat-card">
        <div class="evo-stat-label">守卫规则 / 复盘</div>
        <div class="evo-stat-val">${meta.guardRules ?? 0} / ${meta.postmortems ?? 0}</div>
        <div class="evo-stat-sub">check.mjs + Guard · postmortem</div>
      </div>
      <div class="evo-stat-card">
        <div class="evo-stat-label">Web 基准覆盖率</div>
        <div class="evo-stat-val">${meta.webBenchCoverage ?? 0}%</div>
        <div class="evo-stat-sub">${webCovStr}</div>
      </div>
    </div>

    <div class="grid-2" style="margin-bottom:14px">
      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">棘轮毕业与豁免余量</span>
          <span class="section-sub mono">缓冲 +${r.fileBuffer ?? 50} 行 · 源码固定 ${escapeHtml(commitRef.slice(0, 7))}</span>
        </div>
        <div class="clean-list">${fileRowsHtml}</div>
      </div>
      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">下一进化靶点 Top ${targets.length}</span>
          <span class="section-sub">确定性只读筛选 · 无综合假总分</span>
        </div>
        <div class="clean-list">${targetRowsHtml}</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">高频修复热点 Top ${hotspots.length}（近 100 提交）</span>
          <span class="section-sub">仅统计非测试源码</span>
        </div>
        <div class="clean-list">${hotspotRowsHtml}</div>
      </div>
      <div class="card card-pad">
        <div class="section-head">
          <span class="section-title">守卫与复盘 · 公私闭环边界</span>
          <span class="section-sub">0 新表 · 物理隔离</span>
        </div>
        <div class="evo-boundary-grid">
          <div class="evo-boundary-box">
            <div class="evo-boundary-title"><span class="badge badge-green">公开只读真源</span></div>
            <ul class="evo-boundary-list">
              <li>仓库结构、棘轮水位、公开 CI 与基准趋势</li>
              <li>所有靶点直链对应 commit 源码行号</li>
              <li>不含本机 Token、费用、会话或私有记忆</li>
            </ul>
          </div>
          <div class="evo-boundary-box">
            <div class="evo-boundary-title"><span class="badge badge-blue">本机零出机 L3 闭环</span></div>
            <ul class="evo-boundary-list">
              <li>确定性探针低噪筛选（无命中 0 Token）</li>
              <li>命中经 <code>clowder ask</code> 人工拍板后开 worktree</li>
              <li>验收通过后由 <code>make health-ratchet</code> 单向收紧</li>
            </ul>
          </div>
        </div>
      </div>
    </div>`;
}

function renderAll() {
  renderHeader();
  document.querySelectorAll("#cabinSeg [data-cabin]").forEach(b => {
    const active = b.dataset.cabin === state.cabin;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  const structEl = document.getElementById("structCabin");
  const perfEl = document.getElementById("perfCabin");
  const evoEl = document.getElementById("evoCabin");
  const rangeSeg = document.getElementById("rangeSeg");
  const authorsEl = document.getElementById("globalAuthors");
  if (structEl) structEl.style.display = state.cabin === "struct" ? "" : "none";
  if (perfEl) perfEl.style.display = state.cabin === "perf" ? "" : "none";
  if (evoEl) evoEl.style.display = state.cabin === "evo" ? "" : "none";
  if (rangeSeg) rangeSeg.style.display = state.cabin === "struct" ? "" : "none";
  if (authorsEl) authorsEl.style.display = state.cabin === "struct" ? "" : "none";
  if (state.cabin === "perf") {
    renderPerfCabin();
    return;
  }
  if (state.cabin === "evo") {
    renderEvoCabin();
    return;
  }
  const list = getWindowCommits();
  const latest = list[list.length - 1];
  const first = list[0];

  const minGlobal = first.i - 1;
  const maxGlobal = latest.i - 1;
  if (state.selectedIdx < minGlobal || state.selectedIdx > maxGlobal) {
    state.selectedIdx = maxGlobal;
  }

  const measuredInWindow = list.filter(c => c.testSec !== null || c.goTestSec !== null || c.webTestSec !== null);
  const latestMeasured = measuredInWindow[measuredInWindow.length - 1] || null;
  const firstMeasured = measuredInWindow[0] || null;

  // 1. KPI Strip
  const strip = document.getElementById("kpiStrip");
  strip.innerHTML = KPI_METRICS.map(m => {
    let curVal = latest[m.key];
    let diff = null;
    if (m.sparse) {
      curVal = latestMeasured ? (latestMeasured[m.key] ?? latestMeasured.goTestSec ?? latestMeasured.webTestSec ?? null) : null;
      diff = (latestMeasured && firstMeasured && latestMeasured !== firstMeasured && latestMeasured[m.key] !== null && firstMeasured[m.key] !== null)
        ? Number((latestMeasured[m.key] - firstMeasured[m.key]).toFixed(1))
        : null;
    } else {
      const a = curVal;
      const b = first[m.key];
      diff = (typeof a === "number" && typeof b === "number") ? Number((a - b).toFixed(2)) : null;
    }
    const isSel = state.metric === m.key
      || (m.key === "complexity" && FACTOR_KEYS.has(state.metric))
      || (m.key === "mass20" && CONSERVED_KEYS.has(state.metric) && state.metric !== "churnRate");
    const isCmp = state.compare === m.key;
    const warn = m.threshold && curVal !== null && curVal >= m.threshold;
    let railHtml = "";
    if (m.threshold && curVal !== null) {
      const pct = Math.min(100, Math.max(4, Math.round((Math.max(0, curVal) / m.threshold) * 100)));
      const col = warn ? "var(--danger)" : pct >= 78 ? "var(--amber)" : m.color;
      railHtml = `<div class="kpi-rail" title="相对红线 ${m.thresholdLabel}：${pct}%"><div class="kpi-rail-fill" style="width:${pct}%;background:${col};opacity:0.78"></div></div>`;
    } else {
      railHtml = `<div class="kpi-rail" style="opacity:0.45"><div class="kpi-rail-fill" style="width:100%;background:${m.color};opacity:0.25"></div></div>`;
    }
    return `
      <button class="kpi-tile ${isSel ? "is-selected" : ""} ${isCmp ? "is-compare" : ""}" data-metric="${m.key}">
        <div class="kpi-head">
          <span class="kpi-label">${m.name}</span>
          <span style="color:${warn ? "var(--danger)" : m.color};display:inline-flex;">${KPI_ICONS[m.key] || `<span class="kpi-dot" style="background:${warn ? "var(--danger)" : m.color}"></span>`}</span>
        </div>
        <div class="kpi-val-row">
          <span class="kpi-val num">${m.fmt(curVal)}</span>
          ${deltaBadge(m, diff)}
        </div>
        <div class="kpi-sub">${m.sub(latest, latestMeasured)}</div>
        ${railHtml}
      </button>
    `;
  }).join("");

  strip.querySelectorAll(".kpi-sub a").forEach(a => {
    a.addEventListener("click", (e) => e.stopPropagation());
  });
  strip.querySelectorAll("[data-metric]").forEach(btn => {
    btn.addEventListener("click", (e) => {
      const k = btn.dataset.metric;
      if (state.compare && k === state.compare) {
        state.compare = null;
      } else if (e.shiftKey && k !== state.metric) {
        state.compare = k;
      } else {
        if (state.compare === k) state.compare = null;
        state.metric = k;
      }
      renderAll();
    });
  });

  // 2. Factor drill-down bar (complexity factors OR conserved physical quantities)
  const factorBar = document.getElementById("factorBar");
  const activeFactors = FACTOR_KEYS.has(state.metric)
    ? COMPLEXITY_FACTORS
    : CONSERVED_KEYS.has(state.metric)
      ? CONSERVED_FACTORS
      : null;
  factorBar.classList.toggle("is-show", Boolean(activeFactors));
  if (activeFactors) {
    factorBar.innerHTML = activeFactors.map(f => {
      const active = state.metric === f.key;
      return `
        <button class="factor-btn ${active ? "is-active" : ""}" data-factor="${f.key}">
          <span>${f.short}</span>
          <span class="factor-val mono">${f.fmt(latest[f.key])}</span>
        </button>
      `;
    }).join("");
    factorBar.querySelectorAll("[data-factor]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.metric = btn.dataset.factor;
        renderAll();
      });
    });
  }

  document.getElementById("toggleAvatars").classList.toggle("is-on", state.showAvatars);
  const cmpBtn = document.getElementById("toggleCompare");
  cmpBtn.classList.toggle("is-on", Boolean(state.compare));
  cmpBtn.innerHTML = state.compare
    ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg> 对比：${ALL_METRICS[state.compare].name}`
    : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg> 叠加对比`;

  const m1 = ALL_METRICS[state.metric];
  const m2 = state.compare ? ALL_METRICS[state.compare] : null;
  document.getElementById("chartTitle").textContent = m2 ? `${m1.name} vs ${m2.name}` : m1.name;
  document.getElementById("chartSub").textContent = m1.desc
    + (m1.sparse ? ` · 窗口内实测 ${measuredInWindow.length} 次` : "")
    + (state.authorFilter ? ` · 仅高亮 ${AUTHOR_MAP[state.authorFilter].name}` : "");

  document.getElementById("chartLegend").innerHTML = `
    <span class="badge badge-neutral" style="gap:5px;"><span class="kpi-dot" style="background:${m1.color}"></span>${m1.name}</span>
    ${m2 ? `<span class="badge badge-neutral" style="gap:5px;"><span class="kpi-dot" style="background:${m2.color}"></span>${m2.name}（右轴）</span>` : ""}
  `;

  drawHeroChart(list, m1, m2);
  renderInspector(list);
  renderBottomTables(list);
}

function drawHeroChart(list, m1, m2) {
  const svg = document.getElementById("heroSvg");
  const stage = document.getElementById("chartStage");
  const tooltip = document.getElementById("tooltip");
  const W = Math.max(320, stage.clientWidth || 960);
  const H = 328;
  const padL = 58, padR = m2 ? 56 : 24, padT = 46, padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const xAt = buildXScale(list, padL, innerW);

  const gridStroke = cssVar("--grid-line");
  const axisInk = cssVar("--axis-ink");
  const crossInk = cssVar("--crosshair");
  const pinBg = cssVar("--pin-bg");
  const pinBorder = cssVar("--pin-border");
  const inkStrong = cssVar("--ink-strong");
  const greenInk = cssVar("--green-ink");

  const metricValOf = (c, key) => {
    if (key === "testSec") return c.testSec ?? c.goTestSec ?? c.webTestSec ?? null;
    return c[key];
  };
  const valid1 = list.map((c, idx) => ({ idx, c, v: metricValOf(c, m1.key) })).filter(p => p.v !== null && p.v !== undefined);
  if (valid1.length === 0) {
    svg.innerHTML = `<text x="${W/2}" y="${H/2}" text-anchor="middle" fill="${axisInk}" font-size="13">当前窗口内暂无 ${m1.name} 实测记录，可切换“全量”查看</text>`;
    return;
  }

  let min1 = Math.min(...valid1.map(p => p.v));
  let max1 = Math.max(...valid1.map(p => p.v));
  if (m1.allowNegative) {
    min1 = Math.min(min1, 0);
    max1 = Math.max(max1, 0);
  }
  if (m1.threshold) {
    max1 = Math.max(max1, m1.threshold * 1.04);
    min1 = Math.min(min1, m1.allowNegative ? min1 : m1.threshold * 0.96);
  }
  if (min1 === max1) { min1 -= 0.5; max1 += 0.5; }
  const padY1 = (max1 - min1) * 0.13;
  min1 = m1.allowNegative ? (min1 - padY1) : Math.max(0, min1 - padY1);
  max1 = max1 + padY1;
  const y1At = v => padT + innerH - ((v - min1) / (max1 - min1)) * innerH;
  const baseLineY1 = m1.allowNegative && min1 < 0 && max1 > 0 ? y1At(0) : (padT + innerH);

  const validPts1 = valid1.map(p => ({ ...p, x: xAt(p.c, p.idx), y: y1At(p.v) }));
  const linePath1 = validPts1.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath1 = `${linePath1} L${validPts1[validPts1.length - 1].x.toFixed(1)},${baseLineY1.toFixed(1)} L${validPts1[0].x.toFixed(1)},${baseLineY1.toFixed(1)} Z`;

  const ptByLocal = list.map((c, idx) => {
    const x = xAt(c, idx);
    const v = metricValOf(c, m1.key);
    return { x, y: (v !== null && v !== undefined) ? y1At(v) : null, c };
  });

  let linePath2 = "";
  let min2 = 0, max2 = 1;
  if (m2) {
    const valid2 = list.map((c, idx) => ({ idx, c, v: c[m2.key] })).filter(p => p.v !== null && p.v !== undefined);
    if (valid2.length > 0) {
      min2 = Math.min(...valid2.map(p => p.v));
      max2 = Math.max(...valid2.map(p => p.v));
      if (min2 === max2) { min2 -= 0.5; max2 += 0.5; }
      const padY2 = (max2 - min2) * 0.13;
      min2 = m2.allowNegative ? (min2 - padY2) : Math.max(0, min2 - padY2);
      max2 = max2 + padY2;
      const y2At = v => padT + innerH - ((v - min2) / (max2 - min2)) * innerH;
      linePath2 = valid2.map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.c, p.idx).toFixed(1)},${y2At(p.v).toFixed(1)}`).join(" ");
    }
  }

  let gridHtml = "";
  for (let t = 0; t <= 4; t++) {
    const frac = t / 4;
    const y = padT + innerH * (1 - frac);
    const v = min1 + (max1 - min1) * frac;
    const vDisp = m1.key === "complexity" ? v : Math.round(v);
    gridHtml += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${gridStroke}" stroke-dasharray="${t === 0 ? "" : "2,3"}" />`;
    gridHtml += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${axisInk}" font-size="11" class="mono">${m1.fmtShort(vDisp)}</text>`;
    if (m2 && linePath2) {
      const v2 = min2 + (max2 - min2) * frac;
      const v2Disp = m2.key === "complexity" ? v2 : Math.round(v2);
      gridHtml += `<text x="${W - padR + 8}" y="${(y + 4).toFixed(1)}" text-anchor="start" fill="${m2.color}" font-size="11" opacity="0.82" class="mono">${m2.fmtShort(v2Disp)}</text>`;
    }
  }

  let xAxisHtml = "";
  const xTicks = W < 520 ? 3 : 6;
  for (let t = 0; t <= xTicks; t++) {
    const idx = Math.round((t / xTicks) * (list.length - 1));
    const c = list[idx];
    const x = xAt(c, idx);
    const label = state.axis === "commit" ? `#${c.i} (${fmtDate(c.ts)})` : fmtDate(c.ts, true);
    xAxisHtml += `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${t === 0 ? "start" : t === xTicks ? "end" : "middle"}" fill="${axisInk}" font-size="11" class="mono">${label}</text>`;
  }

  let threshHtml = "";
  if (m1.allowNegative && min1 < 0 && max1 > 0) {
    const zy = y1At(0);
    threshHtml += `<line x1="${padL}" y1="${zy.toFixed(1)}" x2="${W - padR}" y2="${zy.toFixed(1)}" stroke="${axisInk}" stroke-width="1" stroke-dasharray="3,3" opacity="0.5" />`;
  }
  if (m1.threshold && m1.threshold >= min1 && m1.threshold <= max1) {
    const ty = y1At(m1.threshold);
    threshHtml += `
      <line x1="${padL}" y1="${ty.toFixed(1)}" x2="${W - padR}" y2="${ty.toFixed(1)}" stroke="#d94343" stroke-width="1.2" stroke-dasharray="5,4" opacity="0.72" />
      <rect x="${W - padR - 88}" y="${(ty - 19).toFixed(1)}" width="86" height="16" rx="4" fill="rgba(217,67,67,0.12)" />
      <text x="${W - padR - 45}" y="${(ty - 7).toFixed(1)}" text-anchor="middle" fill="#d94343" font-size="10.5" font-weight="600">${m1.thresholdLabel}</text>
    `;
  }

  let dotsHtml = "";
  if (m1.sparse) {
    for (const p of validPts1) {
      const a = AUTHOR_MAP[p.c.a] || { color: m1.color };
      const dim = state.authorFilter && p.c.a !== state.authorFilter ? 0.25 : 1;
      dotsHtml += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.6" fill="${a.color}" stroke="${pinBg}" stroke-width="1.4" opacity="${dim}" />`;
    }
  } else {
    const showAdrMarks = CONSERVED_KEYS.has(m1.key);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const a = AUTHOR_MAP[c.a] || { color: "#888" };
      const pt = ptByLocal[i];
      if (pt.y === null) continue;
      if (showAdrMarks && c.adrChanged) {
        dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="4.2" fill="#d94343" stroke="${pinBg}" stroke-width="1.5"><title>改动了 AGENTS.md / docs/ADR.md</title></circle>`;
      } else if (state.authorFilter && c.a === state.authorFilter) {
        dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.2" fill="${a.color}" stroke="${pinBg}" stroke-width="1.2" />`;
      } else if (i > 0 && m1.higherIsWorse && c[m1.key] < list[i - 1][m1.key] && (m1.key === "complexity" ? list[i - 1].complexity - c.complexity >= 0.02 : true)) {
        dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.2" fill="#0f7b6c" stroke="${pinBg}" stroke-width="1.2" />`;
      } else if (c.net < -300) {
        dotsHtml += `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3" fill="#0f7b6c" stroke="${pinBg}" stroke-width="1.2" />`;
      }
    }
  }

  let defsHtml = `
    <linearGradient id="aAreaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${m1.color}" stop-opacity="0.16" />
      <stop offset="100%" stop-color="${m1.color}" stop-opacity="0.01" />
    </linearGradient>
  `;
  let pinsHtml = "";
  if (state.showAvatars) {
    const pins = buildAuthorRunPins(list, DATA.commits, m1, xAt, max1 - min1, state.authorFilter);
    const laidOut = layoutAvatarPins(pins, ptByLocal, m1, AUTHOR_MAP, padL, W, padR, measurePillWidth);
    const dotItems = laidOut.filter(it => it.mode === "dot");
    const pillItems = laidOut.filter(it => it.mode === "pill");
    let clipSeq = 0;

    const buildRunMeta = ({ p, a, deltaText }) => {
      const spanText = p.count > 1 ? `#${p.startCommit.i}–#${p.c.i}（${p.count} 笔）` : `#${p.c.i}（1 笔）`;
      const summary = `${a.name} · 本批 ${spanText} · ${m1.name} ${deltaText}`;
      return {
        summary,
        attrs: `data-gidx="${p.endGlobalIdx}" data-base-gidx="${p.baseGlobalIdx}" data-count="${p.count}" data-run-summary="${escapeHtml(summary)}"`,
      };
    };

    // Draw compact avatar-only dots first (on curve), then full pills above so text is never obscured.
    for (const item of dotItems) {
      const { p, a, pt, isGood } = item;
      const px = pt.x, py = pt.y;
      const ringColor = isGood ? "#0f7b6c" : a.color;
      const clipId = `clip-a-${clipSeq++}`;
      const { summary, attrs } = buildRunMeta(item);
      defsHtml += `<clipPath id="${clipId}"><circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="8" /></clipPath>`;
      pinsHtml += `
        <g class="pin-node pin-dot" ${attrs} style="cursor:pointer">
          <title>${escapeHtml(summary)}</title>
          <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="10.2" fill="${pinBg}" stroke="${ringColor}" stroke-width="1.5" />
          <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="8" fill="${a.color}" />
          <text x="${px.toFixed(1)}" y="${(py + 3).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="8.2" font-weight="600">${escapeHtml(a.initials)}</text>
          ${a.avatar ? `<image href="${a.avatar}" x="${(px - 8).toFixed(1)}" y="${(py - 8).toFixed(1)}" width="16" height="16" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice" />` : ""}
        </g>
      `;
    }

    for (const item of pillItems) {
      const { p, a, pt, valLabel, isGood, pillW, pillX } = item;
      const px = pt.x, py = pt.y;
      let pinY = Math.max(19, Math.min(py - 28, padT + innerH - 36));
      for (const d of dotItems) {
        if (d.pt.x >= pillX - 10 && d.pt.x <= pillX + pillW + 10 && Math.abs(pinY - d.pt.y) < 22) {
          pinY = Math.max(14, Math.min(pinY, d.pt.y - 24));
        }
      }
      const ringColor = isGood ? "#0f7b6c" : a.color;
      const avCx = pillX + 12;
      const clipId = `clip-a-${clipSeq++}`;
      const { summary, attrs } = buildRunMeta(item);
      defsHtml += `<clipPath id="${clipId}"><circle cx="${avCx.toFixed(1)}" cy="${pinY.toFixed(1)}" r="9" /></clipPath>`;
      pinsHtml += `
        <g class="pin-node pin-pill" ${attrs} style="cursor:pointer">
          <title>${escapeHtml(summary)}</title>
          <line x1="${px.toFixed(1)}" y1="${(pinY + 12).toFixed(1)}" x2="${px.toFixed(1)}" y2="${py.toFixed(1)}" stroke="${ringColor}" stroke-width="1" stroke-dasharray="2,2" opacity="0.55" />
          <circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="3.6" fill="${ringColor}" stroke="${pinBg}" stroke-width="1.5" />
          <rect x="${pillX.toFixed(1)}" y="${(pinY - 12).toFixed(1)}" width="${pillW.toFixed(1)}" height="24" rx="12" fill="${pinBg}" stroke="${pinBorder}" stroke-width="1" />
          <circle cx="${avCx.toFixed(1)}" cy="${pinY.toFixed(1)}" r="9" fill="${a.color}" />
          <text x="${avCx.toFixed(1)}" y="${(pinY + 3.4).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="8.8" font-weight="600">${escapeHtml(a.initials)}</text>
          ${a.avatar ? `<image href="${a.avatar}" x="${(avCx - 9).toFixed(1)}" y="${(pinY - 9).toFixed(1)}" width="18" height="18" clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice" />` : ""}
          <text x="${(pillX + 25).toFixed(1)}" y="${(pinY + 3.6).toFixed(1)}" fill="${isGood ? greenInk : inkStrong}" font-size="10.5" font-weight="600" class="num">${escapeHtml(valLabel)}</text>
        </g>
      `;
    }
  }

  let brushHtml = "";
  if (state.brush) {
    const i0 = Math.max(0, state.brush.startGlobalIdx - (list[0].i - 1));
    const i1 = Math.min(list.length - 1, state.brush.endGlobalIdx - (list[0].i - 1));
    if (i1 > i0) {
      const bx0 = xAt(list[i0], i0);
      const bx1 = xAt(list[i1], i1);
      brushHtml = `<rect x="${bx0.toFixed(1)}" y="${padT}" width="${(bx1 - bx0).toFixed(1)}" height="${innerH}" fill="rgba(35,131,226,0.10)" stroke="rgba(35,131,226,0.45)" stroke-width="1" rx="3" />`;
    }
  }

  const selLocal = Math.max(0, Math.min(list.length - 1, state.selectedIdx - (list[0].i - 1)));
  const selPt = ptByLocal[selLocal];
  const selMarker = `
    <line x1="${selPt.x.toFixed(1)}" y1="${padT}" x2="${selPt.x.toFixed(1)}" y2="${padT + innerH}" stroke="${crossInk}" stroke-width="1" />
    ${selPt.y !== null ? `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="5" fill="${m1.color}" stroke="${pinBg}" stroke-width="2" />` : ""}
  `;

  svg.innerHTML = `
    <defs>${defsHtml}</defs>
    ${gridHtml}
    ${xAxisHtml}
    ${threshHtml}
    ${brushHtml}
    <path d="${areaPath1}" fill="url(#aAreaGrad)" />
    <path d="${linePath1}" fill="none" stroke="${m1.color}" stroke-width="2" stroke-linejoin="round" />
    ${linePath2 ? `<path d="${linePath2}" fill="none" stroke="${m2.color}" stroke-width="1.8" stroke-dasharray="4,3" stroke-linejoin="round" opacity="0.88" />` : ""}
    ${dotsHtml}
    ${selMarker}
    <g id="hoverLayer" style="display:none;pointer-events:none">
      <line id="hoverLine" y1="${padT}" y2="${padT + innerH}" stroke="${crossInk}" stroke-width="1" stroke-dasharray="3,2" />
      <circle id="hoverDot" r="5" fill="${m1.color}" stroke="${pinBg}" stroke-width="2" />
    </g>
    <rect id="dragRect" y="${padT}" height="${innerH}" fill="rgba(35,131,226,0.12)" stroke="rgba(35,131,226,0.5)" stroke-width="1" style="display:none;pointer-events:none" />
    <rect id="hitRect" x="${padL}" y="${padT - 20}" width="${innerW}" height="${innerH + 24}" fill="transparent" style="cursor:crosshair" />
    ${pinsHtml}
  `;

  svg.querySelectorAll(".pin-node").forEach(g => {
    g.addEventListener("click", (e) => {
      e.stopPropagation();
      const endG = parseInt(g.dataset.gidx, 10);
      const baseG = parseInt(g.dataset.baseGidx, 10);
      const cnt = parseInt(g.dataset.count, 10);
      if (cnt > 1 && baseG >= 0) {
        state.brush = { startGlobalIdx: baseG, endGlobalIdx: endG };
      } else {
        state.brush = null;
      }
      state.selectedIdx = endG;
      renderAll();
    });
  });

  const hit = document.getElementById("hitRect");
  const hoverLayer = document.getElementById("hoverLayer");
  const hoverLine = document.getElementById("hoverLine");
  const hoverDot = document.getElementById("hoverDot");
  const dragRect = document.getElementById("dragRect");

  function findNearest(clientX) {
    const rect = svg.getBoundingClientRect();
    const mx = ((clientX - rect.left) / rect.width) * W;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < ptByLocal.length; i++) {
      if (m1.sparse && ptByLocal[i].y === null) continue;
      const d = Math.abs(ptByLocal[i].x - mx);
      if (d < bestD) { bestD = d; best = i; }
    }
    return { localIdx: best, mx };
  }

  let dragging = false;
  let dragStartLocal = 0;

  hit.addEventListener("mousedown", (e) => {
    dragging = true;
    dragStartLocal = findNearest(e.clientX).localIdx;
    window.addEventListener("mouseup", (ue) => {
      if (!dragging) return;
      dragging = false;
      dragRect.style.display = "none";
      const endLocal = findNearest(ue.clientX).localIdx;
      if (Math.abs(endLocal - dragStartLocal) >= 2) {
        const lo = Math.min(dragStartLocal, endLocal);
        const hi = Math.max(dragStartLocal, endLocal);
        state.brush = { startGlobalIdx: list[lo].i - 1, endGlobalIdx: list[hi].i - 1 };
        state.selectedIdx = list[hi].i - 1;
      } else {
        state.brush = null;
        state.selectedIdx = list[endLocal].i - 1;
      }
      renderAll();
    }, { once: true });
  });

  svg.onmousemove = (e) => {
    const pinEl = e.target && e.target.closest ? e.target.closest(".pin-node") : null;
    const rectSvg = svg.getBoundingClientRect();
    const mx = ((e.clientX - rectSvg.left) / rectSvg.width) * W;
    if (!pinEl && (mx < padL - 10 || mx > W - padR + 10)) {
      hoverLayer.style.display = "none";
      tooltip.classList.remove("is-show");
      return;
    }
    const localIdx = pinEl
      ? Math.max(0, Math.min(list.length - 1, parseInt(pinEl.dataset.gidx, 10) - (list[0].i - 1)))
      : findNearest(e.clientX).localIdx;
    const c = list[localIdx];
    const prev = m1.sparse ? findPrevMeasured(list, localIdx, m1.key) : list[Math.max(0, localIdx - 1)];
    const pt = ptByLocal[localIdx];

    hoverLayer.style.display = "block";
    hoverLine.setAttribute("x1", pt.x);
    hoverLine.setAttribute("x2", pt.x);
    if (pt.y !== null) {
      hoverDot.style.display = "block";
      hoverDot.setAttribute("cx", pt.x);
      hoverDot.setAttribute("cy", pt.y);
    } else {
      hoverDot.style.display = "none";
    }

    if (dragging && Math.abs(localIdx - dragStartLocal) >= 2) {
      const x0 = Math.min(ptByLocal[dragStartLocal].x, pt.x);
      const x1 = Math.max(ptByLocal[dragStartLocal].x, pt.x);
      dragRect.style.display = "block";
      dragRect.setAttribute("x", x0);
      dragRect.setAttribute("width", x1 - x0);
    }

    const a = AUTHOR_MAP[c.a] || { name: c.a };
    const dm1 = (prev && c[m1.key] !== null && prev[m1.key] !== null)
      ? Number((c[m1.key] - prev[m1.key]).toFixed(2))
      : null;

    let extraRows = "";
    if (CONSERVED_KEYS.has(m1.key)) {
      const bn = c.bizNet ?? c.net;
      const flags = [];
      if (c.adrChanged) flags.push("改红线/ADR");
      if (c.innerFixes > 0) flags.push(`内含 ${c.innerFixes} fix`);
      extraRows = `
        <div class="tt-kv"><span class="tt-k">本次业务净增</span><span class="tt-v mono" style="color:${bn >= 800 ? "var(--danger-ink)" : bn >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}">${fmtSignedK(bn)} 行 (20次 ${fmtSignedK(c.mass20)})</span></div>
        <div class="tt-kv"><span class="tt-k">公共表面积</span><span class="tt-v mono">${c.surface ?? "—"} (路由 ${c.routes ?? 0} · 表 ${c.tables})</span></div>
        <div class="tt-kv"><span class="tt-k">物理短期覆写</span><span class="tt-v mono">${(c.churnRate ?? 0).toFixed(1)}% (标题重复 ${(c.reworkRate ?? 0).toFixed(0)}%)</span></div>
        <div class="tt-kv"><span class="tt-k">审校线索</span><span class="tt-v mono">${flags.length ? flags.join(" · ") : "无特殊触发"}</span></div>
      `;
    } else if (FACTOR_KEYS.has(m1.key)) {
      extraRows = `
        <div class="tt-kv"><span class="tt-k">加权文件 / 规则</span><span class="tt-v mono">${c.wFileLoc}行 / ${c.bootKB}KB</span></div>
        <div class="tt-kv"><span class="tt-k">长函数 / 净耦合</span><span class="tt-v mono">${c.longFuncs}${c.webLongFuncs !== undefined ? ` (Go ${c.goLongFuncs}+Web ${c.webLongFuncs})` : ""} / ${c.coupling}${c.webCoupling !== undefined ? ` (Go ${c.goCoupling}+Web ${c.webCoupling})` : (c.totalCoupling ? ` (总${c.totalCoupling})` : "")}</span></div>
        <div class="tt-kv"><span class="tt-k">相似重复 / 工作集</span><span class="tt-v mono">${(c.dupRate ?? 0).toFixed(1)}% · ${c.wsKB}KB</span></div>
        <div class="tt-kv"><span class="tt-k">本次增删</span><span class="tt-v mono" style="color:${c.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}">+${c.add} / -${c.del}</span></div>
      `;
    } else {
      const fourth = (c.testSec !== null || c.goTestSec !== null || c.webTestSec !== null)
        ? `<div class="tt-kv"><span class="tt-k">Go / Web</span><span class="tt-v mono">${c.goTestSec != null ? fmtSec(c.goTestSec) : "未采集"} / ${c.webTestSec != null ? fmtSec(c.webTestSec) : "未采集"}</span></div>`
        : `<div class="tt-kv"><span class="tt-k">复杂度</span><span class="tt-v mono">${c.complexity.toFixed(2)}x (~${c.cogTokK}k)</span></div>`;
      extraRows = `
        <div class="tt-kv"><span class="tt-k">${m1.name}</span><span class="tt-v mono">${m1.fmt(c[m1.key])}${dm1 !== null ? ` (${m1.fmtDelta(dm1)})` : ""}</span></div>
        <div class="tt-kv"><span class="tt-k">本次增删</span><span class="tt-v mono" style="color:${c.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}">+${c.add} / -${c.del}</span></div>
        <div class="tt-kv"><span class="tt-k">触碰范围</span><span class="tt-v mono">${c.files} 文件 · ${c.mods} 模块</span></div>
        ${fourth}
      `;
    }

    const runSummaryRow = pinEl && pinEl.dataset.runSummary
      ? `<div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--hairline);font-size:11.5px;color:var(--ink-2);">${escapeHtml(pinEl.dataset.runSummary)}</div>`
      : "";

    tooltip.innerHTML = `
      <div class="tt-top">
        ${avatarHtml(c.a, "av-sm")}
        <span class="tt-author">${escapeHtml(a.name)}</span>
        <span class="tt-meta mono">#${c.i} · ${c.h} · ${fmtDate(c.ts, true)}</span>
      </div>
      <div class="tt-subj">${escapeHtml(c.s)}</div>
      <div class="tt-grid">${extraRows}</div>
      ${runSummaryRow}
    `;
    tooltip.classList.add("is-show");
    const rect = stage.getBoundingClientRect();
    const xPct = pt.x / W;
    let left = xPct * rect.width + 14;
    if (left + 324 > rect.width) left = xPct * rect.width - 330;
    tooltip.style.left = Math.max(8, left) + "px";
    const anchorY = pt.y !== null ? pt.y : padT + innerH / 2;
    tooltip.style.top = Math.max(6, Math.min(anchorY - 24, H - 150)) + "px";
  };

  svg.onmouseleave = () => {
    hoverLayer.style.display = "none";
    tooltip.classList.remove("is-show");
  };
}

function renderInspector(list) {
  const el = document.getElementById("inspector");
  const repoBase = `https://github.com/${DATA.repo}`;
  const inspList = [
    ALL_METRICS.complexity,
    ALL_METRICS.mass20,
    ALL_METRICS.surface,
    ALL_METRICS.churnRate,
    ALL_METRICS.total,
    ALL_METRICS.tests,
    ALL_METRICS.bigFiles,
  ];

  if (state.brush) {
    const c0 = DATA.commits[state.brush.startGlobalIdx];
    const c1 = DATA.commits[state.brush.endGlobalIdx];
    const slice = DATA.commits.slice(state.brush.startGlobalIdx + 1, state.brush.endGlobalIdx + 1);
    const byAuthor = {};
    let spanBizNet = 0, spanAdr = 0, spanInnerFix = 0;
    slice.forEach(c => {
      byAuthor[c.a] = (byAuthor[c.a] || 0) + 1;
      spanBizNet += (c.bizNet ?? c.net ?? 0);
      if (c.adrChanged) spanAdr++;
      spanInnerFix += (c.innerFixes || 0);
    });
    const dRoutes = (c1.routes ?? 0) - (c0.routes ?? 0);
    const spanSignals = [
      `<span class="badge ${spanBizNet >= 2000 ? "badge-red" : spanBizNet < 0 ? "badge-green" : "badge-blue"} mono">业务净增 ${fmtSignedK(spanBizNet)}</span>`,
      dRoutes !== 0 ? `<span class="badge ${dRoutes > 0 ? "badge-amber" : "badge-green"} mono">路由 ${dRoutes > 0 ? "+" : ""}${dRoutes}</span>` : "",
      spanAdr > 0 ? `<span class="badge badge-red mono">改红线 ${spanAdr} 次</span>` : "",
      spanInnerFix > 0 ? `<span class="badge badge-amber mono">内含 ${spanInnerFix} fix</span>` : "",
    ].filter(Boolean).join("");
    const authorChips = Object.entries(byAuthor)
      .sort((a, b) => b[1] - a[1])
      .map(([aid, cnt]) => `<span style="display:inline-flex;align-items:center;gap:5px;">${avatarHtml(aid, "av-sm")}<span class="num" style="font-size:12px;">${escapeHtml(AUTHOR_MAP[aid].name)} ${cnt} 次</span></span>`)
      .join("");
    el.innerHTML = `
      <div class="insp-head">
        <span class="badge badge-blue">区间对比</span>
        <span class="insp-title mono">
          <a href="${repoBase}/compare/${c0.hash}...${c1.hash}" target="_blank" rel="noopener">#${c0.i} (${c0.h}) → #${c1.i} (${c1.h}) · 共 ${slice.length} 次提交 ↗</a>
        </span>
        ${spanSignals}
        <div style="display:flex;align-items:center;gap:10px;">${authorChips}</div>
        <button class="pill-btn" id="clearBrush">清除框选</button>
      </div>
      <div class="insp-deltas">
        ${inspList.map(m => {
          const v0 = c0[m.key], v1 = c1[m.key];
          const d = (v0 !== null && v0 !== undefined && v1 !== null && v1 !== undefined) ? Number((v1 - v0).toFixed(2)) : null;
          return `<div class="delta-chip"><span class="dk">${m.short || m.name}</span><span class="dv mono">${m.fmt(v0)} → ${m.fmt(v1)}</span>${deltaBadge(m, d)}</div>`;
        }).join("")}
      </div>
    `;
    document.getElementById("clearBrush").addEventListener("click", () => {
      state.brush = null;
      renderAll();
    });
    return;
  }

  const c = DATA.commits[state.selectedIdx];
  const prev = DATA.commits[Math.max(0, state.selectedIdx - 1)];
  const a = AUTHOR_MAP[c.a] || { name: c.a };
  const minGlobal = list[0].i - 1;
  const maxGlobal = list[list.length - 1].i - 1;
  const ciFailed = Boolean(c.ciConclusion && c.ciConclusion !== "success");
  const ciPartial = !ciFailed && c.testSec == null && (c.goTestSec != null || c.webTestSec != null);
  const ciBadgeVal = ciFailed
    ? `失败 (${c.ciConclusion})`
    : c.testSec != null
      ? fmtSec(c.testSec)
      : c.goTestSec != null
        ? `Go ${fmtSec(c.goTestSec)} · Web 未采集`
        : c.webTestSec != null
          ? `Go 未采集 · Web ${fmtSec(c.webTestSec)}`
          : "—";
  const ciLink = c.ciRunId
    ? `<a class="badge ${ciFailed ? "badge-red" : "badge-amber"} mono" href="${repoBase}/actions/runs/${c.ciRunId}" target="_blank" rel="noopener" title="${ciFailed ? `CI ${c.ciConclusion}${c.ciFailedJobs?.length ? ` (${c.ciFailedJobs.join(", ")})` : ""}，点击查看日志` : (ciPartial ? "部分采集，点击查看 GitHub Actions 日志" : "查看 GitHub Actions 实测日志")}">CI ${ciBadgeVal} ↗</a>`
    : "";
  const dRoutesSingle = (c.routes ?? 0) - (prev.routes ?? 0);
  const singleBizNet = c.bizNet ?? c.net ?? 0;
  const singleSignals = [
    c.adrChanged ? `<span class="badge badge-red mono" title="本次提交改动了 AGENTS.md 或 docs/ADR.md">改红线/ADR</span>` : "",
    singleBizNet >= 800 ? `<span class="badge badge-amber mono" title="单次非测试业务代码净增 ≥800 行，建议独立语义审校">大净增 ${fmtSignedK(singleBizNet)}</span>` : "",
    dRoutesSingle >= 2 ? `<span class="badge badge-amber mono" title="单次新增 ≥2 条 HTTP 路由">+${dRoutesSingle} 路由</span>` : "",
    c.innerFixes > 0 ? `<span class="badge badge-amber mono" title="Squash 提交正文包含 fix 子提交记录">内含 ${c.innerFixes} fix</span>` : "",
  ].filter(Boolean).join("");

  el.innerHTML = `
    <div class="insp-head">
      ${avatarHtml(c.a)}
      <span style="font-weight:600;color:var(--ink-strong);">${escapeHtml(a.name)}</span>
      <a class="mono" style="font-size:12px;color:var(--ink-3);" href="${repoBase}/commit/${c.hash}" target="_blank" rel="noopener" title="在 GitHub 查看该次提交 diff">#${c.i} · ${c.h} · ${fmtDate(c.ts, true)} ↗</a>
      <a class="insp-title" href="${repoBase}/commit/${c.hash}" target="_blank" rel="noopener">${escapeHtml(c.s)}</a>
      <span class="badge ${c.net < 0 ? "badge-green" : "badge-blue"} mono">+${c.add} / -${c.del}</span>
      <span class="badge badge-neutral mono">${c.files} 文件 · 工作集 ${c.wsKB} KB</span>
      ${singleSignals}
      ${ciLink}
      <div class="insp-nav">
        <button class="icon-btn" id="prevCommit" ${state.selectedIdx <= minGlobal ? "disabled" : ""} title="上一条 commit (←)">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <button class="icon-btn" id="nextCommit" ${state.selectedIdx >= maxGlobal ? "disabled" : ""} title="下一条 commit (→)">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg>
        </button>
      </div>
    </div>
    <div class="insp-deltas">
      ${inspList.map(m => {
        const curV = c[m.key];
        const prevV = prev[m.key];
        const d = (curV !== null && curV !== undefined && prevV !== null && prevV !== undefined) ? Number((curV - prevV).toFixed(2)) : null;
        return `<div class="delta-chip"><span class="dk">${m.short || m.name}</span><span class="dv mono">${m.fmt(curV)}</span>${deltaBadge(m, d)}</div>`;
      }).join("")}
    </div>
  `;
  document.getElementById("prevCommit").addEventListener("click", () => {
    if (state.selectedIdx > minGlobal) { state.selectedIdx--; renderAll(); }
  });
  document.getElementById("nextCommit").addEventListener("click", () => {
    if (state.selectedIdx < maxGlobal) { state.selectedIdx++; renderAll(); }
  });
}

function renderBottomTables(list) {
  const repoBase = `https://github.com/${DATA.repo}`;
  const latest = DATA.commits[DATA.commits.length - 1];

  // Update left card tabs
  document.querySelectorAll("#leftListTabs [data-ltab]").forEach(btn => {
    btn.classList.toggle("is-active", btn.dataset.ltab === state.leftTab);
  });

  const leftSub = document.getElementById("leftListSub");
  const leftBody = document.getElementById("leftListBody");

  if (state.leftTab === "hotspots") {
    const spots = DATA.complexityHotspots || [];
    const maxScore = spots[0]?.score || 1;
    const funcSub = latest.webLongFuncs !== undefined
      ? `长函数 ${latest.longFuncs} 个 (Go ${latest.goLongFuncs} + Web ${latest.webLongFuncs})`
      : `Go 长函数 ${latest.longFuncs} 个`;
    const coupSub = latest.webCoupling !== undefined
      ? `净耦合 ${latest.coupling} 边 (Go ${latest.goCoupling}·深${latest.maxChainDepth || 0} / Web ${latest.webCoupling}·环${latest.webCycleNodes || 0})`
      : `净耦合 ${latest.coupling} 边${latest.totalCoupling ? ` (总${latest.totalCoupling}·深${latest.maxChainDepth || 0}层)` : ""}`;
    leftSub.textContent = `${funcSub} · ${coupSub}`;
    leftBody.innerHTML = spots.map(h => {
      const pct = Math.round((h.score / maxScore) * 100);
      const isGo = h.kind.startsWith("Go");
      const isFunc = h.kind.endsWith("函数");
      const href = `${repoBase}/blob/${DATA.branch || "main"}/${encodeURI(h.path)}${h.line > 1 ? `#L${h.line}` : ""}`;
      return `
        <a class="clean-row" href="${href}" target="_blank" rel="noopener">
          <span class="badge ${isGo ? "badge-blue" : "badge-purple"}">${escapeHtml(h.kind)}</span>
          <div class="file-main">
            <span class="file-path" title="${escapeHtml(h.path)}">${escapeHtml(h.path)}</span>
            ${isFunc ? `<span class="file-sym">${escapeHtml(h.label)}</span>` : ""}
          </div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${h.severity === "high" ? "var(--danger)" : "var(--amber)"}"></div></div>
          <span class="loc-num mono" style="color:${h.severity === "high" ? "var(--danger-ink)" : "var(--ink-strong)"}">${escapeHtml(h.metric)}</span>
        </a>
      `;
    }).join("");
  } else if (state.leftTab === "subsystems") {
    const scopeSlice = state.brush
      ? DATA.commits.slice(state.brush.startGlobalIdx + 1, state.brush.endGlobalIdx + 1)
      : list;
    const scopeLabel = state.brush
      ? `框选 #${DATA.commits[state.brush.startGlobalIdx].i}→#${DATA.commits[state.brush.endGlobalIdx].i}`
      : `当前窗口（近 ${list.length} 提交）`;
    const subMap = new Map();
    let totalBizDelta = 0;
    for (const c of scopeSlice) {
      totalBizDelta += (c.bizNet ?? c.net ?? 0);
      if (!c.modDelta) continue;
      for (const [sub, dv] of Object.entries(c.modDelta)) {
        subMap.set(sub, (subMap.get(sub) || 0) + dv);
      }
    }
    const curLocs = DATA.subsystemLocs || {};
    const items = [...subMap.entries()]
      .filter(([, dv]) => dv !== 0)
      .map(([sub, dv]) => {
        const cur = curLocs[sub] || 0;
        const base = Math.max(0, cur - dv);
        const pct = base >= 50 ? Math.round((dv / base) * 100) : null;
        return { sub, dv, cur, pct };
      })
      .sort((a, b) => (b.dv > 0 ? b.dv : -1e9 + b.dv) - (a.dv > 0 ? a.dv : -1e9 + a.dv))
      .slice(0, 12);
    const maxAbs = Math.max(1, ...items.map(x => Math.abs(x.dv)));
    leftSub.textContent = `${scopeLabel} · 全语言业务净增 ${fmtSignedK(totalBizDelta)} 行`;
    if (items.length === 0) {
      leftBody.innerHTML = `<div class="clean-row" style="color:var(--ink-3);font-size:12.5px;">该区间无显著子系统增量（单次变化 ≥20 行）</div>`;
    } else {
      leftBody.innerHTML = items.map(it => {
        const pctBar = Math.max(4, Math.round((Math.abs(it.dv) / maxAbs) * 100));
        const isGrow = it.dv > 0;
        const kind = it.sub.startsWith("web/") ? "Web" : it.sub.startsWith("cmd/") ? "Cmd" : it.sub.startsWith("scripts/") ? "Tool" : "Go";
        const badgeCls = kind === "Web" ? "badge-purple" : kind === "Cmd" ? "badge-amber" : "badge-blue";
        const barCol = !isGrow ? "var(--green-ink)" : it.dv >= 1500 ? "var(--danger)" : "var(--amber)";
        const pctTxt = it.pct !== null ? ` (${it.pct > 0 ? "+" : ""}${it.pct}%)` : "";
        const href = `${repoBase}/tree/${DATA.branch || "main"}/${encodeURI(it.sub)}`;
        return `
          <a class="clean-row" href="${href}" target="_blank" rel="noopener" title="当前总计 ${it.cur.toLocaleString("zh-CN")} 行">
            <span class="badge ${badgeCls}">${kind}</span>
            <div class="file-main">
              <span class="file-path">${escapeHtml(it.sub)}</span>
              <span class="file-sym">现 ${it.cur.toLocaleString("zh-CN")} 行</span>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width:${pctBar}%;background:${barCol}"></div></div>
            <span class="loc-num mono" style="color:${!isGrow ? "var(--green-ink)" : it.dv >= 1500 ? "var(--danger-ink)" : "var(--ink-strong)"}">${it.dv > 0 ? "+" : ""}${it.dv.toLocaleString("zh-CN")}${pctTxt}</span>
          </a>
        `;
      }).join("");
    }
  } else if (state.leftTab === "duplicates") {
    const dups = (DATA.topDuplicates || []).slice(0, 12);
    const maxDup = dups[0]?.dupLines || 1;
    leftSub.textContent = `跨文件重复率 ${(latest.dupRate ?? 0).toFixed(1)}% · 共 ${(latest.dupLines ?? 0).toLocaleString("zh-CN")} 行（12 行滑窗）`;
    if (dups.length === 0) {
      leftBody.innerHTML = `<div class="clean-row" style="color:var(--ink-3);font-size:12.5px;">暂无跨文件相似结构热点</div>`;
    } else {
      leftBody.innerHTML = dups.map(d => {
        const pct = Math.round((d.dupLines / maxDup) * 100);
        const danger = d.dupLines >= 80 || d.similarity >= 45;
        const hrefA = `${repoBase}/blob/${DATA.branch || "main"}/${encodeURI(d.fileA)}#L${d.sampleLineA}-L${d.sampleEndA}`;
        const hrefB = `${repoBase}/blob/${DATA.branch || "main"}/${encodeURI(d.fileB)}#L${d.sampleLineB}-L${d.sampleEndB}`;
        return `
          <div class="clean-row">
            <span class="badge ${d.kind === "Go" ? "badge-blue" : "badge-purple"}">${escapeHtml(d.kind)}</span>
            <div class="dup-pair">
              <a class="dup-link" href="${hrefA}" target="_blank" rel="noopener" title="${escapeHtml(d.fileA)}:${d.sampleLineA}-${d.sampleEndA}">${escapeHtml(d.fileA)}<span class="dup-line">L${d.sampleLineA}-${d.sampleEndA}</span></a>
              <a class="dup-link is-peer" href="${hrefB}" target="_blank" rel="noopener" title="${escapeHtml(d.fileB)}:${d.sampleLineB}-${d.sampleEndB}">↔ ${escapeHtml(d.fileB)}<span class="dup-line">L${d.sampleLineB}-${d.sampleEndB}</span></a>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${danger ? "var(--danger)" : "var(--amber)"}"></div></div>
            <span class="loc-num mono" style="color:${danger ? "var(--danger-ink)" : "var(--ink-strong)"}">${d.dupLines} 行 · ${d.similarity}%</span>
          </div>
        `;
      }).join("");
    }
  } else {
    const maxLoc = DATA.topBigFiles[0]?.loc || 1;
    leftSub.textContent = `共 ${latest.bigFiles} 个文件 ≥ 1,000 行`;
    leftBody.innerHTML = DATA.topBigFiles.slice(0, 12).map(f => {
      const pct = Math.round((f.loc / maxLoc) * 100);
      const danger = f.loc >= 3000;
      return `
        <a class="clean-row" href="${repoBase}/blob/${DATA.branch || "main"}/${encodeURI(f.path)}" target="_blank" rel="noopener">
          <span class="badge ${f.kind === "Go" ? "badge-blue" : "badge-purple"}">${f.kind}</span>
          <div class="file-main">
            <span class="file-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span>
          </div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${danger ? "var(--danger)" : "var(--amber)"}"></div></div>
          <span class="loc-num mono" style="color:${danger ? "var(--danger-ink)" : "var(--ink-strong)"}">${f.loc.toLocaleString("zh-CN")} 行</span>
        </a>
      `;
    }).join("");
  }

  // Right card: Author ledger over current window (including complexity delta contribution!)
  const stats = {};
  DATA.authors.forEach(a => { stats[a.id] = { id: a.id, commits: 0, net: 0, slim: 0, fixes: 0, dComplex: 0 }; });
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const s = stats[c.a];
    if (!s) continue;
    s.commits++;
    s.net += c.net;
    if (c.net < -80) s.slim++;
    if (c.isFix) s.fixes++;
    const prevGlobal = c.i >= 2 ? DATA.commits[c.i - 2] : null;
    if (prevGlobal) {
      s.dComplex += (c.complexity - prevGlobal.complexity);
    }
  }
  const rows = Object.values(stats).filter(s => s.commits > 0).sort((a, b) => b.commits - a.commits);
  const ledger = document.getElementById("authorLedger");
  ledger.innerHTML = rows.map(s => {
    const a = AUTHOR_MAP[s.id];
    const fixPct = s.commits ? Math.round((s.fixes / s.commits) * 100) : 0;
    const isActive = state.authorFilter === s.id;
    const dc = Number(s.dComplex.toFixed(2));
    return `
      <div class="author-row ${isActive ? "is-active" : ""}" data-aid="${s.id}">
        ${avatarHtml(s.id, "av-lg")}
        <div>
          <div class="author-name">${escapeHtml(a.name)}</div>
          <div class="author-sub mono">${s.commits} 次提交 · 减法瘦身 ${s.slim} 次</div>
        </div>
        <div class="author-stats">
          <div class="stat-col">
            <span class="sv mono" style="color:${dc > 0.01 ? "var(--danger-ink)" : dc < -0.01 ? "var(--green-ink)" : "var(--ink-strong)"}">${dc > 0 ? "+" : ""}${dc.toFixed(2)}x</span>
            <span class="sk">复杂度影响</span>
          </div>
          <div class="stat-col">
            <span class="sv mono" style="color:${s.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}">${s.net >= 0 ? "+" : ""}${(s.net / 1000).toFixed(1)}k</span>
            <span class="sk">净增代码</span>
          </div>
          <div class="stat-col">
            <span class="sv mono">${fixPct}%</span>
            <span class="sk">fix 占比</span>
          </div>
        </div>
      </div>
    `;
  }).join("");
  ledger.querySelectorAll("[data-aid]").forEach(row => {
    row.addEventListener("click", () => {
      const id = row.dataset.aid;
      state.authorFilter = state.authorFilter === id ? null : id;
      renderAll();
    });
  });
}

function initWithData(payload) {
  DATA = payload;
  AUTHOR_MAP = Object.fromEntries(DATA.authors.map(a => [a.id, a]));
  state.selectedIdx = DATA.commits.length - 1;
  const bh = Array.isArray(DATA.benchHistory) ? DATA.benchHistory : [];
  state.perfFromIdx = 0;
  state.perfToIdx = Math.max(0, bh.length - 1);
  renderAll();
}

document.querySelectorAll("#cabinSeg [data-cabin]").forEach(btn => {
  btn.addEventListener("click", () => {
    state.cabin = btn.dataset.cabin;
    if (history.replaceState) {
      const nextHash = state.cabin === "perf" ? "#perf" : state.cabin === "evo" ? "#evo" : "#";
      history.replaceState(null, "", nextHash);
    }
    renderAll();
  });
});

try {
  const saved = localStorage.getItem("clowder-health-theme");
  if (saved === "dark") document.documentElement.dataset.theme = "dark";
} catch {}

document.getElementById("themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  if (next === "dark") document.documentElement.dataset.theme = "dark";
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem("clowder-health-theme", next); } catch {}
  renderAll();
});

document.querySelectorAll("[data-axis]").forEach(btn => {
  btn.addEventListener("click", () => {
    state.axis = btn.dataset.axis;
    document.querySelectorAll("[data-axis]").forEach(b => b.classList.toggle("is-active", b.dataset.axis === state.axis));
    renderAll();
  });
});

document.querySelectorAll("[data-range]").forEach(btn => {
  btn.addEventListener("click", () => {
    state.range = btn.dataset.range;
    state.brush = null;
    document.querySelectorAll("[data-range]").forEach(b => b.classList.toggle("is-active", b.dataset.range === state.range));
    renderAll();
  });
});

document.getElementById("toggleAvatars").addEventListener("click", () => {
  state.showAvatars = !state.showAvatars;
  renderAll();
});

document.getElementById("toggleCompare").addEventListener("click", () => {
  state.compare = state.compare ? null : (state.metric === "tests" ? "complexity" : "tests");
  renderAll();
});

document.querySelectorAll("#leftListTabs [data-ltab]").forEach(btn => {
  btn.addEventListener("click", () => {
    state.leftTab = btn.dataset.ltab;
    renderAll();
  });
});

window.addEventListener("keydown", (e) => {
  if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
  const list = getWindowCommits();
  if (e.key === "ArrowLeft" && state.selectedIdx > list[0].i - 1) {
    state.brush = null;
    state.selectedIdx--;
    renderAll();
  } else if (e.key === "ArrowRight" && state.selectedIdx < list[list.length - 1].i - 1) {
    state.brush = null;
    state.selectedIdx++;
    renderAll();
  }
});

let resizeRaf = 0;
window.addEventListener("resize", () => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    if (DATA) renderAll();
  });
});

if (INLINE_DATA) {
  initWithData(INLINE_DATA);
  if (location.protocol === "http:" || location.protocol === "https:") {
    fetch("./metrics.json", { cache: "no-cache" })
      .then(r => r.ok ? r.json() : null)
      .then(fresh => {
        if (fresh && Array.isArray(fresh.commits) && fresh.generatedAt > (DATA.generatedAt || 0)) {
          initWithData(fresh);
        }
      })
      .catch(() => {});
  }
} else if (location.protocol === "http:" || location.protocol === "https:") {
  fetch("./metrics.json", { cache: "no-cache" })
    .then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then(fresh => {
      if (fresh && Array.isArray(fresh.commits)) initWithData(fresh);
    })
    .catch(err => {
      const host = document.getElementById("structCabin");
      if (host) {
        host.innerHTML = `<div class="card perf-empty-card"><div style="font-size:15px;font-weight:600;color:var(--ink-strong);margin-bottom:6px">加载 metrics.json 失败</div><div style="font-size:13px">${escapeHtml(String(err.message || err))}</div></div>`;
      }
    });
} else {
  const host = document.getElementById("structCabin");
  if (host) {
    host.innerHTML = `<div class="card perf-empty-card"><div style="font-size:15px;font-weight:600;color:var(--ink-strong);margin-bottom:6px">当前为本地 file:// 拆分模式</div><div style="font-size:13px">浏览器出于安全限制不允许直接读取 <code>./metrics.json</code>。请通过 HTTP 服务打开，或运行 <code>make health-report</code>（<code>--inline</code>）生成单文件离线版。</div></div>`;
  }
}
