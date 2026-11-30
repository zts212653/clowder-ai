/**
 * F333 插件化波次 1 / D3 前置接口反转（切片 T6-A）— Magic Word telemetry port.
 *
 * 移植自 `infrastructure/harness-eval/task-outcome/magic-word-detector.ts`。
 * 按最终定稿规格 D3-③：`routes/messages.ts` 不得反向 import `harness-eval` 深层
 * 任务树（观测/评测外置是 T6 的终态方向，业务目录在前）。检测器本身是纯函数、
 * 零依赖，因此它是 Host 的通用输入遥测端口——消息入口（routes）与置信度评级
 * （domains/memory）都以它为唯一词表真相源，harness-eval 侧只做消费、不再拥有
 * 定义。
 *
 * 依赖纪律：本模块不得 import 任何 `domains/`、`infrastructure/harness-eval/`、
 * `capability-evolution/` 的模块（可独立迁入遥测/插件包）。
 *
 * Original F192 Phase G AC-G12 note: the word list is hardcoded here (not parsed
 * from shared-rules.md at runtime) because (1) shared-rules parsing is compile-time
 * in governance-l0.ts, (2) the word list changes rarely, (3) runtime regex is
 * simpler and faster.
 *
 * Source of truth: shared-rules.md §Magic Words summary table, with aliases
 * expanded. Retired words stay in existing event records, not new detections.
 */

export interface MagicWordHit {
  word: string;
  /** Index in the original message where the word was found */
  index: number;
}

/**
 * Static magic word patterns from injected governance sources.
 * Each entry is the word inside「」brackets.
 */
export const MAGIC_WORD_PATTERNS: readonly string[] = [
  '星星罐子',
  '脚手架',
  '第一性原理',
  '数学之美',
  '补锅匠',
  '四象限',
  'unknown-first',
  '钛合金裤衩子',
  '钛合金内裤',
  '防弹内裤',
  '汉弗莱喵',
];

/**
 * Detect magic words in a user message.
 * Returns all hits with their positions. Order matches appearance in message.
 */
export function detectMagicWords(message: string): MagicWordHit[] {
  if (!message) return [];

  const hits: MagicWordHit[] = [];
  for (const word of MAGIC_WORD_PATTERNS) {
    let startIdx = 0;
    // biome-ignore lint/suspicious/noAssignInExpressions: indexOf loop pattern
    while ((startIdx = message.indexOf(word, startIdx)) !== -1) {
      hits.push({ word, index: startIdx });
      startIdx += word.length;
    }
  }

  // Sort by position in message
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

/**
 * F333 T6-A: TelemetryPort 语义封装 — 输入遥测端口的检测结果。
 * 消息入口拿到 `null` 即无需上报；拿到 hits 时连同原文摘录交给
 * `magicWordTelemetry` 回调（该回调由组合根注入，是 reverse-of-control 的
 * 写入通道，本身不属于本端口）。
 */
export interface MagicWordDetectionResult {
  hits: MagicWordHit[];
  /** 砚砚 (non-blocking): short excerpt of the triggering message so the Event
   * summary carries 原话 context, not just the magic word itself. */
  excerpt: string;
}

const EXCERPT_LIMIT = 200;

/**
 * Zero-dependency input-telemetry entrypoint: detect magic words in a user
 * message body and shape the telemetry payload. Returns null when nothing hit.
 */
export function detectMagicWordTelemetry(content: string | null | undefined): MagicWordDetectionResult | null {
  if (!content) return null;
  const hits = detectMagicWords(content);
  if (hits.length === 0) return null;
  const excerpt = content.length > EXCERPT_LIMIT ? `${content.slice(0, EXCERPT_LIMIT)}…` : content;
  return { hits, excerpt };
}
/**
 * One input-telemetry fact handed to the Host sink: which brake words hit, and the
 * message coordinate they came from. Plain data by construction — a plugin or the
 * telemetry package can consume it unchanged.
 */
export interface MagicWordTelemetryEvent {
  hits: MagicWordHit[];
  /** Event Memory teleport coordinate: the stored user-message id. */
  messageId: string;
  threadId: string;
  /** First routed target at admission time; null when none. */
  catId: string | null;
  ownerUserId: string;
  /** Short verbatim excerpt so the Event summary carries 原话 context. */
  excerpt: string;
}

/**
 * F333 切片 T6-A — Host input-telemetry contract (D3-③).
 * The route only knows this sink; the composition root wires the Event Memory
 * adapter, so the write policy stays out of the message-ingestion path.
 */
export type MagicWordTelemetrySink = (event: MagicWordTelemetryEvent) => void;

/**
 * Default sink: telemetry is optional and must never make a message send fail.
 * An unwired Host keeps this no-op; the route skips detection entirely then.
 */
export const noopMagicWordTelemetry: MagicWordTelemetrySink = () => {};
