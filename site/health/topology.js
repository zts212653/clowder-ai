import { ctx, escapeHtml, onClickAll } from "./shared.js";

const topoState = {
  scope: "all", netOnly: false, drillMod: null, includeTypes: false, showIsolated: false, clusterOnly: false,
  locked: null, hover: null, hoverEdge: null,
};

const shortModLabel = (id) => String(id || "").replace(/^internal\//, "").replace(/^web\/src\/components\//, "ui/").replace(/^web\/src\//, "web/").replace(/^web\/src$/, "web/root");

function renderChordSvg({ svg, nodes, edges, cx, cy, R, groupSplitAt, centerBig, centerSub, centerCol, activeId, hoverEdge, onHover, onLeave, onClick, onDblClick }) {
  const innerR = R - 10, hasTwo = groupSplitAt > 0 && groupSplitAt < nodes.length;
  const gGap = hasTwo ? 0.14 : 0.04, nGap = nodes.length > 60 ? 0.008 : nodes.length > 32 ? 0.013 : 0.02;
  const avail = Math.max(0.5, Math.PI * 2 - (nGap * nodes.length + (hasTwo ? gGap * 2 : gGap)));
  const weights = nodes.map((n) => Math.max(1.2, Math.sqrt((n.deg || 0) + 1)));
  const sumW = weights.reduce((s, w) => s + w, 0) || 1;
  let ang = -Math.PI / 2 + (hasTwo ? gGap / 2 : 0), g0s = null, g0e = null, g1s = null, g1e = null;
  const meta = new Map();
  nodes.forEach((n, i) => {
    if (hasTwo && i === groupSplitAt) ang += gGap;
    const span = (weights[i] / sumW) * avail, a0 = ang, a1 = ang + span;
    if (hasTwo) { if (i < groupSplitAt) { if (g0s === null) g0s = a0; g0e = a1; } else { if (g1s === null) g1s = a0; g1e = a1; } }
    meta.set(n.id, { n, a0, a1, mid: (a0 + a1) / 2 });
    ang = a1 + nGap;
  });

  const pt = (a, r) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  const arcPath = (a0, a1, r) => {
    const [x1, y1] = pt(a0, r), [x2, y2] = pt(a1, r);
    return `M${x1.toFixed(1)},${y1.toFixed(1)} A${r},${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x2.toFixed(1)},${y2.toFixed(1)}`;
  };
  const conn = new Set();
  if (activeId) {
    conn.add(activeId);
    for (const e of edges) { if (e.src === activeId) conn.add(e.dst); if (e.dst === activeId) conn.add(e.src); }
  }
  const hiPair = hoverEdge ? hoverEdge.split("->") : null;

  const edgesHtml = [...edges].sort((a, b) => a.rank - b.rank).map((e) => {
    const sa = meta.get(e.src), da = meta.get(e.dst);
    if (!sa || !da) return "";
    const [x1, y1] = pt(sa.mid, innerR - 2), [x2, y2] = pt(da.mid, innerR - 2), ek = `${e.src}->${e.dst}`;
    let stroke = e.color, op = e.op, sw = e.sw;
    if (hoverEdge) { op = hoverEdge === ek ? 0.96 : 0.04; sw = hoverEdge === ek ? 2.5 : 0.7; }
    else if (activeId) {
      if (e.src === activeId || e.dst === activeId) { stroke = e.hiColor || (e.src === activeId ? "var(--amber)" : "var(--green)"); op = 0.9; sw = 1.9; }
      else { op = 0.032; sw = 0.65; }
    }
    return `<path class="chord-edge" d="M${x1.toFixed(1)},${y1.toFixed(1)} Q${cx},${cy} ${x2.toFixed(1)},${y2.toFixed(1)}" stroke="${stroke}" stroke-width="${sw}" opacity="${op}"${e.dash ? ' stroke-dasharray="3 2.5"' : ""} />`;
  }).join("");

  const rings = hasTwo
    ? (g0s !== null ? `<path d="${arcPath(g0s, g0e, R + 9)}" fill="none" stroke="var(--blue)" stroke-width="2" opacity="0.26" stroke-linecap="round" />` : "") +
      (g1s !== null ? `<path d="${arcPath(g1s, g1e, R + 9)}" fill="none" stroke="var(--purple)" stroke-width="2" opacity="0.26" stroke-linecap="round" />` : "")
    : "";

  const degCut = nodes.length <= 14 ? 0 : nodes.length <= 32 ? 4 : (hasTwo ? 9 : 7);
  const placedLbls = [];
  const arcsHtml = nodes.map((n) => {
    const a = meta.get(n.id), isSel = activeId === n.id;
    const dim = (activeId && !conn.has(n.id)) || (hiPair && !hiPair.includes(n.id));
    let lbl = "", dot = "";
    if (isSel || n.deg >= degCut) {
      const [lx, ly] = pt(a.mid, R + (hasTwo ? 20 : 16)), cos = Math.cos(a.mid);
      const anchor = cos > 0.18 ? "start" : cos < -0.18 ? "end" : "middle";
      const w = Math.max(24, String(n.short || "").length * 6.3);
      const x0 = anchor === "start" ? lx : anchor === "end" ? lx - w : lx - w / 2;
      const box = { x0: x0 - 4, x1: x0 + w + 4, y0: ly - 7, y1: ly + 7 };
      if (isSel || !placedLbls.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && box.y0 < b.y1 && box.y1 > b.y0)) {
        placedLbls.push(box);
        lbl = `<text class="chord-lbl ${isSel ? "is-hi" : n.lblCls || ""}" x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="${anchor}">${escapeHtml(n.short)}</text>`;
      }
    }
    if (!dim && n.dotColor) { const [dx, dy] = pt(a.mid, R + 9); dot = `<circle cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="2.5" fill="${n.dotColor}" />`; }
    return `<path class="chord-arc" data-nid="${escapeHtml(n.id)}" d="${arcPath(a.a0, a.a1, R)}" fill="none" stroke="${n.color}" stroke-width="${isSel ? 13 : 9.5}" opacity="${dim ? 0.22 : (isSel ? 1 : 0.86)}" stroke-linecap="butt" />${dot}${lbl}`;
  }).join("");

  svg.innerHTML = `${rings}<g>${edgesHtml}</g><g>${arcsHtml}</g><circle cx="${cx}" cy="${cy}" r="57" fill="var(--card)" opacity="0.93" />
    <text x="${cx}" y="${cy - 5}" text-anchor="middle" fill="${centerCol}" font-size="27" font-weight="750" class="mono">${escapeHtml(centerBig)}</text>
    <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="var(--ink-2)" font-size="11" font-weight="550">${escapeHtml(centerSub)}</text>`;

  svg.querySelectorAll(".chord-arc").forEach((el) => {
    const id = el.dataset.nid, item = meta.get(id)?.n;
    if (!item) return;
    el.addEventListener("mouseenter", (ev) => onHover(item, ev));
    el.addEventListener("mouseleave", () => onLeave(id));
    el.addEventListener("click", (ev) => { ev.stopPropagation(); onClick(id); });
    if (onDblClick) el.addEventListener("dblclick", (ev) => { ev.stopPropagation(); onDblClick(id); });
  });
}

function buildQuickDrills(outerMods) {
  const picks = [], seen = new Set();
  const add = (m, color) => { if (m && m.files >= 2 && !seen.has(m.id)) { seen.add(m.id); picks.push({ id: m.id, color }); } };
  const webs = outerMods.filter((m) => m.k === "w"), gos = outerMods.filter((m) => m.k === "g");
  for (const m of [...webs].sort((a, b) => (b.rtCyc - a.rtCyc) || (b.allCyc - a.allCyc) || (b.files - a.files)).slice(0, 2)) add(m, m.rtCyc > 0 ? "var(--danger)" : "var(--purple)");
  for (const m of [...gos].sort((a, b) => (b.mc - a.mc) || (b.files - a.files)).slice(0, 2)) add(m, m.mc >= 15 ? "var(--amber)" : "var(--blue)");
  add([...gos].filter((m) => m.files >= 10 && !seen.has(m.id)).sort((a, b) => a.mc - b.mc)[0], "var(--green)");
  return picks;
}

const statTile = ([k, v, col, s]) => `<div class="topo-stat"><div class="topo-stat-k">${k}</div><div class="topo-stat-v mono" style="color:${col}">${v}</div><div class="topo-stat-s">${s}</div></div>`;
const pillBtn = (id, label, on = false) => `<button class="pill-btn ${on ? "is-on" : ""}" id="${id}">${label}</button>`;
const dotLeg = (col, label) => `<span><i class="kpi-dot" style="background:${col};display:inline-block;margin-right:4px"></i>${label}</span>`;
const lineLeg = (col, label, dash = false) => `<span><i class="chord-swatch${dash ? " is-dash" : ""}" style="${dash ? "" : `background:${col}`}"></i>${label}</span>`;
const tipBox = (head, meta, foot) => `<div class="mono" style="font-weight:650;color:var(--ink-strong);margin-bottom:4px">${escapeHtml(head)}</div><div class="mono" style="font-size:11.5px;color:var(--ink-2)">${meta}</div><div class="mono" style="font-size:11px;color:var(--ink-3);margin-top:4px;padding-top:4px;border-top:1px solid var(--hairline)">${foot}</div>`;

function buildOuterView(topo, drillInto) {
  const outerMods = topo.outer.m.map(([id, k, fi, fo, ni, no, files, w1, allCyc, inCyc]) => ({
    id, k, fi, fo, ni, no, deg: fi + fo, files, rtCyc: k === "w" ? w1 : 0, mc: k === "g" ? w1 : 0, allCyc: k === "w" ? allCyc : 0, inCyc: Boolean(inCyc),
  }));
  const outerEdges = topo.outer.e.map(([si, di, t]) => ({ src: outerMods[si].id, dst: outerMods[di].id, k: outerMods[si].k, t }));
  const mods = outerMods.filter((m) => topoState.scope === "all" || (topoState.scope === "go" ? m.k === "g" : m.k === "w"));
  const idSet = new Set(mods.map((m) => m.id)), scopedE = outerEdges.filter((e) => idSet.has(e.src) && idSet.has(e.dst));
  if (topoState.locked && !idSet.has(topoState.locked)) topoState.locked = null;
  const goCount = outerMods.filter((m) => m.k === "g").length, cycMods = mods.filter((m) => m.inCyc).length;
  const rateStr = mods.length ? ((cycMods / mods.length) * 100).toFixed(1) : "0.0";
  const netN = scopedE.filter((e) => e.t === 1).length, cycN = scopedE.filter((e) => e.t === 2).length;
  const webRtCyc = outerMods.filter((m) => m.k === "w").reduce((s, m) => s + m.rtCyc, 0);
  const visE = topoState.netOnly ? scopedE.filter((e) => e.t > 0) : scopedE;

  let focusHtml = "", listTitle, listRows;
  if (topoState.locked) {
    const lm = mods.find((m) => m.id === topoState.locked), outE = scopedE.filter((e) => e.src === lm.id), inE = scopedE.filter((e) => e.dst === lm.id);
    focusHtml = `<div class="topo-focus"><span class="mono"><strong>${escapeHtml(lm.id)}</strong>（依赖 ${outE.length} · 被依赖 ${inE.length}）</span><span style="display:inline-flex;gap:6px">${topo.inner?.[lm.id] ? `<button class="topo-drill-btn" id="topoDrillBtn">钻入内部 (${lm.files} 文件) ↳</button>` : ""}<button class="pill-btn" style="height:24px;font-size:11.5px;padding:0 8px" id="topoUnlock">清除</button></span></div>`;
    listTitle = `${shortModLabel(lm.id)} 对外上下游（${outE.length + inE.length} 条）`;
    listRows = [...outE.map((e) => ({ ...e, dir: "out" })), ...inE.map((e) => ({ ...e, dir: "in" }))].map((e) => ({
      ek: `${e.src}->${e.dst}`, lockId: e.src, drillId: e.src,
      badgeCls: e.t === 2 ? "badge-red" : e.t === 1 ? "badge-amber" : (e.dir === "in" ? "badge-green" : "badge-blue"),
      badgeTxt: e.t === 2 ? "循环环" : e.t === 1 ? "净耦合" : (e.dir === "in" ? "入边" : "出边"),
      label: `${shortModLabel(e.src)} → ${shortModLabel(e.dst)}`, tag: e.k === "g" ? "Go" : "Web",
    }));
  } else {
    const pri = scopedE.filter((e) => e.t > 0).sort((a, b) => b.t - a.t);
    listTitle = cycN > 0 ? `外层循环与净耦合边（${pri.length} 条）` : `净跨模块耦合边（${pri.length} 条）`;
    listRows = pri.map((e) => ({
      ek: `${e.src}->${e.dst}`, lockId: e.src, drillId: e.src, badgeCls: e.t === 2 ? "badge-red" : "badge-amber",
      badgeTxt: e.t === 2 ? "循环环" : "净耦合", label: `${shortModLabel(e.src)} → ${shortModLabel(e.dst)}`, tag: e.k === "g" ? "Go" : "Web",
    }));
  }

  return {
    title: "模块耦合拓扑", badgeTxt: `外层 ${rateStr}%`, badgeCls: cycMods > 0 ? "badge-red" : "badge-green",
    subTxt: `${mods.length} 模块 · ${scopedE.length} 跨模块边（${netN} 净耦合 · ${cycN} 循环边）`,
    controlsHtml: `<div class="seg seg-sm">${[["all", `全仓 (${outerMods.length})`], ["go", `Go (${goCount})`], ["web", `Web (${outerMods.length - goCount})`]].map(([v, l]) => `<button class="seg-btn ${topoState.scope === v ? "is-active" : ""}" data-tscope="${v}">${l}</button>`).join("")}</div>${pillBtn("topoNetOnly", "仅看净耦合与环", topoState.netOnly)}`,
    crumbHtml: `<div class="topo-crumb-path"><span class="mono" style="font-weight:650;color:var(--ink-strong)">全仓模块视图（${mods.length}）</span><span>· 单击锁外部依赖，<strong>双击弧段</strong>钻入内部</span></div><div class="topo-quicks"><span>试钻:</span>${buildQuickDrills(outerMods).map((q) => `<button class="topo-crumb-btn mono" data-qdrill="${escapeHtml(q.id)}"><span class="kpi-dot" style="background:${q.color}"></span>${escapeHtml(q.id)}</button>`).join("")}</div>`,
    statsHtml: [
      ["外层成环率（硬门禁）", `${rateStr}%`, cycMods > 0 ? "var(--danger-ink)" : "var(--green-ink)", `${cycMods} / ${mods.length} 模块`],
      ["净跨模块耦合", String(netN), "var(--amber-ink)", `总边 ${scopedE.length} 条`],
      ["Web 内层运行时环", String(webRtCyc), webRtCyc > 0 ? "var(--danger-ink)" : "var(--green-ink)", "已精确剥离 import type"],
    ].map(statTile).join(""),
    groupSplitAt: topoState.scope === "all" ? mods.filter((m) => m.k === "g").length : 0,
    nodes: mods.map((m) => ({
      ...m, short: shortModLabel(m.id), color: m.inCyc ? "var(--danger)" : (m.k === "g" ? "var(--blue)" : "var(--purple)"),
      lblCls: m.inCyc ? "is-cyc" : "", dotColor: (m.k === "w" && m.rtCyc > 0) ? "var(--danger)" : (m.k === "g" && m.mc >= 15) ? "var(--amber)" : "",
    })),
    edges: visE.map((e) => ({
      src: e.src, dst: e.dst, rank: e.t,
      color: e.t === 2 ? "var(--danger)" : e.t === 1 ? "var(--amber)" : (e.k === "g" ? "var(--blue)" : "var(--purple)"),
      hiColor: e.t === 2 ? "var(--danger)" : (e.t === 1 ? "var(--amber)" : null),
      op: e.t === 2 ? 0.58 : e.t === 1 ? 0.52 : 0.13, sw: e.t === 2 ? 1.55 : e.t === 1 ? 1.35 : 0.85,
    })),
    centerBig: `${rateStr}%`, centerSub: `${cycMods}/${mods.length} 外层模块成环`, centerCol: cycMods > 0 ? "var(--danger-ink)" : "var(--green-ink)",
    legendHtml: dotLeg("var(--blue)", "Go 后端") + dotLeg("var(--purple)", "Web 前端") + (topoState.netOnly ? "" : lineLeg("var(--ink-3);opacity:0.45", "健康分层")) + lineLeg("var(--amber)", "净耦合") + lineLeg("var(--danger)", "循环环"),
    onDblClick: (id) => { if (topo.inner?.[id]) drillInto(id); },
    tipFn: (m) => tipBox(m.id, `被依赖 ${m.fi} · 依赖 ${m.fo} · 净耦合 ${m.ni + m.no}`, `${m.k === "w" ? `内部 ${m.files} 文件 · 运行时环 ${m.rtCyc}${m.allCyc > m.rtCyc ? ` (含type ${m.allCyc})` : ""}` : `内部 ${m.files} 文件 · 最大互调团 ${m.mc}`} · 双击钻入`),
    focusHtml, listTitle, listRows,
  };
}

function buildInnerView(topo, drillId, repoBase, ref) {
  const d = topo.inner[drillId], isWeb = d.k === "w";
  const rawNodes = d.n.map(([lbl, loc], idx) => ({ idx, id: drillId === "web/src" ? `web/src/${lbl}` : `${drillId}/${lbl}`, lbl, short: lbl.replace(/\.(tsx?|go)$/, ""), loc, fi: 0, fo: 0, inCyc: false, cRank: -1 }));
  let rawEdges = [], rtCycN = 0, allCycN = 0, activeCycN = 0, maxClu = 0, rtEdgeN = 0, typeEdgeN = 0, cluCount = 0;

  if (isWeb) {
    const rtScc = new Map(), allScc = new Map();
    (d.rc || []).forEach((c, ci) => c.forEach((i) => rtScc.set(i, ci)));
    (d.ac || []).forEach((c, ci) => c.forEach((i) => allScc.set(i, ci)));
    rtCycN = rtScc.size; allCycN = allScc.size;
    const activeSet = topoState.includeTypes ? allScc : rtScc;
    activeCycN = activeSet.size;
    activeSet.forEach((_, i) => { if (rawNodes[i]) rawNodes[i].inCyc = true; });
    rtEdgeN = d.e.filter((x) => x[2] === 1).length; typeEdgeN = d.e.length - rtEdgeN;
    rawEdges = d.e.filter((x) => topoState.includeTypes || x[2] === 1).map(([s, dst, rt]) => {
      rawNodes[s].fo++; rawNodes[dst].fi++;
      const inRt = rt === 1 && rtScc.has(s) && rtScc.get(s) === rtScc.get(dst);
      const inTypeC = !inRt && activeSet.has(s) && activeSet.get(s) === activeSet.get(dst);
      return { src: rawNodes[s].id, dst: rawNodes[dst].id, sLbl: rawNodes[s].lbl, dLbl: rawNodes[dst].lbl, kind: inRt ? "cycle" : inTypeC ? "typeCycle" : rt === 1 ? "runtime" : "type" };
    });
  } else {
    const cMap = new Map();
    (d.c || []).forEach((c, ci) => c.forEach((i) => { cMap.set(i, ci); if (rawNodes[i]) rawNodes[i].cRank = ci; }));
    cluCount = (d.c || []).length; activeCycN = d.cn || 0; maxClu = d.mc || 0;
    rawEdges = d.e.map(([s, dst, syms]) => {
      rawNodes[s].fo++; rawNodes[dst].fi++;
      return { src: rawNodes[s].id, dst: rawNodes[dst].id, sLbl: rawNodes[s].lbl, dLbl: rawNodes[dst].lbl, kind: cMap.has(s) && cMap.get(s) === cMap.get(dst) ? "cluster" : "directed", syms: syms || [] };
    });
  }
  rawNodes.forEach((n) => { n.deg = n.fi + n.fo; });
  const activeNodes = topoState.showIsolated ? rawNodes : rawNodes.filter((n) => n.deg > 0);
  const dispNodes = (activeNodes.length ? activeNodes : rawNodes).sort((a, b) => {
    if (isWeb && a.inCyc !== b.inCyc) return a.inCyc ? -1 : 1;
    if (!isWeb) { const ca = a.cRank >= 0 ? a.cRank : 999, cb = b.cRank >= 0 ? b.cRank : 999; if (ca !== cb) return ca - cb; }
    return b.deg - a.deg || a.lbl.localeCompare(b.lbl);
  });
  if (topoState.locked && !dispNodes.some((n) => n.id === topoState.locked)) topoState.locked = null;
  const visEdges = !isWeb && topoState.clusterOnly ? rawEdges.filter((e) => e.kind === "cluster") : rawEdges;
  const isoCount = rawNodes.length - rawNodes.filter((n) => n.deg > 0).length;
  const rate = rawNodes.length ? ((activeCycN / rawNodes.length) * 100).toFixed(1) : "0.0";
  const typeOnly = isWeb && topoState.includeTypes && rtCycN === 0;
  const rankOf = { type: 0, runtime: 1, directed: 1, typeCycle: 2, cluster: 2, cycle: 3 };

  const lockedNode = topoState.locked ? dispNodes.find((n) => n.id === topoState.locked) : null;
  const srcList = lockedNode
    ? [...visEdges.filter((e) => e.src === lockedNode.id).map((e) => ({ ...e, dir: "out" })), ...visEdges.filter((e) => e.dst === lockedNode.id).map((e) => ({ ...e, dir: "in" }))]
    : [...visEdges].sort((a, b) => (rankOf[b.kind] || 0) - (rankOf[a.kind] || 0));
  const focusHtml = lockedNode
    ? `<div class="topo-focus"><span class="mono"><strong>${escapeHtml(lockedNode.lbl)}</strong>（${lockedNode.loc} 行 · 引用 ${visEdges.filter((e) => e.src === lockedNode.id).length} · 被引用 ${visEdges.filter((e) => e.dst === lockedNode.id).length}）</span><span style="display:inline-flex;gap:6px"><a class="pill-btn" style="height:24px;font-size:11.5px;padding:0 8px" href="${repoBase}/blob/${ref}/${encodeURI(lockedNode.id)}" target="_blank" rel="noopener">源码 ↗</a><button class="pill-btn" style="height:24px;font-size:11.5px;padding:0 8px" id="topoUnlock">清除</button></span></div>`
    : "";

  return {
    title: `内部文件拓扑 · ${drillId}`,
    badgeTxt: isWeb ? (topoState.includeTypes ? `含类型 ${rate}%` : `运行时环 ${rate}%`) : `最大互调团 ${maxClu}/${rawNodes.length}`,
    badgeCls: isWeb ? (activeCycN === 0 ? "badge-green" : typeOnly ? "badge-purple" : "badge-red") : (maxClu >= 15 ? "badge-amber" : "badge-blue"),
    subTxt: isWeb ? `${rawNodes.length} 文件 · ${rtEdgeN} 运行时 import · ${typeEdgeN} 纯类型 import` : `${rawNodes.length} 个 .go 文件 · ${rawEdges.length} 条同包函数调用边 · ${cluCount} 个互调团`,
    controlsHtml: (isWeb ? pillBtn("topoIncType", `含 import type (${typeEdgeN})`, topoState.includeTypes) : pillBtn("topoCluOnly", "仅看互调团", topoState.clusterOnly)) + (isoCount > 0 ? pillBtn("topoShowIso", `含无内连文件 (${isoCount})`, topoState.showIsolated) : ""),
    crumbHtml: `<div class="topo-crumb-path"><button class="topo-crumb-btn" id="topoBack">← 全仓模块</button><span>/</span><span class="mono" style="font-weight:650;color:var(--ink-strong)">${escapeHtml(drillId)}</span><span class="badge ${isWeb ? "badge-purple" : "badge-blue"}">${isWeb ? "Web 文件级" : "Go 同包调用"}</span><a class="perf-cov-link mono" href="${repoBase}/tree/${ref}/${encodeURI(drillId)}" target="_blank" rel="noopener">GitHub ↗</a></div><span style="font-size:11.5px;color:var(--ink-3)">${isWeb ? (topoState.includeTypes ? "含纯类型 import type（编译擦除，仅作参考）" : "已剔除 import type · 仅盯运行时 import") : "同包顶层函数调用聚类（剔除共享 struct/type · 拆包参考，非违规）"}</span>`,
    statsHtml: (isWeb ? [
      ["运行时环（真缺陷）", `${rtCycN} / ${rawNodes.length}`, rtCycN > 0 ? "var(--danger-ink)" : "var(--green-ink)", "已剥离 import type"],
      ["含纯类型环（参考）", `${allCycN} / ${rawNodes.length}`, allCycN > 0 ? "var(--purple)" : "var(--ink-strong)", `纯类型 ${typeEdgeN} 条边`],
      ["模块内活跃文件", String(dispNodes.length), "var(--ink-strong)", `运行时边 ${rtEdgeN} 条`],
    ] : [
      ["最大同包互调团", `${maxClu} 文件`, maxClu >= 15 ? "var(--amber-ink)" : "var(--blue-ink)", `占比 ${rawNodes.length ? Math.round((maxClu / rawNodes.length) * 100) : 0}%（拆包参考）`],
      ["同包函数调用边", String(rawEdges.length), "var(--ink-strong)", "已剔除共享 struct/type"],
      ["互调团总数", String(cluCount), "var(--ink-strong)", `覆盖 ${activeCycN}/${rawNodes.length} 文件`],
    ]).map(statTile).join(""),
    groupSplitAt: 0,
    nodes: dispNodes.map((n) => ({
      ...n,
      color: isWeb ? (n.inCyc ? (typeOnly ? "var(--purple)" : "var(--danger)") : "var(--blue)") : (n.cRank === 0 ? "var(--amber)" : n.cRank > 0 ? "#d4845a" : "var(--blue)"),
      lblCls: isWeb ? (n.inCyc && !typeOnly ? "is-cyc" : "") : (n.cRank === 0 ? "is-clu" : ""),
    })),
    edges: visEdges.map((e) => ({
      src: e.src, dst: e.dst, rank: rankOf[e.kind] || 0, dash: e.kind === "type" || e.kind === "typeCycle",
      color: e.kind === "cycle" ? "var(--danger)" : e.kind === "typeCycle" ? "var(--purple)" : e.kind === "cluster" ? "var(--amber)" : e.kind === "type" ? "var(--ink-3)" : "var(--blue)",
      hiColor: e.kind === "cycle" ? "var(--danger)" : e.kind === "typeCycle" ? "var(--purple)" : null,
      op: e.kind === "cycle" ? 0.62 : e.kind === "typeCycle" ? 0.44 : e.kind === "cluster" ? 0.36 : e.kind === "type" ? 0.16 : 0.24,
      sw: (e.kind === "cycle" || e.kind === "typeCycle") ? 1.4 : (e.kind === "cluster" ? 1.2 : 0.9),
    })),
    centerBig: isWeb ? `${rate}%` : (maxClu > 0 ? `${maxClu}/${rawNodes.length}` : "无互调"),
    centerSub: isWeb ? (topoState.includeTypes ? `${activeCycN}/${rawNodes.length} 含类型环` : `${activeCycN}/${rawNodes.length} 运行时环`) : (maxClu > 0 ? "最大同包互调团" : "纯单向调用"),
    centerCol: isWeb ? (activeCycN === 0 ? "var(--green-ink)" : typeOnly ? "var(--purple)" : "var(--danger-ink)") : (maxClu >= 15 ? "var(--amber-ink)" : "var(--blue-ink)"),
    legendHtml: (isWeb
      ? lineLeg("var(--blue)", "运行时 import") + (topoState.includeTypes ? lineLeg("var(--purple)", "import type", true) : "") + lineLeg(typeOnly ? "var(--purple)" : "var(--danger)", typeOnly ? "类型环" : "运行环")
      : dotLeg("var(--amber)", `最大互调团 (${maxClu})`) + dotLeg("var(--blue)", "单向文件")) + `<span style="color:var(--ink-3)">显示 ${dispNodes.length}/${rawNodes.length} 文件</span>`,
    onDblClick: null,
    tipFn: (n) => tipBox(n.lbl, `${n.loc} 行 · 被引用 ${n.fi} · 引用 ${n.fo}`, `${isWeb ? (n.inCyc ? (typeOnly ? "纯类型引用环（编译擦除）" : "运行时循环依赖") : "无环") : (n.cRank === 0 ? `最大互调团（${maxClu} 文件）` : n.cRank > 0 ? "次级互调团" : "单向调用")} · 单击锁定`),
    focusHtml,
    listTitle: lockedNode ? `${lockedNode.lbl} 的内部关联（${srcList.length} 条）` : isWeb ? (topoState.includeTypes ? `模块内 import 明细（含类型，${srcList.length} 条）` : `模块内运行时 import（${srcList.length} 条）`) : `同包文件函数调用边（${srcList.length} 条）`,
    listRows: srcList.slice(0, 60).map((e) => ({
      ek: `${e.src}->${e.dst}`, lockId: e.src, syms: e.syms, href: `${repoBase}/blob/${ref}/${encodeURI(e.src)}`, label: `${e.sLbl} → ${e.dLbl}`,
      badgeCls: e.kind === "cycle" ? "badge-red" : e.kind === "typeCycle" ? "badge-purple" : e.kind === "cluster" ? "badge-amber" : e.kind === "type" ? "badge-neutral" : (e.dir === "in" ? "badge-green" : "badge-blue"),
      badgeTxt: e.kind === "cycle" ? "运行环" : e.kind === "typeCycle" ? "类型环" : e.kind === "cluster" ? "互调团" : e.kind === "type" ? "type" : (e.dir === "in" ? "被引用" : e.dir === "out" ? "引用" : (isWeb ? "运行时" : "单向")),
    })),
  };
}

export function renderTopologyCard() {
  const host = document.getElementById("topoCard");
  const topo = ctx.data?.topology;
  if (!host || !topo?.outer?.m?.length) { if (host) host.style.display = "none"; return; }
  host.style.display = "";

  const latest = (ctx.data.commits || []).at(-1) || {}, ref = latest.hash || ctx.data.branch || "main";
  const repoBase = `https://github.com/${ctx.data.repo || "zts212653/clowder-ai"}`;
  const drillId = topoState.drillMod && topo.inner?.[topoState.drillMod] ? topoState.drillMod : null;
  const drillInto = (id) => { Object.assign(topoState, { drillMod: id, locked: null, hover: null, hoverEdge: null, showIsolated: false, clusterOnly: false }); renderTopologyCard(); };
  const exitDrill = () => { Object.assign(topoState, { drillMod: null, locked: null, hover: null, hoverEdge: null }); renderTopologyCard(); };
  const vm = drillId ? buildInnerView(topo, drillId, repoBase, ref) : buildOuterView(topo, drillInto);

  host.innerHTML = `
    <div class="topo-head"><div class="topo-title-group"><span class="chart-title">${escapeHtml(vm.title)}</span><span class="badge ${vm.badgeCls} mono">${escapeHtml(vm.badgeTxt)}</span><span class="chart-subtitle">${escapeHtml(vm.subTxt)}</span></div><div class="topo-controls">${vm.controlsHtml}</div></div>
    <div class="topo-crumb">${vm.crumbHtml}</div>
    <div class="topo-split">
      <div class="topo-canvas" id="topoCanvas"><svg class="chord-svg" id="topoSvg" viewBox="0 0 460 460"></svg><div class="chord-legend">${vm.legendHtml}</div><div class="chord-tip" id="topoTip"></div></div>
      <div class="topo-side">
        <div class="topo-stats">${vm.statsHtml}</div>${vm.focusHtml}
        <div class="section-head" style="margin-bottom:6px"><span class="section-title">${escapeHtml(vm.listTitle)}</span><span class="section-sub">悬停行高亮弦线</span></div>
        <div class="topo-edges">${vm.listRows.length ? vm.listRows.map((r) => `
          <div class="topo-edge ${topoState.hoverEdge === r.ek ? "is-hi" : ""}" data-ek="${escapeHtml(r.ek)}" data-lock="${escapeHtml(r.lockId)}" ${r.drillId ? `data-drill="${escapeHtml(r.drillId)}"` : ""}>
            <div class="topo-edge-main"><span class="badge ${r.badgeCls}">${r.badgeTxt}</span><span class="topo-edge-path">${escapeHtml(r.label)}</span>${r.href ? `<a class="perf-cov-link mono" href="${r.href}" target="_blank" rel="noopener" onclick="event.stopPropagation()">源码 ↗</a>` : `<span class="badge badge-neutral">${escapeHtml(r.tag || "")}</span>`}</div>
            ${r.syms?.length ? `<div class="topo-edge-syms">调用: ${escapeHtml(r.syms.join(" · "))}</div>` : ""}
          </div>`).join("") : `<div class="clean-row" style="color:var(--ink-3);font-size:12px">当前筛选下无耦合边</div>`}</div>
      </div>
    </div>`;

  const svg = document.getElementById("topoSvg"), tip = document.getElementById("topoTip"), wrap = document.getElementById("topoCanvas");
  const draw = () => renderChordSvg({
    svg, nodes: vm.nodes, edges: vm.edges, cx: 230, cy: 230, R: 160, groupSplitAt: vm.groupSplitAt,
    centerBig: vm.centerBig, centerSub: vm.centerSub, centerCol: vm.centerCol, activeId: topoState.hover || topoState.locked, hoverEdge: topoState.hoverEdge,
    onHover: (item, ev) => {
      topoState.hover = item.id; draw();
      const r = wrap.getBoundingClientRect();
      tip.innerHTML = vm.tipFn(item); tip.classList.add("is-show");
      tip.style.left = `${Math.min(r.width - 240, Math.max(8, ev.clientX - r.left + 12))}px`;
      tip.style.top = `${Math.max(8, ev.clientY - r.top - 64)}px`;
    },
    onLeave: (id) => { if (topoState.hover === id) { topoState.hover = null; tip.classList.remove("is-show"); draw(); } },
    onClick: (id) => { topoState.locked = topoState.locked === id ? null : id; renderTopologyCard(); },
    onDblClick: vm.onDblClick,
  });
  draw();

  onClickAll(host, "[data-tscope]", (b) => { topoState.scope = b.dataset.tscope; topoState.locked = null; renderTopologyCard(); });
  onClickAll(host, "[data-qdrill]", (b) => drillInto(b.dataset.qdrill));
  const toggle = (id, key, resetLock = false) => document.getElementById(id)?.addEventListener("click", () => { topoState[key] = !topoState[key]; if (resetLock) topoState.locked = null; renderTopologyCard(); });
  toggle("topoNetOnly", "netOnly"); toggle("topoIncType", "includeTypes", true); toggle("topoCluOnly", "clusterOnly"); toggle("topoShowIso", "showIsolated");
  document.getElementById("topoBack")?.addEventListener("click", exitDrill);
  document.getElementById("topoDrillBtn")?.addEventListener("click", () => { if (topoState.locked) drillInto(topoState.locked); });
  document.getElementById("topoUnlock")?.addEventListener("click", () => { topoState.locked = null; renderTopologyCard(); });
  host.querySelectorAll(".topo-edge").forEach((row) => {
    const ek = row.dataset.ek;
    row.addEventListener("mouseenter", () => { topoState.hoverEdge = ek; draw(); row.classList.add("is-hi"); });
    row.addEventListener("mouseleave", () => { if (topoState.hoverEdge === ek) { topoState.hoverEdge = null; draw(); } row.classList.remove("is-hi"); });
    row.addEventListener("click", () => { topoState.locked = topoState.locked === row.dataset.lock ? null : row.dataset.lock; topoState.hoverEdge = null; renderTopologyCard(); });
    if (row.dataset.drill) row.addEventListener("dblclick", () => { if (topo.inner?.[row.dataset.drill]) drillInto(row.dataset.drill); });
  });
}

export function exitTopologyDrill() {
  if (!topoState.drillMod) return false;
  Object.assign(topoState, { drillMod: null, locked: null, hover: null, hoverEdge: null });
  renderTopologyCard();
  return true;
}
