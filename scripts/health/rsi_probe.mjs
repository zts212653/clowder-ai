import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { classifyFile, countLines, execGit, isNonTestSource, median, tryExecGit } from "./analyzer.mjs";
import { DEFAULT_LIMITS, buildHotspotReport, evaluateRatchet, scanWorkspace } from "./check.mjs";
import { hasCoreGoMeasurement, hasCoreWebMeasurement, loadNormalizedBenchHistory } from "./collect.mjs";
import { churnLogArgs, parseChurnLog, recentBusinessChurn, summarizeConservedWindow } from "./churn.mjs";
import { collectServerRoutes } from "./review_warn.mjs";

const RECENT_FIX_LIMIT = 3, RECENT_REWORK_LIMIT = 2, SMALL_FILE_LOC = 200, STALE_DAYS = 8, STALE_COMMITS = 8, SAME_FLOAT_EPS = 0.5;
export const CONSERVED_MASS20_WARN = 6000;
export const CONSERVED_CHURN_RATE_WARN = 15;
export const CONSERVED_CHURN_MIN_ADD = 300;
export const CONSERVED_ROUTES20_WARN = 8;
export const CI_GO_MEDIAN_WARN_SEC = 150;
export const CI_TOTAL_MEDIAN_WARN_SEC = 240;
export const CI_DURATION_MIN_SAMPLES = 3;
const CI_DURATION_WINDOW = 5;
export const RUNTIME_WINDOW_MS = 24 * 3600 * 1000;
export const RUNTIME_BURST_MS = 5 * 60 * 1000;
export const RUNTIME_SINGLE_ROUTE_MIN = 5;
export const RUNTIME_CONGESTION_ROUTES_MIN = 3;
export const RUNTIME_CONGESTION_TOTAL_MIN = 10;
export const RUNTIME_SUSTAINED_HOURS_MIN = 2;
export const RUNTIME_COVERAGE_WARN_MS = 20 * 3600 * 1000;
const RUNTIME_MAX_LOG_BYTES = 16 * 1024 * 1024, RUNTIME_MAX_LOG_BACKUPS = 5, RUNTIME_FUTURE_SKEW_MS = 5 * 60 * 1000;

const LOG_TS_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/;
const VERSION_LINE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})? INF \[desktop\] start version=([A-Za-z0-9._+-]+)(?:\s|$)/;
const SLOW_LINE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})? WRN \[http\] request\.slow(?:\s|$)/;
const SLOW_KV_RE = /(?:^|\s)(method|path|status|dur)=([^\s]+)/g;
const DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g;
const DURATION_UNITS_MS = { ns: 1e-6, us: 1e-3, "µs": 1e-3, "μs": 1e-3, ms: 1, s: 1000, m: 60000, h: 3600000 };

const LAYER = {
  "ratchet-violation": 0, "runtime-slow": 1, "bench-mem-regression": 1, "ci-duration-regression": 1,
  "monitor-stale": 2, "collection-integrity": 2, "rework-hotspot": 3, "conserved-spike": 3, "compat-sunset-soon": 4, "ratchet-tighten": 4,
};
const LAYER_PRIORITY = { "runtime-slow": 0, "bench-mem-regression": 1, "ci-duration-regression": 2 };
const medianOf = (nums) => (nums.length % 2 ? median(nums) : Math.round(median(nums)));
const git = (root, ...args) => execGit(root, args, { maxBuffer: 32 * 1024 * 1024 });
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validSeconds = (v) => v === null || (Number.isFinite(v) && v >= 0);
const readJsonStrict = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const fingerprintOf = (kind, key) => createHash("sha256").update(`${kind}:${key}`).digest("hex").slice(0, 20);
const baseline = "scripts/health/ratchet.json";

export function collectRecentFixChurn(root, { logOverride, commits } = {}) {
  const summary = recentBusinessChurn(commits ?? (logOverride ?? git(root, ...churnLogArgs)), classifyFile);
  for (const file of summary.keys()) if (!fs.existsSync(path.join(root, file))) summary.delete(file);
  return summary;
}

function churnEntry(churn, file) {
  const v = churn?.get?.(file);
  if (v == null) return { fixCount: 0, reworkCount: 0 };
  if (typeof v === "number") return { fixCount: v, reworkCount: 0 };
  return { fixCount: Number(v.fixCount) || 0, reworkCount: Number(v.reworkCount) || 0, lastFixSha: v.lastFixSha };
}

export function collectConservedWindow(root, parsedCommits) {
  const base = summarizeConservedWindow(parsedCommits, isNonTestSource);
  const oldRev = tryExecGit(root, ["rev-parse", "--verify", "--quiet", "HEAD~20^{commit}"])?.trim();
  const oldSet = oldRev ? new Set(collectServerRoutes(root, { commit: oldRev })) : null;
  const routesDelta20 = oldSet ? collectServerRoutes(root).filter((r) => !oldSet.has(r)).length : 0;
  return { ...base, routesDelta20 };
}

export const isMeasuredBenchRecord = (rec, domain) =>
  domain === "Go" ? hasCoreGoMeasurement(rec.go) : hasCoreWebMeasurement(rec.web);

function monitorStatus({ now = Date.now(), benchMeta, ciMeta, missingL1 = [] }) {
  const reasons = [], evidence = [], notes = [];
  const stale = (id, msg) => { reasons.push(id); evidence.push(msg); };
  const age = (src, at) => {
    const days = (now - at) / 86400000;
    if (!Number.isFinite(at) || at <= 0) stale(`${src}:time`, `${src} 样本时间戳无效`);
    else if (days > STALE_DAYS) stale(`${src}:age`, `${src} 样本过旧（距今 ${days.toFixed(1)} 天）`);
  };
  for (const name of missingL1 || []) {
    stale(`l1:missing:${name}`, `缺少 L1 数据源 --${name}（未传参且未自动发现），对应探针已失活`);
  }
  const missingNote = missingL1?.length ? `注意：缺少 L1 数据源 ${missingL1.map((n) => `--${n}`).join(" / ")}，对应 L1 探针未生效` : null;
  const errors = { missing: "基准历史文件缺失", unparsable: "基准历史文件无法解析", "not-array": "基准历史记录结构无效", empty: "基准历史为空，缺少可用样本" };
  if (benchMeta && benchMeta.status !== "ok") stale(`bench:${benchMeta.status}`, errors[benchMeta.status]);
  for (const { domain, record, lag } of benchMeta?.samples || []) {
    if (!record) { stale(`${domain}:missing`, `${domain} 缺少有效基准测量`); continue; }
    age(domain, record.ts * 1000);
    const note = `${domain} 基准落后当前 HEAD ${lag} 个提交`;
    if (lag === null) stale(`${domain}:hash`, `${domain} 基准提交无法定位`);
    else if (lag > STALE_COMMITS) stale(`${domain}:lag`, note);
    else if (lag > 0) notes.push(note);
  }
  if (ciMeta?.empty) stale("ci:empty", "CI 缓存为空，无可用样本");
  else if (ciMeta) age("CI", ciMeta.latestAt);
  return { reasons, evidence, notes, missingNote };
}

export const monitorStaleReasons = (input) => monitorStatus(input).evidence;

const DETERIORATED_BY_KIND = {
  "bench-mem-regression": (prev, cur) => Object.entries(cur.deltas).some(([key, delta]) => {
    const prior = prev.deltas?.[key] ?? (prev.keys?.includes(key) ? prev.deltaPct : undefined);
    return prior === undefined || delta > prior + SAME_FLOAT_EPS;
  }),
  "ci-duration-regression": (prev, cur) =>
    (Number(cur.medianGoSec) || 0) >= (Number(prev.medianGoSec) || 0) + 15 ||
    (Number(cur.medianTotalSec) || 0) >= (Number(prev.medianTotalSec) || 0) + 20,
  "rework-hotspot": (prev, cur) =>
    (Number(cur.reworkCount) || 0) > (Number(prev.reworkCount) || 0) ||
    (Number(cur.fixCount) || 0) >= (Number(prev.fixCount) || 0) + 2 ||
    (cur.left !== null && prev.left !== null && cur.left < prev.left),
  "ratchet-violation": (prev, cur) => {
    const pr = new Set(prev.rules || []), pt = new Set(prev.targets || []);
    return (cur.rules || []).some((r) => !pr.has(r)) || (cur.targets || []).some((t) => !pt.has(t)) || (cur.count || 0) > (prev.count || 0);
  },
  "collection-integrity": (prev, cur) =>
    (Number(cur.badCount) || 0) > (Number(prev.badCount) || 0) || Number(cur.latestAt || 0) > Number(prev.latestAt || 0),
  "monitor-stale": (prev, cur) => {
    const pr = new Set(prev.reasons || []);
    return (cur.reasons || []).some((r) => !pr.has(r));
  },
  "conserved-spike": (prev, cur) => {
    const pt = new Set(prev.triggers || []);
    return (cur.triggers || []).some((t) => !pt.has(t)) ||
      (Number(cur.mass20) || 0) >= (Number(prev.mass20) || 0) + 1000 ||
      (Number(cur.churnRate) || 0) >= (Number(prev.churnRate) || 0) + 5 ||
      (Number(cur.routesDelta20) || 0) >= (Number(prev.routesDelta20) || 0) + 3;
  },
  "runtime-slow": (prev, cur) => {
    const pt = Number(prev.totalSlow) || 0, ct = Number(cur.totalSlow) || 0;
    const pm = Number(prev.maxDurMs) || 0, cm = Number(cur.maxDurMs) || 0;
    const pr = new Set(prev.topRoutes || []);
    return ct >= Math.max(pt + 5, Math.ceil(pt * 1.5)) || (cur.topRoutes || []).some((r) => !pr.has(r)) || cm >= Math.max(pm + 5000, pm * 1.5);
  },
};

const isDeteriorated = (kind, previous, hit) =>
  Boolean(previous?.facts && DETERIORATED_BY_KIND[kind]?.(previous.facts, hit.facts || {}));

export function parseGoDurationMs(raw) {
  if (!raw || typeof raw !== "string") return null;
  if (raw === "0") return 0;
  let total = 0, matched = 0, m;
  DURATION_PART_RE.lastIndex = 0;
  while ((m = DURATION_PART_RE.exec(raw)) !== null) {
    if (m.index !== matched) return null;
    matched += m[0].length;
    total += Number(m[1]) * DURATION_UNITS_MS[m[2]];
  }
  return matched === raw.length && Number.isFinite(total) ? total : null;
}

export function parseLocalLogTs(line) {
  const m = LOG_TS_RE.exec(line);
  if (!m) return null;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), m[7] ? Number(m[7].padEnd(3, "0")) : 0).getTime();
  return Number.isFinite(ts) ? ts : null;
}

export const loadServerRoutes = (root) => collectServerRoutes(root);

export function compileRouteMatcher(routes) {
  const byMethod = new Map();
  for (const route of routes || []) {
    const sp = route.indexOf(" ");
    if (sp <= 0) continue;
    const method = route.slice(0, sp), segments = route.slice(sp + 1).split("/").filter(Boolean);
    const entry = {
      template: route, segments,
      hasRest: segments.some((s) => s.startsWith("{") && s.endsWith("...}")),
      literalCount: segments.filter((s) => !(s.startsWith("{") && s.endsWith("}"))).length,
    };
    if (!byMethod.has(method)) byMethod.set(method, []);
    byMethod.get(method).push(entry);
  }
  for (const list of byMethod.values()) {
    list.sort((a, b) => b.literalCount - a.literalCount || Number(a.hasRest) - Number(b.hasRest) || b.segments.length - a.segments.length || a.template.localeCompare(b.template));
  }
  return (method, rawPath) => {
    const list = byMethod.get(method);
    if (!list || !rawPath) return null;
    const parts = rawPath.split(/[?#]/, 1)[0].split("/").filter(Boolean);
    for (const entry of list) {
      const segs = entry.segments;
      if ((!entry.hasRest && parts.length !== segs.length) || (entry.hasRest && parts.length < segs.length - 1)) continue;
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        if (seg.startsWith("{") && seg.endsWith("...}")) break;
        if (seg.startsWith("{") && seg.endsWith("}")) { if (!parts[i]) { ok = false; break; } }
        else if (parts[i] !== seg) { ok = false; break; }
      }
      if (ok) return entry.template;
    }
    return null;
  };
}

function readFileTailUtf8(filePath, maxBytes = RUNTIME_MAX_LOG_BYTES) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return "";
  if (stat.size <= maxBytes) return fs.readFileSync(filePath, "utf8");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : "";
  } finally { fs.closeSync(fd); }
}

export function readServerLogFiles(logPath, maxBytes = RUNTIME_MAX_LOG_BYTES) {
  const candidates = [];
  for (let i = RUNTIME_MAX_LOG_BACKUPS; i >= 1; i--) candidates.push(`${logPath}.${i}`);
  candidates.push(logPath);
  const existing = [];
  for (const p of candidates) {
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) existing.push(p); }
    catch { throw Error("Failed to read --server-log"); }
  }
  if (!existing.length) throw Error("Invalid --server-log");
  try { return existing.map((p) => readFileTailUtf8(p, maxBytes)).join("\n"); }
  catch { throw Error("Failed to read --server-log"); }
}

export function parseServerLogText(text, matchRoute, { now = Date.now(), windowMs = RUNTIME_WINDOW_MS } = {}) {
  const cutoff = now - windowMs, maxAllowed = now + RUNTIME_FUTURE_SKEW_MS, events = [];
  let latestVersion = "", latestVersionTs = -Infinity, minTs = Infinity, maxTs = -Infinity, unmatchedCount = 0, cancelledCount = 0;

  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line) continue;
    const ts = parseLocalLogTs(line);
    if (ts !== null && ts >= cutoff && ts <= maxAllowed) {
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    }
    const vm = VERSION_LINE_RE.exec(line);
    if (vm) {
      if ((ts ?? 0) >= latestVersionTs) { latestVersionTs = ts ?? 0; latestVersion = vm[1]; }
      continue;
    }
    const sm = SLOW_LINE_RE.exec(line);
    if (ts === null || ts < cutoff || ts > maxAllowed || !sm) continue;
    const kv = {};
    SLOW_KV_RE.lastIndex = 0;
    for (let m, rest = line.slice(sm[0].length); (m = SLOW_KV_RE.exec(rest)) !== null;) kv[m[1]] = m[2];
    const status = Number(kv.status), durMs = parseGoDurationMs(kv.dur);
    if (!kv.method || !kv.path || !Number.isInteger(status) || durMs === null) continue;
    const route = matchRoute(kv.method, kv.path);
    if (!route) { unmatchedCount++; continue; }
    if (status === 499) { cancelledCount++; continue; }
    events.push({ ts, route, status, durMs });
  }
  events.sort((a, b) => a.ts - b.ts);
  return {
    events, latestVersion: latestVersion || undefined,
    minTs: Number.isFinite(minTs) ? minTs : null, maxTs: Number.isFinite(maxTs) ? maxTs : null,
    unmatchedCount, cancelledCount,
  };
}

export function evaluateRuntimeSlow(parsed) {
  const events = parsed?.events || [];
  if (!events.length) return null;
  const hitRoutes = new Set(), triggers = new Set(), winCounts = new Map(), byRoute = new Map();
  let maxBurstSingle = 0, maxCongestionTotal = 0, maxCongestionRoutes = 0, maxDurMs = 0;

  for (let l = 0, r = 0; r < events.length; r++) {
    const ev = events[r];
    if (ev.durMs > maxDurMs) maxDurMs = ev.durMs;
    const d = new Date(ev.ts);
    const hourKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`;
    let bucket = byRoute.get(ev.route);
    if (!bucket) { bucket = { durs: [], hours: new Set() }; byRoute.set(ev.route, bucket); }
    bucket.durs.push(ev.durMs);
    bucket.hours.add(hourKey);

    winCounts.set(ev.route, (winCounts.get(ev.route) || 0) + 1);
    while (ev.ts - events[l].ts > RUNTIME_BURST_MS) {
      const lr = events[l++].route, next = (winCounts.get(lr) || 0) - 1;
      if (next <= 0) winCounts.delete(lr); else winCounts.set(lr, next);
    }
    const curSingle = winCounts.get(ev.route) || 0;
    if (curSingle >= RUNTIME_SINGLE_ROUTE_MIN) {
      triggers.add("5m爆发");
      hitRoutes.add(ev.route);
      maxBurstSingle = Math.max(maxBurstSingle, curSingle);
    }
    const winTotal = r - l + 1;
    if (winCounts.size >= RUNTIME_CONGESTION_ROUTES_MIN && winTotal >= RUNTIME_CONGESTION_TOTAL_MIN) {
      triggers.add("跨接口拥堵");
      for (const route of winCounts.keys()) hitRoutes.add(route);
      if (winTotal > maxCongestionTotal) { maxCongestionTotal = winTotal; maxCongestionRoutes = winCounts.size; }
    }
  }
  for (const [route, b] of byRoute) {
    if (b.durs.length >= RUNTIME_SINGLE_ROUTE_MIN && b.hours.size >= RUNTIME_SUSTAINED_HOURS_MIN) {
      triggers.add("24h持续");
      hitRoutes.add(route);
    }
  }
  if (!triggers.size) return null;

  const maxOf = (nums) => { let m = -Infinity; for (const v of nums) if (v > m) m = v; return m; };
  const topRoutes = [...hitRoutes]
    .map((route) => { const durs = byRoute.get(route).durs; return { route, count: durs.length, medianDurMs: medianOf(durs), maxDurMs: maxOf(durs) }; })
    .sort((a, b) => b.count - a.count || b.maxDurMs - a.maxDurMs || a.route.localeCompare(b.route))
    .slice(0, 5);
  const coverageMs = parsed.minTs !== null && parsed.maxTs !== null ? Math.max(0, parsed.maxTs - parsed.minTs) : 0;
  const triggerList = ["5m爆发", "跨接口拥堵", "24h持续"].filter((t) => triggers.has(t));
  const fmtSec = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const evidence = [
    `触发：${triggerList.join(" + ")} · 近 24h 非 499 慢请求 ${events.length} 次 · 命中 ${hitRoutes.size} 条注册路由` +
      (maxCongestionTotal ? `（5m 拥堵峰值 ${maxCongestionRoutes} 路由/${maxCongestionTotal} 次）` : "") +
      (maxBurstSingle ? `（5m 单路由峰值 ${maxBurstSingle} 次）` : ""),
    ...topRoutes.map((r) => `${r.route}: ${r.count} 次（中位 ${fmtSec(r.medianDurMs)} / 最大 ${fmtSec(r.maxDurMs)}）`),
    ...(parsed.cancelledCount > 0 ? [`辅助计数：499 客户端取消 ${parsed.cancelledCount} 次（未计入触发）`] : []),
    ...(parsed.latestVersion ? [`运行版本：${parsed.latestVersion}`] : []),
    ...(coverageMs < RUNTIME_COVERAGE_WARN_MS ? [`日志覆盖仅 ${(coverageMs / 3600000).toFixed(1)}h（不足 20h，不能当作全天健康）`] : []),
  ];
  return {
    reason: `近 24h 检测到服务端慢请求（${triggerList.join("/")}，共 ${events.length} 次，峰值 ${fmtSec(maxDurMs)}）`,
    evidence,
    facts: {
      totalSlow: events.length, maxDurMs: Math.round(maxDurMs), hitRouteCount: hitRoutes.size,
      topRoutes: topRoutes.map((r) => r.route), triggers: triggerList,
      ...(parsed.latestVersion ? { runningVersion: parsed.latestVersion } : {}),
    },
  };
}

export function normalizeProbeState(state) {
  const reported = new Map();
  for (const [fp, v] of isObject(state?.reported) ? Object.entries(state.reported) : []) {
    if (typeof v === "number") reported.set(fp, { at: v });
    else if (isObject(v)) reported.set(fp, { at: Number(v.at) || 0, kind: v.kind || "", key: v.key || "", facts: isObject(v.facts) ? v.facts : undefined });
  }
  return reported;
}

const STRENGTH_BY_KIND = {
  "rework-hotspot": (f) => [f.reworkCount || 0, f.fixCount || 0, (f.merged || []).length],
  "conserved-spike": (f) => [(f.triggers || []).length, Math.max(0, (f.mass20 || 0) - CONSERVED_MASS20_WARN) + (f.routesDelta20 || 0) * 200],
  "ratchet-violation": (f) => [f.count || 0, 0],
  "runtime-slow": (f) => [f.totalSlow || 0, f.maxDurMs || 0],
  "bench-mem-regression": (f) => [f.deltaPct || 0, 0],
  "ci-duration-regression": (f) => [Math.max(0, (f.medianGoSec || 0) - CI_GO_MEDIAN_WARN_SEC) + Math.max(0, (f.medianTotalSec || 0) - CI_TOTAL_MEDIAN_WARN_SEC), f.medianTotalSec || 0],
  "collection-integrity": (f) => [f.badCount || 0, 0],
  "monitor-stale": (f) => [(f.reasons || []).length, 0],
  "ratchet-tighten": (f) => [(f.improvements || []).length, 0],
};

export function collectProbeCandidates({
  cache = {}, benchHistory = [], files, ratchet, result, churn,
  hotspots = new Set(), maxHeadroom = 15, now = Date.now(),
  benchMeta = null, ciMeta = null, missingL1 = [], conserved = null, runtimeSlow = null,
}) {
  const candidates = [], violations = new Map();
  const add = (kind, file, reason, evidence, nextStep, key = file, facts = {}, verify = null) => {
    const c = { kind, key, layer: LAYER[kind] ?? 9, fingerprint: fingerprintOf(kind, key), path: file, reason, evidence, verify: verify || ["node scripts/health/check.mjs"], nextStep, facts };
    candidates.push(c);
    return c;
  };

  for (const v of result.violations || []) {
    const target = v.target || baseline, file = v.file || target;
    if (!violations.has(file)) violations.set(file, add("ratchet-violation", target, v.rule, [], "修复门禁违规并复测", file, { rules: [], targets: [file], count: 0 }));
    const hit = violations.get(file);
    hit.evidence.push(v.message);
    hit.facts.rules.push(v.rule);
    hit.facts.count++;
  }
  for (const w of result.warnings || []) {
    if (w.rule === "compat-sunset-soon") add(w.rule, w.target, "兼容代码即将退役", [w.message],
      "核对兼容期限和调用方", w.target, { daysLeft: w.actual });
  }
  if (runtimeSlow) {
    add("runtime-slow", "internal/server/http_log.go", runtimeSlow.reason, runtimeSlow.evidence,
      "定位慢路由根因并补充查询计划/回归测试，升级后观察 24h 确认消除", "runtime-slow", runtimeSlow.facts, ["clowder logs -grep request.slow"]);
  }

  const memRegressions = Array.isArray(benchHistory?.at?.(-1)?.memRegressions) ? benchHistory.at(-1).memRegressions : [];
  if (memRegressions.length > 0) {
    const worst = memRegressions[0];
    add("bench-mem-regression", "scripts/health/collect.mjs",
      `核心基准 ${worst.key} 内存分配回归 +${worst.deltaPct.toFixed(1)}%（单项最差）`,
      memRegressions.map((r) => `${r.key}: ${r.baseBytes} -> ${r.curBytes} B/op (${r.ratio.toFixed(2)}x, +${r.deltaPct.toFixed(1)}%)`),
      "定位堆分配增涨提交并运行 make bench 复核", `bench-mem:${worst.key}`,
      { deltas: Object.fromEntries(memRegressions.map((r) => [r.key, r.deltaPct])), worst: worst.key, deltaPct: worst.deltaPct }, ["make bench"]);
  }

  const monitor = monitorStatus({ now, benchMeta, ciMeta, missingL1 });
  if (monitor.reasons.length > 0) {
    const nextStep = missingL1.length
      ? "补齐 --ci-cache / --bench-history / --server-log 参数（或传 none 显式关闭）并核对采样链路"
      : "检查 CI/基准采样链路并重跑采集";
    add("monitor-stale", "scripts/health/collect.mjs", "巡检数据缺失或过旧，本次结果不能当作健康结论",
      monitor.evidence, nextStep, "monitor", { reasons: monitor.reasons });
  }

  const recentRuns = Object.values(cache || {}).sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 20);
  const successRuns = recentRuns.filter((r) => !r.conclusion || r.conclusion === "success");
  const badRuns = successRuns.filter((r) => !((r.webSec > 0 || r.webRunSkipped) && (r.goSec > 0 || r.goRunSkipped)));
  if (badRuns.length) {
    add("collection-integrity", "scripts/health/collect.mjs", "近期 CI 测试耗时缺测或为零",
      badRuns.map((r) => `Run ${r.runId} Go=${r.goSec} Web=${r.webSec}`), "核对 Actions 步骤与采集规则", "collection",
      { badCount: badRuns.length, latestAt: Math.max(...badRuns.map((r) => Date.parse(r.at) || 0), 0) }, [`gh run view ${badRuns[0].runId}`]);
  }

  const measuredRuns = successRuns.filter((r) => r.goSec > 0 && r.webSec > 0).slice(0, CI_DURATION_WINDOW);
  if (measuredRuns.length >= CI_DURATION_MIN_SAMPLES) {
    const medianGoSec = medianOf(measuredRuns.map((r) => r.goSec));
    const medianWebSec = medianOf(measuredRuns.map((r) => r.webSec));
    const medianTotalSec = medianOf(measuredRuns.map((r) => r.goSec + r.webSec));
    if (medianGoSec > CI_GO_MEDIAN_WARN_SEC || medianTotalSec > CI_TOTAL_MEDIAN_WARN_SEC) {
      add("ci-duration-regression", ".github/workflows/ci.yml",
        `近 ${measuredRuns.length} 次 CI 测试中位耗时偏高（Go ${medianGoSec}s / 累计 ${medianTotalSec}s）`,
        [
          `近 ${measuredRuns.length} 次中位数：Go -race ${medianGoSec}s（阈值 ${CI_GO_MEDIAN_WARN_SEC}s）· Web ${medianWebSec}s · 累计 ${medianTotalSec}s（阈值 ${CI_TOTAL_MEDIAN_WARN_SEC}s）`,
          ...measuredRuns.map((r) => `Run ${r.runId}: Go=${r.goSec}s Web=${r.webSec}s Total=${r.goSec + r.webSec}s`),
        ],
        "排查慢测试热点、新增串行测试或重复进程启动并优化", "ci-duration",
        { medianGoSec, medianWebSec, medianTotalSec, sampleCount: measuredRuns.length },
        [`gh run view ${measuredRuns[0].runId}`, "node scripts/health/check.mjs"]);
    }
  }

  const hotspotFiles = new Set(hotspots || []), groups = new Map();
  for (const [file, info] of files) {
    const loc = info?.loc ?? 0;
    const limit = Object.hasOwn(ratchet.files, file) ? ratchet.files[file] + ratchet.limits.fileBuffer : ratchet.limits.newFileMaxLoc ?? DEFAULT_LIMITS.newFileMaxLoc;
    const left = limit - loc;
    const { fixCount, reworkCount, lastFixSha } = churnEntry(churn, file);
    const tight = !file.endsWith(".css") && left >= 0 && left <= maxHeadroom;
    const isHotspot = hotspotFiles.has(file);
    if (!((fixCount >= RECENT_FIX_LIMIT || reworkCount >= RECENT_REWORK_LIMIT) && (loc >= SMALL_FILE_LOC || isHotspot || tight)) && !violations.has(file)) continue;
    const signals = [tight && "headroom-tight", isHotspot && "complexity"].filter(Boolean);
    const evidence = [
      `${file} 近 100 提交修复 ${fixCount} 次 · 返修 ${reworkCount} 次 · 余量 ${left} 行`,
      ...(loc < SMALL_FILE_LOC ? [`小文件 ${loc} 行`] : []),
      ...(tight ? [`接近上限（余量 ${left} 行）`] : []),
      ...(isHotspot ? ["复杂度 Top 热点文件"] : []),
    ];
    if (violations.has(file)) { violations.get(file).evidence.push(...evidence); continue; }
    const reason = signals.length > 1 ? "同一文件高频返修且余量紧张/复杂度偏高" : fixCount < RECENT_FIX_LIMIT ? "同一文件短期反复重写返工" : "同一文件多次修复";
    const group = groups.get(lastFixSha);
    if (group) {
      if (group.key !== lastFixSha) {
        group.key = lastFixSha;
        group.fingerprint = fingerprintOf(group.kind, lastFixSha);
        group.reason = "同一修复提交涉及多个返修热点";
        group.evidence = [group.evidence.join(" · ")];
      }
      group.evidence.push(evidence.join(" · "));
      group.facts.fixCount = Math.max(group.facts.fixCount, fixCount);
      group.facts.reworkCount = Math.max(group.facts.reworkCount, reworkCount);
      group.facts.left = Math.min(group.facts.left, left);
      continue;
    }
    const verify = lastFixSha ? ["git show --stat " + lastFixSha] : ["git log -100 --stat -- " + JSON.stringify(file)];
    const hit = add("rework-hotspot", file, reason, evidence, "复查修复与重写记录、回归用例与职责拆分",
      file, { fixCount, reworkCount, left, merged: signals }, verify);
    if (lastFixSha) groups.set(lastFixSha, hit);
  }

  if (conserved) {
    const checks = [
      [(conserved.mass20 || 0) >= CONSERVED_MASS20_WARN, "mass20", `近 20 提交非测试源码净增 +${conserved.mass20} 行（阈值 ≥${CONSERVED_MASS20_WARN}）`],
      [(conserved.churnRate || 0) >= CONSERVED_CHURN_RATE_WARN && (conserved.winBizAdd || 0) >= CONSERVED_CHURN_MIN_ADD, "churnRate", `近 20 提交短期覆写率 ${conserved.churnRate}%（新增 ${conserved.winBizAdd} 行内重删 ${conserved.winShortDel} 行，阈值 ≥${CONSERVED_CHURN_RATE_WARN}%）`],
      [(conserved.routesDelta20 || 0) >= CONSERVED_ROUTES20_WARN, "routes20", `近 20 提交新增 HTTP 路由 +${conserved.routesDelta20} 条（阈值 ≥${CONSERVED_ROUTES20_WARN}）`],
    ].filter(([hit]) => hit);
    if (checks.length) {
      const triggers = checks.map(([, id]) => id);
      add("conserved-spike", "scripts/health/collect.mjs", `近 20 提交守恒量陡增（${triggers.join(" / ")}），疑似横向增量膨胀或高频返工`,
        checks.map(([, , msg]) => msg), "复盘近期 20 笔提交的净增来源、重复抽象与推倒重来热点并优先做减法", "conserved-window",
        { mass20: conserved.mass20 || 0, churnRate: conserved.churnRate || 0, routesDelta20: conserved.routesDelta20 || 0, triggers });
    }
  }

  if (result.improvements?.length) {
    add("ratchet-tighten", baseline, "发现可收紧的水位", result.improvements,
      "复核后运行 make health-ratchet", result.improvements.join("\n"), { improvements: result.improvements });
  }
  return { candidates, monitor };
}

export function compareProbeCandidates(a, b) {
  if (a.layer !== b.layer) return a.layer - b.layer;
  const p = (LAYER_PRIORITY[a.kind] ?? 9) - (LAYER_PRIORITY[b.kind] ?? 9);
  if (p) return p;
  if (a.worse !== b.worse) return Number(b.worse) - Number(a.worse);
  if (a.last !== b.last) return a.last - b.last;
  const sa = STRENGTH_BY_KIND[a.kind]?.(a.facts) || [0, 0], sb = STRENGTH_BY_KIND[b.kind]?.(b.facts) || [0, 0];
  for (let i = 0; i < sa.length; i++) if ((sb[i] || 0) - (sa[i] || 0)) return (sb[i] || 0) - (sa[i] || 0);
  return String(a.path).localeCompare(String(b.path)) || String(a.key).localeCompare(String(b.key));
}

export function evaluateRsiProbe(input) {
  const { state = {}, cooldown = 0, head, now = Date.now() } = input;
  const { candidates, monitor } = collectProbeCandidates({ ...input, now });
  const reported = normalizeProbeState(state), nowMs = Number.isFinite(now) ? now : Date.now();
  const eligible = candidates.filter(c => {
    const prev = reported.get(c.fingerprint);
    c.worse = isDeteriorated(c.kind, prev, c);
    c.last = prev?.at ?? -Infinity;
    return !prev || cooldown <= 0 || nowMs - prev.at >= cooldown || c.worse;
  });
  eligible.sort(compareProbeCandidates);
  const selected = eligible[0];
  if (!selected) return null;

  const nextState = {
    ...(isObject(state) ? state : {}), schemaVersion: 2,
    reported: { ...state.reported, [selected.fingerprint]: { at: nowMs, kind: selected.kind, key: selected.key, facts: selected.facts } },
  };
  const extraNotes = [...monitor.notes, ...(selected.kind !== "monitor-stale" && monitor.missingNote ? [monitor.missingNote] : [])];
  return {
    report: {
      schemaVersion: 2, head, runnerUpCount: eligible.length - 1,
      candidate: {
        kind: selected.kind, fingerprint: selected.fingerprint, path: selected.path,
        reason: selected.reason, evidence: [...selected.evidence, ...extraNotes], verify: selected.verify,
        nextStep: selected.nextStep + "；复核后可按无需修复／误报结案",
      },
    },
    nextState,
  };
}

export function compactReport(report, limit) {
  const candidate = { ...report.candidate, evidence: report.candidate.evidence.slice(0, 10) };
  const encode = () => JSON.stringify({ ...report, candidate });
  while (candidate.evidence.length > 1 && Buffer.byteLength(encode()) > limit) candidate.evidence.pop();
  for (const key of ["evidence", "reason", "path", "nextStep"]) {
    while (Buffer.byteLength(encode()) > limit) {
      const chars = Array.from(key === "evidence" ? candidate.evidence[0] : candidate[key]);
      if (chars.length <= 4) break;
      const shorter = chars.slice(0, Math.floor(chars.length / 2)).join("") + "…";
      candidate[key] = key === "evidence" ? [shorter] : shorter;
    }
  }
  if (Buffer.byteLength(encode()) > limit) throw Error("Invalid --max-bytes");
  return encode();
}

export function benchLagFromGit(root, benchHistory) {
  const hash = benchHistory?.at?.(-1)?.fullHash || benchHistory?.at?.(-1)?.hash;
  if (!hash) return null;
  try {
    const n = Number(git(root, "rev-list", "--first-parent", "--count", `${hash}..HEAD`).trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}

export function collectCiMeta(cache) {
  const values = cache && typeof cache === "object" ? Object.values(cache) : [];
  return values.length === 0 ? { empty: true } : { empty: false, latestAt: Math.max(...values.map((r) => Date.parse(r?.at) || 0), 0) };
}

export function collectBenchHistoryMeta(benchPath, root) {
  if (!benchPath) return null;
  const meta = { history: [] };
  if (!fs.existsSync(benchPath)) return { ...meta, status: "missing" };
  let raw;
  try { raw = readJsonStrict(benchPath); } catch { return { ...meta, status: "unparsable" }; }
  if (!isObject(raw) || !Array.isArray(raw.records) || !raw.records.every(isObject)) return { ...meta, status: "not-array" };
  const history = loadNormalizedBenchHistory(benchPath);
  if (!history.length) return { ...meta, status: "empty" };
  const samples = ["Go", "Web"].map((domain) => {
    const record = history.findLast((r) => isMeasuredBenchRecord(r, domain));
    return { domain, record, lag: record ? benchLagFromGit(root, [record]) : null };
  });
  return { status: "ok", samples, history };
}

export function runProbe(root, defaultRatchet, args) {
  const s = { type: "string" };
  const { values: opts } = parseArgs({
    args,
    options: { "rsi-probe": { type: "boolean" }, "ratchet-file": s, "ci-cache": s, "bench-history": s, "server-log": s, state: s, "state-out": s, "cooldown-days": s, "max-bytes": s, "max-headroom": s },
  });
  const numOpt = (key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(opts[key] ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > max || opts[key] === "") throw Error("Invalid --" + key);
    return n;
  };
  const cooldown = numOpt("cooldown-days", 14) * 86400000;
  const limit = numOpt("max-bytes", 4096, 256, 4096);
  const maxHeadroom = numOpt("max-headroom", 15);
  for (const key of ["state", "state-out", "ci-cache", "bench-history", "ratchet-file", "server-log"]) {
    if (opts[key] === "") throw Error("Invalid --" + key);
  }
  const ratchet = readJsonStrict(opts["ratchet-file"] ?? defaultRatchet);
  if (ratchet.version !== 1 || !isObject(ratchet.files) || !Number.isFinite(ratchet.limits?.fileBuffer) || !Object.values(ratchet.files).every(Number.isFinite)) {
    throw Error("Invalid ratchet");
  }
  const resolveL1 = (key, defaultRel) => {
    if (opts[key] === "none") return { path: null, missing: false };
    const found = opts[key] || (defaultRel && fs.existsSync(path.join(root, defaultRel)) ? path.join(root, defaultRel) : null);
    return { path: found, missing: !found };
  };
  const ciSrc = resolveL1("ci-cache", "dist/health/ci-cache.json");
  const benchSrc = resolveL1("bench-history", "dist/health/bench-history.json");
  const logSrc = resolveL1("server-log", null);
  const missingL1 = [["ci-cache", ciSrc], ["bench-history", benchSrc], ["server-log", logSrc]].filter(([, v]) => v.missing).map(([k]) => k);

  const cache = ciSrc.path ? readJsonStrict(ciSrc.path) : {};
  if (!isObject(cache) || Object.values(cache).some((r) => !isObject(r) || !Number.isSafeInteger(r.runId) || r.runId <= 0 || !validSeconds(r.goSec) || !validSeconds(r.webSec) || ("conclusion" in r && (typeof r.conclusion !== "string" || !r.conclusion)))) {
    throw Error("Invalid CI cache");
  }
  const benchMeta = collectBenchHistoryMeta(benchSrc.path, root);
  opts.state ??= process.env.CLOWDER_CHECK_STATE;
  const state = opts.state && fs.existsSync(opts.state) ? readJsonStrict(opts.state) : {};
  if (!isObject(state) || ("reported" in state && !isObject(state.reported))) throw Error("Invalid probe state");

  const scan = scanWorkspace(root), files = new Map(scan.bizFiles);
  const parsedCommits = parseChurnLog(git(root, ...churnLogArgs)).reverse();
  const churn = collectRecentFixChurn(root, { commits: parsedCommits });
  const conserved = collectConservedWindow(root, parsedCommits);
  for (const [file, entry] of churn) {
    const fixCount = typeof entry === "number" ? entry : entry.fixCount;
    const reworkCount = typeof entry === "number" ? 0 : entry.reworkCount;
    if ((fixCount >= RECENT_FIX_LIMIT || reworkCount >= RECENT_REWORK_LIMIT) && file.endsWith(".css")) {
      files.set(file, { loc: countLines(fs.readFileSync(path.join(root, file), "utf8")) });
    }
  }
  const now = Date.now();
  const runtimeSlow = logSrc.path
    ? evaluateRuntimeSlow(parseServerLogText(readServerLogFiles(logSrc.path), compileRouteMatcher(loadServerRoutes(root)), { now }))
    : null;
  const evaluated = evaluateRsiProbe({
    head: git(root, "rev-parse", "--short", "HEAD").trim(),
    cache, benchHistory: benchMeta?.history || [], files, ratchet, result: evaluateRatchet(scan, ratchet), churn, maxHeadroom,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map((h) => h.path)),
    now, benchMeta, ciMeta: ciSrc.path ? collectCiMeta(cache) : null, missingL1, conserved, runtimeSlow, state, cooldown,
  });
  if (!evaluated) return 1;
  const output = compactReport(evaluated.report, limit);
  const stateOut = opts["state-out"] ?? opts.state;
  if (stateOut && process.env.CLOWDER_SCHEDULE_DRY_RUN !== "1") {
    fs.mkdirSync(path.dirname(stateOut), { recursive: true });
    const temp = `${stateOut}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(evaluated.nextState));
      fs.renameSync(temp, stateOut);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  process.stdout.write(output);
  return 0;
}
