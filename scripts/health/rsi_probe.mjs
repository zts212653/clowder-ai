import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { classifyFile, countLines, extractHttpRoutes } from "./analyzer.mjs";
import { DEFAULT_LIMITS, buildHotspotReport, evaluateRatchet, scanWorkspace } from "./check.mjs";
import { hasCoreGoMeasurement, loadNormalizedBenchHistory } from "./collect.mjs";
import { churnLogArgs, recentBusinessChurn } from "./churn.mjs";

const RECENT_FIX_LIMIT = 3;
const SMALL_FILE_LOC = 200;
const STALE_DAYS = 8;
const STALE_COMMITS = 8;
const SAME_FLOAT_EPS = 0.5;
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
const RUNTIME_MAX_LOG_BYTES = 16 * 1024 * 1024;
const RUNTIME_MAX_LOG_BACKUPS = 5;
const RUNTIME_FUTURE_SKEW_MS = 5 * 60 * 1000;
const LOG_TS_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/;
const VERSION_LINE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})? INF \[desktop\] start version=([A-Za-z0-9._+-]+)(?:\s|$)/;
const SLOW_LINE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})? WRN \[http\] request\.slow(?:\s|$)/;
const SLOW_KV_RE = /(?:^|\s)(method|path|status|dur)=([^\s]+)/g;
const DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g;
const DURATION_UNITS_MS = { ns: 1e-6, us: 1e-3, "µs": 1e-3, "μs": 1e-3, ms: 1, s: 1000, m: 60000, h: 3600000 };

// Signal layers, highest priority first. Same-layer order is natural domain strength, never insertion order.
const LAYER = {
  "ratchet-violation": 0,
  "runtime-slow": 1,
  "bench-mem-regression": 1,
  "ci-duration-regression": 1,
  "monitor-stale": 2,
  "collection-integrity": 2,
  "rework-hotspot": 3,
  "ratchet-tighten": 4,
};
const LAYER_PRIORITY = {
  "runtime-slow": 0,
  "bench-mem-regression": 1,
  "ci-duration-regression": 2,
};

function medianOf(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const validSeconds = (value) => value === null || (Number.isFinite(value) && value >= 0);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function fingerprintOf(kind, key) {
  return createHash("sha256").update(kind + ":" + key).digest("hex").slice(0, 20);
}

/**
 * Replay `git log --first-parent -100` through the shared churn model.
 * Returns Map<path, { fixCount, totalCount, reworkCount }> for live business files.
 */
export function collectRecentFixChurn(root, { logOverride } = {}) {
  const summary = recentBusinessChurn(logOverride ?? git(root, ...churnLogArgs), classifyFile);
  for (const file of summary.keys()) {
    if (!fs.existsSync(path.join(root, file))) summary.delete(file);
  }
  return summary;
}

function churnEntry(churn, file) {
  const value = churn?.get?.(file);
  if (value === null || value === undefined) return { fixCount: 0, reworkCount: 0 };
  if (typeof value === "number") return { fixCount: value, reworkCount: 0 };
  return { fixCount: Number(value.fixCount) || 0, reworkCount: Number(value.reworkCount) || 0 };
}

export function isMeasuredBenchRecord(rec, domain) {
  if (domain === "Go") return hasCoreGoMeasurement(rec.go);
  const web = rec.web;
  return web.streamScriptMs > 0 || web.bootDomNodes > 0 || web.streamHeapPeakMB > 0;
}

function monitorStatus({ now = Date.now(), benchMeta, ciMeta }) {
  const reasons = [], evidence = [], notes = [];
  function stale(id, message) {
    reasons.push(id);
    evidence.push(message);
  }
  function age(source, at) {
    const days = (now - at) / 86400000;
    if (!Number.isFinite(at) || at <= 0) stale(source + ":time", source + " 样本时间戳无效");
    else if (days > STALE_DAYS) stale(source + ":age", source + " 样本过旧（距今 " + days.toFixed(1) + " 天）");
  }
  const errors = {
    missing: "基准历史文件缺失", unparsable: "基准历史文件无法解析",
    "not-array": "基准历史记录结构无效", empty: "基准历史为空，缺少可用样本",
  };
  if (benchMeta && benchMeta.status !== "ok") stale("bench:" + benchMeta.status, errors[benchMeta.status]);
  for (const { domain, record, lag } of benchMeta?.samples || []) {
    if (!record) {
      stale(domain + ":missing", domain + " 缺少有效基准测量");
      continue;
    }
    age(domain, record.ts * 1000);
    const note = domain + " 基准落后当前 HEAD " + lag + " 个提交";
    if (lag === null) stale(domain + ":hash", domain + " 基准提交无法定位");
    else if (lag > STALE_COMMITS) stale(domain + ":lag", note);
    else if (lag > 0) notes.push(note);
  }
  if (ciMeta?.empty) stale("ci:empty", "CI 缓存为空，无可用样本");
  else if (ciMeta) age("CI", ciMeta.latestAt);
  return { reasons, evidence, notes };
}

export function monitorStaleReasons(input) {
  return monitorStatus(input).evidence;
}

/** Native domain deterioration predicates; deliberately no synthetic score. */
function isDeteriorated(kind, previous, hit) {
  const prev = previous?.facts;
  if (!prev) return false;
  const cur = hit.facts || {};
  if (kind === "bench-mem-regression") {
    return Object.entries(cur.deltas).some(([key, delta]) => {
      const prior = prev.deltas?.[key] ?? (prev.keys?.includes(key) ? prev.deltaPct : undefined);
      return prior === undefined || delta > prior + SAME_FLOAT_EPS;
    });
  }
  if (kind === "ci-duration-regression") {
    const goJump = (Number(cur.medianGoSec) || 0) >= (Number(prev.medianGoSec) || 0) + 15;
    const totalJump = (Number(cur.medianTotalSec) || 0) >= (Number(prev.medianTotalSec) || 0) + 20;
    return goJump || totalJump;
  }
  if (kind === "rework-hotspot") {
    if ((Number(cur.reworkCount) || 0) > (Number(prev.reworkCount) || 0)) return true;
    if ((Number(cur.fixCount) || 0) >= (Number(prev.fixCount) || 0) + 2) return true;
    if (cur.left !== null && prev.left !== null && cur.left < prev.left) return true;
    return false;
  }
  if (kind === "ratchet-violation") {
    const prevRules = new Set(prev.rules || []);
    const prevTargets = new Set(prev.targets || []);
    if ((cur.rules || []).some((r) => !prevRules.has(r))) return true;
    if ((cur.targets || []).some((t) => !prevTargets.has(t))) return true;
    return (cur.count || 0) > (prev.count || 0);
  }
  if (kind === "collection-integrity") {
    if ((Number(cur.badCount) || 0) > (Number(prev.badCount) || 0)) return true;
    return Number(cur.latestAt || 0) > Number(prev.latestAt || 0);
  }
  if (kind === "monitor-stale") {
    const prevReasons = new Set(prev.reasons || []);
    return (cur.reasons || []).some((r) => !prevReasons.has(r));
  }
  if (kind === "runtime-slow") {
    const prevTotal = Number(prev.totalSlow) || 0;
    const curTotal = Number(cur.totalSlow) || 0;
    if (curTotal >= Math.max(prevTotal + 5, Math.ceil(prevTotal * 1.5))) return true;
    const prevTop = new Set(prev.topRoutes || []);
    if ((cur.topRoutes || []).some((r) => !prevTop.has(r))) return true;
    const prevMax = Number(prev.maxDurMs) || 0;
    const curMax = Number(cur.maxDurMs) || 0;
    return curMax >= Math.max(prevMax + 5000, prevMax * 1.5);
  }
  return false;
}

export function parseGoDurationMs(raw) {
  if (!raw || typeof raw !== "string") return null;
  if (raw === "0") return 0;
  let total = 0;
  let matched = 0;
  DURATION_PART_RE.lastIndex = 0;
  let m;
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
  const ms = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms).getTime();
  return Number.isFinite(ts) ? ts : null;
}

export function loadServerRoutes(root) {
  const dir = path.join(root, "internal", "server");
  if (!fs.existsSync(dir)) return [];
  const routes = new Set();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".go") || name.endsWith("_test.go")) continue;
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) continue;
    for (const r of extractHttpRoutes(fs.readFileSync(full, "utf8"))) routes.add(r);
  }
  return [...routes].sort();
}

export function compileRouteMatcher(routes) {
  const byMethod = new Map();
  for (const route of routes || []) {
    const sp = route.indexOf(" ");
    if (sp <= 0) continue;
    const method = route.slice(0, sp);
    const pattern = route.slice(sp + 1);
    const segments = pattern.split("/").filter(Boolean);
    const hasRest = segments.some((s) => s.startsWith("{") && s.endsWith("...}"));
    const literalCount = segments.filter((s) => !(s.startsWith("{") && s.endsWith("}"))).length;
    if (!byMethod.has(method)) byMethod.set(method, []);
    byMethod.get(method).push({ template: route, segments, literalCount, hasRest });
  }
  for (const list of byMethod.values()) {
    list.sort((a, b) =>
      b.literalCount - a.literalCount ||
      Number(a.hasRest) - Number(b.hasRest) ||
      b.segments.length - a.segments.length ||
      a.template.localeCompare(b.template));
  }
  return (method, rawPath) => {
    const list = byMethod.get(method);
    if (!list || !rawPath) return null;
    const clean = rawPath.split(/[?#]/, 1)[0];
    const parts = clean.split("/").filter(Boolean);
    for (const entry of list) {
      const segs = entry.segments;
      if (!entry.hasRest && parts.length !== segs.length) continue;
      if (entry.hasRest && parts.length < segs.length - 1) continue;
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        if (seg.startsWith("{") && seg.endsWith("...}")) break;
        if (seg.startsWith("{") && seg.endsWith("}")) {
          if (!parts[i]) { ok = false; break; }
          continue;
        }
        if (parts[i] !== seg) { ok = false; break; }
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
  } finally {
    fs.closeSync(fd);
  }
}

export function readServerLogFiles(logPath, maxBytes = RUNTIME_MAX_LOG_BYTES) {
  const candidates = [];
  for (let i = RUNTIME_MAX_LOG_BACKUPS; i >= 1; i--) candidates.push(`${logPath}.${i}`);
  candidates.push(logPath);
  const existing = [];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) existing.push(p);
    } catch {
      throw Error("Failed to read --server-log");
    }
  }
  if (!existing.length) throw Error("Invalid --server-log");
  try {
    return existing.map((p) => readFileTailUtf8(p, maxBytes)).join("\n");
  } catch {
    throw Error("Failed to read --server-log");
  }
}

export function parseServerLogText(text, matchRoute, { now = Date.now(), windowMs = RUNTIME_WINDOW_MS } = {}) {
  const cutoff = now - windowMs;
  const maxAllowed = now + RUNTIME_FUTURE_SKEW_MS;
  const events = [];
  let latestVersion = "";
  let latestVersionTs = -Infinity;
  let minTs = Infinity;
  let maxTs = -Infinity;
  let unmatchedCount = 0;
  let cancelledCount = 0;

  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line) continue;
    const ts = parseLocalLogTs(line);
    if (ts !== null && ts >= cutoff && ts <= maxAllowed) {
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    }
    const vm = VERSION_LINE_RE.exec(line);
    if (vm) {
      const vts = ts ?? 0;
      if (vts >= latestVersionTs) {
        latestVersionTs = vts;
        latestVersion = vm[1];
      }
      continue;
    }
    const sm = SLOW_LINE_RE.exec(line);
    if (ts === null || ts < cutoff || ts > maxAllowed || !sm) continue;
    const kv = {};
    SLOW_KV_RE.lastIndex = 0;
    const rest = line.slice(sm[0].length);
    let m;
    while ((m = SLOW_KV_RE.exec(rest)) !== null) kv[m[1]] = m[2];
    const status = Number(kv.status);
    const durMs = parseGoDurationMs(kv.dur);
    if (!kv.method || !kv.path || !Number.isInteger(status) || durMs === null) continue;
    const route = matchRoute(kv.method, kv.path);
    if (!route) { unmatchedCount++; continue; }
    if (status === 499) { cancelledCount++; continue; }
    events.push({ ts, route, status, durMs });
  }
  events.sort((a, b) => a.ts - b.ts);
  return {
    events,
    latestVersion: latestVersion || undefined,
    minTs: Number.isFinite(minTs) ? minTs : null,
    maxTs: Number.isFinite(maxTs) ? maxTs : null,
    unmatchedCount,
    cancelledCount,
  };
}

function localHourKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`;
}

export function evaluateRuntimeSlow(parsed) {
  const events = parsed?.events || [];
  if (!events.length) return null;
  const hitRoutes = new Set();
  const triggers = new Set();
  let maxBurstSingle = 0;
  let maxCongestionTotal = 0;
  let maxCongestionRoutes = 0;

  // Criterion A: sliding 5m window burst or cross-route congestion.
  const winCounts = new Map();
  let l = 0;
  for (let r = 0; r < events.length; r++) {
    const ev = events[r];
    winCounts.set(ev.route, (winCounts.get(ev.route) || 0) + 1);
    while (ev.ts - events[l].ts > RUNTIME_BURST_MS) {
      const lr = events[l].route;
      const next = (winCounts.get(lr) || 0) - 1;
      if (next <= 0) winCounts.delete(lr);
      else winCounts.set(lr, next);
      l++;
    }
    const curSingle = winCounts.get(ev.route) || 0;
    if (curSingle >= RUNTIME_SINGLE_ROUTE_MIN) {
      triggers.add("5m爆发");
      hitRoutes.add(ev.route);
      if (curSingle > maxBurstSingle) maxBurstSingle = curSingle;
    }
    const winTotal = r - l + 1;
    if (winCounts.size >= RUNTIME_CONGESTION_ROUTES_MIN && winTotal >= RUNTIME_CONGESTION_TOTAL_MIN) {
      triggers.add("跨接口拥堵");
      for (const route of winCounts.keys()) hitRoutes.add(route);
      if (winTotal > maxCongestionTotal) {
        maxCongestionTotal = winTotal;
        maxCongestionRoutes = winCounts.size;
      }
    }
  }

  // Criterion B: 24h sustained slow route (>=5 hits across >=2 distinct clock hours).
  const byRoute = new Map();
  for (const ev of events) {
    let bucket = byRoute.get(ev.route);
    if (!bucket) { bucket = { durs: [], hours: new Set() }; byRoute.set(ev.route, bucket); }
    bucket.durs.push(ev.durMs);
    bucket.hours.add(localHourKey(ev.ts));
  }
  for (const [route, bucket] of byRoute) {
    if (bucket.durs.length >= RUNTIME_SINGLE_ROUTE_MIN && bucket.hours.size >= RUNTIME_SUSTAINED_HOURS_MIN) {
      triggers.add("24h持续");
      hitRoutes.add(route);
    }
  }
  if (!triggers.size) return null;

  const maxOf = (nums) => {
    let max = -Infinity;
    for (const v of nums) if (v > max) max = v;
    return max;
  };
  const topRoutes = [...hitRoutes]
    .map((route) => {
      const durs = byRoute.get(route).durs;
      return { route, count: durs.length, medianDurMs: medianOf(durs), maxDurMs: maxOf(durs) };
    })
    .sort((a, b) => b.count - a.count || b.maxDurMs - a.maxDurMs || a.route.localeCompare(b.route))
    .slice(0, 5);
  let maxDurMs = 0;
  for (const ev of events) if (ev.durMs > maxDurMs) maxDurMs = ev.durMs;
  const coverageMs = parsed.minTs !== null && parsed.maxTs !== null ? Math.max(0, parsed.maxTs - parsed.minTs) : 0;
  const triggerList = ["5m爆发", "跨接口拥堵", "24h持续"].filter((t) => triggers.has(t));
  const fmtSec = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const evidence = [
    `触发：${triggerList.join(" + ")} · 近 24h 非 499 慢请求 ${events.length} 次 · 命中 ${hitRoutes.size} 条注册路由` +
      (maxCongestionTotal ? `（5m 拥堵峰值 ${maxCongestionRoutes} 路由/${maxCongestionTotal} 次）` : "") +
      (maxBurstSingle ? `（5m 单路由峰值 ${maxBurstSingle} 次）` : ""),
    ...topRoutes.map((r) => `${r.route}: ${r.count} 次（中位 ${fmtSec(r.medianDurMs)} / 最大 ${fmtSec(r.maxDurMs)}）`),
  ];
  if (parsed.cancelledCount > 0) evidence.push(`辅助计数：499 客户端取消 ${parsed.cancelledCount} 次（未计入触发）`);
  if (parsed.latestVersion) evidence.push(`运行版本：${parsed.latestVersion}`);
  if (coverageMs < RUNTIME_COVERAGE_WARN_MS) {
    evidence.push(`日志覆盖仅 ${(coverageMs / 3600000).toFixed(1)}h（不足 20h，不能当作全天健康）`);
  }
  return {
    reason: `近 24h 检测到服务端慢请求（${triggerList.join("/")}，共 ${events.length} 次，峰值 ${fmtSec(maxDurMs)}）`,
    evidence,
    facts: {
      totalSlow: events.length,
      maxDurMs: Math.round(maxDurMs),
      hitRouteCount: hitRoutes.size,
      topRoutes: topRoutes.map((r) => r.route),
      triggers: triggerList,
      ...(parsed.latestVersion ? { runningVersion: parsed.latestVersion } : {}),
    },
  };
}

/** Tolerate v1 `{reported:{fp:ms}}` (bare number) alongside v2 `{reported:{fp:{at,kind,key,facts}}}`. */
export function normalizeProbeState(state) {
  const reported = new Map();
  const entries = state?.reported && typeof state.reported === "object" ? Object.entries(state.reported) : [];
  for (const [fp, value] of entries) {
    if (typeof value === "number") reported.set(fp, { at: value });
    else if (isObject(value)) {
      reported.set(fp, {
        at: Number(value.at) || 0, kind: value.kind || "", key: value.key || "",
        facts: isObject(value.facts) ? value.facts : undefined,
      });
    }
  }
  return reported;
}

const baseline = "scripts/health/ratchet.json";

/**
 * Collect all candidates, merge same-file signals, sort strictly by layer (never by
 * insertion order), then apply cooldown with fallthrough to the next reportable item.
 * Never discards candidates before cooldown. Returns { report, nextState } or null.
 */
export function evaluateRsiProbe({
  head, cache = {}, benchHistory = [], files, ratchet, result, churn,
  hotspots = new Set(), maxHeadroom = 15, now = Date.now(),
  benchMeta = null, ciMeta = null, runtimeSlow = null, state = {}, cooldown = 0,
}) {
  const candidates = [];
  const violations = new Map();
  const add = (kind, file, reason, evidence, nextStep, key = file, facts = {}, verify = null) => {
    const candidate = {
      kind, key, layer: LAYER[kind] ?? 9, fingerprint: fingerprintOf(kind, key),
      path: file, reason, evidence, verify: verify || ["node scripts/health/check.mjs"],
      nextStep, facts,
    };
    candidates.push(candidate);
    return candidate;
  };

  // 1. Ratchet hard violations.
  for (const v of result.violations || []) {
    const target = v.target || baseline;
    const file = v.file || target;
    if (!violations.has(file)) {
      violations.set(file, add("ratchet-violation", target, v.rule, [], "修复门禁违规并复测",
        file, { rules: [], targets: [file], count: 0 }));
    }
    const hit = violations.get(file);
    hit.evidence.push(v.message);
    hit.facts.rules.push(v.rule);
    hit.facts.count++;
  }

  // 1b. Local runtime slow-request / congestion signal (zero-token, sanitized route templates only).
  if (runtimeSlow) {
    add("runtime-slow", "internal/server/http_log.go",
      runtimeSlow.reason, runtimeSlow.evidence,
      "定位慢路由根因并补充查询计划/回归测试，升级后观察 24h 确认消除",
      "runtime-slow", runtimeSlow.facts,
      ["node scripts/health/check.mjs"]);
  }

  // 2. Core benchmark memory regressions.
  const latestBench = Array.isArray(benchHistory) && benchHistory.length ? benchHistory[benchHistory.length - 1] : null;
  const memRegressions = Array.isArray(latestBench?.memRegressions) ? latestBench.memRegressions : [];
  if (memRegressions.length > 0) {
    const worst = memRegressions[0];
    add("bench-mem-regression", "scripts/health/collect.mjs",
      `核心基准 ${worst.key} 内存分配回归 +${worst.deltaPct.toFixed(1)}%（单项最差）`,
      memRegressions.map((r) => `${r.key}: ${r.baseBytes} -> ${r.curBytes} B/op (${r.ratio.toFixed(2)}x, +${r.deltaPct.toFixed(1)}%)`),
      "定位堆分配增涨提交并运行 make bench 复核", `bench-mem:${worst.key}`,
      { deltas: Object.fromEntries(memRegressions.map((r) => [r.key, r.deltaPct])), worst: worst.key, deltaPct: worst.deltaPct });
  }

  // 3. Monitor integrity: stale/missing data must never look healthy; collection integrity.
  const monitor = monitorStatus({ now, benchMeta, ciMeta });
  if (monitor.reasons.length > 0) {
    add("monitor-stale", "scripts/health/collect.mjs",
      "巡检数据缺失或过旧，本次结果不能当作健康结论",
      monitor.evidence, "检查 CI/基准采样链路并重跑采集", "monitor", { reasons: monitor.reasons });
  }
  const recentRuns = Object.values(cache || {})
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 20);
  const badRuns = recentRuns.filter((r) => (!r.conclusion || r.conclusion === "success") && !(r.webSec > 0 && r.goSec > 0));
  if (badRuns.length) {
    const latestAt = Math.max(...badRuns.map((r) => Date.parse(r.at) || 0), 0);
    add("collection-integrity", "scripts/health/collect.mjs", "近期 CI 测试耗时缺测或为零",
      badRuns.map((r) => "Run " + r.runId + " Go=" + r.goSec + " Web=" + r.webSec),
      "核对 Actions 步骤与采集规则", "collection",
      { badCount: badRuns.length, latestAt }, ["gh run view " + badRuns[0].runId]);
  }

  // 2b. CI test duration regression (median over recent successful runs to ignore single-run noise).
  const measuredSuccessRuns = recentRuns
    .filter((r) => (!r.conclusion || r.conclusion === "success") && r.goSec > 0 && r.webSec > 0)
    .slice(0, CI_DURATION_WINDOW);
  if (measuredSuccessRuns.length >= CI_DURATION_MIN_SAMPLES) {
    const medianGoSec = medianOf(measuredSuccessRuns.map((r) => r.goSec));
    const medianWebSec = medianOf(measuredSuccessRuns.map((r) => r.webSec));
    const medianTotalSec = medianOf(measuredSuccessRuns.map((r) => r.goSec + r.webSec));
    if (medianGoSec > CI_GO_MEDIAN_WARN_SEC || medianTotalSec > CI_TOTAL_MEDIAN_WARN_SEC) {
      add("ci-duration-regression", ".github/workflows/ci.yml",
        `近 ${measuredSuccessRuns.length} 次 CI 测试中位耗时偏高（Go ${medianGoSec}s / 累计 ${medianTotalSec}s）`,
        [
          `近 ${measuredSuccessRuns.length} 次中位数：Go -race ${medianGoSec}s（阈值 ${CI_GO_MEDIAN_WARN_SEC}s）· Web ${medianWebSec}s · 累计 ${medianTotalSec}s（阈值 ${CI_TOTAL_MEDIAN_WARN_SEC}s）`,
          ...measuredSuccessRuns.map((r) => `Run ${r.runId}: Go=${r.goSec}s Web=${r.webSec}s Total=${r.goSec + r.webSec}s`),
        ],
        "排查慢测试热点、新增串行测试或重复进程启动并优化",
        "ci-duration",
        { medianGoSec, medianWebSec, medianTotalSec, sampleCount: measuredSuccessRuns.length },
        ["gh run view " + measuredSuccessRuns[0].runId, "node scripts/health/check.mjs"]);
    }
  }

  // 4. Per-file signals merged into one object: rework-hotspot (+ headroom/complexity
  //    as supporting evidence). Static full files without rework never become candidates.
  const hotspotFiles = new Set(hotspots || []);
  for (const [file, info] of files) {
    const loc = info?.loc ?? 0;
    const exempt = Object.hasOwn(ratchet.files, file);
    const limit = exempt ? ratchet.files[file] + ratchet.limits.fileBuffer
      : ratchet.limits.newFileMaxLoc ?? DEFAULT_LIMITS.newFileMaxLoc;
    const left = limit - loc;
    const { fixCount, reworkCount } = churnEntry(churn, file);
    const tight = !file.endsWith(".css") && left >= 0 && left <= maxHeadroom;
    const isHotspot = hotspotFiles.has(file);
    const qualifiesRework = fixCount >= RECENT_FIX_LIMIT && (loc >= SMALL_FILE_LOC || isHotspot || tight);
    if (!qualifiesRework && !violations.has(file)) continue;
    const entry = { file, loc, left, exempt, fixCount, reworkCount, signals: [] };
    entry.signals = [tight ? "headroom-tight" : null, isHotspot ? "complexity" : null].filter(Boolean);
    const merged = entry.signals.length > 1;
    const evidence = [`近 100 提交修复 ${entry.fixCount} 次 · 返修 ${entry.reworkCount} 次 · 余量 ${entry.left} 行`];
    if (entry.loc < SMALL_FILE_LOC) evidence.push(`小文件 ${entry.loc} 行`);
    if (entry.signals.includes("headroom-tight")) evidence.push(`接近上限（余量 ${entry.left} 行）`);
    if (entry.signals.includes("complexity")) evidence.push("复杂度 Top 热点文件");
    if (violations.has(file)) {
      violations.get(file).evidence.push(...evidence);
      continue;
    }
    add("rework-hotspot", file,
      merged ? "同一文件高频返修且余量紧张/复杂度偏高" : "同一文件多次修复",
      evidence, "复查修复记录、回归用例与职责拆分", file,
      { fixCount: entry.fixCount, reworkCount: entry.reworkCount, left: entry.left, merged: entry.signals });
  }

  // 5. Ratchet tightening suggestion (aggregated, lowest layer).
  if ((result.improvements || []).length) {
    add("ratchet-tighten", baseline, "发现可收紧的水位", result.improvements,
      "复核后运行 make health-ratchet", result.improvements.join("\n"),
      { improvements: result.improvements });
  }

  // Strict layer ordering, then natural domain strength (no synthetic weighted score).
  const strength = (c) => {
    if (c.kind === "rework-hotspot") return [c.facts.reworkCount || 0, c.facts.fixCount || 0, (c.facts.merged || []).length];
    if (c.kind === "ratchet-violation") return [c.facts.count || 0, 0];
    if (c.kind === "runtime-slow") return [c.facts.totalSlow || 0, c.facts.maxDurMs || 0];
    if (c.kind === "bench-mem-regression") return [c.facts.deltaPct || 0, 0];
    if (c.kind === "ci-duration-regression") {
      return [
        Math.max(0, (c.facts.medianGoSec || 0) - CI_GO_MEDIAN_WARN_SEC) +
        Math.max(0, (c.facts.medianTotalSec || 0) - CI_TOTAL_MEDIAN_WARN_SEC),
        c.facts.medianTotalSec || 0,
      ];
    }
    if (c.kind === "collection-integrity") return [c.facts.badCount || 0, 0];
    if (c.kind === "monitor-stale") return [(c.facts.reasons || []).length, 0];
    if (c.kind === "ratchet-tighten") return [(c.facts.improvements || []).length, 0];
    return [0, 0];
  };
  candidates.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer;
    const pa = LAYER_PRIORITY[a.kind] ?? 9;
    const pb = LAYER_PRIORITY[b.kind] ?? 9;
    if (pa !== pb) return pa - pb;
    const sa = strength(a);
    const sb = strength(b);
    for (let i = 0; i < sa.length; i++) {
      const d = (sb[i] || 0) - (sa[i] || 0);
      if (d) return d;
    }
    return String(a.path).localeCompare(String(b.path)) || String(a.key).localeCompare(String(b.key));
  });

  // Cooldown filter with fallthrough + native deterioration re-report.
  const reported = normalizeProbeState(state);
  const nowMs = Number.isFinite(now) ? now : Date.now();
  let selected = null;
  let skipped = 0;
  for (const candidate of candidates) {
    const prev = reported.get(candidate.fingerprint);
    if (prev && cooldown > 0 && nowMs - prev.at < cooldown && !isDeteriorated(candidate.kind, prev, candidate)) {
      skipped++;
      continue;
    }
    selected = candidate;
    break;
  }
  if (!selected) return null;

  const nextReported = { ...state.reported };
  nextReported[selected.fingerprint] = {
    at: nowMs, kind: selected.kind, key: selected.key, facts: selected.facts,
  };
  const nextState = { ...(isObject(state) ? state : {}), schemaVersion: 2, reported: nextReported };

  const candidate = {
    kind: selected.kind, fingerprint: selected.fingerprint, path: selected.path,
    reason: selected.reason, evidence: [...selected.evidence, ...monitor.notes], verify: selected.verify,
    nextStep: selected.nextStep,
  };
  return {
    report: {
      schemaVersion: 2, head,
      runnerUpCount: Math.max(0, candidates.length - 1 - skipped),
      candidate,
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
  if (!Array.isArray(benchHistory) || benchHistory.length === 0) return null;
  const newest = benchHistory[benchHistory.length - 1];
  const hash = newest?.fullHash || newest?.hash;
  if (!hash) return null;
  try {
    const out = git(root, "rev-list", "--first-parent", "--count", `${hash}..HEAD`);
    const n = Number(String(out).trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Summarise the CI cache shape: empty or the newest `at` timestamp across runs.
 * Pure metadata so evaluateRsiProbe stays deterministic and IO-free.
 */
export function collectCiMeta(cache) {
  const values = cache && typeof cache === "object" ? Object.values(cache) : [];
  if (values.length === 0) return { empty: true };
  const latestAt = Math.max(...values.map((r) => Date.parse(r?.at) || 0), 0);
  return { empty: false, latestAt };
}

/**
 * Probe the bench-history file independently: collect.mjs' loader silently returns []
 * on missing/corrupt files by design, but the probe must surface that as monitor-stale.
 */
export function collectBenchHistoryMeta(benchPath, root) {
  const meta = { history: [] };
  if (!benchPath) return null;
  if (!fs.existsSync(benchPath)) return { ...meta, status: "missing" };
  let raw = null;
  let parseFailed = false;
  try { raw = read(benchPath); } catch { parseFailed = true; }
  if (parseFailed) return { ...meta, status: "unparsable" };
  if (!isObject(raw) || !Array.isArray(raw.records) || !raw.records.every(isObject)) return { ...meta, status: "not-array" };
  const history = loadNormalizedBenchHistory(benchPath);
  if (history.length === 0) return { ...meta, status: "empty" };
  const samples = ["Go", "Web"].map((domain) => {
    const record = history.findLast((r) => isMeasuredBenchRecord(r, domain));
    return { domain, record, lag: record ? benchLagFromGit(root, [record]) : null };
  });
  return { status: "ok", samples, history };
}

export function runProbe(root, defaultRatchet, args) {
  const string = { type: "string" };
  const { values: opts } = parseArgs({ args, options: {
    "rsi-probe": { type: "boolean" }, "ratchet-file": string, "ci-cache": string, "bench-history": string,
    "server-log": string, state: string, "state-out": string, "cooldown-days": string,
    "max-bytes": string, "max-headroom": string,
  } });
  function number(key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    const n = Number(opts[key] ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > max || opts[key] === "") throw Error("Invalid --" + key);
    return n;
  }
  const cooldown = number("cooldown-days", 14) * 86400000;
  const limit = number("max-bytes", 4096, 256, 4096);
  const maxHeadroom = number("max-headroom", 15);
  for (const key of ["state", "state-out", "ci-cache", "bench-history", "ratchet-file", "server-log"]) {
    if (opts[key] === "") throw Error("Invalid --" + key);
  }
  const ratchet = read(opts["ratchet-file"] ?? defaultRatchet);
  if (ratchet.version !== 1 || !isObject(ratchet.files) ||
      !Number.isFinite(ratchet.limits?.fileBuffer) ||
      !Object.values(ratchet.files).every(Number.isFinite)) throw Error("Invalid ratchet");
  const cache = opts["ci-cache"] ? read(opts["ci-cache"]) : {};
  if (!isObject(cache) || Object.values(cache).some((r) =>
    !isObject(r) || !Number.isSafeInteger(r.runId) || r.runId <= 0 ||
    !validSeconds(r.goSec) || !validSeconds(r.webSec) ||
    ("conclusion" in r && (typeof r.conclusion !== "string" || !r.conclusion)))) throw Error("Invalid CI cache");

  const benchMeta = collectBenchHistoryMeta(opts["bench-history"], root);
  const benchHistory = benchMeta?.history || [];
  const ciMeta = opts["ci-cache"] ? collectCiMeta(cache) : null;
  const state = opts.state && fs.existsSync(opts.state) ? read(opts.state) : {};
  if (!isObject(state) || ("reported" in state && !isObject(state.reported))) throw Error("Invalid probe state");

  const scan = scanWorkspace(root);
  const files = new Map(scan.bizFiles);
  const churn = collectRecentFixChurn(root);
  // The ratchet excludes CSS, but CSS is eligible for repeated-fix review.
  for (const [file, entry] of churn) {
    const fixCount = typeof entry === "number" ? entry : entry.fixCount;
    if (fixCount >= RECENT_FIX_LIMIT && file.endsWith(".css")) {
      files.set(file, { loc: countLines(fs.readFileSync(path.join(root, file), "utf8")) });
    }
  }

  const now = Date.now();
  const runtimeSlow = opts["server-log"]
    ? evaluateRuntimeSlow(parseServerLogText(
      readServerLogFiles(opts["server-log"]),
      compileRouteMatcher(loadServerRoutes(root)),
      { now },
    ))
    : null;
  const evaluated = evaluateRsiProbe({
    head: git(root, "rev-parse", "--short", "HEAD").trim(),
    cache, benchHistory, files, ratchet, result: evaluateRatchet(scan, ratchet), churn, maxHeadroom,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map((h) => h.path)),
    now, benchMeta, ciMeta, runtimeSlow, state, cooldown,
  });
  if (!evaluated) return 1;
  const output = compactReport(evaluated.report, limit);
  const stateOut = opts["state-out"] ?? opts.state;
  if (stateOut) {
    fs.mkdirSync(path.dirname(stateOut), { recursive: true });
    const temp = stateOut + "." + process.pid + ".tmp";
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
