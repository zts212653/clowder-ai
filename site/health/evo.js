import { ctx, emptyCard, escapeHtml } from "./shared.js";

function renderEvoPathHtml(filePath) {
  const parts = String(filePath || "").split("/"), file = parts.pop() || "", dir = parts.length ? parts.join("/") + "/" : "";
  return `<span class="evo-path-wrap mono" title="${escapeHtml(filePath)}">${dir ? `<span class="evo-path-dir">${escapeHtml(dir)}</span>` : ""}<span class="evo-path-file">${escapeHtml(file)}</span></span>`;
}

export function renderEvoCabin() {
  const host = document.getElementById("evoCabin");
  if (!host) return;
  const rsi = ctx.data?.rsi, latest = (ctx.data?.commits || []).at(-1) || {};
  const commitRef = latest.hash || "main", blobBase = `https://github.com/${ctx.data?.repo || "zts212653/clowder-ai"}/blob/${commitRef}`;
  if (!rsi) { host.innerHTML = emptyCard("进化闭环摘要尚未生成", "在本地运行 <code>node scripts/health/collect.mjs</code>。"); return; }

  const r = rsi.ratchet || {}, meta = rsi.meta || {};
  const targets = Array.isArray(rsi.targets) ? rsi.targets : [], hotspots = Array.isArray(rsi.fixHotspots) ? rsi.fixHotspots : [], rFiles = Array.isArray(r.files) ? r.files : [];
  const quietMsg = (txt) => `<div style="font-size:12.5px;color:var(--ink-3);padding:10px 0">${txt}</div>`;

  const evoRow = (href, main, metaHtml, pre = "") => `<div class="clean-row evo-row">${pre}<a class="evo-row-main" href="${href}" target="_blank" rel="noopener">${main}</a><div class="evo-row-meta">${metaHtml}</div></div>`;
  const evoCard = (title, sub, body) => `<div class="card card-pad"><div class="section-head"><span class="section-title">${title}</span><span class="section-sub">${sub}</span></div>${body}</div>`;
  const monoSpan = (txt, style = "") => `<span class="mono" style="font-size:12px;text-align:right;font-variant-numeric:tabular-nums;${style}">${txt}</span>`;
  const kindBadge = {
    "ratchet-violation": ["badge-red", "门禁违规"], "runtime-slow": ["badge-red", "慢请求"], "bench-mem-regression": ["badge-red", "基准回归"],
    "ci-duration-regression": ["badge-amber", "CI 偏慢"], "monitor-stale": ["badge-amber", "采样滞后"], "collection-integrity": ["badge-amber", "采集缺测"],
    "rework-hotspot": ["badge-blue", "高频返修"], "conserved-spike": ["badge-purple", "守恒量陡增"], "compat-sunset-soon": ["badge-amber", "兼容到期"], "ratchet-tighten": ["badge-green", "可收紧"],
  };
  const fileRowsHtml = rFiles.map((f) => {
    const pct = f.limit > 0 ? Math.min(100, Math.round((f.loc / f.limit) * 100)) : 100;
    const cls = f.headroom <= 0 ? "is-over" : f.headroom <= 15 ? "is-tight" : "";
    const bCls = f.headroom <= 0 ? "badge-red" : f.headroom <= 15 ? "badge-amber" : "badge-green";
    return evoRow(`${blobBase}/${encodeURI(f.path)}`, renderEvoPathHtml(f.path),
      `<div class="evo-headroom-bar" title="${pct}% (${f.loc}/${f.limit})"><div class="evo-headroom-fill ${cls}" style="width:${pct}%"></div></div>`
      + monoSpan(`${f.loc.toLocaleString("zh-CN")}/${f.limit.toLocaleString("zh-CN")}`, "color:var(--ink-2);min-width:86px")
      + `<span class="badge ${bCls} mono" style="min-width:68px;justify-content:center">${f.headroom <= 0 ? `超 ${Math.abs(f.headroom)} 行` : `余 ${f.headroom} 行`}</span>`);
  }).join("") || quietMsg("当前无超长豁免文件 🎉");
  const targetRowsHtml = targets.map((t) => {
    const [bCls, bLabel] = kindBadge[t.kind] || ["badge-blue", t.kind || "靶点"];
    const rawEv = Array.isArray(t.evidence) ? t.evidence[0] || "" : "";
    const ev = rawEv.startsWith(t.path) ? rawEv.slice(t.path.length).replace(/^[\s·:]+/, "") : rawEv;
    const body = `${renderEvoPathHtml(t.path)}<div style="font-size:11.5px;color:var(--ink-3);margin-top:1px">${escapeHtml(t.reason || "")}</div>`
      + (ev ? `<div class="mono" style="font-size:11.5px;color:var(--ink-2);margin-top:2px;white-space:normal">${escapeHtml(ev)}</div>` : "");
    return evoRow(`${blobBase}/${encodeURI(t.path)}${t.line > 1 ? `#L${t.line}` : ""}`, body, "", `<span class="badge ${bCls}" style="flex-shrink:0">${bLabel}</span>`);
  }).join("") || quietMsg("当前无进化候选 🎉");
  const targetPaths = new Set(targets.map((t) => t.path));
  const displayHotspots = hotspots.filter((h) => !targetPaths.has(h.path));
  const hotspotRowsHtml = (displayHotspots.length ? displayHotspots : hotspots.slice(0, 5)).map((h) =>
    evoRow(`${blobBase}/${encodeURI(h.path)}`, renderEvoPathHtml(h.path),
      `${monoSpan(`修复 ${h.fixCount} 次`, "color:var(--ink-strong);min-width:62px")}${monoSpan(`共改 ${h.totalCount}`, "color:var(--ink-3);min-width:54px")}${monoSpan(`${(h.loc || 0).toLocaleString("zh-CN")} 行`, "color:var(--ink-3);min-width:56px")}`)
  ).join("") || quietMsg("近 100 次提交无高频修复聚集");
  const statCards = [
    ["豁免文件已毕业", r.graduated ?? 0, `当前豁免中 ${r.exemptFiles ?? 0} 份`], ["巨石文件 ≥1k", r.monoliths ?? 0, `余量 ≤5 行：${r.headroomZero ?? 0} 份`],
    ["历史棘轮更新", r.tightenCount100 ?? 0, `业务债务上限 ${r.maxCodeDebtMarkers ?? 0}`], ["守卫规则 / 复盘", `${meta.guardRules ?? 0} / ${meta.postmortems ?? 0}`, "check.mjs + Guard · postmortem"],
    ["Web 基准覆盖率", `${meta.webBenchCoverage ?? 0}%`, meta.benchTotal > 0 ? `${meta.webBenchCount ?? 0}/${meta.benchTotal} (${meta.webBenchCoverage ?? 0}%)` : "0/0"],
  ];
  const box = (cls, title, items) => `<div class="evo-boundary-box"><div class="evo-boundary-title"><span class="badge ${cls}">${title}</span></div><ul class="evo-boundary-list">${items.map((x) => `<li>${x}</li>`).join("")}</ul></div>`;
  const cards = [
    evoCard("棘轮毕业与豁免余量", `<span class="mono">缓冲 +${r.fileBuffer ?? 50} 行 · 源码 ${escapeHtml(commitRef.slice(0, 7))}</span>`, `<div class="clean-list">${fileRowsHtml}</div>`),
    evoCard(`下一进化靶点 Top ${targets.length}`, "确定性只读筛选 · 无假总分", `<div class="clean-list">${targetRowsHtml}</div>`),
    evoCard(`高频修复热点 Top ${hotspots.length}`, "近 100 提交 · 仅非测试源码", `<div class="clean-list">${hotspotRowsHtml}</div>`),
    evoCard("守卫与复盘 · 公私边界", "0 新表 · 物理隔离", `<div class="evo-boundary-grid">`
      + box("badge-green", "公开只读真源", ["仓库结构、棘轮水位、公开 CI 与基准", "靶点直链对应 commit 源码行号", "不含 Token、费用、会话或私密记忆"])
      + box("badge-blue", "本机 L3 闭环", ["确定性探针低噪筛选（无命中 0 Token）", "命中经 <code>clowder ask</code> 拍板", "验收后由 <code>make health-ratchet</code> 收紧"])
      + `</div>`),
  ];
  host.innerHTML = `<div class="evo-summary-grid">${statCards.map(([l, v, s]) =>
    `<div class="evo-stat-card"><div class="evo-stat-label">${l}</div><div class="evo-stat-val">${v}</div><div class="evo-stat-sub">${s}</div></div>`).join("")}</div>`
    + `<div class="grid-2" style="margin-bottom:14px">${cards[0]}${cards[1]}</div><div class="grid-2">${cards[2]}${cards[3]}</div>`;
}
