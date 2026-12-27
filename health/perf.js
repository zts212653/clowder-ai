import { ctx, emptyCard, escapeHtml, fmtDate, onClickAll, signOf, state } from "./shared.js";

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

export function renderPerfCabin() {
  const host = document.getElementById("perfCabin");
  const records = Array.isArray(ctx.data?.benchHistory) ? ctx.data.benchHistory : [];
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

  const kpiCard = (id, name, color, val, oldV, newV, sub, pct) => ({ id, name, color, val, oldV, newV, sub, pct: Math.min(100, pct || 0) });
  const bSum = toGoRec.go?.BuildSummary3000Calls, acp = toGoRec.go?.ACPParserLongReply;
  const kpiCards = [
    kpiCard("perfIdx", "性能总指数", "#0f7b6c", pIdxPair.nv !== null ? pIdxPair.nv.toFixed(2) + "x" : "—", pIdxPair.ov, pIdxPair.nv,
      pIdxPair.nv !== null ? `Go ${goMeasuredCount}/${records.length} · Web ${webMeasuredCount}/${records.length}` : "等待核心基准", (pIdxPair.nv ?? 0) * 75),
    kpiCard(worstMemAlert ? "memWorstRatio" : "memIdx", worstMemAlert ? "后端内存最差单项" : "后端内存指数", worstMemAlert ? "#c44536" : "#84259c",
      worstMemAlert ? `${worstMemAlert.ratio.toFixed(2)}x` : (mIdxPair.nv !== null ? mIdxPair.nv.toFixed(2) + "x" : "—"),
      worstMemAlert ? mWorstPair.ov : mIdxPair.ov, worstMemAlert ? worstMemAlert.ratio : mIdxPair.nv,
      worstMemAlert ? `告警 ${worstMemAlert.key} +${worstMemAlert.deltaPct.toFixed(1)}% · 均值 ${mIdxPair.nv !== null ? mIdxPair.nv.toFixed(2) + "x" : "—"}`
        : (bSum ? `用量 ${fmtBenchBytes(bSum.bytes)} · 列表 ${fmtBenchBytes(toGoRec.go?.ListTopics300?.bytes)}` : "Go 核心热路径分配"),
      (worstMemAlert ? worstMemAlert.ratio : (mIdxPair.nv ?? 0)) * 75),
    hasWeb && ttftPair.nv !== null
      ? kpiCard("web:streamTtftMs", "4路流式首字 TTFT", "#2383e2", ttftPair.nv.toFixed(1) + " ms", ttftPair.ov, ttftPair.nv,
          `${toWebRec.web?.streamFps != null ? `${toWebRec.web.streamFps} fps` : "fps 未采集"} · P95 ${toWebRec.web?.streamFrameP95Ms ?? "—"} ms · TBT ${toWebRec.web?.streamTbtMs != null ? `${toWebRec.web.streamTbtMs} ms` : "未采集"}${webIsCarried ? ` · 采样自 ${toWebRec.hash}` : ""}`, (ttftPair.nv / 80) * 100)
      : kpiCard("BuildSummary3000Calls:ns", "用量页 3000 条汇总", "#2383e2", fmtBenchNs(bSum?.ns), fromGoRec.go?.BuildSummary3000Calls?.ns ?? null, bSum?.ns ?? null,
          `${(bSum?.allocs || 0).toLocaleString("zh-CN")} allocs/op`, ((bSum?.ns || 0) / 60e6) * 100),
    hasWeb && domPair.nv !== null
      ? kpiCard("web:bootDomNodes", "首屏 DOM / 流式堆峰", "#c47f17", Math.round(domPair.nv).toLocaleString("zh-CN"), domPair.ov, domPair.nv,
          `流式堆峰 ${toWebRec.web?.streamHeapPeakMB ?? "—"} MB · 空转 ${toWebRec.web?.idleScriptMs ?? "—"} ms`, (domPair.nv / 15000) * 100)
      : kpiCard("ACPParserLongReply:ns", "ACP 2.8MB 长回复解析", "#c47f17", fmtBenchNs(acp?.ns), fromGoRec.go?.ACPParserLongReply?.ns ?? null, acp?.ns ?? null,
          `${fmtBenchBytes(acp?.bytes)} · ${acp?.mbps ?? "—"} MB/s`, ((acp?.ns || 0) / 25e6) * 100),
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
