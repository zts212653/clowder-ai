#!/usr/bin/env node
/**
 * 零依赖 RSI V4 离线纯透视看板渲染器（单套响应式 CSS，0 控件 / 0 脚本 / 0 网络）。
 * 用法：node <rsi-evolution 技能目录>/scripts/render_report.mjs [input.md] [-o|--output output.html]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TONES = new Set(["green", "amber", "blue", "danger", "purple"]);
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

export const MAX_HOT_LEDGER_LINES = 200;
const PENDING_RE = /待(?:独立)?(?:复验|盲评)/;
const NEGATIVE_RE = /(?:[未无不]|没有)(?:能|获|取得)?(?:刷新)?(?:净收益|晋级|刷新|新冠军)|未通过|不通过|回退|退化|破底线|失败|驳回|淘汰|保留\s*(?:旧|原基线|#\d+|v\d+|baseline[-_ ]?\d+)/i;
const NEGATIVE_G = new RegExp(NEGATIVE_RE.source, "gi");

function isValidDay(day) { const d = new Date(day); return Number.isFinite(+d) && d.toISOString().startsWith(day); }

function verificationTime(row) {
  const cells = "time" in row || "date" in row || "at" in row ? [row.time, row.date, row.at] : Object.values(row);
  for (const cell of cells) {
    const stamp = cell?.match(/\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?/i)?.[0];
    if (stamp) {
      const iso = stamp.replaceAll("/", "-").replace(" ", "T").replace(/([-T])(\d)(?!\d)/gi, (_, sep, digit) => sep + "0" + digit);
      if (!isValidDay(iso.slice(0, 10))) continue;
      const value = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(iso) || !/T/i.test(iso) ? iso : iso + "Z");
      if (Number.isFinite(value)) return { scale: "date", value };
      continue;
    }
    const clock = cell?.match(/\b([01]?\d|2[0-3])(:[0-5]\d(?::[0-5]\d)?)\b/);
    if (clock) return { scale: "clock", value: Date.parse("1970-01-01T" + clock[1].padStart(2, "0") + clock[2] + "Z") };
  }
  return null;
}

function isVerifyFailure(v) {
  const verdict = `${v.state} ${v.detail}`;
  if (PENDING_RE.test(verdict)) return false;
  const rest = verdict.replace(NEGATIVE_G, "");
  return rest !== verdict && !/晋级|刷新|新冠军/.test(rest);
}

export function detectDriftAlert(rounds, lineCount = 0, hasRecords = false) {
  let stalled = 0;
  const ids = [], epochs = new Set();
  for (let i = rounds.length - 1; i >= 0; i--) {
    const r = rounds[i];
    const negative = PENDING_RE.test(r.result) || NEGATIVE_RE.test(r.result);
    if (!negative && (/净收益|晋级|新冠军/.test(r.result) || (i === 0 && /基线/.test(r.result)))) break;
    if (ids.length === stalled && /同层调参/.test(r.layer)) ids.push(r.id);
    if (r.epoch?.trim()) epochs.add(r.epoch.trim());
    stalled++;
  }
  const bloatNote = lineCount > MAX_HOT_LEDGER_LINES
    ? `主账本已膨胀至 ${lineCount} 行（热窗上限 ${MAX_HOT_LEDGER_LINES} 行）：请将旧代际归档至 rsi/archive/，剥离历史偶发约束防路径锁死。`
    : "";
  const body = ["先否决收益上限落在测量噪声底内或低于最小有效推进阈值的微调，扩域扫描代理尺子盲区，重审死路中的自设伪约束。", bloatNote].filter(Boolean).join(" ");
  if (ids.length >= 3) {
    return { tone: "warn", stagnant: true, title: `同层内卷黄牌预警：${ids.reverse().join(" → ")} 连续 ${ids.length} 轮「同层调参」无推进`, body };
  }
  if (stalled >= 5 || epochs.size >= 2) {
    return { tone: "warn", stagnant: true, title: `冠军停滞 / 伪升代偏航预警：连续 ${stalled} 轮未晋级`, body };
  }
  if (!rounds.length) {
    const missingNote = hasRecords
      ? "主账本缺少 ## 轮次 滑动窗口记录：归档旧代际时请保留最近 10～15 轮记录以维持停滞检测"
      : "请核对轮次与独立复验。";
    return { tone: "warn", title: "停滞情况未知：缺少轮次记录", body: [missingNote, bloatNote].filter(Boolean).join(" ") };
  }
  if (bloatNote) {
    return { tone: "warn", title: `账本膨胀 / 路径锁死预警：主账本 ${lineCount} 行超定长热窗`, body: bloatNote };
  }
  return { tone: "ok", title: "当前未触发停滞预警", body: "请结合多维证据与独立复验判断实际进展。" };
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
    const rows = t.rows.map((cells) => {
      const role = roleIdx >= 0 ? (cells[roleIdx] ?? "").toLowerCase() : "";
      const verdict = vIdx >= 0 ? (cells[vIdx] ?? "") : "";
      const vTone = /淘汰|回退|死路|失败|拒绝|驳回|失格|未通过|不通过/.test(verdict)
        ? "danger"
        : /未晋级|矛盾|保留|待/.test(verdict)
          ? "amber"
          : /冠军|晋级|通过|生效/.test(verdict)
            ? "green"
            : "blue";
      return {
        cells: cells.filter((_, i) => i !== roleIdx),
        failed: !PENDING_RE.test(verdict) && NEGATIVE_RE.test(verdict),
        vTone,
        cls: role === "champ" || /当前冠军|新冠军|当前基线/.test(verdict) ? "is-champ" : role === "rejected" || /已物理回退|破底线|误判|拦截/.test(verdict) ? "is-rejected" : "",
      };
    });
    return { name: b.name, rule: b.rule, cols, rows };
  });
}

function parseHeader(markdown) {
  const src = String(markdown ?? "").replace(/^\uFEFF/, "");
  const fm = src.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const meta = Object.create(null);
  if (fm) {
    for (const raw of fm[1].split(/\r?\n/)) {
      const m = raw.trim().match(/^([^:#]+):\s*(.*)$/);
      if (m) {
        const key = m[1].trim().toLowerCase();
        const value = key === "last_progress" || key === "evidence_ref" || key === "prior_refs" ? m[2] : m[2].replace(/(?:^|\s+)#.*$/, "");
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
    id: o.id || "R?", epoch: o.epoch || meta.epoch || "e1", layer: o.layer || "同层调参", result: o.result || "", note: o.note || "",
    lvl: /换架构|基线/.test(o.layer) ? "arch" : /升尺子/.test(o.layer) ? "ruler" : /改势场|焊守卫|消融/.test(o.layer) ? "guard" : "tune",
  }));
  const epochs = parseEpochs(sec(/棘轮|ratchet|epoch/i));
  const verifications = tableObjs(sec(/复验|verify/i)).map((o) => ({ time: verificationTime(o), mutator: o.mutator || "未知变异者", judge: o.judge || "待指定复验者", state: o.state || "待独立复验", tone: tone(o.tone), detail: o.detail || "" }));
  const priorTones = new Map([["常驻事实", "purple"], ["待实测", "amber"], ["验证中", "amber"], ["已吸收", "green"], ["已证伪", "danger"]]);
  const priors = tableObjs(sec(/^先验与线索$/)).map((p) => ({ ...p, tone: tone(p.tone, priorTones.get(p.state)) }));
  const lineCount = src ? src.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
  const hasRecords = epochs.some((e) => e.rows.length > 0) || verifications.length > 0;
  const hasDeadEndsSection = sections.some((s) => /死路|dead/i.test(s.title));
  const hasFailures = rounds.some((r) => !PENDING_RE.test(r.result) && NEGATIVE_RE.test(r.result))
    || epochs.some((e) => e.rows.some((r) => r.failed)) || verifications.some(isVerifyFailure);
  return {
    meta, lineCount, hasRecords, hasDeadEndsSection, hasFailures,
    title: meta.title || "RSI 机制偏航透视报告",
    subtitle: meta.subtitle || "纯离线只读报告 · 会话即唯一控制面",
    status: meta.status || "观测中",
    statusTone: tone(meta.status_tone),
    championRef: meta.champion_ref || "未冻结",
    epoch: meta.epoch || "e1",
    lastProgress: meta.last_progress || (rounds.at(-1)?.id ?? "暂无轮次"),
    steers: tableObjs(sec(/约束|steer/i)).map((o) => ({ seq: o.seq || "#?", source: o.source || "本机人类发言", state: o.state || "待消化", tone: tone(o.tone, "green"), quote: o.quote || "", effect: o.effect || "" })),
    rounds,
    driftAlert: detectDriftAlert(rounds, lineCount, hasRecords),
    epochs,
    lineage: tableObjs(sec(/谱系|lineage/i)).map((o) => ({ id: o.id || "", parent: o.parent || "", label: o.label || o.id || "", state: o.state || "", tone: tone(o.tone) })),
    deadEnds: tableObjs(sec(/死路|dead/i)).map((o) => ({ title: o.title || "", badge: o.badge || "已记录", tone: tone(o.tone, "danger"), reason: o.reason || "", reopen: o.reopen || "" })),
    verifications, priors,
  };
}

const CSS = `
:root{--shell:#f4f4f1;--paper:#fff;--bg:#fafaf9;--ink:#37352f;--ink1:#171715;--ink2:rgba(55,53,47,.65);--ink3:rgba(55,53,47,.45);--line:rgba(55,53,47,.1);--blue:#2383e2;--green:#0f7b6c;--amber:#c47f17;--danger:#d94343;--purple:#84259c}
*{box-sizing:border-box}html,body{margin:0;background:var(--shell);color:var(--ink);font:14px/1.55 "Noto Sans SC",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.wrap{max-width:960px;margin:0 auto;padding:16px 14px 32px;display:flex;flex-direction:column;gap:12px}
.num{font-variant-numeric:tabular-nums}.mono{font:12.5px ui-monospace,Consolas,monospace}
.card{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px}
h1{margin:0;font-size:16px;color:var(--ink1)}h2{margin:0 0 8px;font-size:13.5px;color:var(--ink1)}.sub,.meta,.note{margin:0;font-size:12.5px;color:var(--ink2)}.meta{color:var(--ink3);font-size:12px}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}
.kpi-v{font-weight:600;color:var(--ink1)}
.chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:500;background:#f2f2ef;color:var(--ink2)}
.is-green{color:var(--green)}.chip.is-green{background:rgba(15,123,108,.1)}.is-amber{color:var(--amber)}.chip.is-amber{background:rgba(196,127,23,.12)}
.is-blue{color:var(--blue)}.chip.is-blue{background:rgba(35,131,226,.1)}.is-danger{color:var(--danger)}.chip.is-danger{background:rgba(217,67,67,.1)}.is-purple{color:var(--purple)}.chip.is-purple{background:rgba(132,37,156,.1)}
.item{border:1px solid var(--line);background:var(--bg);border-radius:7px;padding:8px 10px;margin-top:7px}
.alert{border-radius:7px;padding:8px 10px;margin-bottom:8px;font-size:12.5px;border:1px solid var(--line)}.alert.is-warn{background:rgba(196,127,23,.1);color:#7c4d08;border-color:rgba(196,127,23,.25)}.alert.is-ok{background:rgba(15,123,108,.09);color:#0b5d51;border-color:rgba(15,123,108,.2)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:6px}.cell{border:1px solid var(--line);background:var(--bg);border-radius:7px;padding:7px 8px;border-top:2px solid var(--ink3)}
.cell.lvl-arch{border-top-color:var(--blue)}.cell.lvl-ruler{border-top-color:var(--purple)}.cell.lvl-guard{border-top-color:var(--green)}
.epoch{border:1px solid var(--line);border-radius:7px;overflow:hidden;margin-top:8px}.epoch-h{background:var(--bg);padding:7px 10px;border-bottom:1px solid var(--line);font-size:12.5px}
table{width:100%;border-collapse:collapse;font-size:12.5px}th,td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:left}tr:last-child td{border-bottom:none}
th.n,td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}tr.is-champ{background:rgba(15,123,108,.045)}tr.is-rejected{color:var(--ink3)}
.tree{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:7px}.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;margin-right:6px}
@media(max-width:640px){.wrap{padding:10px}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.tree{grid-template-columns:1fr}thead{display:none}table,tbody,tr,td{display:block;width:100%}tr{padding:7px 10px;border-bottom:1px solid var(--line)}td{display:flex;justify-content:space-between;gap:10px;padding:2px 0;border:none;text-align:right;white-space:normal}td::before{content:attr(data-label);color:var(--ink3);text-align:left;flex-shrink:0}}
`;

export function renderEvolutionHtml(d) {
  const locked = countLockedSteers(d.steers);
  const steers = d.steers.map((s) => `<div class="item"><div class="row"><span class="mono">${esc(s.seq)} · ${esc(s.source)}</span><span class="chip is-${s.tone}">${esc(s.state)}</span></div><div>「${esc(s.quote)}」</div><div class="note">${esc(s.effect)}</div></div>`).join("") || `<div class="note">暂无记录。</div>`;
  const rounds = d.rounds.map((r) => `<div class="cell lvl-${r.lvl}"><div class="row meta"><span class="mono">${esc(r.id)}</span><span>${esc(r.epoch)}</span></div><strong>${esc(r.layer)}</strong><div class="note">${esc(r.note)}</div></div>`).join("") || `<div class="note">暂无轮次。</div>`;
  const epochs = d.epochs.map((ep) => `<div class="epoch"><div class="epoch-h row"><strong>${esc(ep.name)}</strong><span class="meta">${esc(ep.rule)}</span></div><table><thead><tr>${ep.cols.map((c, i) => `<th class="${i > 0 && i < ep.cols.length - 1 ? "n" : ""}">${esc(c)}</th>`).join("")}</tr></thead><tbody>${ep.rows.map((r) => `<tr class="${r.cls}">${r.cells.map((v, i) => `<td data-label="${esc(ep.cols[i] ?? "")}" class="${i === r.cells.length - 1 ? `is-${r.vTone}` : i > 0 ? "n" : ""}">${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`).join("") || `<div class="note">暂无棘轮数据。</div>`;
  const lineage = d.lineage.map((n) => `<div class="item"><div class="row"><span><span class="dot is-${n.tone}"></span><strong>${esc(n.label)}</strong></span>${n.state ? `<span class="chip is-${n.tone}">${esc(n.state)}</span>` : ""}</div><div class="meta">${n.parent ? `分叉自 ${esc(n.parent)}` : "主干起点"}</div></div>`).join("") || `<div class="note">暂无谱系节点。</div>`;
  const deads = d.deadEnds.map((x) => `<div class="item"><div class="row"><strong>${esc(x.title)}</strong><span class="chip is-${x.tone}">${esc(x.badge)}</span></div><div class="note">${esc(x.reason)}</div><div class="note">${esc(x.reopen)}</div></div>`).join("") || `<div class="note">暂无死路记录。</div>`;
  const verifies = d.verifications.map((v) => `<div class="item"><div class="row"><span>${esc(v.mutator)} → ${esc(v.judge)}</span><span class="chip is-${v.tone}">${esc(v.state)}</span></div><div class="note">${esc(v.detail)}</div></div>`).join("") || `<div class="note">暂无复验记录。</div>`;
  const clues = d.priors.filter((p) => p.state !== "常驻事实").length;
  const settled = d.priors.filter((p) => p.state === "已吸收" || p.state === "已证伪").length;
  const wrap = (text) => (text ?? "").split(/(\S{12})/u).filter(Boolean).map(esc).join("<wbr>");
  const priors = d.priors.length || d.meta.prior_refs ? `<section class="card">
<div class="row"><h2>6. 先验与外部线索消化追踪</h2>${clues ? `<span class="meta num">线索已结案 ${settled}/${clues}</span>` : ""}</div>
${d.meta.prior_refs ? `<div class="meta mono">${wrap(d.meta.prior_refs)}</div>` : ""}
${d.priors.map((p) => `<div class="item"><div class="row"><span class="mono">${wrap(p.id)} · ${wrap(p.source)}</span><span class="chip is-${p.tone}">${esc(p.state)}</span></div>
<div>${wrap(p.summary)}</div>${p.ref ? `<div class="note">${wrap(p.ref)}</div>` : ""}</div>`).join("")}</section>` : "";
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><meta name="generator" content="clowder-rsi-v4"><title>${esc(d.title)}</title><style>${CSS}</style></head><body><main class="wrap" id="v4-report-body">
<div class="card row meta"><span>RSI V4 离线纯透视报告 · 0 按钮 · 0 脚本 · 0 网络请求</span><span>会话即唯一控制面</span></div>
<section class="card"><div class="row"><h1>${esc(d.title)}</h1><span class="chip is-${d.statusTone}">${esc(d.status)}</span></div><p class="sub">${esc(d.subtitle)}</p><div class="kpis"><div><div class="meta">冻结基线</div><div class="kpi-v mono">${esc(d.championRef)}</div></div><div><div class="meta">尺子代际</div><div class="kpi-v num">${esc(d.epoch)}</div></div><div><div class="meta">只读约束</div><div class="kpi-v num">${locked} 条已锁尺</div></div><div><div class="meta">最近推进</div><div class="kpi-v num">${esc(d.lastProgress)}</div></div></div></section>
<section class="card"><h2>1. 会话纠偏锁尺追踪</h2>${steers}</section>
<section class="card"><h2>2. 改动层级光谱与同层内卷预警</h2><div class="alert is-${d.driftAlert.tone}"><strong>${esc(d.driftAlert.title)}</strong><div>${esc(d.driftAlert.body)}</div></div><div class="grid">${rounds}</div></section>
<section class="card"><h2>3. 分代多维棘轮（严禁跨代混比）</h2>${epochs}</section>
<section class="card"><h2>4. 分支谱系与死路地图</h2><div class="tree">${lineage}</div>${deads}</section>
<section class="card"><h2>5. 独立复验与剩余争议</h2>${verifies}</section>${priors}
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
  console.log(`${evidence} | 复查 ${review_at ? short(review_at) : "未填"} · ${schedule}${active}${prior_refs ? ` | 先验 ${short(prior_refs)}` : ""} | 反馈不代表达标`);
  const missingDeadEnds = !report.hasDeadEndsSection || (report.hasFailures && !report.deadEnds.length);
  if ((report.hasRecords && (!report.rounds.length || missingDeadEnds)) || report.lineCount > MAX_HOT_LEDGER_LINES) {
    console.log("[账本自修信号] 先补齐近 10～15 轮的 ## 轮次 滑动窗与仍生效的 ## 死路 公理，或将旧代归档至 rsi/archive/。");
  }
  const rows = report.verifications;
  const dated = rows.map((row) => row.time).filter(Boolean);
  const first = dated[0], last = dated.at(-1);
  const newestFirst = dated.length >= 2 && first.scale === last.scale && first.value > last.value;
  const recent = newestFirst ? rows.slice(0, 4) : rows.slice(-4);
  if (report.driftAlert.stagnant || (recent.length === 4 && recent.every(isVerifyFailure))) {
    console.log("[外环熔断信号] 立即停止同套路增量分支与零权重微簇空转，对照 prior_refs 回查未测主干先验，排查代理尺子权重失配与全局隐性退化，再切换主干机制或分桶探测真实权重。");
  }
}

export function runCli(args = process.argv.slice(2)) {
  let input = "rsi/evolution.md", output = "rsi/index.html";
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "-o" || args[i] === "--output") && args[i + 1]) output = args[++i];
    else if (!args[i].startsWith("-")) input = args[i];
  }
  if (args.includes("--review")) return reviewLedger(input);
  const report = parseEvolutionMarkdown(fs.readFileSync(input, "utf8"));
  const { tone, title, body } = report.driftAlert;
  if (tone !== "ok") console.error(title, body);
  const html = renderEvolutionHtml(report);
  writeFileAtomic(output, html);
  console.log(`rendered ${output} (${Buffer.byteLength(html, "utf8")} bytes)`);
  return { input, output, bytes: Buffer.byteLength(html, "utf8") };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
