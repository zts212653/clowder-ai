/**
 * F222: Rich block builders for frustration auto-issue cards.
 *
 * The card is one screen of information: a short, precise headline, the
 * actionable hint, and the diagnostics (reason code / logs / recent messages)
 * folded into a secondary disclosure. Raw emoji role labels are gone; empty
 * messages never reach the card.
 */

import type { FrustrationIssue, RichCardBlock } from '@cat-cafe/shared';

// ── Signal vocabulary ────────────────────────────────────────────

/** Short, human labels for the CLI error codes that auto-file an issue. */
const REASON_LABELS: Record<string, string> = {
  auth_failed: '登录状态失效',
  quota_exceeded: 'API 配额超限',
  network_error: '网络连接异常',
  context_window_exceeded: '上下文超出上限',
  tool_call_parse_failed: '工具调用解析失败',
  spawn_failed: '客户端启动失败',
  invalid_config: '配置无效',
  incompatible_cli_arguments: 'CLI 参数不兼容',
};

/** Headline for non-CLI signals (CLI errors carry their reason code in the title). */
const SIGNAL_TITLES: Record<string, string> = {
  cancel_burst: '操作被反复中断',
  text_frustration: '检测到重复的负面反馈',
  a2a_timeout: '成员响应超时',
  retry_burst: '检测到重复发送',
  user_report: '记录这次问题',
};

/** Next step shown on the first screen when the runtime did not provide a hint. */
const DEFAULT_HINTS: Record<string, string> = {
  auth_failed: '重新登录对应的账号后再试。',
  quota_exceeded: '等额度重置，或在 设置 › 账户 里切换到其它账号。',
  network_error: '检查网络连接后重试。',
  context_window_exceeded: '把任务拆小，或新建一个对话继续。',
};

const FALLBACK_HINT = '可以重试一次；如果仍然失败，记录问题后我们会继续跟进。';

const ROLE_LABELS: Record<string, string> = { user: '你', cat: '成员', system: '系统' };

const MAX_CONTEXT_MESSAGES = 3;
const MAX_MESSAGE_CHARS = 120;
const MAX_LOG_CHARS = 600;

// ── Text helpers ─────────────────────────────────────────────────

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function oneLine(value: unknown): string {
  return text(value).replace(/\s+/gu, ' ');
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max).trimEnd()}…` : value;
}

// ── Card sections ────────────────────────────────────────────────

function buildTitle(issue: FrustrationIssue): string {
  if (issue.signalType === 'cli_error') {
    const reason = text(issue.signalDetail.reasonCode);
    return reason ? `检测到异常 · ${REASON_LABELS[reason] ?? '运行异常'}` : '检测到异常';
  }
  return SIGNAL_TITLES[issue.signalType] ?? '检测到异常';
}

function buildHint(issue: FrustrationIssue): string {
  const hint = oneLine(issue.signalDetail.publicHint);
  if (hint) return hint;

  if (issue.signalType === 'cli_error') {
    const reason = text(issue.signalDetail.reasonCode);
    return DEFAULT_HINTS[reason] ?? FALLBACK_HINT;
  }
  if (issue.signalType === 'cancel_burst') {
    const count = Number(issue.signalDetail.cancelCount);
    const windowSec = Math.round(Number(issue.signalDetail.windowMs ?? 60_000) / 1000);
    return Number.isFinite(count) && count > 0
      ? `${count} 次操作在 ${windowSec} 秒内被拒绝。检查权限设置后重试。`
      : '连续多次操作被拒绝。检查权限设置后重试。';
  }
  if (issue.signalType === 'a2a_timeout') return '对方可能正忙或连接中断。可以重试，或稍后再 @ 一次。';
  if (issue.signalType === 'user_report')
    return '已采集当前对话作为上下文。确认后会记录到反馈池，成员可以据此继续排查。';
  if (issue.signalType === 'text_frustration' || issue.signalType === 'retry_burst')
    return '这是历史记录，聊天内容不再自动触发这类卡片。';
  return FALLBACK_HINT;
}

/** Diagnostics shown behind the "view context" disclosure. */
function buildDetails(issue: FrustrationIssue): { markdown: string; contextCount: number } {
  const sections: string[] = [];
  const signal = issue.signalDetail;

  if (issue.signalType === 'cli_error') {
    const reason = text(signal.reasonCode);
    const summary = oneLine(signal.publicSummary);
    if (reason) sections.push(`**错误码**：\`${reason}\``);
    if (summary && summary !== oneLine(signal.publicHint))
      sections.push(`**摘要**：${clip(summary, MAX_MESSAGE_CHARS)}`);
  } else if (issue.signalType === 'cancel_burst') {
    const count = Number(signal.cancelCount);
    const windowSec = Math.round(Number(signal.windowMs ?? 60_000) / 1000);
    if (Number.isFinite(count) && count > 0) sections.push(`**触发条件**：${count} 次拒绝 / ${windowSec} 秒`);
  } else if (issue.signalType === 'text_frustration') {
    const keywords = Array.isArray(signal.matchedKeywords) ? signal.matchedKeywords.map(text).filter(Boolean) : [];
    if (keywords.length > 0) sections.push(`**检测关键词**：${keywords.join('、')}`);
  } else if (issue.signalType === 'a2a_timeout') {
    const target = text(signal.targetCatId);
    const elapsed = Math.round(Number(signal.elapsedMs ?? 0) / 1000);
    const rows = [target ? `目标成员 ${target}` : '', elapsed > 0 ? `等待 ${elapsed} 秒` : ''].filter(Boolean);
    if (rows.length > 0) sections.push(`**触发条件**：${rows.join(' · ')}`);
  } else if (issue.signalType === 'retry_burst') {
    const count = Number(signal.matchCount);
    if (Number.isFinite(count) && count > 0) sections.push(`**触发条件**：重复 ${count} 次`);
  } else if (issue.signalType === 'user_report') {
    const tool = text(signal.toolName);
    if (tool) sections.push(`**被拒绝的操作**：\`${tool}\``);
  }

  const logs = text(issue.context.errorLogs);
  if (logs) {
    const clipped = clip(logs, MAX_LOG_CHARS);
    sections.push(`**日志摘要**\n\`\`\`\n${clipped}\n\`\`\``);
  }

  // Only messages with real text belong in the card: an empty content row used
  // to render as a bare emoji line (the "zombie" rows).
  const lines: string[] = [];
  for (const message of issue.context.recentMessages) {
    const content = oneLine(message.content);
    if (!content) continue;
    lines.push(`- ${ROLE_LABELS[message.role] ?? '系统'}：${clip(content, MAX_MESSAGE_CHARS)}`);
    if (lines.length >= MAX_CONTEXT_MESSAGES) break;
  }
  if (lines.length > 0) sections.push(`**最近对话**\n${lines.join('\n')}`);

  return { markdown: sections.join('\n\n'), contextCount: lines.length };
}

// ── Public builders ──────────────────────────────────────────────

/**
 * Build the info card showing the collected issue context.
 *
 * First screen: headline + actionable hint. The diagnostics travel in
 * `meta.detailsMarkdown` so the PDL card can fold them into a disclosure.
 */
export function buildFrustrationIssueCard(issue: FrustrationIssue): RichCardBlock {
  const details = buildDetails(issue);
  return {
    id: `frustration-${issue.issueId}`,
    kind: 'card',
    v: 1,
    title: buildTitle(issue),
    bodyMarkdown: buildHint(issue),
    tone: 'warning',
    meta: {
      kind: 'frustration_auto_issue',
      issueId: issue.issueId,
      signalType: issue.signalType,
      contextCount: details.contextCount,
      detailsMarkdown: details.markdown,
    },
  };
}
