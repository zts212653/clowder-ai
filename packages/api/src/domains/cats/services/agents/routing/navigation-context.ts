import type { SessionCacheWarmth } from '@cat-cafe/shared';
import { getCoCreatorConfig } from '../../../../../config/cat-config-loader.js';
import { getCoCreatorDisplay } from '../../../../../config/co-creator-display.js';
import { getSenderName } from '../../context/ContextAssembler.js';
import { renderSegment } from '../../context/prompt-template-loader.js';
import { formatPromptTime } from '../../format-time.js';
import { describeStopReason } from '../invocation/stop-reason-wording.js';
import type { ThreadExecutionSituation, ThreadRecentStop } from '../invocation/thread-execution-situation.js';
import type { InvocationSource } from './navigation-sources.js';

export interface TaskSummary {
  id: string;
  title: string;
  status: string;
  ownerCatId: string | null;
  /** Thread/owner-level registered wait; undefined means the read was unavailable. */
  hasActiveWait?: boolean;
}

export function summarizeActiveTasks(
  tasks: Array<{ id: string; title: string; status: string; ownerCatId: string | null; updatedAt: number }>,
): TaskSummary[] {
  return tasks
    .filter((t) => t.status !== 'done')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3)
    .map(({ id, title, status, ownerCatId }) => ({ id, title, status, ownerCatId }));
}

export interface NavigationArtifact {
  type: string;
  ref: string;
  label: string;
  updatedBy: string;
}

export interface TruthSourceInfo {
  label: string;
  ref: string;
  provenance: 'canonical' | 'regex' | 'recency';
}

export interface NavigationContext {
  threadId?: string;
  threadTitle?: string;
  currentCatId?: string;
  sources?: readonly InvocationSource[];
  tasks: TaskSummary[];
  executionSituation?: ThreadExecutionSituation;
  sessionCache?: readonly { catId: string; warmth: SessionCacheWarmth }[];
  artifacts?: NavigationArtifact[];
  truthSource?: TruthSourceInfo | null;
  /** Explicit original roadmap pointer; never a directive or custody grant. */
  roadmapPointer?: string;
}

export interface NavigationFormatOptions {
  nowMs?: number;
}

/**
 * M071 harness (错题本): You names command threads with a 「指挥」 title tag
 * and has corrected "no construction in a command thread" four times. The rule
 * lived only in the mistake book and Claude-private memory, so every family
 * gets it at the top of each turn's [导航] block instead. The fifth correction
 * (11-27) was about following one PR through to merge and intake inside a
 * command thread, so that class is named too. It goes back to the non-command
 * execution thread that already carries that PR (You 11-17: 别人thread建立的…
 * 退回去就好; a PR opened in a command thread, like #7232, still moves out),
 * otherwise to a new execution sub-thread (You 11-27: 新建thread). It never
 * takes the executor-home-thread option: that home can itself be a command
 * thread, so the option stays with code work only.
 */
export const COMMAND_THREAD_NAV_REMINDER =
  '这是指挥线程：这里不开工位、不写代码，也不叫本线程的猫写代码、审代码，代码活开子线程（cat_cafe_propose_thread 带 subjectTaskId）或投到执行猫的家线程；单个 PR 或 issue 的跟踪、审查、合入、intake 回流也不在这里做，这一单已有非指挥的执行线程就回原处续办，否则新开执行子线程。这里只留派单链接和结果。';

/**
 * 「指挥」 counts as a title tag at the start, or after a space, another 「…」
 * tag or a number such as F309 / #1291. Right after a Han character it is a
 * quote inside a sentence (「标题带「指挥」的线程」), not the tag.
 */
const COMMAND_THREAD_TITLE_TAG = /(?<!\p{Script=Han})「指挥」/u;

export function isCommandThreadTitle(title: string | null | undefined): boolean {
  return typeof title === 'string' && COMMAND_THREAD_TITLE_TAG.test(title);
}

function situationSourceLabel(from: import('@cat-cafe/shared').MessageFrom): string {
  switch (from.kind) {
    case 'user':
      return `${getCoCreatorDisplay().nickname}`;
    case 'agent':
      return getSenderName(from.catId);
    case 'external':
      return `external:${from.connectorId}`;
    case 'plugin':
      return `plugin:${from.instanceId}`;
    case 'system':
      return `system:${from.service}`;
  }
}

/**
 * Build navigation inner content (conditional blocks).
 * Template envelope ([导航]...[/导航]) is in n1-navigation.md.
 */
function buildNavigationInner(ctx: NavigationContext, options?: NavigationFormatOptions): string {
  const lines: string[] = [];
  if (isCommandThreadTitle(ctx.threadTitle)) lines.push(COMMAND_THREAD_NAV_REMINDER);
  const coCreatorTimeZone = getCoCreatorConfig().timeZone;
  const nowMs = options?.nowMs;
  if (typeof nowMs === 'number') {
    lines.push(
      `当前时间: ${formatPromptTime(nowMs, { timeZone: coCreatorTimeZone })} (relative terms use this now; refreshed per invocation)`,
    );
  }

  if (ctx.sources?.length) {
    lines.push('本轮输入来源:');
    for (const source of ctx.sources) lines.push(`  - ${formatInvocationSource(source)}`);
  }

  if (ctx.tasks.length > 0) {
    lines.push('活跃毛线球:');
    for (const t of ctx.tasks) {
      const owner = t.ownerCatId ? `@${t.ownerCatId}` : '未分配';
      const waitFact =
        t.ownerCatId === ctx.currentCatId && t.status !== 'done' && t.hasActiveWait === false ? ' [未挂等待]' : '';
      lines.push(`  - [${t.status}] ${t.title} (${owner})${waitFact}`);
    }
  }

  if (ctx.executionSituation) {
    const visibleRuns = ctx.executionSituation.activeRuns.filter((run) => run.targetId !== ctx.currentCatId);
    if (!ctx.executionSituation.complete) {
      lines.push('成员运行态: 当前无法完整验证（不按最近发言推断）');
    } else if (visibleRuns.length === 0) {
      lines.push('成员运行态: 当前无其他成员执行');
    } else {
      lines.push('成员运行态（生命周期真相）:');
      for (const run of visibleRuns) {
        const sources = run.sources
          .map((source) => `${source.messageId} ← ${situationSourceLabel(source.from)}`)
          .join(', ');
        lines.push(
          `  - [processing] ${getSenderName(run.targetId)} (${run.targetId}) · 来源 ${sources} · response=${run.responseMessageId} · invocation=${run.invocationId}`,
        );
      }
    }
  }

  lines.push(...recentStopLines(ctx, coCreatorTimeZone));
  if (ctx.sessionCache) {
    lines.push('本线程会话缓存（按时间窗口估计；依据目录默认模型，未校验前缀变化）:');
    for (const { catId, warmth } of ctx.sessionCache) {
      if (warmth.status === 'unknown') continue;
      const state =
        warmth.status === 'warm' && warmth.expiresAt !== undefined
          ? `预计缓存保留至 ${formatPromptTime(warmth.expiresAt, { timeZone: coCreatorTimeZone })}`
          : warmth.status === 'expired'
            ? '缓存保留窗口已过'
            : '冷热未知';
      const size =
        warmth.contextTokens !== undefined ? `，约 ${warmth.contextTokens.toLocaleString('en-US')} token` : '';
      lines.push(`  - @${catId}: ${state}${size}`);
    }
    lines.push('  未列出的成员：冷热未知；没有记录不等于已经凉了。');
  }

  if (ctx.artifacts && ctx.artifacts.length > 0) {
    lines.push('最近产物:');
    for (const a of ctx.artifacts) {
      lines.push(`  - [${a.type}] ${a.label} (${a.updatedBy})`);
    }
  }

  if (ctx.truthSource) {
    const tag = ctx.truthSource.provenance === 'regex' ? ' (推断)' : '';
    lines.push(`工作材料: ${ctx.truthSource.label}${tag} — ${ctx.truthSource.ref}`);
  }

  if (ctx.roadmapPointer) lines.push(ctx.roadmapPointer);
  return lines.join('\n');
}

function recentStopLines(ctx: NavigationContext, timeZone: string | undefined): string[] {
  const recentStops = (ctx.executionSituation?.recentStops ?? []).filter((stop) => stop.catId !== ctx.currentCatId);
  if (recentStops.length === 0) return [];
  return [
    '最近停下的成员（本线程 30 分钟内，最近一次）:',
    ...recentStops.map(
      (stop) =>
        `  - ${getSenderName(stop.catId)} (${stop.catId}) · ${formatPromptTime(stop.endedAt, { timeZone })} · ${describeRecentStop(stop)}`,
    ),
  ];
}

/** F337: what the stop means for whoever is about to call this member. */
export function describeRecentStop(stop: ThreadRecentStop): string {
  return describeStopReason(stop.status, stop.terminalReason);
}

export function formatInvocationSource(source: InvocationSource): string {
  const time = formatPromptTime(source.timestamp, { timeZone: getCoCreatorConfig().timeZone });
  const origin = source.sourceThreadId
    ? ` · 来源thread=${source.sourceThreadId}${source.sourceMessageId ? `#${source.sourceMessageId}` : ''}`
    : '';
  return `${source.fromSpeakerDisplay} · messageId=${source.fromMessageId} · ${time}${origin}`;
}

/* @segment N1 — 导航块 (template: n1-navigation.md) */
export function formatNavigationHeader(ctx: NavigationContext, options?: NavigationFormatOptions): string {
  return renderSegment('N1', { INNER_CONTENT: buildNavigationInner(ctx, options) }) ?? '[导航]\n[/导航]';
}
