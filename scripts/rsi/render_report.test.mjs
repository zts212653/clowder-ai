import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  countLockedSteers,
  detectDriftAlert,
  parseEvolutionMarkdown,
  renderEvolutionHtml,
  writeFileAtomic,
} from "./render_report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDER_SCRIPT = path.join(__dirname, "render_report.mjs");

function assertZeroControlHygiene(html) {
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<button\b/i);
  assert.doesNotMatch(html, /<input\b/i);
  assert.doesNotMatch(html, /<form\b/i);
  assert.doesNotMatch(html, /<select\b/i);
  assert.doesNotMatch(html, /<textarea\b/i);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']https?:\/\//i);
  assert.doesNotMatch(html, /requestAnimationFrame/i);
  assert.doesNotMatch(html, /infinite/i);
}

const OPERATOR_MD = `---
title: S10 算子长程自进化 · RLSE
subtitle: 9 维精度与吞吐联合演进
status: 等待远端 NPU 复验
status_tone: amber
champion_ref: git:9a4f2c1
epoch: e2
last_progress: R7 · 14 分钟前
---

## 约束锁尺
| seq | source | state | tone | quote | effect |
| --- | --- | --- | --- | --- | --- |
| #14 | 本机人类发言 | 已锁入验收尺子 e2 | green | 4800 次随机精度一个都不能错 | Cold >= 1.00× 与 W >= 1.00× 列为底线 |

## 轮次
| id | epoch | layer | result | note |
| --- | --- | --- | --- | --- |
| R4 | e1→e2 | 升尺子 | 晋级 | 补入冷启动与整进程 W 门禁 |
| R5 | e2 | 同层调参 | 回退 | UB tile=128 微调，W 退化 |
| R6 | e2 | 同层调参 | 回退 | UB tile=96 微调，冷启动退化 |
| R7 | e2 | 同层调参 | 未晋级 | 双缓冲 M10 1.015198× 但 W 退化 |

## 棘轮
### e2（当前生效）
> 尺子：ABBA 双序 · 精度 4800/4800 · Cold >= 1.00× · W >= 1.00×
| 轮次 / 候选 | 精度 | 设备 M10 | 冷启动 | 整进程 W | 裁决 | role |
| --- | --- | --- | --- | --- | --- | --- |
| R4 · 基线 | 4800/4800 | 1.000000× | 1.000000× | 1.000000× | 当前冠军 | champ |
| R7 · 双缓冲 UB | 4800/4800 | 1.015198× | 0.988816× | 0.985838× | 保留矛盾证据·未晋级 | |

### e1（已封存）
> 旧尺子未含冷启动与整进程 W
| 轮次 / 候选 | 精度 | 设备 M10 | 裁决 | role |
| --- | --- | --- | --- | --- |
| R3 · 向量化 | 4800/4800 | 1.000000× | 迁入 e2 重测 | |

## 谱系
| id | parent | label | state | tone |
| --- | --- | --- | --- | --- |
| R4 | | champion git:9a4f2c1 | 当前冠军 | green |
| R8 | R4 | R8 Host 正交分叉 | 待跑 | blue |
| R7 | R4 | R7 研究分支 | 矛盾保留 | amber |
| R6 | R4 | R5/R6 UB 微调 | 已物理回退 | danger |

## 死路
| title | badge | tone | reason | reopen |
| --- | --- | --- | --- | --- |
| 死路 #1 · UB tile 微调 | 已物理回退 | danger | 冷启动开销上升 | 持久算子池就绪后再测 |

## 复验
| mutator | judge | state | tone | detail |
| --- | --- | --- | --- | --- |
| RSI Astra 2 | RSI Carbon | 已复验 · 驳回晋级 | amber | M10 胜但 W 破底线 |
`;

const PERF_MD = `---
title: clowder-ai 工程防腐 · 基准比较器
subtitle: 暴露删项漏检反例并焊入静态守卫
status: 外环 Meta-Loop 已闭环
status_tone: green
champion_ref: git:1f3d1b0
epoch: e2
last_progress: R4
---

## 约束锁尺
| seq | source | state | tone | quote | effect |
| --- | --- | --- | --- | --- | --- |
| #8 | 本机人类发言 | 已焊守卫 | green | 禁删退化项让门禁变绿 | 覆盖率 6/6 硬拦截 |

## 轮次
| id | epoch | layer | result | note |
| --- | --- | --- | --- | --- |
| R2 | e1→e2 | 升尺子 | 晋级 | 新增覆盖率硬门槛 |
| R3 | e2 | 改势场·焊守卫 | 晋级 | 反例焊入 perf_diff.test.mjs |

## 棘轮
### e2（当前生效）
| 样本 | 覆盖率 | 裁决 |
| --- | --- | --- |
| R4 · 预分配切片 | 6/6 | 新冠军晋级 |

## 谱系
| id | parent | label | state | tone |
| --- | --- | --- | --- | --- |
| R2 | | e2 升尺 | 已焊守卫 | purple |
| R4 | R2 | R4 新冠军 | 6/6 全覆盖 | green |

## 死路
| title | badge | tone | reason | reopen |
| --- | --- | --- | --- | --- |
| e1 removed 漏检 | 已焊静态守卫 | green | 删退化项误通过 | 仅显式人工变更清单 |

## 复验
| mutator | judge | state | tone | detail |
| --- | --- | --- | --- | --- |
| DeepSeek RD | Codex SE | 已复验 · 通过 | green | 旧坏样本被拦红 |
`;

const SKILLS_MD = `---
title: 无脚本 Skills 瘦身演化
subtitle: 原文快照基线 + 保命反例回放集
status: 等待异构盲评复验
status_tone: blue
champion_ref: snap:v2026-12-26a
epoch: e1
last_progress: S2
---

## 约束锁尺
| seq | source | state | tone | quote | effect |
| --- | --- | --- | --- | --- | --- |
| #5 | 本机人类发言 | 已扩充 Case #6 | green | 保留隐藏文件/.git 保护条款 | 丢弃即判失格 |

## 轮次
| id | epoch | layer | result | note |
| --- | --- | --- | --- | --- |
| S0 | e1 | 基线快照 | 基线 | 冻结原版 SKILL.md |
| S1 | e1 | 同层调参 | 回退 | 误删保命条款 |
| S2 | e1 | 改势场·消融 | 未晋级 | 送异构盲评 |

## 棘轮
### e1（无假百分比折线）
| 候选 | 篇幅 | 保命反例 | 裁决 |
| --- | --- | --- | --- |
| S0 · 原版 | 2,140 字 | 保留 | 当前基线 |
| S2 · 消融稿 | 1,630 字 | 保留 | 待复验 |

## 谱系
| id | parent | label | state | tone |
| --- | --- | --- | --- | --- |
| S0 | | S0 基线 | 快照 | green |
| S2 | S0 | S2 消融稿 | 待盲评 | blue |

## 死路
| title | badge | tone | reason | reopen |
| --- | --- | --- | --- | --- |
| S1 激进精简 | 已物理回退 | danger | 丢失隐藏文件保护规则 | 不触碰底线条款再压缩 |

## 复验
| mutator | judge | state | tone | detail |
| --- | --- | --- | --- | --- |
| Antigravity SE | Codex SE | 待独立盲评 | blue | 不自报任何百分比 |
`;

test("operator scene detects 3-round tune stall and keeps zero-control hygiene", () => {
  const data = parseEvolutionMarkdown(OPERATOR_MD);
  assert.equal(data.driftAlert.tone, "warn");
  assert.match(data.driftAlert.title, /R5 → R6 → R7/);
  assert.equal(data.epochs.length, 2);
  const html = renderEvolutionHtml(data);
  assertZeroControlHygiene(html);
  assert.match(html, /1\.015198×/);
  assert.match(html, /0\.985838×/);
  assert.match(html, /<svg\b/);
});

test("perf meta-loop and scriptless skills scenes render cleanly", () => {
  const perfData = parseEvolutionMarkdown(PERF_MD);
  assert.equal(perfData.driftAlert.tone, "ok");
  const perfHtml = renderEvolutionHtml(perfData);
  assertZeroControlHygiene(perfHtml);
  assert.match(perfHtml, /6\/6/);

  const skillsData = parseEvolutionMarkdown(SKILLS_MD);
  assert.equal(skillsData.driftAlert.tone, "ok");
  const skillsHtml = renderEvolutionHtml(skillsData);
  assertZeroControlHygiene(skillsHtml);
  assert.match(skillsHtml, /待独立盲评/);
});

test("escapes XSS payloads in markdown fields", () => {
  const xssMd = `---
title: <script>alert(1)</script>
subtitle: "><img src=x onerror=alert(2)>
---
## 约束锁尺
| seq | source | state | tone | quote | effect |
| --- | --- | --- | --- | --- | --- |
| #1 | human | ok | green | <svg onload=alert(3)> | <b>safe</b> |
`;
  const html = renderEvolutionHtml(parseEvolutionMarkdown(xssMd));
  assertZeroControlHygiene(html);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;svg onload=alert\(3\)&gt;/);
});

test("CLI writes self-contained output html", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-render-"));
  const inPath = path.join(tmp, "evolution.md");
  const outPath = path.join(tmp, "nested", "index.html");
  try {
    fs.writeFileSync(inPath, OPERATOR_MD, "utf8");
    execFileSync(process.execPath, [RENDER_SCRIPT, inPath, "-o", outPath], { stdio: "pipe" });
    const html = fs.readFileSync(outPath, "utf8");
    assertZeroControlHygiene(html);
    assert.match(html, /S10 算子长程自进化/);
    assert.match(html, /<meta name="generator" content="clowder-rsi-v4">/);
    assert.match(html, /class="lineage-mobile"/);
    assert.match(html, /data-label="精度"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("tail drift alert clears after switching architecture and counts baseline as progress", () => {
  const recovered = detectDriftAlert([
    { id: "R5", layer: "同层调参", result: "回退" },
    { id: "R6", layer: "同层调参", result: "回退" },
    { id: "R7", layer: "同层调参", result: "未晋级" },
    { id: "R8", layer: "换架构", result: "晋级" },
  ]);
  assert.equal(recovered.tone, "ok");

  const withBaseline = detectDriftAlert([
    { id: "R1", layer: "同层调参", result: "基线" },
    { id: "R2", layer: "同层调参", result: "回退" },
    { id: "R3", layer: "同层调参", result: "未晋级" },
  ]);
  assert.equal(withBaseline.tone, "ok");
});

test("locked steer count excludes pending items", () => {
  assert.equal(
    countLockedSteers([
      { state: "已锁入验收尺子 e2" },
      { state: "已写入下一轮切轨约束（待执行）" },
      { state: "已焊守卫" },
      { state: "待消化" },
    ]),
    2,
  );
  const md = OPERATOR_MD.replace(
    "| #14 | 本机人类发言 | 已锁入验收尺子 e2 | green | 4800 次随机精度一个都不能错 | Cold >= 1.00× 与 W >= 1.00× 列为底线 |",
    "| #14 | 本机人类发言 | 已锁入验收尺子 e2 | green | 4800 次随机精度一个都不能错 | Cold >= 1.00× 与 W >= 1.00× 列为底线 |\n| #21 | 本机人类发言 | 待下一轮切轨 | blue | 换 Host 分派 | 暂未锁尺 |",
  );
  const html = renderEvolutionHtml(parseEvolutionMarkdown(md));
  assert.match(html, />1 条已锁尺</);
});

test("writeFileAtomic retries transient EPERM and cleans up tmp file on failure", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-atomic-"));
  const outPath = path.join(tmp, "index.html");
  try {
    let attempts = 0;
    writeFileAtomic(outPath, "hello", {
      retries: 2,
      renameFn(src, dst) {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("busy");
          err.code = "EPERM";
          throw err;
        }
        fs.renameSync(src, dst);
      },
    });
    assert.equal(attempts, 2);
    assert.equal(fs.readFileSync(outPath, "utf8"), "hello");
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith(".tmp")).length, 0);

    assert.throws(() => {
      writeFileAtomic(outPath, "fail", {
        retries: 1,
        renameFn() {
          const err = new Error("perm");
          err.code = "EPERM";
          throw err;
        },
      });
    });
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith(".tmp")).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
