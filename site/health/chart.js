import {
  CONSERVED_KEYS, FACTOR_KEYS, avatarHtml, buildAuthorRunPins, buildXScale, cssVar, ctx, escapeHtml,
  findPrevMeasuredIn, fmtDate, fmtSec, fmtSignedK, layoutAvatarPins, measurePillWidth, onClickAll, state,
} from "./shared.js";

export function drawHeroChart(list, m1, m2, onUpdate) {
  const DATA = ctx.data, AUTHOR_MAP = ctx.authorMap;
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
    if (m.threshold && hi >= m.threshold * 0.85) hi = Math.max(hi, m.threshold * 1.04);
    if (lo === hi) { const eps = m.key === "complexity" ? 0.01 : 0.5; lo -= eps; hi += eps; }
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

  const fmtAxis = (m, v, span) => (m.key === "complexity" ? v.toFixed(span < 0.08 ? 3 : 2) + "x" : m.fmtShort(Math.round(v)));
  let gridHtml = "";
  for (let t = 0; t <= 4; t++) {
    const frac = t / 4, y = padT + innerH * (1 - frac), v = min1 + (max1 - min1) * frac;
    gridHtml += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${gridStroke}" stroke-dasharray="${t === 0 ? "" : "2,3"}" />` +
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${axisInk}" font-size="11" class="mono">${fmtAxis(m1, v, max1 - min1)}</text>`;
    if (m2 && linePath2) {
      const v2 = min2 + (max2 - min2) * frac;
      gridHtml += `<text x="${W - padR + 8}" y="${(y + 4).toFixed(1)}" text-anchor="start" fill="${m2.color}" font-size="11" opacity="0.82" class="mono">${fmtAxis(m2, v2, max2 - min2)}</text>`;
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
      else if ((i > 0 && m1.higherIsWorse && c[m1.key] < list[i - 1][m1.key] && (m1.key !== "complexity" || list[i - 1].complexity - c.complexity >= 0.001)) || c.net < -300) {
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
    onUpdate();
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
      onUpdate();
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
    const dm1 = prev && c[m1.key] != null && prev[m1.key] != null ? Number((c[m1.key] - prev[m1.key]).toFixed(3)) : null;
    const netColor = `color:${c.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}`;
    let extraRows;
    if (CONSERVED_KEYS.has(m1.key)) {
      const bn = c.bizNet ?? c.net, flags = [c.adrChanged && "改红线/ADR", c.innerFixes > 0 && `内含 ${c.innerFixes} fix`].filter(Boolean);
      extraRows = kvRow("本次业务净增", `${fmtSignedK(bn)} 行 (20次 ${fmtSignedK(c.mass20)})`, `color:${bn >= 800 ? "var(--danger-ink)" : bn >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}`) +
        kvRow("公共表面积", `${c.surface ?? "—"} (路由 ${c.routes ?? 0} · 表 ${c.tables})`) +
        kvRow("物理短期覆写", `${(c.churnRate ?? 0).toFixed(1)}% (标题重复 ${(c.reworkRate ?? 0).toFixed(0)}%)`) +
        kvRow("审校线索", flags.length ? flags.join(" · ") : "无特殊触发");
    } else if (FACTOR_KEYS.has(m1.key)) {
      extraRows = kvRow("表面积 / 规则", `${c.surface ?? "—"} (路由${c.routes ?? 0}·表${c.tables}) / ${c.bootKB}KB`) +
        kvRow("全仓分支 / 细依赖", `${c.branches != null ? `${c.branches.toLocaleString("zh-CN")} (${c.goBranches}+${c.webBranches})` : "—"} / ${c.depEdges ?? "—"}`) +
        kvRow("相似重复 / 成环率", `${(c.dupRate ?? 0).toFixed(1)}% · ${(c.cycleRate ?? 0).toFixed(1)}%`) +
        kvRow("本次增删", `+${c.add} / -${c.del}`, netColor);
    } else {
      const fourth = c.testSec !== null || c.goTestSec !== null || c.webTestSec !== null
        ? kvRow("Go / Web", `${c.goTestSec != null ? fmtSec(c.goTestSec) : "未采集"} / ${c.webTestSec != null ? fmtSec(c.webTestSec) : "未采集"}`)
        : kvRow("复杂度", `${c.complexity.toFixed(3)}x (~${c.cogTokK}k)`);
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
