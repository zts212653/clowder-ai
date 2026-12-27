import {
  ALL_METRICS, COMPLEXITY_FACTORS, CONSERVED_FACTORS, CONSERVED_KEYS, FACTOR_KEYS, KPI_ICONS, KPI_METRICS,
  avatarHtml, ctx, deltaBadge, emptyCard, escapeHtml, fmtDate, fmtSec, fmtSignedK, getWindowCommits,
  onClickAll, signOf, state,
} from "./shared.js";
import { drawHeroChart } from "./chart.js";
import { renderPerfCabin } from "./perf.js";
import { renderEvoCabin } from "./evo.js";
import { exitTopologyDrill, renderTopologyCard } from "./topology.js";

function renderHeader() {
  const DATA = ctx.data, repoUrl = `https://github.com/${DATA.repo}`, latest = DATA.commits.at(-1);
  document.getElementById("brandMeta").innerHTML = `<a href="${repoUrl}" target="_blank" rel="noopener">${escapeHtml(DATA.repo)}</a><span>·</span><span>${DATA.commits.length} commits</span><span>·</span><span>更新于 ${fmtDate(DATA.generatedAt, true)}</span>`;
  const repoBtn = document.getElementById("repoLinkBtn");
  if (repoBtn) repoBtn.href = repoUrl;

  const chip = document.getElementById("healthChip"), ci = DATA.ciCounts;
  if (chip && latest) {
    const ciState = ci?.status === "error" ? "CI 采集失败" : ci?.stale ? "CI 滞后" : !ci || ci.status === "missing" ? "CI 未采集" : "";
    const over = latest.complexity >= 1.5 || Boolean(ciState);
    chip.classList.toggle("is-warn", over);
    chip.title = ci?.status === "error" && ci?.errorReason ? `CI 采集失败：${ci.errorReason}` : "";
    chip.innerHTML = `<span class="health-chip-dot"></span>${over ? `警戒 · ${latest.complexity.toFixed(3)}x${ciState ? ` · ${ciState}` : ""}` : `状态健康 · ${latest.complexity.toFixed(3)}x / 1.50x`}`;
  }
  const footer = document.getElementById("siteFooter");
  if (footer && latest) {
    const shaNote = ci?.measuredSha ? ` · CI @ ${ci.measuredSha.slice(0, 7)}${ci.stale ? "(滞后)" : ""}` : "";
    footer.innerHTML = `<div class="footer-brand"><img src="./icon-192.png" alt="" onerror="this.src='./favicon.svg';this.onerror=null;" /><span>猫咖防腐化监控 · 每次提交自动采样与棘轮守门</span></div><div class="mono">main @ ${latest.h} · ${DATA.commits.length} commits · ${DATA.ciMeasuredCount} CI 实测${shaNote}</div>`;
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
      : (typeof curVal === "number" && typeof first[m.key] === "number" ? Number((curVal - first[m.key]).toFixed(3)) : null);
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
  document.getElementById("chartSub").textContent = m1.desc + (m1.sparse ? ` · 窗口内实测 ${measuredInWindow.length} 次` : "") + (state.authorFilter ? ` · 仅高亮 ${ctx.authorMap[state.authorFilter].name}` : "");
  document.getElementById("chartLegend").innerHTML = `<span class="badge badge-neutral" style="gap:5px;"><span class="kpi-dot" style="background:${m1.color}"></span>${m1.name}</span>` +
    (m2 ? `<span class="badge badge-neutral" style="gap:5px;"><span class="kpi-dot" style="background:${m2.color}"></span>${m2.name}（右轴）</span>` : "");

  drawHeroChart(list, m1, m2, renderAll);
  renderInspector(list);
  renderTopologyCard();
  renderBottomTables(list);
}

function renderInspector(list) {
  const DATA = ctx.data, AUTHOR_MAP = ctx.authorMap;
  const el = document.getElementById("inspector"), repoBase = `https://github.com/${DATA.repo}`;
  const inspList = ["complexity", "branches", "depEdges", "surface", "mass20", "churnRate", "total"].map((k) => ALL_METRICS[k]);
  const renderDeltas = (baseC, curC, showArrow) => `<div class="insp-deltas">${inspList.map((m) => {
    const v0 = baseC[m.key], v1 = curC[m.key], d = v0 != null && v1 != null ? Number((v1 - v0).toFixed(3)) : null;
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
  const DATA = ctx.data, AUTHOR_MAP = ctx.authorMap;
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
    leftSub.textContent = `全仓分支 ${(latest.branches ?? 0).toLocaleString("zh-CN")} (Go ${latest.goBranches ?? 0}+Web ${latest.webBranches ?? 0}) · 细依赖 ${latest.depEdges ?? 0} 边`;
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
    const a = AUTHOR_MAP[s.id], dc = Number(s.dComplex.toFixed(3));
    return `
      <div class="author-row ${state.authorFilter === s.id ? "is-active" : ""}" data-aid="${s.id}">
        ${avatarHtml(s.id, "av-lg")}
        <div>
          <div class="author-name">${escapeHtml(a.name)}</div>
          <div class="author-sub mono">${s.commits} 次提交 · 减法瘦身 ${s.slim} 次</div>
        </div>
        <div class="author-stats">
          <div class="stat-col"><span class="sv mono" style="color:${dc > 0.001 ? "var(--danger-ink)" : dc < -0.001 ? "var(--green-ink)" : "var(--ink-strong)"}">${signOf(dc)}${dc.toFixed(3)}x</span><span class="sk">复杂度影响</span></div>
          <div class="stat-col"><span class="sv mono" style="color:${s.net >= 0 ? "var(--blue-ink)" : "var(--green-ink)"}">${signOf(s.net)}${(s.net / 1000).toFixed(1)}k</span><span class="sk">净增代码</span></div>
          <div class="stat-col"><span class="sv mono">${Math.round((s.fixes / s.commits) * 100)}%</span><span class="sk">fix 占比</span></div>
        </div>
      </div>`;
  }).join("");
  onClickAll(ledger, "[data-aid]", (row) => { state.authorFilter = state.authorFilter === row.dataset.aid ? null : row.dataset.aid; renderAll(); });
}

function initWithData(payload) {
  ctx.data = payload;
  ctx.authorMap = Object.fromEntries(payload.authors.map((a) => [a.id, a]));
  state.selectedIdx = payload.commits.length - 1;
  state.perfFromIdx = 0;
  state.perfToIdx = Math.max(0, (Array.isArray(payload.benchHistory) ? payload.benchHistory.length : 0) - 1);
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
  if (e.key === "Escape") { exitTopologyDrill(); return; }
  if (!ctx.data?.commits?.length) return;
  const list = getWindowCommits();
  if (e.key === "ArrowLeft" && state.selectedIdx > list[0].i - 1) { state.brush = null; state.selectedIdx--; renderAll(); }
  else if (e.key === "ArrowRight" && state.selectedIdx < list.at(-1).i - 1) { state.brush = null; state.selectedIdx++; renderAll(); }
});

let resizeRaf = 0;
window.addEventListener("resize", () => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; if (ctx.data) renderAll(); });
});

const INLINE_DATA = window.__HEALTH_INLINE_DATA__ || null;
const isHttp = location.protocol === "http:" || location.protocol === "https:";
if (INLINE_DATA) initWithData(INLINE_DATA);
if (isHttp) {
  fetch("./metrics.json", { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((fresh) => { if (Array.isArray(fresh?.commits) && (!INLINE_DATA || fresh.generatedAt > (ctx.data?.generatedAt || 0))) initWithData(fresh); })
    .catch((err) => { if (!INLINE_DATA) { const h = document.getElementById("structCabin"); if (h) h.innerHTML = emptyCard("加载 metrics.json 失败", escapeHtml(String(err.message || err))); } });
} else if (!INLINE_DATA) {
  const h = document.getElementById("structCabin");
  if (h) h.innerHTML = emptyCard("当前为本地 file:// 拆分模式", "浏览器出于安全限制不允许直接读取 <code>./metrics.json</code>。请通过 HTTP 服务打开，或运行 <code>make health-report</code>（<code>--inline</code>）生成单文件离线版。");
}
