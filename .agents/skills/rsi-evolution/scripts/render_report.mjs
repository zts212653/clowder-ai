#!/usr/bin/env node
/**
 * 零依赖 RSI V4 离线纯透视看板渲染器（单套响应式 CSS，0 控件 / 0 脚本 / 0 网络）。
 * 用法：node <rsi-evolution 技能目录>/scripts/render_report.mjs [input.md] [output.html | -o|--output output.html]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const TONES = new Set(["green", "amber", "blue", "danger", "purple"]);
const SERIES_COLORS = ["blue", "purple", "amber", "green", "danger"];
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const tone = (v, fb = "blue") => (TONES.has(String(v ?? "").trim().toLowerCase()) ? String(v).trim().toLowerCase() : fb);
const rowCells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

function parseTable(lines) {
  const rows = lines.map((l) => l.trim()).filter((l) => l.startsWith("|"));
  if (rows.length < 2) return { headers: [], rows: [] };
  const headers = rowCells(rows[0]);
  const start = rowCells(rows[1]).every((c) => /^:?-{2,}:?$/.test(c)) ? 2 : 1;
  return { headers, rows: rows.slice(start).map(rowCells).filter((c) => c.some(Boolean)) };
}

const tableObjs = (lines) => {
  const t = parseTable(lines);
  return t.rows.map((cells) => Object.fromEntries(t.headers.map((h, i) => [h.toLowerCase(), cells[i] ?? ""])));
};

export const countLockedSteers = (steers) =>
  (steers ?? []).filter((s) => /已锁|已升代|已焊/.test(String(s?.state ?? "")) && !/待/.test(String(s?.state ?? ""))).length;

export const MAX_HOT_LEDGER_BYTES = 32768;
const KEEP_WINDOW = "单目标保留最近 10～15 轮，多目标每个活跃 scope 至少保留最近 8 个计入窗口的轮次及其间的晋级、取经与关联记录";
const bloatHint = "主账本超过 32 KiB，先压 note 留证据路径与关联 ID，再归档至 rsi/archive/，禁截尾清零。" + KEEP_WINDOW + "。";
const PENDING_RE = /待(?:独立)?(?:复验|盲评)/;
const NEGATIVE_RE = /(?:[未无不]|没有)(?:能|获|取得)?(?:刷新)?(?:净收益|晋级|刷新|新冠军)|未通过|不通过|回退|退化|破底线|失败|驳回|淘汰|保留\s*(?:旧|原基线|#\d+|v\d+|baseline[-_ ]?\d+)/i;
const NEGATIVE_G = new RegExp(NEGATIVE_RE.source, "gi");
function isValidDay(day) { const d = new Date(day); return Number.isFinite(+d) && d.toISOString().startsWith(day); }
function isVerifyFailure(v) {
  const verdict = `${v.state} ${v.detail}`;
  if (PENDING_RE.test(verdict)) return false;
  const rest = verdict.replace(NEGATIVE_G, "");
  return rest !== verdict && !/晋级|刷新|新冠军/.test(rest);
}
const INVALID_EVAL_RE = /待(?:独立)?(?:复验|盲评|晋级)|待验|拒收|HTTP\s*4\d\d|中断|未获得?结果/i;
const DIAG_DONE_RE = /判别完成|已完成|已拆因/;
const CAL_ONLY_RE = /校准|A\/A/i;
const ABLATION_RE = /拆因|消融/;
const testsRefs = (r) => String(r.tests || "").split(/[,;，；]+/).map((s) => s.trim()).filter(Boolean);

const isClaimedWin = (r) => {
  const res = String(r.result || "").trim();
  return !!res && r.layer !== "取经" && !INVALID_EVAL_RE.test(res) && !NEGATIVE_RE.test(res) && /净收益|晋级|新冠军|刷新/.test(res);
};
function classifyRound(r, isFirst = false) {
  const res = String(r.result || "").trim();
  if (!res || INVALID_EVAL_RE.test(res)) return "nonEval";
  if (isClaimedWin(r)) {
    return measure(r.truth)?.n ? "win" : "fail";
  }
  if (DIAG_DONE_RE.test(res) || CAL_ONLY_RE.test(res)) return "nonEval";
  return isFirst && /基线/.test(res) ? "base" : "fail";
}

function isVerifiedCheck(c, requireAblation) {
  const res = String(c.result || "").trim();
  if (!res || INVALID_EVAL_RE.test(res) || NEGATIVE_RE.test(res)) return false;
  if (requireAblation && !ABLATION_RE.test(c.layer || "")) return false;
  return c._cls === "win" || DIAG_DONE_RE.test(res);
}

const isProxyDiverged = (r, cls) => cls === "fail" && measure(r.proxy)?.n > 0 && measure(r.truth) !== null;

function hasMultiTargetWithoutScope(rounds, epochs = [], verifications = []) {
  if (!rounds.length) return false;
  const scoped = rounds.filter((r) => String(r.scope || "").trim()).length;
  if (scoped > 0 && scoped < rounds.length) return true;
  if (scoped > 0) return false;
  const judges = verifications.map(({ judge }) => judge.replace(/\s*[（(].*$/, "").trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase()).filter((j) => /[./]/.test(j));
  if (new Set(judges).size >= 2) return true;
  const activeEpochs = epochs.filter((e) => !/封存|归档|sealed|archive/i.test(e.name) && !extractTrend(e));
  for (const e of activeEpochs) {
    const col = e.cols.findIndex((c) => /^(题目|子目标|scope|target)$/i.test(c.trim()));
    if (col >= 0 && new Set(e.rows.map((r) => String(r.cells[col] || "").trim()).filter(Boolean)).size >= 2) return true;
  }
  return false;
}

function isMetricSaturated({ baseline, current, target }) {
  const [a, b, c] = [baseline, current, target].map(measure);
  if (!b || !c || b.unit !== c.unit || (baseline && a?.unit !== c.unit)) return false;
  return !a || c.n > a.n ? b.n >= c.n : c.n === a.n ? b.n === c.n : b.n <= c.n;
}

function evaluateScopeSignals(rounds, meta) {
  const byScope = new Map();
  for (const r of rounds) {
    const k = String(r.scope || "").trim();
    if (!byScope.has(k)) byScope.set(k, []);
    byScope.get(k).push(r);
  }
  const alerts = { stop: [], saturated: [], ablate: [], ruler: [], cross: [], truth: [] };
  const rawMetricScope = String(meta?.metric_scope ?? "").trim();
  const metricSat = isMetricSaturated(meta ?? {}), curEpoch = String(meta?.epoch ?? "").trim();
  const missingMetricScope = metricSat && (rawMetricScope ? !byScope.has(rawMetricScope) : byScope.size > 1);
  for (const [scope, rawRows] of byScope) {
    const seen = new Set(), label = scope || "当前目标";
    const rows = rawRows.filter((r) => {
      const id = String(r.id || "").trim();
      return !id || id === "R?" || (!seen.has(id) && seen.add(id));
    }).map((r, i) => ({ ...r, _cls: classifyRound(r, i === 0) }));
    const isMetricOwner = rawMetricScope ? rawMetricScope === scope : byScope.size === 1;
    const curZeroWins = rows.filter((r) => (!curEpoch || r.epoch === curEpoch) && measure(r.truth)?.n === 0 && isClaimedWin(r));
    const satReasons = [], satActions = [];
    if (metricSat && isMetricOwner) { satReasons.push("主指标已饱和（current 已达 target）"); satActions.push("将已饱和指标降为防退化底线，切换未饱和的主目标"); }
    if (curZeroWins.length) { satReasons.push(`当前代 ${curZeroWins.map((r) => r.id).join("、")} 真值零推进却宣称晋级`); satActions.push("核实判据，勿以零增量续封冠军"); }
    if (satReasons.length) alerts.saturated.push({ scope, text: `[修尺校准] ${label} ${satReasons.join("，且")}；请${satActions.join("，并")}。` });
    const winIdx = rows.findLastIndex((r) => r._cls === "win");
    const abIdx = winIdx < 0 ? -1 : rows.findIndex((r, i) => i > winIdx && isVerifiedCheck(r, true) && testsRefs(r).includes(rows[winIdx].id));
    if (winIdx >= 0 && !ABLATION_RE.test(rows[winIdx].layer || "") && abIdx < 0) {
      alerts.ablate.push({ scope, text: `[赢后拆因] ${label} 最新有效轮 ${rows[winIdx].id} 实质晋级且未拆因；下轮限 1 轮本地低成本拆出最小增益主因（layer=拆因，tests=${rows[winIdx].id}）。` });
    }
    const fails = rows.filter((r, i) => i > winIdx && r._cls === "fail");
    if (meta && !meta.truth_ref && fails.length >= 2) alerts.truth.push({ scope, text: `[先查真值规则] ${label} 已连续 ${fails.length} 轮未晋级且未声明 truth_ref；先读外部真值规则或官方样例并写入 YAML truth_ref 后再继续迭代。` });
    const tail3 = [], isDiverged = (r) => isProxyDiverged(r, r._cls);
    for (const r of rows.slice(winIdx + 1)) {
      if (r._cls === "fail") { tail3.push(r); if (tail3.length > 3) tail3.shift(); }
      else if (isVerifiedCheck(r, false) && testsRefs(r).some((id) => tail3.some((d) => d.id === id && isDiverged(d)))) tail3.length = 0;
    }
    const ids = tail3.filter(isDiverged).map((r) => r.id);
    if (ids.length >= 2) {
      const reason = `本地改善但真实未进（${ids.join("、")}）`, action = "先在授权下做最小 A/A 校准或对齐真分布，完成时 tests 关联背离轮 ID。";
      alerts.ruler.push({ scope, reason, action, text: `[修尺校准] ${label} ${reason}；${action}` });
    }
    const scout = (r) => r?.layer === "取经" && isVerifiedCheck(r, false);
    const nonWins = rows.filter((r, i) => i > winIdx && i !== abIdx && (r._cls === "fail" ||
      (r._cls === "nonEval" && !INVALID_EVAL_RE.test(r.result) && (DIAG_DONE_RE.test(r.result) || CAL_ONLY_RE.test(r.result)))));
    const last = nonWins.at(-1), core = nonWins.filter((r) => r.layer !== "取经"), fresh = nonWins.slice(nonWins.findLastIndex(scout) + 1);
    const diagCount = fresh.filter((r) => r._cls !== "fail").length;
    if (core.length >= 8) {
      const why = [`累计 ${core.length} 轮未实质晋级（${core[0].id} → ${core.at(-1).id}，取经/换族/升代/归档不清零）`, ...satReasons].join("，且");
      const todo = ["停止同路微调，先核对目标与底座并收口复盘", ...satActions].join("；");
      alerts.stop.push({ scope, count: core.length, text: `[元级停机复盘] ${label} ${why}；${todo}，未得合规新方向前勿续派补丁。` });
    }
    if (fresh.length >= 6) {
      alerts.cross.push({ scope, count: fresh.length, text: `[换族] ${label} 本窗自上次晋级或有效取经起已连续 ${fresh.length} 轮未实质晋级（不论 family 是否改名，含 ${diagCount} 轮诊断/校准，${fresh[0].id} → ${last.id}）；暂停本地迭代，先完成 1 轮外部「取经」，再测未知变量或换机制族。` });
    }
  }
  for (const bucket of Object.values(alerts)) bucket.sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.scope.localeCompare(b.scope));
  return { ...alerts, missingMetricScope };
}

export function detectDriftAlert(rounds, byteCount = 0, hasRecords = false, epochs = [], meta, verifications = []) {
  const bloatNote = byteCount > MAX_HOT_LEDGER_BYTES ? bloatHint : "";
  if (hasMultiTargetWithoutScope(rounds, epochs, verifications)) return { tone: "warn", stagnant: false, missingScope: true, signal: "", title: "多子目标缺 scope 列：暂停跨目标漂移判定", body: ["请为 ## 轮次 补齐 scope 列。", bloatNote].filter(Boolean).join(" ") };
  const alerts = evaluateScopeSignals(rounds, meta), truthHint = alerts.truth[0]?.text, actions = new Map();
  const rulers = new Map(alerts.ruler.map((r) => [r.scope, r]));
  for (const key of ["stop", "saturated", "ablate", "cross", "ruler"]) for (const { scope, text } of alerts[key]) {
    if (actions.has(scope)) continue;
    const ruler = key !== "ruler" && rulers.get(scope);
    actions.set(scope, ruler ? `${text} ${ruler.reason}；${ruler.action}` : text);
  }
  const { missingMetricScope } = alerts, signals = [...actions.values()], signal = signals[0] || "";
  if (signal) {
    const [title, ...rest] = signal.split("；");
    return { tone: "warn", stagnant: !signal.startsWith("[赢后拆因]"), missingScope: false, missingMetricScope, signal, signals, truthHint, title, body: [rest.join("；"), bloatNote].filter(Boolean).join(" ") };
  }
  if (!rounds.length) return { tone: "warn", stagnant: false, missingScope: false, missingMetricScope, signal: "", title: "停滞情况未知：缺少轮次记录", body: [hasRecords ? "主账本缺少 ## 轮次 滑动窗口记录：归档时请" + KEEP_WINDOW + "。" : "请核对轮次与独立复验。", bloatNote].filter(Boolean).join(" ") };
  if (bloatNote) return { tone: "warn", stagnant: false, missingScope: false, missingMetricScope, signal: "", truthHint, title: `账本膨胀 / 路径锁死预警：主账本 ${byteCount} B 超 32 KiB`, body: bloatNote };
  return { tone: "ok", stagnant: false, missingScope: false, missingMetricScope, signal: "", truthHint, title: "当前未触发停滞预警", body: "请结合多维证据与独立复验判断实际进展。" };
}

function verdictTone(verdict) {
  return /淘汰|回退|死路|失败|拒绝|驳回|失格|未通过|不通过/.test(verdict)
    ? "danger"
    : /未晋级|矛盾|保留|待/.test(verdict)
      ? "amber"
      : /冠军|晋级|通过|生效/.test(verdict)
        ? "green"
        : "blue";
}

function parseEpochs(lines) {
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) blocks.push((cur = { name: h3[1].trim(), rule: "", lines: [] }));
    else if (cur && !cur.rule && line.trim().startsWith(">")) cur.rule = line.trim().replace(/^>\s*/, "");
    else if (cur) cur.lines.push(line);
  }
  return blocks.map((b) => {
    const t = parseTable(b.lines);
    const roleIdx = t.headers.findIndex((h) => h.toLowerCase() === "role");
    const vIdx = t.headers.findIndex((h) => /^(裁决|verdict|status)$/i.test(h));
    const cols = t.headers.filter((_, i) => i !== roleIdx);
    const verdictIndex = vIdx >= 0 ? cols.indexOf(t.headers[vIdx])
      : /^(?:结果|判定|结论|裁定)$/.test(cols.at(-1)) ? cols.length - 1 : -1;
    const rows = t.rows.map((cells) => {
      const role = roleIdx >= 0 ? (cells[roleIdx] ?? "").toLowerCase() : "";
      const verdict = vIdx >= 0 ? (cells[vIdx] ?? "") : "";
      const visible = cells.filter((_, i) => i !== roleIdx);
      return {
        cells: visible,
        failed: !PENDING_RE.test(verdict) && NEGATIVE_RE.test(verdict),
        vTone: verdictTone(visible[verdictIndex]),
        cls: role === "champ" || /当前冠军|新冠军|当前基线/.test(verdict) ? "is-champ" : role === "rejected" || /已物理回退|破底线|误判|拦截/.test(verdict) ? "is-rejected" : "",
      };
    });
    return { name: b.name, rule: b.rule, cols, rows, verdictIndex };
  });
}

function parseHeader(markdown) {
  const src = String(markdown ?? "").replace(/^\uFEFF/, "");
  const fm = src.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const meta = Object.create(null);
  const commentKeys = new Set(["status_tone", "topic_id", "evidence_at", "review_at", "baseline", "current", "target", "metric_scope"]);
  if (fm) {
    for (const raw of fm[1].split(/\r?\n/)) {
      const m = raw.trim().match(/^([^:#]+):\s*(.*)$/);
      if (m) {
        const key = m[1].trim().toLowerCase();
        const value = commentKeys.has(key) ? m[2].replace(/(?:^|\s+)#.*$/, "") : m[2];
        meta[key] = key in meta ? null : value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
      }
    }
  }
  return { src, fm, meta };
}

export function parseEvolutionMarkdown(markdown) {
  const { src, fm, meta } = parseHeader(markdown);
  const sections = [];
  let cur = null;
  for (const line of (fm ? src.slice(fm[0].length) : src).split(/\r?\n/)) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) sections.push((cur = { title: h2[1].trim(), lines: [] }));
    else if (cur) cur.lines.push(line);
  }
  const sec = (re) => sections.find((s) => re.test(s.title))?.lines ?? [];
  const rounds = tableObjs(sec(/轮次|round|spectrum/i)).map((o) => ({
    date: (o.date || o.day || "").trim(), id: o.id || "R?", epoch: o.epoch || meta.epoch || "e1", layer: o.layer || "调参", result: o.result || "", note: o.note || "",
    scope: (o.scope || o.target || "").trim(), tests: (o.tests || "").trim(),
    family: (o.family || "").trim(), proxy: o.proxy_delta || "", truth: o.truth_delta || "",
  }));
  const historyWins = tableObjs(sec(/历史突破|history/i)).map((o) => ({
    date: (o.date || o.day || "").trim(), id: (o.id || "").trim(), scope: (o.scope || o.target || "").trim(),
    truth: (o.truth_delta || o.truth || "").trim(), note: (o.note || "").trim(), result: (o.result || "").trim(),
  })).filter((h) => h.id || h.date || h.note);
  const epochs = parseEpochs(sec(/棘轮|ratchet|epoch/i));
  const verifications = tableObjs(sec(/复验|verify/i)).map((o) => ({ mutator: o.mutator || "未知变异者", judge: o.judge || "待指定复验者", state: o.state || "待独立复验", tone: tone(o.tone), detail: o.detail || "" }));
  const priorTones = new Map([["常驻事实", "purple"], ["待实测", "amber"], ["验证中", "amber"], ["已吸收", "green"], ["已证伪", "danger"]]);
  const priors = tableObjs(sec(/^先验与线索$/)).map((p) => ({ ...p, tone: tone(p.tone, priorTones.get(p.state)) }));
  const byteCount = Buffer.byteLength(src, "utf8");
  const hasRecords = epochs.some((e) => e.rows.length > 0) || verifications.length > 0 || rounds.length > 0;
  const hasDeadEndsSection = sections.some((s) => /死路|dead/i.test(s.title));
  const hasFailures = rounds.some((r) => !PENDING_RE.test(r.result) && NEGATIVE_RE.test(r.result))
    || epochs.some((e) => e.rows.some((r) => r.failed)) || verifications.some(isVerifyFailure);
  return {
    meta, byteCount, hasRecords, hasDeadEndsSection, hasFailures,
    title: meta.title || "RSI 机制偏航透视报告",
    subtitle: meta.subtitle || "纯离线只读报告 · 会话即唯一控制面",
    status: meta.status || "观测中",
    statusTone: tone(meta.status_tone),
    championRef: meta.champion_ref || "未冻结",
    epoch: meta.epoch || "e1",
    lastProgress: meta.last_progress || (rounds.at(-1)?.id ?? "暂无轮次"),
    steers: tableObjs(sec(/约束|steer/i)).map((o) => ({ seq: o.seq || "#?", source: o.source || "本机人类发言", state: o.state || "待消化", tone: tone(o.tone, "green"), quote: o.quote || "", effect: o.effect || "" })),
    rounds, historyWins,
    driftAlert: detectDriftAlert(rounds, byteCount, hasRecords, epochs, meta, verifications),
    epochs,
    lineage: tableObjs(sec(/谱系|lineage/i)).map((o) => ({ id: o.id || "", parent: o.parent || "", label: o.label || o.id || "", state: o.state || "", tone: tone(o.tone) })),
    deadEnds: tableObjs(sec(/死路|dead/i)).map((o) => ({ title: o.title || "", badge: o.badge || "已记录", tone: tone(o.tone, "danger"), reason: o.reason || "", reopen: o.reopen || "" })),
    verifications, priors,
  };
}

const SHORT_VALUE = /^~?(?:#\d+|第\d+名|[+−-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:%|‰|×|x|[μµunm]?s|[kmgt]?i?b(?:\/s)?|qps|tok\/s|\/\s*\d+)?)$/i;

function parseTrendCell(raw) {
  const m = raw?.trim().match(/^(~)?\s*([^()（）]+?)(?:\s*[(（]([^()（）]*)[)）])?$/);
  if (!m) return null;
  const rank = m[2].match(/^(?:#\s*(\d+)(?:\s*\/\s*\d+)?|第\s*(\d+)\s*名|(\d+)\s*\/\s*\d+)$/);
  const value = measure(rank ? rank.slice(1).find(Boolean) : m[2]);
  if (!value || (rank && value.n < 1)) return null;
  return { ...value, rank: !!rank, approx: !!m[1], extra: m[3], raw };
}

function extractTrend(ep) {
  if (ep.verdictIndex !== -1 || ep.cols.length < 2 || !/^(日期|date|day)$/i.test(ep.cols[0])) return;
  const series = ep.cols.slice(1).map((name, i) => {
    const points = ep.rows.flatMap(({ cells }, index) => {
      const value = parseTrendCell(cells[i + 1]);
      return value ? [{ ...value, index }] : [];
    });
    return { name, points };
  }).filter(s => s.points.length);
  if (!series.length) return;
  const dates = ep.rows.map(r => r.cells[0]);
  const days = dates.map(d => /^\d{4}-\d\d-\d\d$/.test(d) && isValidDay(d) ? Date.parse(d) : NaN);
  const natural = days.every((d, i) => Number.isFinite(d) && (!i || d > days[i - 1]));
  const x = i => dates.length === 1 ? 150 : 32 + 236 * (natural
    ? (days[i] - days[0]) / (days.at(-1) - days[0]) : i / (dates.length - 1));
  const description = ep.rule + " " + ep.name;
  const direction = description.match(/越高越好|higher_is_better|越小越好|越低越好|lower_is_better/i)
    || description.match(/排名|rank|延迟|latency/i);
  const values = series.flatMap(s => s.points);
  const lower = direction ? !/越高越好|higher_is_better/i.test(direction[0]) : values.filter(v => v.rank).length > values.length / 2;
  const target = Number(ep.rule.match(/(?:目标|靶[分值]|target)\s*[:：=≤<≥>]*\s*#?(\d+(?:\.\d+)?)/i)?.[1]);
  return { series, dates, days, natural, x, lower, target };
}

function trendChart({ series, dates, days, natural, x, lower, target }, ep) {
  const shortDate = natural && dates[0].slice(0, 4) === dates.at(-1).slice(0, 4);
  let prev = -Infinity;
  const labels = dates.map((day, i) => {
    const last = i === dates.length - 1;
    const edge = shortDate ? 56 : 104;
    if (i && !last && (x(i) - prev < edge || x(dates.length - 1) - x(i) < edge)) return "";
    prev = x(i);
    const label = shortDate ? day.slice(5) : day.slice(0, 10);
    const anchor = dates.length > 1 ? (!i ? ' style="text-anchor:start"' : last ? ' style="text-anchor:end"' : "") : "";
    return `<text x="${prev}" y="122"${anchor}>${esc(label)}</text>`;
  }).join("");
  const cards = series.map(({ name, points }, i) => {
    const first = points[0], end = points.at(-1);
    const rank = (points.some(p => p.rank) || /排名|rank/i.test(ep.name)) && points.every(p => !p.unit && p.n >= 1);
    const color = SERIES_COLORS[i % SERIES_COLORS.length];
    const nums = points.map(p => p.n);
    let lo = Math.min(...nums), hi = Math.max(...nums);
    const margin = Math.max(hi - lo, rank ? 6 : Math.max(10, Math.abs(hi) * 0.15));
    const goal = Number.isFinite(target) && (!rank || target >= 1) && (series.length === 1 || (target >= lo - margin && target <= hi + margin));
    if (goal) { lo = Math.min(lo, target); hi = Math.max(hi, target); }
    if (hi === lo) { lo -= 1; hi += 1; }
    if (rank) lo = Math.max(1, lo);
    const y = n => 18 + 64 * ((lower ? n - lo : hi - n) / (hi - lo));
    const format = p => (p.approx ? "~" : "") + (rank ? "#" : "") + p.n + p.unit;
    const previous = points.at(-2) || end;
    const delta = Number((end.n - previous.n).toPrecision(10));
    const better = lower ? delta < 0 : delta > 0;
    const change = rank ? (delta < 0 ? "↑" : delta > 0 ? "↓" : "±") + Math.abs(delta)
      : (delta > 0 ? "+" : "") + delta + (end.unit === "%" ? " 百分点" : end.unit);
    const latest = esc(format(end)) + (end.extra ? ` · ${esc(end.extra)}` : "");
    const adjacent = natural && days[end.index] - days[previous.index] === 86_400_000;
    const prefix = points.length > 2 ? (adjacent ? "较前日 " : "较上次 ") : (natural && !adjacent ? "较上次 " : "");
    const diff = prefix + (previous.approx || end.approx ? "~" : "") + change;
    const labelY = y(first.n) + (points.length > 1 && y(points[1].n) < y(first.n) ? 14 : -7);
    const lines = points.slice(1).map(({ index, n }, j) => {
      const a = points[j];
      return `<path d="M${x(a.index)} ${y(a.n)} L${x(index)} ${y(n)}" stroke="currentColor" stroke-width="2"${index > a.index + 1 ? ' stroke-dasharray="4 4"' : ""}/>`;
    }).join("");
    const estimate = ' style="fill:var(--paper)" stroke="currentColor" stroke-dasharray="3 2"';
    const dots = points.map(p => `<circle cx="${x(p.index)}" cy="${y(p.n)}" r="4"${p.approx ? estimate : ""}><title>${esc(dates[p.index])} · ${esc(p.raw)}</title></circle>`).join("");
    return `<div class="item${better ? " improved" : ""}">
<div class="row"><strong title="${esc(name)}"><span class="dot is-${color}"></span>${esc(name)}</strong>
<span>${latest}${points.length > 1 ? ` <b class="${better ? "is-green" : "meta"}">${esc(diff)}</b>` : ""}</span></div>
<svg viewBox="0 -12 300 141" role="img" class="is-${color}"><title>${esc(ep.name)} · ${esc(name)} · ${lower ? (rank ? "排名越靠前越好" : "越低越好") : "越高越好"}</title>
<path d="M32 18H268M32 50H268M32 82H268" stroke="var(--line)"/>
${goal ? `<path d="M${Math.abs(labelY - y(target)) < 12 ? 58 : 32} ${y(target)}H268" stroke="var(--green)" stroke-dasharray="5 3"></path><text x="268" y="3" style="text-anchor:end" fill="var(--green)">目标 ${rank ? "#" : ""}${target}${esc(end.unit)}</text>` : ""}
${lines}${dots}${points.length > 1 ? `<text x="${x(first.index)}" y="${labelY}">${esc(format(first))}</text>` : ""}${labels}</svg></div>`;
  });
  return `<div class="sm-grid">${cards.join("")}</div>`;
}

function epochTable(ep, trend) {
  const columns = ep.cols.map((_, i) => {
    const values = ep.rows.map(r => r.cells[i]).filter(v => v && !/^(?:—|–|-|N\/A)$/i.test(v));
    const verdict = i === ep.verdictIndex;
    const numeric = !verdict && values.length && values.every(v => v.length <= 20 && SHORT_VALUE.test(v));
    return { verdict, cls: numeric ? "n" : values.some(v => v.length > 24) ? "col-long" : "" };
  });
  const headers = ep.cols.map((c, i) => `<th class="${columns[i].cls}">${esc(c)}</th>`).join("");
  const rows = ep.rows.map(r => {
    const cells = r.cells.map((v, i) => {
      const col = columns[i];
      const cls = col?.verdict ? `is-${r.vTone}` : col?.cls || "";
      return `<td data-label="${esc(ep.cols[i])}"${col?.verdict && col.cls ? ' data-long=""' : ""} class="${cls}">${esc(v)}</td>`;
    });
    return `<tr class="${r.cls}">${cells.join("")}</tr>`;
  });
  const ranking = trend && (/排名|rank/i.test(ep.name) || trend.series.some(s => s.points.some(p => p.rank)));
  const rule = ep.rule.replace(/lower_is_better/gi, ranking ? "排名越靠前越好" : "越低越好").replace(/higher_is_better/gi, "越高越好");
  const rawTable = `<table><thead><tr>${headers}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
  const table = `<div class="epoch"><div class="epoch-h row"><strong>${esc(ep.name)}</strong><span class="meta">${esc(rule)}</span></div>
${trend ? `${trendChart(trend, ep)}<details><summary>查看明细表 · ${rows.length} ${trend.natural ? "天" : "条"}</summary>${rawTable}</details>` : rawTable}</div>`;
  return /封存|归档|sealed|archive/i.test(ep.name)
    ? `<details><summary>${esc(ep.name)} · ${rows.length} 条</summary>${table}</details>` : table;
}

function measure(value) {
  const m = value?.match(/^([+−-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([%‰×a-zA-Zμµ/]+)?$/);
  const n = Number(m?.[1].replace("−", "-"));
  return Number.isFinite(n) ? { n, unit: m[2] || "" } : null;
}

function northStar({ baseline, current, target, metric }) {
  if (!baseline && !current && !target) return "";
  const [a, b, c] = [baseline, current, target].map(measure);
  const labels = [["起点基线", baseline], ["现役冠军", current], ["目标靶值", target]];
  let change = "", bar = "";
  if (a && b && a.unit === b.unit && Number.isFinite(b.n - a.n)) {
    const delta = b.n - a.n;
    change = `累计净变化 ${delta > 0 ? "+" : ""}${esc(Number(delta.toPrecision(10)))}${esc(a.unit === "%" ? " 个百分点" : a.unit)}`;
    if (c && c.unit === a.unit && c.n !== a.n && Number.isFinite(c.n - a.n)) {
      const pct = Math.min(100, Math.max(0, delta / (c.n - a.n) * 100)).toFixed(1);
      bar = `<div class="track" role="meter" aria-label="目标进度" aria-valuenow="${pct}"><div style="width:${pct}%"></div></div>`;
    }
  }
  return `<div class="row"><strong>${esc(metric || "北极星")}</strong><span class="num">${change}</span></div>
<div class="values">${labels.map(([label, value]) => `<div>${label}<b>${esc(value || "—")}</b></div>`).join("")}</div>${bar}`;
}

function roundVerdict(r, cls, diverged) {
  if (cls === "nonEval") return "blue";
  if (cls === "win") return "green";
  if (diverged) return "amber";
  if (/退化|证伪|回退|失败|破底线|驳回|淘汰|未通过|不通过/.test(r.result)) return "danger";
  if (cls === "base") return "blue";
  return "amber";
}

function resolveDay(rawDate, epoch, trendDays, evDay) {
  const text = (rawDate || "").trim().replace(/^[—–-]+$/, "") || epoch || "", full = text.match(/\b(\d{4}-\d\d-\d\d)\b/);
  if (full && isValidDay(full[1])) return full[1];
  const md = text.match(/(?:^|[^\d-])(\d\d-\d\d)(?!\d)/), hits = md ? trendDays.filter(d => d.endsWith(`-${md[1]}`)) : [];
  if (hits.length === 1) return hits[0];
  if (!md || hits.length || !evDay) return "";
  const yr = Number(evDay.slice(0, 4)), same = `${yr}-${md[1]}`, prev = `${yr - 1}-${md[1]}`;
  return isValidDay(same) && same <= evDay ? same : (isValidDay(prev) && prev <= evDay ? prev : "");
}

function trajectory(rounds, d, trendDays, scopeColors) {
  const rawEv = d.meta.evidence_at?.match(/^(\d{4}-\d\d-\d\d)/)?.[1] || "", evDay = isValidDay(rawEv) ? rawEv : "";
  const seen = new Set(rounds.map(r => `${r.scope.toLowerCase()}\0${r.id.toLowerCase()}`));
  const histWins = (d.historyWins ?? []).filter(h => { const k = `${h.scope.toLowerCase()}\0${h.id.toLowerCase()}`; return !seen.has(k) && seen.add(k); })
    .map(h => ({ ...h, color: "green", day: resolveDay(h.date, "", trendDays, evDay) }));
  const rItems = rounds.map(r => ({ ...r, day: resolveDay(r.date, r.epoch, trendDays, evDay) })), items = [...histWins, ...rItems];
  if (!items.length) return "";
  const scopes = [...new Set(items.map(e => e.scope).filter(Boolean))], fx = v => v.toFixed(1), pct = x => (x / 10).toFixed(2) + "%";
  const colorOf = s => scopeColors.get(s.toLowerCase()) || (scopes.length <= 1 ? "green" : SERIES_COLORS[Math.max(0, scopes.indexOf(s)) % SERIES_COLORS.length]);
  const mono = rItems.every((e, i) => !i || e.day >= rItems[i - 1].day) && (!rItems[0]?.day || histWins.every(h => h.day <= rItems[0].day));
  const allDated = items.every(e => e.day) && mono, daySet = allDated ? [...new Set([...trendDays, ...items.map(e => e.day)])].sort() : [], daySlots = [];
  for (let t = daySet.length ? Date.parse(daySet[0]) : 1, end = daySet.length ? Date.parse(daySet.at(-1)) : 0; t <= end; t += 86_400_000) daySlots.push(new Date(t).toISOString().slice(0, 10));
  const dateMode = allDated && daySlots.length > 0, W = 1000, yTop = 44, yBot = 140, byDay = daySlots.map(() => []);
  if (dateMode) for (const e of items) byDay[daySlots.indexOf(e.day)].push(e);
  const ordered = dateMode ? byDay.flat() : items, totalWins = ordered.filter(e => e.color === "green").length;
  const yOf = cum => totalWins ? yBot - (yBot - yTop) * (cum / totalWins) : 104, colW = dateMode ? W / daySlots.length : 0;
  const pos = dateMode
    ? byDay.flatMap((arr, di) => arr.map((e, k) => ({ e, di, x: di * colW + (arr.length === 1 ? colW / 2 : colW * .12 + colW * .76 * k / (arr.length - 1)) })))
    : ordered.map((e, i) => ({ e, di: i, x: (i + 0.5) * W / ordered.length }));
  let cum = 0, stepPath = `M0 ${yOf(0)}`, svgMarks = "", stallStart = null, stallCount = 0;
  const winNodes = [], stallSpans = [];
  const flushStall = (xEnd, isTail) => { if (stallStart !== null && (stallCount >= 3 || (isTail && stallCount >= 2))) stallSpans.push({ x0: stallStart, x1: xEnd, count: stallCount }); stallStart = null; stallCount = 0; };
  for (const p of pos) {
    if (p.e.color === "green") { flushStall(p.x, false); p.y = yOf(++cum); stepPath += ` H${fx(p.x)} V${fx(p.y)}`; winNodes.push({ ...p, idx: cum, c: colorOf(p.e.scope) }); }
    else { p.y = yOf(cum); if (stallStart === null) stallStart = p.x; stallCount++; svgMarks += `<line x1="${fx(p.x)}" y1="${fx(p.y - 3.5)}" x2="${fx(p.x)}" y2="${fx(p.y + 3.5)}" stroke="${p.e.color === "danger" ? "rgba(185,53,53,.45)" : "rgba(55,53,47,.32)"}" stroke-width="1.3" vector-effect="non-scaling-stroke"/>`; }
  }
  flushStall(W, true);
  stepPath += ` H${W}`;
  let overlay = `${totalWins ? `<span class="traj-y" style="top:${yTop}px">${totalWins}</span>` : ""}<span class="traj-y" style="top:${yBot}px">0</span>`;
  const gridBg = dateMode
    ? daySlots.map((_, di) => `${!byDay[di].length ? `<rect x="${fx(di * colW)}" y="18" width="${fx(colW)}" height="126" fill="rgba(55,53,47,.03)"/>` : ""}${di ? `<line x1="${fx(di * colW)}" y1="18" x2="${fx(di * colW)}" y2="144" stroke="var(--line)" vector-effect="non-scaling-stroke"${!byDay[di].length || !byDay[di - 1].length ? ' stroke-dasharray="3 3"' : ""}/>` : ""}`).join("")
    : pos.map((p, i) => !i || p.e.epoch === pos[i - 1].e.epoch ? "" : (overlay += `<span class="traj-lbl" style="left:${pct((pos[i - 1].x + p.x) / 2)};top:2px">${esc(p.e.epoch)}</span>`, `<line x1="${fx((pos[i - 1].x + p.x) / 2)}" y1="18" x2="${fx((pos[i - 1].x + p.x) / 2)}" y2="144" stroke="var(--line)" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>`)).join("");
  const bands = !totalWins
    ? (overlay += `<span class="traj-stall" style="left:50%;top:66px">尚无实质突破 · 已记录 ${rounds.length} 轮</span>`, `<rect x="0" y="18" width="${W}" height="126" rx="6" fill="rgba(196,127,23,.09)"/>`)
    : stallSpans.map(s => (s.x1 - s.x0 >= 75 && (overlay += `<span class="traj-stall" style="left:${pct((s.x0 + s.x1) / 2)};top:${yBot - 20}px">停滞 ${s.count} 轮</span>`), `<rect x="${fx(s.x0)}" y="18" width="${fx(Math.max(24, s.x1 - s.x0))}" height="126" rx="5" fill="rgba(196,127,23,.09)"/>`)).join("");
  const divGroups = dateMode ? byDay.map((_, di) => pos.filter(p => p.di === di && p.e.diverged)).filter(g => g.length) : pos.filter(p => p.e.diverged).map(p => [p]);
  const svgStems = divGroups.map(g => {
    const mx = g.reduce((a, p) => a + p.x, 0) / g.length, y = g.at(-1).y, ry = Math.max(22, y - 22);
    overlay += `<span class="traj-ring" style="left:${pct(mx)};top:${fx(ry)}px" title="代理虚高 ${g.length} 轮：${esc(g.map(p => p.e.id).join(" / "))}"><i></i>${g.length > 1 ? `×${g.length}` : ""}</span>`;
    return `<line x1="${fx(mx)}" y1="${fx(ry + 5)}" x2="${fx(mx)}" y2="${fx(y)}" stroke="var(--amber)" stroke-dasharray="2 2" opacity=".75" vector-effect="non-scaling-stroke"/>`;
  }).join("");
  winNodes.forEach(w => { overlay += `<span class="traj-win is-${w.c}" style="left:${pct(w.x)};top:${fx(w.y)}px" title="${esc(w.e.day || w.e.epoch)} · ${esc(w.e.id)}${w.e.scope ? ` (${esc(w.e.scope)})` : ""} · ${esc(w.e.truth || w.e.result)}"><b>${w.idx}</b><i></i></span>`; });
  const lastWin = winNodes.at(-1), tailRounds = totalWins ? pos.length - 1 - pos.findIndex(p => p.e === lastWin.e) : rounds.length;
  const daysSince = dateMode && lastWin?.e.day ? Math.round((Date.parse(daySlots.at(-1)) - Date.parse(lastWin.e.day)) / 86_400_000) : null;
  const stallBadge = !totalWins ? `尚无突破 · 已记录 ${rounds.length} 轮` : (!tailRounds && !daysSince ? "最新轮刚突破" : `${daysSince !== null ? `距上次突破 ${daysSince} 天 · ` : ""}此后已记录 ${tailRounds} 轮未突破`);
  const columns = dateMode ? daySlots : ordered, last = columns.length - 1, step = Math.ceil(columns.length / 10);
  const maxDay = Math.max(1, ...byDay.map(a => a.length));
  const axisHtml = `<div class="traj-axis${dateMode ? " has-bars" : ""}" style="--label-width:${step * 100}%;grid-template-columns:repeat(${columns.length},minmax(0,1fr))">
    ${dateMode ? '<span class="traj-y traj-yl">轮次</span>' : ""}${columns.map((col, i) => {
    const show = i === last || (i % step === 0 && last - i >= step);
    if (!dateMode) return `<div title="${esc(col.id)}"><span>${show ? esc(col.id.split(/\s+/)[0]) : ""}</span></div>`;
    const n = byDay[i].length, bar = n ? `${show ? `<b>${n}轮</b>` : ""}<i style="height:${Math.max(3, Math.round(n / maxDay * 28))}px"></i>` : `${step === 1 ? "<b>无记录</b>" : ""}<s></s>`;
    return `<div class="${n ? "" : "is-empty"}" title="${esc(col)} · ${n ? `${n} 轮` : "无记录"}"><div class="traj-bar-box">${bar}</div><span>${show ? esc(col.slice(5)) : ""}</span></div>`;
  }).join("")}</div>`;
  const eventsHtml = winNodes.length ? `<div class="traj-events">${winNodes.map(w => `<span class="traj-ev"><b class="is-${w.c}">${w.idx}</b><span class="dot is-${w.c}"></span>${w.e.day ? `<span class="meta">${esc(w.e.day.slice(5))}</span>` : ""}<strong>${esc(Array.from(w.e.id).length > 13 ? w.e.id.split(/\s+/)[0] : w.e.id)}</strong>${w.e.scope ? `<span class="meta">${esc(w.e.scope)}</span>` : ""}${w.e.truth || w.e.result ? `<b class="is-${w.c}">${esc(w.e.truth || w.e.result.replace(/Pass|通过|晋级|新冠军|净收益/gi, "").trim().slice(0, 18))}</b>` : ""}</span>`).join("")}</div>` : "";
  const divTotal = rounds.filter(r => r.diverged).length, mapped = winNodes.some(w => scopeColors.has(w.e.scope.toLowerCase()));
  return `<div class="traj"><div class="row"><h2>突破轨迹</h2><span class="note">共 ${rounds.length} 轮${histWins.length ? ` + ${histWins.length} 史` : ""} · ${totalWins} 次突破${divTotal ? ` · 代理虚高 ${divTotal} 轮` : ""} <span class="chip is-${tailRounds >= 3 || !totalWins ? "amber" : "green"}">${esc(stallBadge)}</span></span></div>
<div class="traj-legend meta"><span><i class="dot is-green"></i>突破${mapped ? "（与下方同色）" : ""}</span><span><i class="ring"></i>代理虚高</span><span><i class="swatch"></i>连续停滞</span>${dateMode ? '<span><i class="bar"></i>每日已记录轮次</span><span><i class="dash"></i>无记录日</span>' : ""}</div>
<div class="traj-stage"><div class="traj-plot"><svg class="traj-bg" viewBox="0 0 ${W} 152" preserveAspectRatio="none" role="img"><title>累计突破轨迹</title>
<path d="M0 ${yTop}H${W}M0 ${yBot}H${W}" stroke="var(--line)" vector-effect="non-scaling-stroke"/>${gridBg}${bands}<path d="${stepPath}" fill="none" stroke="var(--green)" stroke-width="2" vector-effect="non-scaling-stroke"${totalWins ? "" : ' stroke-dasharray="4 4"'}/><g>${svgMarks}</g>${svgStems}</svg>${overlay}</div>${axisHtml}</div>${eventsHtml}
<div class="meta traj-foot">统计口径：仅基于当前账本已载入 ${rounds.length} 轮${histWins.length ? `与 ${histWins.length} 条历史突破` : ""}，未扫归档目录${dateMode ? "；无记录日不代表零实验" : ""}。</div></div>`;
}

function roundRow(r, deltas) {
  let remaining = r.proxy || r.truth ? 0 : 2;
  const highlight = text => esc(text).replace(/[+−-]?\d+(?:\.\d+)?\s*(?:%|‰|×|x|[μµunm]?s|[GM]B\/s|tok\/s)/g,
    value => remaining-- > 0 ? `<mark>${value}</mark>` : value);
  return `<div class="round${r.diverged ? " is-diverged" : ""}"><div><strong>${esc(r.id)}</strong> · ${esc(r.epoch)} <span class="chip">${esc(r.layer)}</span></div>
<div>${highlight(r.note)}</div>${deltas ? `<div data-label="本地代理">${esc(r.proxy || "—")}</div><div data-label="真实目标">${esc(r.truth || "—")}</div>` : ""}
<div><span class="chip is-${r.color}">${r.diverged ? "本地改善，真实未进 · " : ""}${highlight(r.result || "未记录")}</span></div></div>`;
}

function timeline(rounds) {
  if (!rounds.length) return "";
  const deltas = rounds.some(r => [r.proxy, r.truth].some(v => v && !/^(?:—|–|-|N\/A)$/i.test(v)));
  const rows = rounds.slice().reverse().map(r => roundRow(r, deltas));
  return `<section class="card${deltas ? "" : " compact"}"><h2>逐轮损益</h2>
<div class="round meta"><span>轮次与层级</span><span>核心改动</span>${deltas ? "<span>本地代理 Δ</span><span>真实目标 Δ</span>" : ""}<span>判定</span></div>
${rows.slice(0, 8).join("")}${rows.length > 8 ? `<details><summary>更早 ${rows.length - 8} 轮</summary>${rows.slice(8).join("")}</details>` : ""}</section>`;
}

const CSS = `
:root{--shell:#f4f4f1;--paper:#fff;--bg:#fafaf9;--ink:#37352f;--ink1:#171715;--ink2:rgba(55,53,47,.65);--ink3:rgba(55,53,47,.45);--line:rgba(55,53,47,.1);--blue:#526f89;--green:#0f7b6c;--amber:#955e0c;--danger:#b93535;--purple:#84259c}
*{box-sizing:border-box}html,body{margin:0;background:var(--shell);color:var(--ink);font:15px/1.55 "Noto Sans SC",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.wrap{max-width:1360px;width:100%;margin:0 auto;padding:16px clamp(12px,2vw,28px) 32px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums;display:flex;flex-direction:column;gap:12px}
.num{font-variant-numeric:tabular-nums}.mono{font:13px ui-monospace,Consolas,monospace}
.card{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px}
h1{margin:0;font-size:22px;color:var(--ink1)}h2{margin:0 0 8px;font-size:16px;color:var(--ink1)}.sub,.meta,.note{margin:0;font-size:13px;color:var(--ink2)}.meta{font-size:12.5px}
.sub{margin:6px 0 10px}.status-bar{padding:8px 12px;background:var(--bg);border-radius:7px;font-size:14px}
.kpis{display:grid;grid-template-columns:fit-content(25%) auto minmax(0,1fr);gap:12px 24px}
.refs{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.ref-pill{padding:3px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);max-width:100%}
.traj-legend{display:flex;flex-wrap:wrap;gap:6px 14px;margin:4px 0 6px;align-items:center}.traj-legend span,.traj-ev,.traj-ring{display:inline-flex;align-items:center;gap:4px}.traj-legend .dot,.traj-ev .dot{margin:0}
.traj-legend .ring,.traj-ring i{display:inline-block;width:9px;height:9px;border-radius:50%;border:2px solid var(--amber);background:var(--paper);flex:none}
.traj-legend .swatch,.traj-legend .dash,.traj-legend .bar{display:inline-block;width:12px;height:8px;border-radius:2px;background:rgba(196,127,23,.18);border:1px solid rgba(196,127,23,.3)}.traj-legend .dash{background:rgba(55,53,47,.04);border:1px dashed var(--ink3)}.traj-legend .bar{background:rgba(82,111,137,.22);border:0;border-top:2px solid var(--blue);border-radius:1px}
.traj-stage{margin-left:28px}.traj-plot{position:relative;height:152px}.traj-bg{position:absolute;inset:0;width:100%;height:100%}.traj-y,.traj-lbl,.traj-stall,.traj-ring,.traj-win{position:absolute;font-size:11.5px;line-height:1;white-space:nowrap}
.traj-y{left:-28px;width:24px;text-align:right;color:var(--ink2);transform:translateY(-50%)}.traj-yl{top:26px}.traj-lbl,.traj-stall{transform:translateX(-50%);color:var(--ink2)}.traj-stall,.traj-ring{color:var(--amber);font-weight:600}.traj-ring,.traj-win{transform:translate(-50%,-50%)}
.traj-win i{display:block;width:11px;height:11px;border-radius:50%;background:currentColor;border:2px solid var(--paper)}.traj-win b{position:absolute;left:50%;bottom:13px;transform:translateX(-50%);font-weight:600}
.traj-axis{position:relative;display:grid;padding-top:4px;text-align:center;font-size:12px;color:var(--ink2);line-height:1.35}.traj-axis>div{min-width:0}.traj-axis span,.traj-axis b{white-space:nowrap}.traj-axis b{display:block;font-weight:600;font-size:11.5px;color:var(--ink);font-variant-numeric:tabular-nums}.traj-axis .is-empty b{color:var(--ink3);font-weight:400}
.traj-axis:not(.has-bars)>div>span{display:block;position:relative;left:50%;transform:translateX(-50%);width:calc(var(--label-width) - 2px);overflow:hidden;text-overflow:ellipsis} .traj-axis:not(.has-bars)>div:is(:first-child,:last-child)>span{max-width:calc(100% + 32px)}
.traj-bar-box{height:44px;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:2px;margin-bottom:4px;border-bottom:1px solid var(--line)}.traj-bar-box i{display:block;width:54%;max-width:42px;background:rgba(82,111,137,.22);border-top:2px solid var(--blue);border-radius:2px 2px 0 0}.traj-bar-box s{display:block;width:54%;max-width:42px;border-bottom:1.5px dashed var(--ink3);opacity:.65}
.traj-events{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.traj-ev{padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--bg);font-size:12.5px}.traj-foot{margin-top:6px;font-size:12px}
.trends .epoch:first-child{margin-top:0}.trends .epoch-h{font-size:16px;padding:10px 12px}
summary:focus{outline:none}summary:focus-visible{outline:2px solid var(--green);outline-offset:2px}
.kpis:not(:first-child){margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}
.kpis>div:first-child{grid-column:1/-1}
.kpi-v{font-size:14px;font-weight:500;color:var(--ink1)}
.chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:99px;font-size:13px;font-weight:500;background:#f2f2ef;color:var(--ink2)}
.is-green{color:var(--green)}.chip.is-green{background:rgba(15,123,108,.1)}.is-amber{color:var(--amber)}.chip.is-amber{background:rgba(196,127,23,.12)}
.is-blue{color:var(--blue)}.chip.is-blue{background:rgba(35,131,226,.1)}.is-danger{color:var(--danger)}.chip.is-danger{background:rgba(217,67,67,.1)}.is-purple{color:var(--purple)}.chip.is-purple{background:rgba(132,37,156,.1)}
.item{border:1px solid var(--line);background:var(--bg);border-radius:7px;padding:8px 10px;margin-top:7px}
.alert{border-radius:7px;padding:8px 10px;margin-bottom:8px;font-size:13px;border:1px solid var(--line)}.alert.is-warn{background:rgba(196,127,23,.1);color:#7c4d08;border-color:rgba(196,127,23,.25)}.alert.is-ok{background:rgba(15,123,108,.09);color:#0b5d51;border-color:rgba(15,123,108,.2)}
.overview{margin:14px 0}.overview>div+div{border-top:1px solid var(--line);margin-top:14px;padding-top:12px}
.values{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));color:var(--ink2);font-size:13px;margin:10px 0}
.values div:nth-child(2){text-align:center}.values div:last-child{text-align:right}
.values b{display:block;color:var(--ink1);font-size:22px}.values div:nth-child(2) b{color:var(--green)}
.track,.track div{height:6px;background:var(--line);border-radius:6px}.track div{background:var(--green)}
svg{width:100%;height:auto;display:block}circle{fill:currentColor}svg text{text-anchor:middle}svg text:not([fill]){fill:var(--ink2)}
.sm-grid{display:grid;gap:10px;padding:10px;grid-template-columns:repeat(auto-fit,minmax(min(100%,max(260px,30%)),1fr))}
.sm-grid .item{display:flex;flex-direction:column;min-width:0;margin:0}.sm-grid .row{gap:4px 8px}.sm-grid strong{min-width:0}
.sm-grid .row>span{margin-left:auto;font-size:14px}.sm-grid b{white-space:nowrap}
.sm-grid .improved{border-color:rgba(15,123,108,.35);background:rgba(15,123,108,.03)}
.sm-grid svg{max-width:440px;margin:auto auto 0;font-size:14px}.sm-grid+details{padding:0 10px 10px}
summary{font-size:14px;cursor:pointer;font-weight:600}details:not(.card){margin-top:10px}summary:hover{color:var(--green)}
.round{display:grid;grid-template-columns:18% 1fr 12% 12% 21%;gap:10px;align-items:center;padding:9px 0;font-size:14px}
.round:not(.meta){border-top:1px solid var(--line)}.round>:nth-child(3),.round>:nth-child(4){text-align:right}
.round>:last-child{padding-left:10px}.round .chip{display:inline-block;max-width:100%}mark{background:#fff0c8;color:inherit}
.epoch{border:1px solid var(--line);border-radius:7px;overflow-x:auto;margin-top:8px}
.epoch-h{background:var(--bg);padding:7px 10px;border-bottom:1px solid var(--line);font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
tr:last-child td{border-bottom:none}
th:not(.n),td:not(.n),th:first-child,td:first-child{min-width:7em;box-sizing:content-box}th.col-long,td.col-long,td[data-long]{min-width:14em}
th.n,td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr.is-champ{background:rgba(15,123,108,.045)}tr.is-rejected{color:var(--ink2)}
.tree{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:7px}.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;margin-right:6px}
@media(min-width:721px){.compact .round{grid-template-columns:35% 1fr 24%}.round>div:first-child{word-break:keep-all}.round>:last-child{text-align:right}}
@media(min-width:721px){
table:has(th:nth-child(10)){display:block}
table:has(th:nth-child(10)) thead{display:none}
table:has(th:nth-child(10)) tbody{display:block}
table:has(th:nth-child(10)) tr{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));border-bottom:1px solid var(--line)}
table:has(th:nth-child(10)) td{min-width:0;text-align:left;white-space:normal;border:0}
table:has(th:nth-child(10)) td::before{content:attr(data-label);display:block;color:var(--ink2);font-size:12.5px}
}
@media(max-width:720px){
.kpis{grid-template-columns:1fr 1fr}.kpis>div:last-child{grid-column:1/-1}
.round{grid-template-columns:repeat(2,minmax(0,1fr))}.tree{grid-template-columns:1fr}
.round.meta,thead{display:none}.round>:nth-child(2){grid-area:3/1/4/3}.round>:last-child{grid-area:1/2;text-align:right}
.compact .round:not(.meta){display:flex;flex-direction:column;align-items:flex-start;gap:6px}.compact .round>:last-child{padding:0;text-align:left}
.round [data-label]{display:flex;justify-content:space-between;gap:6px}
table,tbody,tr,td{display:block;width:100%}tr{padding:8px 10px;border-bottom:1px solid var(--line)}
td,td:not(.n),td:first-child,td.col-long,td[data-long]{min-width:0;box-sizing:border-box;padding:3px 0;border:none}
td{display:grid;grid-template-columns:30% 1fr;gap:10px}td.n{white-space:normal}td.col-long,td[data-long]{display:block}
[data-label]::before{content:attr(data-label);display:block;color:var(--ink2);text-align:left;font-size:13px;white-space:normal}
}
`;

export function renderEvolutionHtml(d) {
  const locked = countLockedSteers(d.steers);
  const steers = d.steers.map((s) => `<div class="item"><div class="row"><span class="mono">${esc(s.seq)} · ${esc(s.source)}</span><span class="chip is-${s.tone}">${esc(s.state)}</span></div><div>「${esc(s.quote)}」</div><div class="note">${esc(s.effect)}</div></div>`).join("") || `<div class="note">暂无记录。</div>`;
  const rounds = d.rounds.map((r, i) => {
    const cls = classifyRound(r, i === 0), diverged = isProxyDiverged(r, cls);
    return { ...r, color: roundVerdict(r, cls, diverged), diverged };
  });
  const lineage = d.lineage.map((n) => `<div class="item"><div class="row"><span><span class="dot is-${n.tone}"></span><strong>${esc(n.label)}</strong></span>${n.state ? `<span class="chip is-${n.tone}">${esc(n.state)}</span>` : ""}</div><div class="meta">${n.parent ? `分叉自 ${esc(n.parent)}` : "主干起点"}</div></div>`).join("") || `<div class="note">暂无谱系节点。</div>`;
  const deads = d.deadEnds.map((x) => `<div class="item"><div class="row"><strong>${esc(x.title)}</strong><span class="chip is-${x.tone}">${esc(x.badge)}</span></div><div class="note">${esc(x.reason)}</div><div class="note">${esc(x.reopen)}</div></div>`).join("") || `<div class="note">暂无死路记录。</div>`;
  const verifies = d.verifications.map((v) => `<div class="item"><div class="row"><span>${esc(v.mutator)} → ${esc(v.judge)}</span><span class="chip is-${v.tone}">${esc(v.state)}</span></div><div class="note">${esc(v.detail)}</div></div>`).join("") || `<div class="note">暂无复验记录。</div>`;
  const clues = d.priors.filter((p) => p.state !== "常驻事实").length;
  const closed = p => p.state === "已吸收" || p.state === "已证伪";
  const settled = d.priors.filter(closed).length;
  const wrap = (text) => (text ?? "").split(/(\S{12})/u).filter(Boolean).map(esc).join("<wbr>");
  const priorRow = p => `<div class="item"><div class="row"><span class="mono">${wrap(p.id)} · ${wrap(p.source)}</span><span class="chip is-${p.tone}">${esc(p.state)}</span></div>
<div>${wrap(p.summary)}</div>${p.ref ? `<div class="note">${wrap(p.ref)}</div>` : ""}</div>`;
  const priors = d.priors.length || d.meta.prior_refs ? `<section class="card">
<div class="row"><h2>先验与外部线索消化追踪</h2>${clues ? `<span class="meta num">线索已结案 ${settled}/${clues}</span>` : ""}</div>
${d.meta.prior_refs ? `<div class="meta mono">${wrap(d.meta.prior_refs)}</div>` : ""}
${d.priors.filter(p => !closed(p)).map(priorRow).join("")}
${settled ? `<details><summary>已结案 ${settled} 条</summary>${d.priors.filter(closed).map(priorRow).join("")}</details>` : ""}</section>` : "";
  const trends = [], tables = [], trendDays = [], scopeColors = new Map();
  for (const ep of d.epochs) {
    const trend = extractTrend(ep);
    if (trend) { if (trend.natural) trendDays.push(...trend.dates); trend.series.forEach((s, i) => { const k = s.name.trim().toLowerCase(); if (!scopeColors.has(k)) scopeColors.set(k, SERIES_COLORS[i % SERIES_COLORS.length]); }); }
    (trend ? trends : tables).push(epochTable(ep, trend));
  }
  const longStatus = Array.from(d.status).length > 18;
  const refs = d.championRef.split(" / ").map(ref => `<span class="ref-pill mono">${esc(ref)}</span>`).join("");
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><meta name="generator" content="clowder-rsi-v4"><title>${esc(d.title)}</title><style>${CSS}</style></head><body><main class="wrap" id="v4-report-body">
<section class="card"><div class="row"><h1>${esc(d.title)}</h1>${longStatus ? "" : `<span class="chip is-${d.statusTone}">${esc(d.status)}</span>`}</div>
<p class="sub">${esc(d.subtitle)}</p>
${longStatus ? `<div class="status-bar is-${d.statusTone}"><span class="dot"></span>${esc(d.status)}</div>` : ""}
<div class="overview"><div>${northStar(d.meta)}
<div class="kpis"><div><div class="meta">冠军引用</div><div class="refs">${refs}</div></div>
<div><div class="meta">尺子代际</div><div class="kpi-v">${esc(d.epoch)}</div></div>
<div><div class="meta">只读约束</div><div class="kpi-v">${locked} 条已锁尺</div></div>
<div><div class="meta">最近推进</div><div class="kpi-v">${esc(d.lastProgress)}</div></div></div>
<div class="alert is-${d.driftAlert.tone}" style="margin:10px 0 0"><strong>${esc(d.driftAlert.title)}</strong><div>${esc(d.driftAlert.body)}</div></div></div>
${trajectory(rounds, d, [...new Set(trendDays)], scopeColors)}</div></section>
${trends.length ? `<section class="card trends">${trends.join("")}</section>` : ""}
${timeline(rounds)}
${tables.length ? `<section class="card"><h2>分代多维棘轮</h2>${tables.join("")}</section>` : ""}
${priors}
<details class="card"><summary>独立复验明细 · 共 ${d.verifications.length} 条 · 待验 ${d.verifications.filter(v => PENDING_RE.test(v.state)).length} 条</summary>${verifies}</details>
<details class="card"><summary>完整约束锁尺 · 共 ${d.steers.length} 条 · 已锁 ${locked} 条</summary>${steers}</details>
<details class="card"><summary>分支谱系与已封存死路 · ${d.lineage.length} 个节点 · ${d.deadEnds.length} 条死路</summary><div class="tree">${lineage}</div>${deads}</details>
<footer class="meta">RSI V4 离线纯透视报告 · 0 按钮 · 0 脚本 · 0 网络请求 · 会话即唯一控制面</footer>
</main></body></html>\n`;
}

export function writeFileAtomic(outputPath, content) {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, resolved);
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
  }
}

function timestamp(value) {
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  return isValidDay(value.slice(0, 10)) ? Date.parse(value) : NaN;
}

function reviewLedger(input) {
  const topic = process.env.CLOWDER_TOPIC_ID?.trim();
  if (!topic) return;
  let src;
  try {
    src = fs.readFileSync(input, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return;
    throw err;
  }
  const report = parseEvolutionMarkdown(src);
  const { topic_id, evidence_at, evidence_ref, last_progress, review_at, prior_refs } = report.meta;
  if (topic_id !== topic) return;

  const now = Date.now(), at = timestamp(evidence_at), review = timestamp(review_at);
  const short = (s, n = 100) => s.length > n ? s.slice(0, n - 1) + "…" : s;
  const valid = at <= now && evidence_ref && last_progress;
  const evidence = valid
    ? `实证 ${evidence_at} · ${short(evidence_ref)} · ${short(last_progress)}`
    : "暂无有效实证";
  const schedule = !Number.isFinite(review) ? "请核对复查时间"
    : valid && review <= at ? "复查时间未晚于实证，请核对"
    : review <= now ? "到期无新实证，请核因、换向或说明继续依据" : "未到期";
  let active = "";
  for (const state of ["常驻事实", "待实测", "验证中"]) {
    const group = report.priors.filter((p) => p.state === state);
    const anchors = group.map((p) => state === "常驻事实" && p.ref ? `${p.id} (${short(p.ref, 28)})` : p.id).join("、");
    if (anchors) active += ` | ${state} ${anchors.length <= 100 ? anchors : short(group.map((p) => p.id).join("、"))}`;
  }
  const { signals = [], truthHint } = report.driftAlert;
  console.log(`${evidence} | 复查 ${review_at ? short(review_at) : "未填"} · ${schedule}${active}${prior_refs ? ` | 先验 ${short(prior_refs)}` : ""} | 反馈不代表达标`);
  const repairHints = [], dir = path.dirname(path.resolve(input));
  const repoRoot = path.basename(dir) === "rsi" ? path.dirname(dir) : dir;
  const gitAt = (cwd) => (...args) => execFileSync("git", ["--no-optional-locks", "--literal-pathspecs", ...args], {
    cwd, env: { ...process.env, LC_ALL: "C" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  }).trim();
  const cur = report.meta, { truth_ref } = cur;
  if (cur.epoch && (cur.metric || cur.target)) try {
    const git = gitAt(dir), base = path.basename(input);
    const history = git("log", "-n", "10", "-G", "^(epoch|metric|target):", "--format=%H", "--", base);
    for (const rev of new Set(["HEAD", ...history.split(/\s+/).filter(Boolean)])) {
      let prev;
      try { prev = parseHeader(git("show", rev + ":./" + base)).meta; } catch { continue; }
      if (prev.epoch && prev.epoch !== cur.epoch) break;
      const key = ["metric", "target"].find((k) => prev[k] && cur[k] && prev[k] !== cur[k]);
      if (key === "target") {
        const p = measure(prev.target), c = measure(cur.target);
        const base = [cur.baseline, prev.baseline, prev.current, cur.current].map(measure).find((m) => m && m.unit === p?.unit && m.n !== p.n);
        if (p && c && p.unit === c.unit && (base && p.n < base.n ? c.n <= p.n : c.n >= p.n)) continue;
      }
      if (prev.epoch === cur.epoch && key) {
        console.log(`[修尺校准] 主指标或目标在同一代际（${cur.epoch}）内被改写（${prev[key]} → ${cur[key]}）；请升代（e_k→e_{k+1}）并在新尺子上重测旧冠军。`);
        break;
      }
    }
  } catch { /* 非 Git 账本或尚无提交 */ }
  if ("truth_ref" in report.meta && (!truth_ref || truth_ref.split(",").some((s) => {
    const ref = s.trim();
    return !/^(https?:\/\/|#)/i.test(ref) && (!ref || ![dir, repoRoot].some((d) => fs.existsSync(path.resolve(d, ref.split("#")[0]))));
  }))) repairHints.push("truth_ref 为空或指向的外部真值规则文件不存在，请先核实真值口径并落盘。");
  const explicit = "judge_ref" in cur;
  const champion = cur.champion_ref?.match(/git:([0-9a-f]{7,40})\b/i)?.[1];
  const judge_ref = explicit ? cur.judge_ref : champion && ["eval", "judge"].find((d) => fs.statSync(path.join(repoRoot, d), { throwIfNoEntry: false })?.isDirectory());
  if (explicit || judge_ref) {
    const raw = (judge_ref || "").replaceAll("\\", "/"), at = raw.lastIndexOf("@");
    const hash = at > raw.lastIndexOf("/") ? raw.slice(at + 1) : "";
    const file = hash ? raw.slice(0, at) : raw;
    const judge = file.replace(/\/+$/, "");
    if (!judge || (hash && !/^[0-9a-f]{7,40}$/i.test(hash)) || /^[-/:]|^[A-Za-z]:/.test(judge) || judge.split("/").includes("..") || !fs.existsSync(path.join(repoRoot, judge))) {
      repairHints.push("judge_ref 为空、路径无效或本地裁判不存在。");
    } else try {
      const judgeAbs = path.resolve(repoRoot, judge), base = path.basename(judgeAbs);
      const git = gitAt(path.dirname(judgeAbs));
      if (git("rev-parse", "--is-inside-work-tree") !== "true") throw new Error("not a git repository");
      const dirty = git("status", "--porcelain", "--untracked-files=normal", "--", base);
      const snapshot = (rev = "HEAD") => git("rev-parse", "--verify", rev + ":./" + base);
      const changed = `[裁判变更待复验] 本地裁判 ${judge} 相对本代际锁定快照已变更（或存在未提交改动）；请升代重测旧基线后再判定晋级。`;
      if (dirty || (hash ? !snapshot().startsWith(hash.toLowerCase()) : champion && snapshot() !== snapshot(champion))) console.log(changed);
      if (!hash && !champion) repairHints.push(`请锁定 judge_ref: ${judge}@${snapshot().slice(0, 12)}`);
    } catch (err) {
      if (explicit) repairHints.push(String(err.stderr || err.message).includes("not a git repository") ? "judge_ref 所在目录不在 Git 仓，无法核验快照。" : "judge_ref 无法读取裁判快照，请核实版本。");
    }
  }
  if (report.deadEnds.some((d) => [d.title, d.reason, d.reopen].some((v) => v.length > 400))) repairHints.push("检测到 ## 死路 单条记录超 400 字，请按「假设族」拆分提炼并将旧细项归档至 rsi/archive/。");
  const missingDeadEnds = !report.hasDeadEndsSection || (report.hasFailures && !report.deadEnds.length);
  if (report.byteCount > MAX_HOT_LEDGER_BYTES) repairHints.push(bloatHint);
  if (report.hasRecords && (!report.rounds.length || missingDeadEnds)) repairHints.push("请补齐 ## 轮次 与仍生效的 ## 死路，旧代归档至 rsi/archive/。" + KEEP_WINDOW + "。");
  if (report.driftAlert.missingScope) repairHints.push("检测到多子目标但 ## 轮次 缺少 scope 列，请补齐 scope 列以恢复分目标判定。");
  if (report.driftAlert.missingMetricScope) repairHints.push(`多子目标主指标已达标但缺少有效 metric_scope（当前：${report.meta.metric_scope || "未填"}），请在 YAML 声明 metric_scope 以归属主指标。`);
  if ("endlessgoal" in report.meta || "endless_goal" in report.meta) repairHints.push("请清理 YAML 头部非契约字段 endlessgoal，始终以宿主注入的顶栏最新目标为准，避免过期目标副本借尸还魂。");
  if (repairHints.length) console.log("[账本自修信号] " + repairHints.join(" "));
  if (signals.length || truthHint) console.log([...signals, truthHint].filter(Boolean).join(" "));
}

export function runCli(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { review: { type: "boolean" }, output: { type: "string", short: "o", multiple: true } } });
  const outs = values.output ?? [];
  if (positionals.length > (values.review ? 1 : 2) || outs.length > (values.review ? 0 : 1) || (positionals[1] !== undefined && outs.length)) {
    throw new Error("用法错误：[input.md] [output.html | -o|--output output.html]，--review 仅接受单个输入路径且不可重复或冲突指定输出。");
  }
  const input = positionals[0] ?? "rsi/evolution.md";
  if (values.review) return reviewLedger(input);
  const output = outs[0] ?? positionals[1] ?? "rsi/index.html";
  const sa = fs.statSync(input, { bigint: true, throwIfNoEntry: false });
  const sb = fs.statSync(output, { bigint: true, throwIfNoEntry: false });
  if (path.relative(input, output) === "" || (sa && sb && sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino)) {
    throw new Error(`拒绝覆写：输入与输出指向同一文件 (${output})。`);
  }
  const src = fs.readFileSync(input, "utf8");
  if (/^\s*<!doctype\s+html\b/i.test(src) || /<meta\s+name=["']generator["']\s+content=["']clowder-rsi-v4["']/i.test(src)) {
    throw new Error(`拒绝渲染：输入文件 ${input} 是已渲染的 HTML 看板，而非 Markdown 账本。`);
  }
  const report = parseEvolutionMarkdown(src);
  const { tone, title, body } = report.driftAlert;
  if (tone !== "ok") console.error(title, body);
  const html = renderEvolutionHtml(report);
  writeFileAtomic(output, html);
  console.log(`rendered ${output} (${Buffer.byteLength(html, "utf8")} bytes)`);
  return { input, output, bytes: Buffer.byteLength(html, "utf8") };
}

const realPath = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const normPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
if (process.argv[1] && normPath(realPath(process.argv[1])) === normPath(realPath(fileURLToPath(import.meta.url)))) runCli();
