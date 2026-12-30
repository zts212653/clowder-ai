import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { countLockedSteers, detectDriftAlert, parseEvolutionMarkdown, renderEvolutionHtml } from "./render_report.mjs";

const RENDER = path.join(path.dirname(fileURLToPath(import.meta.url)), "render_report.mjs");

function assertCleanHtml(html) {
  assert.match(html, /default-src 'none'/);
  assert.match(html, /<meta name="generator" content="clowder-rsi-v4">/);
  for (const tag of ["button", "input", "form", "select", "textarea", "script"]) {
    assert.doesNotMatch(html, new RegExp(`<${tag}\\b`, "i"));
  }
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']https?:\/\//i);
}

const OP_MD = `---
title: SQLite / HTTP 服务性能优化
subtitle: P99 延迟与冷启动耗时联合演进
status: 等待独立复验
status_tone: amber
champion_ref: git:9a4f2c1
epoch: e2
last_progress: R7
---
## 约束锁尺
| seq | source | state | tone | quote | effect |
| --- | --- | --- | --- | --- | --- |
| #14 | 本机人类发言 | 已锁入验收尺子 e2 | green | 4800 次随机请求全对 | 底线 吞吐 >= 1.00× |
| #21 | 本机人类发言 | 待下一轮切轨执行 | blue | 换实现路径正交路线 | R8 执行 |
## 轮次
| id | epoch | layer | result | note |
| --- | --- | --- | --- | --- |
| R5 | e2 | 同层调参 | 回退 | 吞吐退化 |
| R6 | e2 | 同层调参 | 回退 | 冷启动退化 |
| R7 | e2 | 同层调参 | 未晋级 | P99 延迟 1.015198× 但吞吐退化 |
## 棘轮
### e2（当前生效）
> 正确性 4800/4800 · 吞吐 >= 1.00×
| 候选 | 设备 P99 延迟 | 整进程吞吐 | 裁决 | role |
| --- | --- | --- | --- | --- |
| R4 基线 | 1.000000× | 1.000000× | 当前冠军 | champ |
| R7 双缓冲 | 1.015198× | 0.985838× | 保留矛盾证据·未晋级 | |
## 谱系
| id | parent | label | state | tone |
| --- | --- | --- | --- | --- |
| R4 | | champion git:9a4f2c1 | 当前冠军 | green |
| R7 | R4 | R7 研究分支 | 矛盾保留 | amber |
## 死路
| title | badge | tone | reason | reopen |
| --- | --- | --- | --- | --- |
| 连接池预热 | 已物理回退 | danger | 冷启动上升 | 稳态复用后再测 |
## 复验
| mutator | judge | state | tone | detail |
| --- | --- | --- | --- | --- |
| Worker A | Reviewer B | 已复验·驳回 | amber | 吞吐破底线 |
`;

test("renders 3 heterogeneous scenes cleanly with accurate locked count and tail stall alert", () => {
  const op = parseEvolutionMarkdown(OP_MD);
  assert.equal(op.driftAlert.tone, "ok"); // 3 rounds < 4 effective-eval threshold; layer tag no longer triggers
  assert.equal(countLockedSteers(op.steers), 1);
  const opHtml = renderEvolutionHtml(op);
  assertCleanHtml(opHtml);
  assert.match(opHtml, />1 条已锁尺</);
  assert.match(opHtml, /data-label="整进程吞吐"/);

  const perfHtml = renderEvolutionHtml(parseEvolutionMarkdown("---\ntitle: 工程防腐\n---\n## 轮次\n| id | layer | result |\n| --- | --- | --- |\n| R2 | 升尺子 | 晋级 |\n## 棘轮\n### e2\n| 样本 | 覆盖率 | 裁决 |\n| --- | --- | --- |\n| R4 | 6/6 | 晋级 |\n"));
  assertCleanHtml(perfHtml);
  assert.match(perfHtml, /6\/6/);

  const skillsHtml = renderEvolutionHtml(parseEvolutionMarkdown("---\ntitle: Skills 演化\n---\n## 复验\n| mutator | judge | state | tone | detail |\n| --- | --- | --- | --- | --- |\n| A | B | 待独立盲评 | blue | 无假百分比 |\n"));
  assertCleanHtml(skillsHtml);
  assert.match(skillsHtml, /待独立盲评/);
});

test("tail drift alert clears after arch switch and treats baseline as progress", () => {
  const f = (id, layer, result) => ({ id, layer, result });
  assert.equal(detectDriftAlert([f("R5", "调参", "回退"), f("R6", "调参", "回退"), f("R7", "换架构", "未晋级"), f("R8", "升尺子", "回退")]).tone, "warn");
  assert.equal(detectDriftAlert([f("R5", "调参", "回退"), f("R6", "调参", "回退"), f("R7", "调参", "未晋级"), f("R8", "换架构", "晋级"), { id: "R9", layer: "拆因", result: "判别完成", tests: "R8" }]).tone, "ok");
  assert.equal(detectDriftAlert([f("R1", "调参", "基线"), f("R2", "调参", "回退"), f("R3", "调参", "未晋级")]).tone, "ok");
});

test("escapes XSS, strips BOM, colors negative verdicts non-green, and writes atomic output via CLI", () => {
  const xssHtml = renderEvolutionHtml(parseEvolutionMarkdown("\uFEFF---\ntitle: <script>alert(1)</script>\nsubtitle: \"><img src=x onerror=alert(2)>\n---\n## 棘轮\n### e2\n| 候选 | 裁决 |\n| --- | --- |\n| A | 保留矛盾证据·未晋级 |\n| B | 未通过门禁 |\n| C | 物理回退 |\n| D | 新冠军晋级 |\n"));
  assertCleanHtml(xssHtml);
  assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(xssHtml, /class="is-amber">保留矛盾证据·未晋级</);
  assert.match(xssHtml, /class="is-danger">未通过门禁</);
  assert.match(xssHtml, /class="is-danger">物理回退</);
  assert.match(xssHtml, /class="is-green">新冠军晋级</);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-slim-"));
  const md = path.join(tmp, "evolution.md");
  const out = path.join(tmp, "index.html");
  try {
    fs.writeFileSync(md, OP_MD, "utf8");
    execFileSync(process.execPath, [RENDER, md, "-o", out], { stdio: "pipe" });
    assertCleanHtml(fs.readFileSync(out, "utf8"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("only a real gain ends a stalled tail and checks require real tests refs", () => {
  const mk = (id, layer, result, extra = {}) => ({ id, layer, result, ...extra });
  const win = mk("W1", "换架构", "晋级", { note: "尚未做单变量验证" });
  const sig = (...rows) => detectDriftAlert(rows).signal;
  // Invalid ablation/check attempts (interrupted / HTTP 400 / fake ID / missing tests / empty / pending / failed / trailing fail) never clear [赢后拆因].
  assert.match(sig(win), /^\[赢后拆因\]/);
  for (const bad of [
    mk("C1", "拆因", "中断", { tests: "W1" }),
    mk("C2", "拆因", "HTTP 400 拒收", { tests: "W1" }),
    mk("C3", "拆因", "判别完成", { tests: "NO_SUCH" }),
    mk("C4", "拆因", "判别完成"),
    mk("C5", "拆因", "", { tests: "W1" }),
    mk("C6", "拆因", "待晋级", { tests: "W1" }),
    mk("C7", "拆因", "失败", { tests: "W1" }),
    mk("F1", "调参", "未晋级"),
  ]) assert.match(sig(win, bad), /^\[赢后拆因\]/);
  assert.equal(sig(win, mk("C8", "拆因", "判别完成", { tests: "W1" })), "");
  assert.equal(sig(mk("第 5 轮", "换架构", "晋级"), mk("第 6 轮", "拆因", "判别完成", { tests: "第 5 轮" })), "");
  // Non-eval strings vs real numeric results; duplicate IDs do not forge 4-fail streaks; 拆因+晋级 counts as real breakthrough.
  const f = (id, result = "未晋级") => mk(id, "调参", result);
  assert.match(sig(f("F1", "未晋级 400 例"), f("F2", "未晋级 1.400×"), f("F3", "未晋级，未测PMU"), f("F4")), /^\[纠偏告警\]/);
  assert.equal(sig(f("F1"), f("F2"), f("F3"), f("P0", "待晋级")), "");
  assert.match(sig(mk("W2", "换架构", "晋级 400/400")), /^\[赢后拆因\]/);
  assert.equal(sig(f("DUP"), f("DUP"), f("DUP"), f("DUP")), "");
  // [纠偏告警] and [修尺校准] clear on linked 判别完成 (incl. A/A 校准) and re-arm on subsequent failures.
  const streak = [f("R1"), f("R2"), f("R3"), f("R4")];
  assert.equal(sig(...streak, mk("D1", "拆因", "判别完成", { tests: "R4" })), "");
  assert.match(sig(...streak, mk("D1", "拆因", "判别完成", { tests: "R4" }), f("R5")), /^\[换族\].*6 轮/);
  const div = (id) => mk(id, "调参", "未晋级", { proxy: "+8%", truth: "-1%" });
  assert.match(sig(div("X1"), f("X2"), div("X3")), /^\[修尺校准\]/);
  for (const mid of [f("X2"), div("X2")]) assert.equal(sig(div("X1"), mid, div("X3"), mk("DX", "升尺子", "判别完成 A/A 校准", { tests: "X3" })), "");
  for (const mid of [[], [f("X2")]]) assert.doesNotMatch(sig(div("X1"), ...mid, div("X3"), mk("DX", "升尺子", "判别完成 A/A 校准", { tests: "X3" }), div("X4")), /修尺校准/);
  const multi = detectDriftAlert([div("X1"), f("X2"), div("X3")].map((r) => ({ ...r, scope: "A" })).concat(Array.from({ length: 6 }, (_, i) => mk("B" + i, "升尺子", "判别完成", { scope: "B" }))));
  assert.deepEqual(multi.signals.map((s) => s.split(" ", 2)), [["[换族]", "B"], ["[修尺校准]", "A"]]);
  const winThenWin = [mk("W0", "换架构", "晋级"), ...streak, mk("W9", "拆因", "晋级")];
  assert.equal(sig(...winThenWin), "");
  assert.match(renderEvolutionHtml(parseEvolutionMarkdown("## 轮次\n| id | layer | result |\n| --- | --- | --- |\n" + winThenWin.map((r) => `| ${r.id} | ${r.layer} | ${r.result} |\n`).join(""))), /2 次突破/);
  const bloated = parseEvolutionMarkdown(`---\ntitle: 定长热窗\n---\n## 轮次\n| id | layer | result | tests |\n| --- | --- | --- | --- |\n| R1 | 拆因 | 判别完成 | R0 |\n${"\n".repeat(255)}`);
  assert.match(bloated.driftAlert.title, /账本膨胀/);
});

test("scoped interleavings are deterministic and missing scope pauses drift", () => {
  const mk = (scope, id, result) => ({ id, scope, layer: "调参", result, note: "" });
  const permute = (queues, check) => {
    const idx = queues.map(() => 0), buf = [], total = queues.reduce((s, q) => s + q.length, 0);
    let n = 0;
    const walk = () => {
      if (buf.length === total) { n++; check(buf); return; }
      for (let s = 0; s < queues.length; s++) if (idx[s] < queues[s].length) {
        buf.push(queues[s][idx[s]++]); walk(); buf.pop(); idx[s]--;
      }
    };
    walk();
    return n;
  };
  const q5 = [["A", 4], ["B", 2], ["C", 2], ["D", 1], ["E", 1]].map(([s, k]) => Array.from({ length: k }, (_, i) => mk(s, `${s}${i + 1}`, s === "B" && i === 1 ? "晋级" : "未晋级")));
  const want5 = detectDriftAlert(q5.flat()).signal;
  assert.match(want5, /^\[赢后拆因\] B /);
  assert.equal(permute(q5, (b) => assert.equal(detectDriftAlert(b).signal, want5)), 37800);
  const q2 = ["B", "A"].map((s) => Array.from({ length: 4 }, (_, i) => mk(s, `${s}${i + 1}`, "未晋级")));
  // 9!/(4!*5!) = 126 with 1 extra fail in A (deterministic by fail count then scope name).
  q2[1].push(mk("A", "A5", "未晋级"));
  const want2 = detectDriftAlert(q2.flat()).signal;
  assert.match(want2, /^\[纠偏告警\] A /);
  assert.equal(permute(q2, (b) => assert.equal(detectDriftAlert(b).signal, want2)), 126);
  const noScope = parseEvolutionMarkdown("## 轮次\n| id | result |\n| --- | --- |\n| R1 | 未晋级 |\n## 棘轮\n### 组\n| 题目 | 裁决 |\n| --- | --- |\n| 题A | 未晋级 |\n| 题B | 未晋级 |\n");
  assert.equal(noScope.driftAlert.missingScope, true);
  assert.equal(noScope.driftAlert.signal, "");
  // Single-target with two unsealed epochs (e1 & e2) must still emit [纠偏告警], not missingScope.
  const twoEp = parseEvolutionMarkdown("## 轮次\n| id | result |\n| --- | --- |\n| R1 | 未晋级 |\n| R2 | 未晋级 |\n| R3 | 未晋级 |\n| R4 | 未晋级 |\n## 棘轮\n### e1\n| c | 裁决 |\n| --- | --- |\n| a | 未晋级 |\n### e2\n| c | 裁决 |\n| --- | --- |\n| b | 未晋级 |\n");
  assert.equal(twoEp.driftAlert.missingScope, false);
  assert.match(twoEp.driftAlert.signal, /^\[纠偏告警\]/);
  // Exact spaced ID (#5 Bessel U59) clears [赢后拆因] across all 15,120 interleavings.
  const qSpace = [["A", ["A1", "A2", "A3", "A4"].map((id) => mk("A", id, "未晋级"))], ["B", [mk("B", "#5 Bessel U59", "晋级"), { ...mk("B", "#6", "判别完成"), layer: "拆因", tests: "#5 Bessel U59" }]]].map(([, r]) => r);
  const wantSpace = detectDriftAlert(qSpace.flat()).signal;
  assert.match(wantSpace, /^\[纠偏告警\] A /);
  permute(qSpace, (b) => assert.equal(detectDriftAlert(b).signal, wantSpace));
});

test("empty rounds stay unknown alongside verification and the 200-line warning", () => {
  assert.equal(parseEvolutionMarkdown("---\nlast_progress: PR #42 reviewed\n---\n").lastProgress, "PR #42 reviewed");
  const d = parseEvolutionMarkdown("---\nchampion_ref: RLSE #51\nsubtitle: Bessel #90\nstatus: RLSE #51 晋级\nstatus_tone: amber # green | amber\n---\n");
  assert.deepEqual([d.championRef, d.subtitle, d.status, d.statusTone], ["RLSE #51", "Bessel #90", "RLSE #51 晋级", "amber"]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-review-"));
  const md = path.join(tmp, "evolution.md"), out = path.join(tmp, "report.html");
  try {
    const render = (src) => {
      fs.writeFileSync(md, src);
      const run = spawnSync(process.execPath, [RENDER, md, "-o", out], { encoding: "utf8" });
      assert.equal(run.status, 0);
      assert.match(run.stdout, /^rendered /);
      return run.stderr;
    };
    const rounds = "## 轮次\n| id | result |\n| --- | --- |\n";
    const ok = rounds + "| R1 | 基线 |\n" + "x\n".repeat(196);
    assert.equal(render(ok.replaceAll("\n", "\r\n")), "");
    assert.equal(render(ok.trimEnd()), "");
    assert.match(render(ok + "x"), /201/);
    assert.match(render(rounds), /未知/);
    const warnings = render("## 复验\n| state | detail |\n| --- | --- |\n| 待复验 | 冷启动重测 |\n" + "\n".repeat(197));
    assert.match(warnings, /未知/);
    assert.match(warnings, /201/);
    assert.match(fs.readFileSync(out, "utf8"), /冷启动重测/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("review reads only the selected topic ledger, without rendering or renewing it", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-pr-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const md = path.join(cwd, "review notes.md");
  const review = (header, topic = "A", body = "") => {
    const src = `\uFEFF---  \n${header}\n---  \n${body}`.replaceAll("\n", "\r\n");
    if (header) fs.writeFileSync(md, src);
    const run = spawnSync(process.execPath, [RENDER, "--review", md], {
      cwd, encoding: "utf8", env: { ...process.env, CLOWDER_TOPIC_ID: topic },
    });
    assert.equal(run.status, 0);
    assert.equal(run.stderr, "");
    if (header) assert.equal(fs.readFileSync(md, "utf8"), src);
    return run.stdout.trim();
  };
  assert.equal(review(""), "");
  const pr = `last_progress: PR #2659 待复验
topic_id: "A" # owner
evidence_at: 2025-01-01T08:00:00+08:00
evidence_ref: #2659
review_at: 2025-01-01T01:00:00Z`;
  const empty = "topic_id: A\nevidence_at:\nreview_at: 2025-01-01T01:00:00Z";
  assert.equal(review(pr, ""), "");
  assert.equal(review(empty, "B"), "");
  assert.equal(review(pr.replace("topic_id:", "other:")), "");
  for (const owner of ["A", "B"]) assert.equal(review(pr + "\nTopic_ID: " + owner), "");
  assert.match(review(pr), /^实证 .*\+08:00.*#2659.*PR #2659 待复验.*01:00:00Z.*到期.*核因.*反馈不代表达标$/);
  assert.match(review(empty), /暂无有效实证.*到期.*核因/);
  for (const at of ["", "2025-02-30T00:00:00Z", "2025-01-01T08:00:00", "2999-01-01T00:00:00Z"]) {
    assert.match(review(pr.replace("2025-01-01T08:00:00+08:00", at)), /暂无有效实证.*到期/);
  }
  assert.match(review(pr.replace("2025-01-01T01", "2999-01-01T01")), /未到期/);
  assert.match(review(pr.replace("01:00:00Z", "00:00:00Z")), /请核对/);
  const signals = (body) => review(pr, "A", body).split(/\r?\n/).slice(1).map((line) => line.split(" ")[0]);
  const repair = "[账本自修信号]", ablate = "[赢后拆因]", drift = "[纠偏告警]";
  const rounds = "## 轮次\n| id | result |\n| --- | --- |\n| R1 | 基线 |\n";
  const deltas = rounds.replace("result |", "result | proxy_delta | truth_delta |")
    .replace("--- | --- |", "--- | --- | --- | --- |").replace("基线 |", "基线 | +1% | +2% |");
  assert.equal(review(pr + "\nbaseline: 0\ncurrent: 2\ntarget: 4", "A", deltas), review(pr, "A", rounds));
  const emptyDead = "## 死路\n| title | reason |\n| --- | --- |\n";
  assert.deepEqual(signals(rounds + emptyDead + "| 旧路 | " + "长".repeat(401) + " |"), [repair]);
  const dead = emptyDead + "| 预热 | 启动变慢 |\n";
  assert.deepEqual(signals(rounds + emptyDead + "| " + "长".repeat(401) + " | 原因 |"), [repair]);
  const ratchet = "## 棘轮\n### e1\n| 候选 | 裁决 |\n| --- | --- |\n| R1 | 当前冠军 |\n";
  const verify = "## 复验\n| state | detail |\n| --- | --- |\n";
  const three = "| 未晋级 | |\n| 已复验 | 未刷新新冠军 |\n| 未刷新 | |\n";
  const four = three + "| 已复验 | 保留旧基线 |\n";
  const pending = "| 待复验 | 上轮未晋级，本轮重测 |";
  assert.deepEqual(signals(rounds + ratchet + emptyDead), []);
  assert.deepEqual(signals(rounds + ratchet), [repair]);
  assert.deepEqual(signals(rounds + ratchet + "| 回退方案 | 当前冠军 |\n" + emptyDead), []);
  assert.deepEqual(signals(rounds + ratchet + "| R2 | 失败 |\n" + emptyDead), [repair]);
  assert.deepEqual(signals(rounds + "| R2 | 未晋级 |\n" + ratchet + emptyDead), [repair]);
  assert.deepEqual(signals(rounds + emptyDead + verify + "| 已复验·驳回 | |"), [repair]);
  assert.deepEqual(signals(rounds + emptyDead + verify + pending), []);
  assert.deepEqual(signals(dead + ratchet), [repair]);
  assert.deepEqual(signals(rounds + verify + three), [repair]);
  assert.deepEqual(signals(rounds + "| R2 | 未晋级 |\n"), [repair]);
  assert.deepEqual(signals(rounds + dead + ratchet + "\n".repeat(200)), [repair]);
  assert.deepEqual(signals(OP_MD.slice(OP_MD.indexOf("## 约束锁尺"))), ["[先查真值规则]"]);
  const complete = rounds + dead + verify;
  for (const key of ["EndlessGoal: 旧目标", "endlessgoal:", "endlessgoal: A\nEndlessGoal: B", "endless_goal: A"]) {
    const output = review(pr + "\n" + key, "A", complete);
    assert.match(output, /^\[账本自修信号\].*endlessgoal.*顶栏/m);
  }
  const combined = review(pr + "\nendlessgoal: A", "A", rounds + "\n".repeat(200));
  assert.equal(combined.split(repair).length, 2);
  assert.match(combined, /^\[账本自修信号\].*死路.*endlessgoal/m);
  assert.deepEqual(signals(complete + three), []);
  assert.deepEqual(signals(complete + four), []);
  const roundRows = (rows) => "## 轮次\n| id | layer | result | tests |\n| --- | --- | --- | --- |\n" + rows.map(([layer, result, tests = ""], i) => `| R${i + 1} | ${layer} | ${result} | ${tests} |\n`).join("");
  assert.deepEqual(signals(roundRows([["调参", "未晋级"], ["换架构", "未晋级"], ["升尺子", "未晋级"], ["调参", "回退"]]) + dead), [drift]);
  assert.deepEqual(signals(roundRows([["调参", "未晋级"], ["换架构", "晋级"]]) + dead), [ablate]);
  assert.deepEqual(signals(roundRows([["调参", "未晋级"], ["换架构", "晋级"], ["拆因", "判别完成", "R2"]]) + dead), []);
  const withPrior = pr + "\nprior_refs: docs/priors.md#shared, docs/more.md";
  assert.match(review(withPrior), / \| 先验 docs\/priors\.md#shared, docs\/more\.md \| 反馈不代表达标$/);
  for (const prior of ["", "prior_refs:", "prior_refs:   ", "prior_refs: a\nprior_refs: b"]) {
    assert.equal(review(prior ? pr + "\n" + prior : pr), review(pr));
  }
  const states = ["常驻事实", "待实测", "验证中", "已吸收", "已证伪"];
  const header = "## 先验与线索\n| id | source | state | tone | summary | ref |\n| --- | --- | --- | --- | --- | --- |\n";
  const entries = states.map((state, i) =>
    `| P${i} | 资料 | ${state} | | <script> | docs/${"a".repeat(120)} |\n`);
  const priors = header + entries.join("");
  const render = (body) => renderEvolutionHtml(parseEvolutionMarkdown(body));
  assert.doesNotMatch(render(OP_MD), /先验与外部线索/);
  assert.match(render(`---\n${withPrior}\n---\n`).replaceAll("<wbr>", ""), /docs\/priors\.md#shared/);
  const html = render(`---\n${withPrior}\n---\n${priors}`);
  assertCleanHtml(html);
  assert.match(html, /已结案 2\/4/);
  assert.match(html, /&lt;script&gt;/);
  for (const state of states) assert.ok(html.includes(state));
  assert.deepEqual(signals(priors), []);
  assert.deepEqual(signals(rounds + ratchet + emptyDead + priors), []);
  const summary = review(withPrior, "A", priors + entries[0].replace("P0", "P5"));
  assert.match(summary, /常驻事实 P0 \(docs\/a+…\)、P5 \(docs\/a+…\) \| 待实测 P1 \| 验证中 P2 \| 先验 docs\/priors\.md#shared, docs\/more\.md \| 反馈不代表达标$/);
  assert.doesNotMatch(summary, /P3|P4/);
  assert.match(review(pr, "A", priors + ["P5", "P6", "P7"].map((id) => entries[0].replace("P0", id)).join("")), /常驻事实 P0、P5、P6、P7 \| 待实测 P1/);
  assert.equal(review(withPrior, "A", header + entries.slice(3).join("")), review(withPrior));
  assert.match(review(pr, "A", priors), /待实测 P1.*验证中 P2/);
  assert.deepEqual(signals(verify + four), [repair]);
  const rows = ["晋级新基线", "通过，保留 baseline-3", "通过，保留 #3", "通过，保留 v1", "保留旧版本"];
  const dated = rows.map((state, i) => "| " + state + " | 2026-01-01T10:0" + i + ":00Z |\n");
  assert.deepEqual(signals(complete + dated.join("")), []);
  const rejected = "| 已复验·驳回 | |\n| 已复验 | 破底线 |\n| 回退 | |\n| 未通过 | |\n";
  assert.deepEqual(signals(complete + rejected), []);
  for (const row of ["| 晋级 | 原方案未晋级 |", "| 待复验 | |", pending, "| 待独立盲评 | 上轮失败 |"]) {
    assert.deepEqual(signals(complete + four + row + "\n" + three), []);
  }
  assert.deepEqual(fs.readdirSync(cwd), [path.basename(md)]);
});

test("missing rounds warn with sliding-window hint only when records exist", () => {
  for (const [name, md, expect] of [
    ["ratchet", "## 棘轮\n### e2\n| 候选 | 裁决 |\n| --- | --- |\n| R1 | 当前冠军 |\n", true],
    ["verification", "## 复验\n| state | detail |\n| --- | --- |\n| 待复验 | 冷启动重测 |\n", true],
    ["empty epoch", "## 棘轮\n### e1\n| 候选 | 裁决 |\n| --- | --- |\n", false],
  ]) assert.equal(/每个活跃 scope.*6/.test(parseEvolutionMarkdown(md).driftAlert.body), expect, name);
});

const board = md => renderEvolutionHtml(parseEvolutionMarkdown(md));

test("ratchet checks whole columns, including a numeric last column and mixed prose", () => {
  const prose = "在相同条件下独立复验。".repeat(25);
  const html = board(`## 棘轮
### 分组
| 方案 | 说明 | 排名 | status | 吞吐 |
| --- | --- | --- | --- | --- |
| 主线 | 1.0× | 12 / 300 | 1 | +3.2% |
| 分支 | ${prose} | — | 2 | 6/6 |
| 对照 | 暂缓 | 第12名 | 3 | N/A |
### e1 已封存
| 候选 | 裁决 |
| --- | --- |
| A | 未晋级 |`);
  assert.match(html, /overflow-x:\s*auto/);
  assert.match(html, /class="col-long">1\.0×</);
  assert.ok(html.includes(prose));
  assert.match(html, /class="n">12 \/ 300</);
  assert.match(html, /class="n">6\/6</);
  assert.doesNotMatch(html, /class="n">1</);
  assert.match(html, /<details><summary>e1 已封存/);
});

test("progress respects units, zero and descending targets, no inferred aggregate", () => {
  const render = (a, b, c) => board(`---\nmetric: <script>\nbaseline: ${a}\ncurrent: ${b}\ntarget: ${c}\n---\n`);
  const html = render("0%", "20%", "80%");
  assertCleanHtml(html);
  assert.match(html, /累计净变化 \+20 个百分点/);
  assert.match(html, /aria-valuenow="25\.0"/);
  assert.match(render("10ms", "7ms", "4ms"), /aria-valuenow="50\.0"/);
  assert.match(render("1×", "3×", "2×"), /aria-valuenow="100\.0"/);
  for (const target of ["", "1×", "3%", "NaN"]) {
    assert.doesNotMatch(render("1×", "2×", target), /role="meter"|<svg/);
  }
  assert.doesNotMatch(board(OP_MD), /role="meter"/);
});

test("old notes stay unattributed, explicit deltas and verdicts drive the same visible journey", () => {
  assert.match(board(OP_MD), /<mark>1\.015198×<\/mark>/);
  const head = "## 轮次\n| id | epoch | layer | result | note | proxy_delta | truth_delta |\n| --- | --- | --- | --- | --- | --- | --- |\n";
  const gain = "| R1 | e1 | 换架构 | 新冠军 | 合并 | +3% | +2% |\n";
  const html = board(head + gain + `| R2 | e1 | 调参 | 未晋级 | 拆分 | +4% | -1% |
| R3 | e1 | 调参 | 证伪 | 重排 | 0 | -2% |
| R4 | e1 | 调参 | 晋级待复验<script> | 重测 | <script> | 未测 |`);
  assertCleanHtml(html);
  assert.doesNotMatch(html, /https?:\/\/|<details[^>]* open/);
  assert.match(html, /R4[\s\S]*?晋级待复验&lt;script&gt;/);
  const win = board(head + gain.replace("新冠军", "新冠军<script>"));
  assertCleanHtml(win);
  assert.match(win, /is-green">新冠军&lt;script&gt;/);
  assert.match(win, /class="traj-win is-green"[^>]*title="e1 · R1 · \+2%"/);
  assert.match(html, /共 4 轮 · 1 次突破 · 代理虚高 1 轮/);
  assert.match(html, /is-green">新冠军/);
  assert.match(html, /\+4%<.*-1%<[\s\S]*?is-amber">本地改善，真实未进 · 未晋级/);
  assert.match(html, /is-danger">证伪/);
  assert.match(html, /is-blue">晋级待复验/);
  assert.equal(board(head + gain).match(/class="traj-win /g).length, 1);
  const comparison = board(head + "| R8 | e1 | 调参 | 未晋级 | 拆分 | +3% | 0% |\n| R9 | e1 | 调参 | 未晋级 | 重排 | 0% | 0% |");
  assert.match(comparison, /<svg class="traj-bg"/);
  assert.equal((comparison.match(/class="traj-y"/g) || []).length, 1);
  assert.match(comparison, /0 次突破.*代理虚高 1 轮/);
  assert.match(comparison, /class="round is-diverged"/);
  const stalled = board(head + gain + "| R | e1 | 调参 | 未晋级 | 重排 | +1% | 0 |\n".repeat(15));
  assert.equal(stalled.match(/class="traj-win /g).length, 1);
  assert.match(stalled, /class="chip is-amber">此后已记录 15 轮未突破/);
  assert.match(stalled, /本地代理 Δ.*真实目标 Δ/);
  assert.match(stalled, /<details><summary>更早 8 轮/);
});

test("breakthrough timeline keeps all winners across mixed units and epochs", () => {
  const rows = Array.from({ length: 14 }, (_, i) => `| R${i} | ${i < 6 ? "e1" : "e2"} | 新冠军 | +${i}ms |`).join("\n");
  for (const data of [rows, rows.replace("13ms", "13%")]) {
    const html = board("## 轮次\n| id | epoch | result | truth_delta |\n|---|---|---|---|\n" + data);
    assertCleanHtml(html);
    assert.equal(html.match(/class="traj-win /g).length, 13);
    assert.match(html, /title="e1 · R1 · \+1ms"/);
    assert.match(html, /title="e2 · R13 · /);
    assert.match(html, /class="traj-lbl"[^>]*>e2</);
    assert.match(html, /<span><i class="dot is-green"><\/i>突破<\/span>/);
  }
});

test("date timeline draws aligned daily round bars, isolates history wins and shares trend colors", () => {
  const md = `## 历史突破
| date | id | scope | truth_delta | note |
|---|---|---|---|---|
| 2026-12-24 | R0 | Alpha | +1.0 | 早期 |
| 2026-12-26 | R1 | Alpha | +2.0 | 重复应去重 |
## 轮次
| id | date | epoch | scope | layer | result | tests | proxy_delta | truth_delta |
|---|---|---|---|---|---|---|---|---|
| R1 | 2026-12-26 | e1 | Alpha | 换架构 | 晋级 | — | +2 | +2 |
| R2 | 2026-12-26 | e1 | Alpha | 拆因 | 判别完成 | R1 | +1 | 0 |
| R3 | 2026-12-28 | e1 | Beta | 调参 | 未晋级 | 未过 | 0 | 0 |
| R4 | 2026-12-28 | e1 | Beta | 调参 | 未晋级 | 未过 | 0 | 0 |
| R5 | 2026-12-28 | e1 | Beta | 调参 | 未晋级 | 未过 | 0 | 0 |
| R6 | 2026-12-28 | e1 | Beta | 调参 | 未晋级 | 未过 | 0 | 0 |
## 棘轮
### 排名
| 日期 | Alpha | Beta |
|---|---|---|
| 12-24 | 10 | 20 |
| 12-28 | 5 | 15 |`;
  const report = parseEvolutionMarkdown(md);
  assert.doesNotMatch(report.driftAlert.signal, /赢后拆因/);
  const html = renderEvolutionHtml(report);
  assertCleanHtml(html);
  assert.match(html, /突破（与下方同色）/);
  assert.match(html, /每日已记录轮次/);
  assert.equal((html.match(/class="traj-win /g) || []).length, 2);
  assert.match(html, /class="traj-win is-blue"[^>]*title="2026-12-24 · R0/);
  assert.match(html, /<b>2轮<\/b><i style="height:14px"><\/i>/);
  assert.match(html, /<b>4轮<\/b><i style="height:28px"><\/i>/);
  assert.match(html, /<b>无记录<\/b><s><\/s>/);
  assert.match(html, /style="text-anchor:start"/);
  assert.match(html, /style="text-anchor:end"/);
});

test("short dates resolve by distinct natural day across trend tables", () => {
  const trend = year => `| date | HTTP |\n|---|---|\n| ${year}-12-30 | 10 |\n`;
  const render = year => board(`## 棘轮\n### A\n${trend(2026)}### B\n${trend(year)}## 轮次\n| id | date | result |\n|---|---|---|\n| R1 | 12-30 | 晋级 |`);
  assert.match(render(2026), /class="traj-bar-box"/);
  assert.doesNotMatch(render(2025), /class="traj-bar-box"/);
});

test("undated rounds center wins and sample labels without dropping cells", () => {
  const render = n => board("## 轮次\n| id | result |\n|---|---|\n" + Array.from({ length: n }, (_, i) => `| R${i + 1} A&B | 晋级 |`).join("\n"));
  assert.match(render(1), /class="traj-win [^"]+" style="left:50\.00%/);
  assert.deepEqual([...render(2).matchAll(/class="traj-win [^"]+" style="left:([\d.]+)%/g)].map(m => m[1]), ["25.00", "75.00"]);
  const cells = [...render(40).matchAll(/<div title="(R\d+) A&amp;B"><span>([^<]*)<\/span>/g)];
  assert.equal(cells.length, 40);
  const labels = cells.map(m => m[2]).filter(Boolean);
  assert.ok(labels.length <= 11 && labels[0] === "R1" && labels.at(-1) === "R40");
});

test("undated rounds with dated history and ambiguous year crossings fall back safely", () => {
  const mixed = board("## 历史突破\n| date | id | scope | truth_delta | note |\n|---|---|---|---|---|\n| 2026-12-24 | R0 | S | +1 | 早期 |\n## 轮次\n| id | epoch | result |\n|---|---|---|\n| R1 | e1 | 未晋级 |\n| R2 | e1 | 未晋级 |");
  assert.doesNotMatch(mixed, /每日已记录轮次|class="traj-bar-box"/);
  const cross = "## 轮次\n| id | epoch | result |\n|---|---|---|\n| R0 | e1 12-30 | 基线 |\n| R1 | e1 12-31 | 晋级 |\n| R2 | e2 01-01 | 未晋级 |";
  const resolved = board(`---\nevidence_at: 2027-01-01T12:00:00+08:00\n---\n${cross}`);
  assert.match(resolved, /每日已记录轮次/);
  assert.equal((resolved.match(/class="traj-bar-box"/g) || []).length, 3);
  assert.match(resolved, /此后已记录 1 轮未突破/);
  assert.doesNotMatch(resolved, /最新轮刚突破/);
  for (const fallback of [board(cross), board(`---\nevidence_at: 2026-12-31T12:00:00+08:00\n---\n${cross}`)]) {
    assert.doesNotMatch(fallback, /每日已记录轮次|class="traj-bar-box"|最新轮刚突破/);
    assert.match(fallback, /此后已记录 1 轮未突破/);
  }
  const explicit = board("---\nevidence_at: 2027-01-03T12:00:00+08:00\n---\n## 轮次\n| id | date | epoch | result |\n|---|---|---|---|\n| R1 | 01-02 | 2027-01-01 | 晋级 |\n| R2 | 01-03 | 2027-01-01 | 未晋级 |");
  assert.equal((explicit.match(/<b>1轮<\/b>/g) || []).length, 2);
  assert.doesNotMatch(explicit, /<span>01-01<\/span>|<b>2轮<\/b>/);
  const days30 = Array.from({ length: 30 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`).filter((_, i) => i % 3 !== 1);
  const r30 = board(`---\nevidence_at: 2026-12-30T12:00:00+08:00\n---\n## 轮次\n| id | date | result |\n|---|---|---|\n` + days30.map((d, i) => `| R${i} | ${d} | ${i % 7 === 0 ? "晋级" : "未晋级"} |`).join("\n"));
  assert.equal((r30.match(/class="traj-bar-box"/g) || []).length, 30);
  assert.ok((r30.match(/<span>\d\d-\d\d<\/span>/g) || []).length <= 11);
  assert.doesNotMatch(r30, /<b>无记录<\/b>/);
});

test("daily ranks share dates, invert locally and preserve gaps, estimates and raw data", () => {
  const html = board(`## 棘轮
### 排名
> 目标 #3
| 日期 | A | B<script> | C |
|---|---|---|---|
| 2026-12-26 | 第6名 | #103 | — |
| 2026-12-27 | #4 | N/A | #99 |
| 2026-12-29 | #5 | ~105 / 663 (80.99) | #90 / 812 (79.75) |`);
  assertCleanHtml(html);
  const charts = [...html.matchAll(/<svg[^>]*>[\s\S]*?<\/svg>/g)].map(m => m[0]);
  assert.equal(charts.length, 3);
  assert.equal(charts.filter(c => c.includes("目标 #3")).length, 1);
  const [[, x0, y0], [, x1, y1], [, x2]] = [...charts[0].matchAll(/<circle cx="([^"]+)" cy="([^"]+)"/g)];
  assert.ok(+y1 < +y0 && +x1 - +x0 < +x2 - +x1);
  const firstLabel = charts[0].match(/<text [^>]*y="([^"]+)">#6<\/text>/);
  assert.ok(+firstLabel[1] > +y0, "首段向上时，起点标签应在圆点下方");
  assert.match(charts[1], /<path [^>]*stroke-dasharray=.*<circle [^>]*stroke-dasharray=/s);
  assert.match(html, /~#105 · 80\.99/);
  assert.equal(charts[2].match(/<circle/g).length, 2);
  assert.match(html, /<details><summary>查看明细表 · 3 天<\/summary><table>[\s\S]*~105 \/ 663 \(80\.99\)/);
});

test("single metric trends cover latency, flat values, invalid dates and plain table fallback", () => {
  for (const [name, rows, expected] of [
    ["P99 latency", "| 2026-12-28 | 120ms |\n| 2026-12-29 | 98ms |", /is-green">-22ms/],
    ["P99 latency", "| 2026-12-27 | 112ms |\n| 2026-12-29 | 105ms |", /较上次 -7ms/],
    ["通过率", "| bad | 98.5% |\n| 2026-02-30 | 98.5% |", />0 百分点</],
    ["通过率", "| 2026-12-28 | 0% |", /查看明细表 · 1 天/],
  ]) {
    const html = board(`## 棘轮\n### ${name}\n| day | HTTP |\n|---|---|\n${rows}`);
    assertCleanHtml(html);
    assert.match(html, /<svg/);
    assert.match(html, expected);
    assert.doesNotMatch(html, /NaN|Infinity/);
  }
  for (const col of ["裁决", "HTTP"]) {
    const value = col === "裁决" ? "1" : "-";
    assert.doesNotMatch(board(`## 棘轮\n### e1\n| date | ${col} |\n|---|---|\n| d | ${value} |`), /<svg/);
  }
});

test("the daily summary precedes the log, compares adjacent readings and hides empty deltas", () => {
  const html = board(`---
champion_ref: git:a/b / snap:c
status: 一段足够长的状态说明，避免和标题挤在同一行
---
## 棘轮
### e1
| 名称 | 分 |
|---|---|
| A | ~105 / 663 |
### 每日排名
> lower_is_better · 目标 #3
| 日期 | A |
|---|---|
| 2026-12-24 | #89 |
| 2026-12-28 | #106 |
| 2026-12-29 | #90 |
## 轮次
| id | result |
|---|---|
| R1 | 未晋级 |`);
  assertCleanHtml(html);
  assert.match(html, /每日排名[\s\S]*排名越靠前越好[\s\S]*较前日 ↑16[\s\S]*逐轮损益[\s\S]*分代多维棘轮/);
  assert.match(html, /<svg[^>]*><title>每日排名 · A · 排名越靠前越好<\/title>/);
  assert.doesNotMatch(html, /越低越好|lower_is_better|本地代理 Δ|真实目标 Δ|data-label="本地代理"/);
  assert.match(html, /class="n">~105 \/ 663/);
  assert.match(html, /git:a\/b<\/span><span[^>]*>snap:c/);
  const latency = board("## 棘轮\n### P99\n> lower_is_better 目标 100ms\n| date | HTTP |\n|---|---|\n| 2026-12-29 | 120ms |");
  assert.match(latency, /<svg[^>]*><title>P99 · HTTP · 越低越好<\/title>/);
  assert.match(latency, /越低越好[\s\S]*<text [^>]*>目标 100ms<\/text>/);
  assert.doesNotMatch(board("## 轮次"), /class="card trends"/);
});

test("daily rank changes distinguish missing and consecutive observations", () => {
  const days = "## 棘轮\n### 排名\n| 日期 | A |\n|---|---|\n| 2026-12-26 | #97 |\n| 2026-12-27 | #102 |\n| 2026-12-28 | — |\n| 2026-12-29 | #90 |";
  const gap = board(days);
  assert.match(gap, /较上次 ↑12/);
  assert.doesNotMatch(gap, /较前日/);
  assert.match(board(days.replace("—", "#106")), /较前日 ↑16/);
});

test("two named runs show compact percentage changes and nearby targets on flat series", () => {
  const html = board(`## 棘轮
### 比率
> higher_is_better · 目标 90%
| 日期 | 定位正例 | 有效设备比 |
|---|---|---|
| 12-29 e0 | 86.36% | 12.53% |
| 12-29 R1 | 86.36% | 24.89% |`);
  assert.match(html, /\+12\.36 百分点/);
  assert.doesNotMatch(html, /较上次|较前日/);
  assert.match(html, /查看明细表 · 2 条/);
  const charts = [...html.matchAll(/<svg[^>]*>[\s\S]*?<\/svg>/g)];
  assert.match(charts[0][0], /目标 90%/);
  assert.doesNotMatch(charts[1][0], /目标 90%/);
});

test("review distinguishes reaching a target from renewing a saturated winner", () => {
  const readAlert = (rows, metric = "baseline: 0%\ncurrent: 100%\ntarget: 100%") =>
    parseEvolutionMarkdown(`---\n${metric}\n---\n## 轮次\n| id | result | truth_delta |\n|---|---|---|\n${rows}`).driftAlert;
  const first = "| R1 | 晋级 | +10% |\n";
  for (const wins of ["WFZ", "WZFW", "WWFZ"]) {
    const rows = [...wins].map((v, i) => `| R${i} | ${v === "F" ? "未晋级" : "晋级"} | ${v === "Z" ? "0%" : ""} |`).join("\n");
    assert.deepEqual(readAlert(rows, "current: 105%\ntarget: 100%").signals.map((s) => s.split(" ")[0]), ["[修尺校准]"]);
  }
  assert.match(readAlert(first).signal, /^\[赢后拆因\]/);
  assert.match(readAlert(first + "| R2 | 晋级新冠军 | 0.00% |").signal, /^\[修尺校准\]/);
  assert.match(parseEvolutionMarkdown("---\nbaseline: 50%\ncurrent: 100%\ntarget: 100%\n---\n## 轮次\n| id | result |\n|---|---|\n| A | 晋级 80% |\n| B | 晋级 100% |").driftAlert.signal, /^\[赢后拆因\]/);
  assert.match(readAlert("| A | 晋级 | -22ms |", "baseline: 50ms\ncurrent: 28ms\ntarget: 30ms").signal, /^\[赢后拆因\]/);
});

test("review checks rule references and local judge snapshots only when declared", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-judge-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "rsi"));
  const sub = path.join(cwd, "sub");
  fs.mkdirSync(path.join(sub, "eval"), { recursive: true });
  const review = (header = "", extra = "") => {
    fs.writeFileSync(path.join(cwd, "rsi/evolution.md"), `---\ntopic_id: A\n${header}\n---\n## 轮次\n| id | result |\n|---|---|\n| A | 未晋级 |\n| B | 未晋级 |\n${extra}`);
    return execFileSync(process.execPath, [RENDER, "--review", "rsi/evolution.md"], { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, CLOWDER_TOPIC_ID: "A" } });
  };
  assert.match(review(), /^\[先查真值规则\]/m);
  assert.match(review("", "| C | 未晋级 |\n| D | 未晋级 |"), /^\[纠偏告警\].*\[先查真值规则\]/m);
  assert.match(review("judge_ref: sub/eval/"), /^\[账本自修信号\].*judge_ref/m);
  for (const ref of ["", "missing.md"]) assert.match(review("truth_ref: " + ref), /truth_ref 为空/);
  const file = path.join(sub, "eval/rule.md");
  fs.writeFileSync(file, "score");
  assert.doesNotMatch(review("truth_ref: sub/eval/rule.md#score, #anchor, https://example.org"), /先查真值规则|truth_ref 为空/);
  const git = (...args) => execFileSync("git", args, { cwd: sub, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "judge");
  };
  commit();
  assert.match(review("judge_ref: sub/eval@a"), /账本自修信号.*judge_ref/);
  assert.match(review("", "\n".repeat(210)), /^\[先查真值规则\]/m);
  const anchor = "judge_ref: sub/eval/\nchampion_ref: git:" + git("rev-parse", "HEAD");
  assert.doesNotMatch(review(anchor), /裁判变更待复验|judge_ref/);
  const hash = git("rev-parse", "HEAD:eval").slice(0, 12);
  const lock = "judge_ref: sub/eval/@" + hash;
  assert.match(review("judge_ref: sub/eval/"), new RegExp("eval@" + hash));
  assert.doesNotMatch(review(lock), /裁判变更待复验/);
  fs.writeFileSync(file, "new score");
  assert.match(review(lock), /裁判变更待复验/);
  commit();
  assert.match(review(lock), /裁判变更待复验/);
  assert.match(review(anchor), /裁判变更待复验/);
  const latest = "judge_ref: sub/eval/@" + git("rev-parse", "HEAD:eval");
  fs.writeFileSync(path.join(sub, "eval/new.md"), "new rule");
  assert.match(review(latest), /裁判变更待复验/);
  assert.doesNotMatch(review(), /裁判变更待复验|judge_ref/);
  fs.mkdirSync(path.join(sub, "packages/@scope"), { recursive: true });
  fs.renameSync(path.join(sub, "eval"), path.join(sub, "packages/@scope/eval"));
  commit();
  const scoped = "judge_ref: sub/packages/@scope/eval";
  assert.match(review(scoped), /@scope\/eval@[0-9a-f]{12}/);
  assert.doesNotMatch(review(scoped + "@" + git("rev-parse", "HEAD:packages/@scope/eval")), /judge_ref|裁判变更待复验/);
});

test("multiple judge scripts require scopes, unlike people or notes on one script", () => {
  const missing = (a, b) => parseEvolutionMarkdown(`## 轮次\n| id | result |\n|---|---|\n| R1 | 基线 |\n## 复验\n| judge |\n|---|\n| ${a} |\n| ${b} |`).driftAlert.missingScope;
  assert.equal(missing("eval/a.py (dev)", "eval/b.py（holdout）"), true);
  assert.equal(missing("eval/a.py (dev)", "eval/a.py（holdout）"), false);
  for (const alias of ["./eval/run.py", "eval\\run.py", "EVAL/RUN.PY"]) assert.equal(missing("eval/run.py", alias), false);
  assert.equal(missing("Reviewer A", "Reviewer B"), false);
});

test("review catches same-epoch rewrites and implicit judge changes against the champion", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-history-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, CLOWDER_TOPIC_ID: "A" } }).trim();
  const commit = () => {
    run("git", "add", "-A");
    run("git", "-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "snapshot");
  };
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  const ledger = (epoch, metric, target = 100, ref = "", baseline = "") => write("rsi/evolution.md",
    `---\ntopic_id: A\nepoch: ${epoch}\nmetric: ${metric}\nbaseline: ${baseline}\ntarget: ${target}\nchampion_ref: ${ref}\n---\n`);
  const review = () => run(process.execPath, RENDER, "--review", "rsi/evolution.md");
  for (const dir of ["rsi", "eval"]) fs.mkdirSync(path.join(cwd, dir));
  write("eval/check", "original");
  ledger("e1", "success");
  run("git", "init", "-q");
  commit();
  const champion = "git:" + run("git", "rev-parse", "HEAD");
  ledger("e1", "success", 80);
  assert.match(review(), /修尺校准.*100 → 80/);
  ledger("e1", "speed", 80, champion);
  commit();
  assert.match(review(), /修尺校准.*success → speed/);
  ledger("e2", "speed", 80, champion);
  commit();
  assert.doesNotMatch(review(), /修尺校准|裁判变更待复验/);
  write("eval/check", "changed");
  assert.match(review(), /裁判变更待复验/);
  commit();
  assert.match(review(), /裁判变更待复验/);
  for (const [epoch, base, goal, tighter, easier] of [["e3", "0%", "50%", "60%", "40%"], ["e4", "200ms", "100ms", "80ms", "110ms"]]) {
    ledger(epoch, "score", goal, "", base);
    commit();
    ledger(epoch, "score", tighter);
    assert.doesNotMatch(review(), /修尺校准/);
    for (const target of [easier, "90s"]) {
      ledger(epoch, "score", target);
      assert.match(review(), /修尺校准/);
    }
  }
});

test("a family streak includes diagnostics, excludes interruptions and resets on a win", () => {
  const signal = (rows) => parseEvolutionMarkdown("## 轮次\n| id | family | result | layer | tests |\n|---|---|---|---|---|\n" + rows.join("\n")).driftAlert.signal;
  const fail = (i, family = "") => "| R" + i + " | " + family + " | 未晋级 |";
  const scout = (i, family = "") => "| R" + i + " | " + family + " | 判别完成 | 取经 | R" + (i - 1) + " |";
  const diag = (i) => "| R" + i + " | | 判别完成 | 升尺子 | R" + (i - 1) + " |";
  const losses = [1, 2, 3].map((i) => fail(i, "fuse"));
  const drift = [fail(1), diag(2), fail(3), fail(4), fail(5)];
  const checked = [...drift, diag(6)];
  const champion = ["| R10 | fuse | 晋级 |", "| R11 | fuse | 判别完成 | 拆因 | R10 |"];
  const after = [...champion, fail(12, "fuse"), fail(13, "fuse")];
  const renamed = [fail(1, "a"), diag(2), fail(3, "b"), fail(4, "c"), fail(5, "d"), diag(6)];
  const rearm = [...renamed, scout(7), fail(8, "e"), diag(9), fail(10, "f"), diag(11), fail(12, "g")];
  for (const [rows, expected] of [
    [[...losses, scout(4)], /^$/],
    [[...losses, scout(4, "fuse")], /^$/],
    [[...losses, scout(4), scout(5), scout(6), fail(7, "fuse")], /^\[换族\].*「fuse」.*4 轮/],
    [[...losses, scout(4, "B"), fail(5)], /^\[换族\].*「fuse」.*4 轮/],
    [drift, /^\[纠偏告警\]/],
    [checked, /^\[换族\].*6 轮/],
    [[...checked, scout(7)], /^$/],
    [[...checked, scout(7), fail(8)], /^\[纠偏告警\]/],
    [[fail(1), fail(2), ...[3, 4, 5, 6].map(diag)], /^\[换族\].*6 轮/],
    [after, /^$/],
    [[...after, fail(14, "fuse")], /^\[换族\].*R12 → R14/],
    [[champion[0], ...Array.from({ length: 7 }, (_, i) => "| R" + (11 + i) + " | | 判别完成 | 消融 | R10 |")], /^\[换族\].*6 轮/],
    [renamed, /^\[换族\].*6 轮/],
    [[fail(1, "A"), fail(2, "A"), diag(3), fail(4, "B"), fail(5, "B")], /^\[纠偏告警\]/],
    [rearm, /^\[纠偏告警\]/],
    [[...rearm, diag(13)], /^\[换族\].*R8 → R13/],
    [[...renamed, "| R7 | | 未晋级 | 取经 | R6 |"], /^\[换族\].*7 轮/],
    [[...losses, "| R4 | B | 未晋级 | 取经 | R3 |"], /^\[换族\].*「fuse」.*4 轮/],
    [[...renamed, "| R7 | | 判别完成 | 未取经 | R6 |"], /^\[换族\].*7 轮/],
    [["| W | | 晋级 |", "| C1 | | 中断 | 拆因 | W |", "| C2 | | 判别完成 | 拆因 | W |", ...[1, 2, 3, 4, 5].map(diag)], /^$/],
  ]) assert.match(signal(rows), expected, rows.join("\n"));
  const group = ["| A | fuse | 未晋级 |", "| B | fuse | 判别完成 |", "| C | fuse | 未晋级 |"];
  assert.match(signal(group), /^\[换族\].*fuse/);
  assert.match(signal([...group, "| D | | 未晋级 |"]), /^\[换族\].*fuse/);
  assert.match(signal([...group, "| D | | 判别完成 | 取经 |", "| E | fuse | 未晋级 |"]), /^\[换族\].*fuse/);
  assert.doesNotMatch(signal([...group, "| D | split | 未晋级 |"]), /换族/);
  assert.doesNotMatch(signal([...group.slice(0, 2), "| C | fuse | 中断 |"]), /换族/);
  assert.doesNotMatch(signal([...group.slice(0, 2), "| C | split | 未晋级 |"]), /换族/);
  const win = ["| W | fuse | 晋级 |", "| X | fuse | 判别完成 | 拆因 | W |"];
  assert.equal(signal([...group, ...win]), "");
  const legacy = Array.from({ length: 6 }, (_, i) => `| D${i} | | 判别完成 |`);
  assert.match(signal(legacy), /^\[换族\]/);
  assert.match(signal(["| W | fuse | 晋级 | 拆因 |", ...legacy]), /^\[换族\]/);
  assert.equal(signal([...legacy, ...win]), "");
});

test("CLI accepts two positionals or -o and rejects conflicts, same-path, and HTML input", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-cli-guard-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const files = {
    "in.md": Buffer.from("---\ntitle: Guard Test\n---\n## 轮次\n| id | result |\n|---|---|\n| R1 | 晋级 |\n"),
    "out.html": Buffer.from("KEEP-OLD-OUTPUT\n"),
    "doc.html": Buffer.from("<!DOCTYPE html><html><body>rendered</body></html>\n"),
    "meta.html": Buffer.from('<meta name="generator" content="clowder-rsi-v4">\n'),
  };
  for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), buf);
  const run = (...args) => execFileSync(process.execPath, [RENDER, ...args], { cwd, encoding: "utf8", windowsHide: true, stdio: "pipe" });
  const failCases = [
    ["in.md", "out.html", "-o", "other.html"], ["in.md", "out.html", "extra"],
    ["in.md", "-o", "a.html", "-o", "out.html"], ["in.md", "-o"], ["in.md", "-o", "--review"],
    ["--review", "in.md", "out.html"], ["--review", "in.md", "-o", "out.html"],
    ["out.html", "out.html"], ["doc.html", "out.html"], ["meta.html", "out.html"],
    ...(fs.existsSync(path.join(cwd, "OUT.HTML")) ? [["out.html", "OUT.HTML"]] : []),
  ];
  for (const args of failCases) {
    assert.throws(() => run(...args), (err) => err.status !== 0, args.join(" "));
    for (const [name, buf] of Object.entries(files)) assert.deepEqual(fs.readFileSync(path.join(cwd, name)), buf, `${name} for ${args.join(" ")}`);
  }
  run("in.md", "pos.html");
  assert.match(fs.readFileSync(path.join(cwd, "pos.html"), "utf8"), /Guard Test/);
  run("in.md", "-o", "out.html");
  assert.match(fs.readFileSync(path.join(cwd, "out.html"), "utf8"), /Guard Test/);
});
