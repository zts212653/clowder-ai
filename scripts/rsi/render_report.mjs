#!/usr/bin/env node
/**
 * 零依赖 RSI V4 离线纯透视看板渲染器。
 * 读取 rsi/evolution.md，输出自包含、0 交互控件、0 脚本、0 外链的单文件 rsi/index.html。
 *
 * 用法：
 *   node scripts/rsi/render_report.mjs [input.md] [-o|--output output.html]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_TONES = new Set(["green", "amber", "blue", "danger", "purple"]);

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normTone(value, fallback = "blue") {
  const t = String(value ?? "").trim().toLowerCase();
  return VALID_TONES.has(t) ? t : fallback;
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isSeparatorRow(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseMarkdownTable(lines) {
  const tableLines = lines.map((l) => l.trim()).filter((l) => l.startsWith("|"));
  if (tableLines.length < 2) return { headers: [], rows: [] };
  const headers = splitTableRow(tableLines[0]);
  const startIdx = isSeparatorRow(tableLines[1]) ? 2 : 1;
  const rows = [];
  for (let i = startIdx; i < tableLines.length; i++) {
    const cells = splitTableRow(tableLines[i]);
    if (cells.length === 0 || cells.every((c) => !c)) continue;
    rows.push(cells);
  }
  return { headers, rows };
}

function tableToObjects(table) {
  return table.rows.map((cells) => {
    const obj = {};
    table.headers.forEach((h, i) => {
      obj[h.trim().toLowerCase()] = cells[i] ?? "";
    });
    return obj;
  });
}

function parseFrontmatter(src) {
  const meta = {};
  const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { meta, body: src };
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).replace(/\s+#.*$/, "").trim();
    meta[key] = val.replace(/^["']|["']$/g, "");
  }
  return { meta, body: src.slice(match[0].length) };
}

function splitSections(body) {
  const sections = [];
  let current = null;
  for (const line of body.split(/\r?\n/)) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      current = { title: h2[1].trim(), lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return sections;
}

function findSection(sections, keywords) {
  return sections.find((s) => keywords.some((kw) => s.title.includes(kw))) ?? null;
}

function parseEpochs(section) {
  if (!section) return [];
  const blocks = [];
  let current = null;
  for (const line of section.lines) {
    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      current = { name: h3[1].trim(), rule: "", lines: [] };
      blocks.push(current);
    } else if (current) {
      if (!current.rule && line.trim().startsWith(">")) {
        current.rule = line.trim().replace(/^>\s*/, "");
      } else {
        current.lines.push(line);
      }
    }
  }
  return blocks.map((b) => {
    const table = parseMarkdownTable(b.lines);
    const headers = table.headers;
    const roleIdx = headers.findIndex((h) => h.trim().toLowerCase() === "role");
    const verdictIdx = headers.findIndex((h) => {
      const k = h.trim().toLowerCase();
      return k === "裁决" || k === "verdict" || k === "status";
    });
    const visibleCols = headers.filter((_, i) => i !== roleIdx);
    const rows = table.rows.map((cells) => {
      const role = roleIdx >= 0 ? (cells[roleIdx] ?? "").trim().toLowerCase() : "";
      const verdict = verdictIdx >= 0 ? (cells[verdictIdx] ?? "") : "";
      const vTone =
        /冠军|晋级|通过|生效/.test(verdict) ? "green"
          : /矛盾|未晋级|保留/.test(verdict) ? "amber"
            : /回退|破底线|拦截|失败|拒绝/.test(verdict) ? "danger"
              : "blue";
      const visibleCells = cells.filter((_, i) => i !== roleIdx);
      const isChamp = role === "champ" || /当前冠军|新冠军|当前基线/.test(verdict);
      const isRejected = role === "rejected" || /已物理回退|破底线|误判|拦截/.test(verdict);
      return { cells: visibleCells, verdictIdx: visibleCols.length - 1, verdict, vTone, isChamp, isRejected };
    });
    return { name: b.name, rule: b.rule, cols: visibleCols, rows };
  });
}

function layerClassOf(layer) {
  if (/换架构|基线/.test(layer)) return "lvl-arch";
  if (/升尺子/.test(layer)) return "lvl-ruler";
  if (/改势场|焊守卫|消融/.test(layer)) return "lvl-guard";
  return "lvl-tune";
}

export function isLockedSteer(steer) {
  const st = String(steer?.state ?? "");
  return /已锁|已升代|已焊/.test(st) && !/待/.test(st);
}

export function countLockedSteers(steers) {
  return (Array.isArray(steers) ? steers : []).filter(isLockedSteer).length;
}

export function detectDriftAlert(rounds) {
  let streak = 0;
  const tailIds = [];
  for (let i = rounds.length - 1; i >= 0; i--) {
    const r = rounds[i];
    const isTune = /同层调参/.test(r.layer);
    const hasGain =
      !/未晋级|无净收益|回退|退化|破底线|失败/.test(r.result) &&
      /净收益|晋级|基线/.test(r.result);
    if (isTune && !hasGain) {
      streak += 1;
      tailIds.unshift(r.id);
    } else {
      break;
    }
  }
  if (streak >= 3) {
    return {
      tone: "warn",
      title: `同层内卷黄牌预警：${tailIds.join(" → ")} 连续 ${streak} 轮停在「同层调参」且冠军无净收益`,
      body: "建议立即触发外环：停止同层参数微调，改为从干净基线切出正交架构分叉，或先升级验收尺子并焊入反例守卫。",
    };
  }
  const hasMeta = rounds.some((r) => /换架构|升尺子|改势场|焊守卫|消融/.test(r.layer));
  return {
    tone: "ok",
    title: hasMeta
      ? "机制进化健康（无同层内卷）：已切入换架构 / 升尺子 / 改势场 / 消融动作"
      : "当前轮次未触发同层内卷预警",
    body: hasMeta
      ? "换气后将依靠磁盘上的基线快照、反例与守卫规则自动防复发，不依赖对话记忆。"
      : "持续观察改动层级分布，最新尾部连续 3 轮同层调参无净收益时将自动亮黄牌。",
  };
}

export function parseEvolutionMarkdown(markdown) {
  const { meta, body } = parseFrontmatter(String(markdown ?? ""));
  const sections = splitSections(body);

  const steerObjs = tableToObjects(parseMarkdownTable(findSection(sections, ["约束锁尺", "约束", "steer"])?.lines ?? []));
  const steers = steerObjs.map((o) => ({
    seq: o.seq || "#?",
    source: o.source || "本机人类发言",
    state: o.state || "已锁入只读约束轨",
    tone: normTone(o.tone, "green"),
    quote: o.quote || "",
    effect: o.effect || "",
  }));

  const roundObjs = tableToObjects(parseMarkdownTable(findSection(sections, ["轮次", "spectrum", "rounds"])?.lines ?? []));
  const rounds = roundObjs.map((o) => ({
    id: o.id || "R?",
    epoch: o.epoch || meta.epoch || "e1",
    layer: o.layer || "同层调参",
    result: o.result || "",
    note: o.note || "",
    lvlClass: layerClassOf(o.layer || ""),
  }));

  const epochs = parseEpochs(findSection(sections, ["棘轮", "ratchet", "epochs"]));

  const lineageObjs = tableToObjects(parseMarkdownTable(findSection(sections, ["谱系", "lineage"])?.lines ?? []));
  const lineage = lineageObjs.map((o) => ({
    id: o.id || "",
    parent: o.parent || "",
    label: o.label || o.id || "",
    state: o.state || "",
    tone: normTone(o.tone, "blue"),
  }));

  const deadObjs = tableToObjects(parseMarkdownTable(findSection(sections, ["死路", "dead"])?.lines ?? []));
  const deadEnds = deadObjs.map((o) => ({
    title: o.title || "",
    badge: o.badge || "已记录",
    tone: normTone(o.tone, "danger"),
    reason: o.reason || "",
    reopen: o.reopen || "",
  }));

  const verifyObjs = tableToObjects(parseMarkdownTable(findSection(sections, ["复验", "verify"])?.lines ?? []));
  const verifications = verifyObjs.map((o) => ({
    mutator: o.mutator || "未知变异者",
    judge: o.judge || "待指定复验者",
    state: o.state || "待独立复验",
    tone: normTone(o.tone, "blue"),
    detail: o.detail || "",
  }));

  return {
    title: meta.title || "RSI 机制偏航透视报告",
    subtitle: meta.subtitle || "纯离线只读报告 · 会话即唯一控制面",
    status: meta.status || "观测中",
    statusTone: normTone(meta.status_tone, "blue"),
    championRef: meta.champion_ref || "未冻结",
    epoch: meta.epoch || (epochs[0]?.name.match(/\be\d+\b/)?.[0] ?? "e1"),
    lastProgress: meta.last_progress || (rounds.length ? rounds[rounds.length - 1].id : "暂无轮次"),
    steers,
    rounds,
    driftAlert: detectDriftAlert(rounds),
    epochs,
    lineage,
    deadEnds,
    verifications,
  };
}

function toneHex(tone) {
  if (tone === "green") return "#0f7b6c";
  if (tone === "amber") return "#c47f17";
  if (tone === "danger") return "#d94343";
  if (tone === "purple") return "#84259c";
  return "#2383e2";
}

function renderLineageSvg(nodes) {
  if (!nodes.length) {
    return `<div class="empty-note">尚未登记分支谱系节点。</div>`;
  }
  const byId = new Map();
  const mainTrack = [];
  const branches = [];
  for (const n of nodes) {
    if (n.tone === "green" || n.tone === "purple" || (!n.parent && mainTrack.length === 0)) {
      mainTrack.push(n);
    } else {
      branches.push(n);
    }
  }
  if (mainTrack.length === 0) mainTrack.push(nodes[0]);
  const mainSpan = Math.max(mainTrack.length + (branches.some((b) => b.tone === "blue") ? 1 : 0), 2);
  const startX = 64;
  const endX = 430;
  const stepX = (endX - startX) / Math.max(mainSpan - 1, 1);

  mainTrack.forEach((n, idx) => {
    byId.set(n.id, { x: startX + idx * stepX, y: 38, node: n });
  });

  let branchRow = 0;
  branches.forEach((n) => {
    if (n.tone === "blue") {
      const parentPos = byId.get(n.parent) ?? byId.get(mainTrack[mainTrack.length - 1].id);
      byId.set(n.id, { x: Math.min(parentPos.x + Math.max(stepX, 120), 470), y: 38, node: n });
    } else {
      branchRow += 1;
      const parentPos = byId.get(n.parent) ?? byId.get(mainTrack[mainTrack.length - 1].id);
      byId.set(n.id, { x: Math.min(parentPos.x + 150, 390), y: 38 + branchRow * 36, node: n });
    }
  });

  const height = Math.max(108, 66 + branchRow * 36);
  const edges = [];
  for (const n of nodes) {
    if (!n.parent || !byId.has(n.parent) || !byId.has(n.id)) continue;
    const p = byId.get(n.parent);
    const c = byId.get(n.id);
    const color = toneHex(n.tone);
    const dashed = n.tone === "blue" || n.tone === "amber" ? ' stroke-dasharray="4 3"' : "";
    if (p.y === c.y) {
      edges.push(`<line x1="${p.x}" y1="${p.y}" x2="${c.x}" y2="${c.y}" stroke="${color}" stroke-width="2.2"${dashed}/>`);
    } else {
      edges.push(`<path d="M${p.x} ${p.y} C${p.x + 42} ${p.y}, ${p.x + 42} ${c.y}, ${p.x + 86} ${c.y} L${c.x} ${c.y}" fill="none" stroke="${color}" stroke-width="1.8"${dashed}/>`);
    }
  }

  const circles = [];
  for (const { x, y, node } of byId.values()) {
    const color = toneHex(node.tone);
    const labelText = esc(node.state ? `${node.label}（${node.state}）` : node.label);
    if (y === 38) {
      circles.push(
        `<circle cx="${x}" cy="${y}" r="${node.tone === "green" ? 6.5 : 5.5}" fill="${color}"/>` +
        `<text x="${x}" y="19" text-anchor="middle" font-size="11" font-weight="${node.tone === "green" ? 600 : 400}" fill="${color}">${labelText}</text>`,
      );
    } else {
      circles.push(
        `<circle cx="${x}" cy="${y}" r="5.5" fill="${color}"/>` +
        `<text x="${x + 12}" y="${y + 4}" font-size="11" fill="${color}">${labelText}</text>`,
      );
    }
  }

  return `<div class="lineage-desktop"><svg class="lineage-svg" viewBox="0 0 600 ${height}" role="img" aria-label="基线分支与死路谱系图">${edges.join("")}${circles.join("")}</svg></div>${renderLineageMobile(nodes)}`;
}

function renderLineageMobile(nodes) {
  const items = nodes.map((n) => `
    <div class="lineage-m-item is-${esc(n.tone)}">
      <div class="lineage-m-top">
        <span class="dot is-${esc(n.tone)}"></span>
        <span class="lineage-m-label">${esc(n.label)}</span>
        ${n.state ? `<span class="status-chip is-${esc(n.tone)}">${esc(n.state)}</span>` : ""}
      </div>
      ${n.parent ? `<div class="lineage-m-parent">分叉自 <span class="mono">${esc(n.parent)}</span></div>` : `<div class="lineage-m-parent">主干起点</div>`}
    </div>`).join("");
  return `<div class="lineage-mobile" aria-label="窄屏分支谱系列表">${items}</div>`;
}

const REPORT_CSS = `
:root {
  --font-body: "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, "PingFang SC", sans-serif;
  --font-code: ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "Cascadia Mono", Consolas, monospace;
  --shell: #f4f4f1; --paper: #ffffff; --scene-bg: #fafaf9; --subtle: #f5f5f3;
  --ink-strong: #171715; --ink: #37352f; --ink-2: rgba(55,53,47,.65); --ink-3: rgba(55,53,47,.45);
  --hairline: rgba(55,53,47,.085); --hairline-strong: rgba(55,53,47,.14); --dot-idle: rgba(55,53,47,.22);
  --blue: #2383e2; --blue-tint: rgba(35,131,226,.10); --blue-solid: #1d72c8;
  --green: #0f7b6c; --green-tint: rgba(15,123,108,.09);
  --amber: #c47f17; --amber-tint: rgba(196,127,23,.10);
  --danger: #d94343; --danger-tint: rgba(217,67,67,.10);
  --purple: #84259c; --purple-tint: rgba(155,58,178,.11);
  --card-shadow: 0 1px 2px rgba(15,15,15,.036), 0 0 0 1px rgba(25,25,23,.065);
  --r-sm: 6px; --r-md: 9px;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--shell); color: var(--ink); font-family: var(--font-body); font-size: 14px; line-height: 1.55; -webkit-font-smoothing: antialiased; }
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--font-code); font-size: 12.5px; }
.stage { max-width: 980px; margin: 0 auto; padding: 18px 16px 36px; }
.rsi-report-body { display: flex; flex-direction: column; gap: 14px; }
.offline-banner { background: var(--paper); border: 1px solid var(--hairline); border-radius: var(--r-md); padding: 8px 12px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; font-size: 12px; color: var(--ink-2); }
.report-header, .section-card { background: var(--paper); border-radius: var(--r-md); box-shadow: var(--card-shadow); padding: 14px 16px; }
.report-title-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
.report-h1 { margin: 0; font-size: 16px; font-weight: 600; color: var(--ink-strong); letter-spacing: -0.01em; }
.report-sub { margin: 0 0 12px; font-size: 13px; color: var(--ink-2); }
.kpi-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; padding-top: 10px; border-top: 1px solid var(--hairline); }
.kpi-label { font-size: 11.5px; color: var(--ink-3); margin-bottom: 2px; }
.kpi-val { font-size: 14px; font-weight: 600; color: var(--ink-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status-chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; background: var(--subtle); color: var(--ink-2); }
.status-chip.is-green { background: var(--green-tint); color: var(--green); }
.status-chip.is-amber { background: var(--amber-tint); color: var(--amber); }
.status-chip.is-blue { background: var(--blue-tint); color: var(--blue-solid); }
.status-chip.is-danger { background: var(--danger-tint); color: var(--danger); }
.status-chip.is-purple { background: var(--purple-tint); color: var(--purple); }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dot-idle); flex-shrink: 0; }
.dot.is-green { background: var(--green); } .dot.is-amber { background: var(--amber); } .dot.is-blue { background: var(--blue); } .dot.is-danger { background: var(--danger); }
.section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; margin-bottom: 10px; }
.section-title { margin: 0; font-size: 13.5px; font-weight: 600; color: var(--ink-strong); display: flex; align-items: center; gap: 6px; }
.section-idx { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%; background: var(--subtle); color: var(--ink-2); font-size: 11px; font-weight: 600; }
.section-meta { font-size: 12px; color: var(--ink-3); }
.steer-list, .epoch-stack, .verify-list { display: flex; flex-direction: column; gap: 8px; }
.steer-item, .dead-card, .verify-row { border: 1px solid var(--hairline); background: var(--scene-bg); border-radius: var(--r-sm); padding: 9px 11px; }
.steer-top, .dead-head, .verify-pair { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; }
.steer-quote, .dead-title { font-size: 13px; font-weight: 500; color: var(--ink-strong); }
.steer-effect, .dead-line, .verify-detail, .empty-note { font-size: 12.5px; color: var(--ink-2); }
.drift-alert { border-radius: var(--r-sm); padding: 9px 11px; margin-bottom: 10px; font-size: 12.5px; line-height: 1.5; }
.drift-alert.is-warn { background: var(--amber-tint); border: 1px solid rgba(196,127,23,.25); color: #7c4d08; }
.drift-alert.is-ok { background: var(--green-tint); border: 1px solid rgba(15,123,108,.20); color: #0b5d51; }
.spectrum-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); gap: 6px; }
.spec-cell { border: 1px solid var(--hairline); border-radius: var(--r-sm); padding: 7px 8px; background: var(--scene-bg); min-width: 0; }
.spec-cell.lvl-tune { border-top: 2px solid var(--dot-idle); } .spec-cell.lvl-arch { border-top: 2px solid var(--blue); }
.spec-cell.lvl-ruler { border-top: 2px solid var(--purple); } .spec-cell.lvl-guard { border-top: 2px solid var(--green); }
.spec-head { display: flex; justify-content: space-between; font-size: 11.5px; color: var(--ink-3); margin-bottom: 3px; }
.spec-lvl { font-size: 12px; font-weight: 600; color: var(--ink-strong); margin-bottom: 2px; }
.spec-note { font-size: 11.5px; color: var(--ink-2); line-height: 1.4; }
.epoch-box { border: 1px solid var(--hairline-strong); border-radius: var(--r-sm); overflow: hidden; }
.epoch-head { background: var(--scene-bg); border-bottom: 1px solid var(--hairline); padding: 8px 11px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px; }
.epoch-name { font-size: 12.5px; font-weight: 600; color: var(--ink-strong); }
.epoch-rule { font-size: 12px; color: var(--ink-2); }
.table-wrap { width: 100%; overflow-x: auto; }
.ratchet-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.ratchet-table th { text-align: left; font-weight: 500; color: var(--ink-3); padding: 7px 10px; border-bottom: 1px solid var(--hairline); white-space: nowrap; }
.ratchet-table th.is-num, .ratchet-table td.is-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ratchet-table td { padding: 8px 10px; border-bottom: 1px solid var(--hairline); vertical-align: top; }
.ratchet-table tr:last-child td { border-bottom: none; }
.ratchet-table tr.is-champ { background: rgba(15,123,108,.045); }
.ratchet-table tr.is-rejected { color: var(--ink-3); }
.verdict-text { font-weight: 600; font-size: 12px; white-space: nowrap; }
.verdict-text.is-green { color: var(--green); } .verdict-text.is-amber { color: var(--amber); } .verdict-text.is-danger { color: var(--danger); } .verdict-text.is-blue { color: var(--blue-solid); }
.lineage-svg-wrap { background: var(--scene-bg); border: 1px solid var(--hairline); border-radius: var(--r-sm); padding: 10px; margin-bottom: 10px; overflow-x: auto; }
.lineage-svg { display: block; width: 100%; height: auto; }
.lineage-mobile { display: none; flex-direction: column; gap: 6px; }
.lineage-m-item { border: 1px solid var(--hairline); background: var(--paper); border-radius: var(--r-sm); padding: 8px 10px; }
.lineage-m-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.lineage-m-label { font-size: 13px; font-weight: 600; color: var(--ink-strong); }
.lineage-m-parent { font-size: 12px; color: var(--ink-3); margin-top: 2px; }
.dead-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.pair-avatars { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12.5px; color: var(--ink-strong); }
.pair-arrow { color: var(--ink-3); }
@media (max-width: 640px) {
  .stage { padding: 10px 10px 24px; }
  .report-header, .section-card { padding: 12px; }
  .kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dead-grid { grid-template-columns: 1fr; }
  .spectrum-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .lineage-desktop { display: none; }
  .lineage-mobile { display: flex; }
  .ratchet-table thead { display: none; }
  .ratchet-table, .ratchet-table tbody, .ratchet-table tr, .ratchet-table td { display: block; width: 100%; }
  .ratchet-table tr { border-bottom: 1px solid var(--hairline-strong); padding: 8px 10px; }
  .ratchet-table tr:last-child { border-bottom: none; }
  .ratchet-table td { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; padding: 3px 0; border-bottom: none; text-align: right; white-space: normal; }
  .ratchet-table td.is-num { text-align: right; }
  .ratchet-table td::before { content: attr(data-label); color: var(--ink-3); font-size: 12px; font-weight: 500; text-align: left; flex-shrink: 0; }
}
`;

export function renderEvolutionHtml(data) {
  const steersHtml = data.steers.length
    ? data.steers.map((st) => `
      <div class="steer-item">
        <div class="steer-top">
          <span class="mono">${esc(st.seq)} · ${esc(st.source)}</span>
          <span class="status-chip is-${esc(st.tone)}">${esc(st.state)}</span>
        </div>
        <div class="steer-quote">「${esc(st.quote)}」</div>
        <div class="steer-effect">${esc(st.effect)}</div>
      </div>`).join("")
    : `<div class="empty-note">暂无人类纠偏记录。</div>`;

  const specHtml = data.rounds.length
    ? data.rounds.map((r) => `
      <div class="spec-cell ${esc(r.lvlClass)}">
        <div class="spec-head"><span class="mono">${esc(r.id)}</span><span>${esc(r.epoch)}</span></div>
        <div class="spec-lvl">${esc(r.layer)}</div>
        <div class="spec-note">${esc(r.note)}</div>
      </div>`).join("")
    : `<div class="empty-note">尚未记录实验轮次。</div>`;

  const epochsHtml = data.epochs.length
    ? data.epochs.map((ep) => {
        const ths = ep.cols.map((c, idx) =>
          `<th class="${idx > 0 && idx < ep.cols.length - 1 ? "is-num" : ""}">${esc(c)}</th>`
        ).join("");
        const trs = ep.rows.map((r) => {
          const cls = r.isChamp ? "is-champ" : (r.isRejected ? "is-rejected" : "");
          const tds = r.cells.map((val, idx) => {
            const label = esc(ep.cols[idx] ?? "");
            if (idx === r.verdictIdx) {
              return `<td data-label="${label}"><span class="verdict-text is-${esc(r.vTone)}">${esc(val)}</span></td>`;
            }
            return `<td data-label="${label}" class="${idx > 0 ? "is-num" : ""}">${esc(val)}</td>`;
          }).join("");
          return `<tr class="${cls}">${tds}</tr>`;
        }).join("");
        return `
        <div class="epoch-box">
          <div class="epoch-head">
            <span class="epoch-name">${esc(ep.name)}</span>
            ${ep.rule ? `<span class="epoch-rule">${esc(ep.rule)}</span>` : ""}
          </div>
          <div class="table-wrap">
            <table class="ratchet-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>
          </div>
        </div>`;
      }).join("")
    : `<div class="empty-note">尚未记录分代棘轮数据。</div>`;

  const deadHtml = data.deadEnds.length
    ? data.deadEnds.map((d) => `
      <div class="dead-card">
        <div class="dead-head">
          <span class="dead-title">${esc(d.title)}</span>
          <span class="status-chip is-${esc(d.tone)}">${esc(d.badge)}</span>
        </div>
        ${d.reason ? `<div class="dead-line">${esc(d.reason)}</div>` : ""}
        ${d.reopen ? `<div class="dead-line">${esc(d.reopen)}</div>` : ""}
      </div>`).join("")
    : `<div class="empty-note">暂无死路记录。</div>`;

  const verifyHtml = data.verifications.length
    ? data.verifications.map((v) => `
      <div class="verify-row">
        <div class="verify-pair">
          <div class="pair-avatars">
            <span>${esc(v.mutator)}</span>
            <span class="pair-arrow">→</span>
            <span>${esc(v.judge)}</span>
          </div>
          <span class="status-chip is-${esc(v.tone)}">${esc(v.state)}</span>
        </div>
        <div class="verify-detail">${esc(v.detail)}</div>
      </div>`).join("")
    : `<div class="empty-note">暂无独立复验记录。</div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<meta name="generator" content="clowder-rsi-v4">
<title>${esc(data.title)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="stage">
  <div class="rsi-report-body" id="v4-report-body">
    <div class="offline-banner">
      <span>RSI V4 离线纯透视报告 · <strong>0 控制按钮 · 0 网络请求</strong>（CSP <span class="mono">default-src 'none'</span>）</span>
      <span>会话即唯一控制面</span>
    </div>
    <section class="report-header" aria-label="演化总览">
      <div class="report-title-row">
        <h1 class="report-h1">${esc(data.title)}</h1>
        <span class="status-chip is-${esc(data.statusTone)}"><span class="dot is-${esc(data.statusTone)}"></span>${esc(data.status)}</span>
      </div>
      <p class="report-sub">${esc(data.subtitle)}</p>
      <div class="kpi-strip">
        <div><div class="kpi-label">冻结基线 champion_ref</div><div class="kpi-val mono">${esc(data.championRef)}</div></div>
        <div><div class="kpi-label">当前尺子代际</div><div class="kpi-val num">${esc(data.epoch)}</div></div>
        <div><div class="kpi-label">只读人类约束</div><div class="kpi-val num">${countLockedSteers(data.steers)} 条已锁尺</div></div>
        <div><div class="kpi-label">最近客观推进</div><div class="kpi-val num">${esc(data.lastProgress)}</div></div>
      </div>
    </section>
    <section class="section-card" aria-label="会话纠偏锁尺追踪">
      <div class="section-head">
        <h2 class="section-title"><span class="section-idx num">1</span>会话纠偏锁尺追踪（人类只读约束轨）</h2>
        <span class="section-meta">来源：左栏本机人类发言 · 跨换气置顶</span>
      </div>
      <div class="steer-list">${steersHtml}</div>
    </section>
    <section class="section-card" aria-label="改动层级光谱与同层内卷预警">
      <div class="section-head">
        <h2 class="section-title"><span class="section-idx num">2</span>改动层级光谱与同层内卷预警</h2>
        <span class="section-meta">同层调参 / 换架构 / 升尺子 / 改势场·焊守卫</span>
      </div>
      <div class="drift-alert is-${esc(data.driftAlert.tone)}">
        <strong>${esc(data.driftAlert.title)}</strong>
        <div>${esc(data.driftAlert.body)}</div>
      </div>
      <div class="spectrum-row">${specHtml}</div>
    </section>
    <section class="section-card" aria-label="分代多维棘轮">
      <div class="section-head">
        <h2 class="section-title"><span class="section-idx num">3</span>分代多维棘轮（严禁跨代混比）</h2>
        <span class="section-meta">主指标与守恒底线并列 · 自适应维度</span>
      </div>
      <div class="epoch-stack">${epochsHtml}</div>
    </section>
    <section class="section-card" aria-label="基线分支谱系与死路地图">
      <div class="section-head">
        <h2 class="section-title"><span class="section-idx num">4</span>基线分支谱系与死路地图</h2>
        <span class="section-meta">干净快照分叉 · 跑输物理回退 · 记录重开信号</span>
      </div>
      <div class="lineage-svg-wrap">${renderLineageSvg(data.lineage)}</div>
      <div class="dead-grid">${deadHtml}</div>
    </section>
    <section class="section-card" aria-label="独立复验与剩余争议">
      <div class="section-head">
        <h2 class="section-title"><span class="section-idx num">5</span>独立复验与剩余争议（变异者 ≠ 评判者）</h2>
        <span class="section-meta">无独立复验显式标待复验</span>
      </div>
      <div class="verify-list">${verifyHtml}</div>
    </section>
  </div>
</div>
</body>
</html>
`;
}

function parseArgs(argv) {
  let input = "rsi/evolution.md";
  let output = "rsi/index.html";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "-o" || a === "--output") && argv[i + 1]) {
      output = argv[++i];
    } else if (!a.startsWith("-")) {
      input = a;
    }
  }
  return { input, output };
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeFileAtomic(outputPath, content, options = {}) {
  const resolved = path.resolve(outputPath);
  const retries = options.retries ?? 5;
  const renameFn = options.renameFn ?? fs.renameSync;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        renameFn(tmpPath, resolved);
        return resolved;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === retries) {
          throw err;
        }
        sleepSync(20 * (attempt + 1));
      }
    }
    throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { input, output } = parseArgs(process.argv.slice(2));
  const markdown = fs.readFileSync(input, "utf8");
  const html = renderEvolutionHtml(parseEvolutionMarkdown(markdown));
  writeFileAtomic(output, html);
  console.log(`rendered ${output} (${Buffer.byteLength(html, "utf8")} bytes)`);
}
