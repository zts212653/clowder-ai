import { type ApprovalLifecycleProjection, type ApprovalProducerId, isWatcherMemoryApproval } from '@cat-cafe/shared';
export { isWatcherMemoryApproval };

type ApprovalPresentationItem = {
  sourceFeatureId: ApprovalProducerId;
  summary: string;
  detail?: Record<string, unknown>;
};

function resolveFriendlyWatcherName(
  catId: string,
  resolveCatName: (catId: string) => string,
  resolveWatcherCatName?: (catId: string) => string | undefined,
): string {
  if (!catId) return '';
  if (resolveWatcherCatName) return resolveWatcherCatName(catId)?.trim() ?? '';
  const candidate = resolveCatName(catId).trim();
  return candidate && candidate !== catId ? candidate : '';
}

export function approvalRequesterLabel(
  item: ApprovalPresentationItem & { requesterCatId: string },
  resolveCatName: (catId: string) => string,
  language: 'zh' | 'en' = 'zh',
  resolveWatcherCatName?: (catId: string) => string | undefined,
): string {
  if (isWatcherMemoryApproval(item)) {
    const catName = resolveFriendlyWatcherName(item.requesterCatId, resolveCatName, resolveWatcherCatName);
    if (catName) return language === 'en' ? `Watcher (${catName})` : `守望猫（${catName}）`;
    return language === 'en' ? 'Watcher' : '守望猫';
  }
  return resolveCatName(item.requesterCatId);
}

const SUMMARY_PREFIXES: Partial<Record<ApprovalProducerId, RegExp>> = {
  F128: /^New thread:\s*/iu,
  F139: /^(?:Create|Delete) schedule:\s*/iu,
  F193: /^Work assignment:\s*/iu,
  // Keep the taste dimension; only the type word duplicates the 品味 badge.
  F221: /^Taste\s*/iu,
  F225: /^Session handoff:\s*/iu,
  F231: /^Profile update:\s*/iu,
  F260: /^Entity proposal:\s*/iu,
  F266: /^Eval repair\s*·\s*/iu,
};

/** UI-only cleanup: the feature badge already owns the proposal kind. */
export function approvalDisplayTitle(
  item: ApprovalPresentationItem,
  opts?: { resolveCatName?: (catId: string) => string; language?: 'zh' | 'en' },
): string {
  const resolveCatName = opts?.resolveCatName ?? ((catId: string) => catId);
  if (item.sourceFeatureId === 'F193') {
    const content = typeof item.detail?.content === 'string' ? item.detail.content : '';
    const firstLine =
      content
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.startsWith('@') && !line.startsWith('#')) ?? '';
    const names = Array.isArray(item.detail?.targetCats)
      ? item.detail.targetCats
          .map((catId) => (typeof catId === 'string' ? resolveCatName(catId) : ''))
          .filter((name) => name.length > 0)
      : [];
    const taskLine = firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine;
    if (names.length > 0 && taskLine)
      return opts?.language === 'en' ? `For ${names.join(', ')}: ${taskLine}` : `派给 ${names.join('、')}：${taskLine}`;
    if (taskLine) return taskLine;
    if (names.length > 0)
      return opts?.language === 'en' ? `Work for ${names.join(', ')}` : `派给 ${names.join('、')} 的工作`;
  }
  const prefix = SUMMARY_PREFIXES[item.sourceFeatureId];
  let title = prefix ? item.summary.replace(prefix, '').trim() : item.summary;
  if (item.sourceFeatureId === 'F225') {
    title = title.replace(/^(\S+)\s*→/, (_match, catId: string) => `${resolveCatName(catId)} →`);
  }
  return title.length > 0 ? title : item.summary;
}

export function formatApprovalRelativeTime(epochMs: number, now = Date.now(), language: 'zh' | 'en' = 'zh'): string {
  const delta = Math.max(0, now - epochMs);
  const minutes = Math.floor(delta / 60_000);
  if (language === 'en') {
    if (minutes < 1) return 'just now';
    const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'always' });
    if (minutes < 60) return formatter.format(-minutes, 'minute');
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return formatter.format(-hours, 'hour');
    const days = Math.floor(hours / 24);
    return days < 30 ? formatter.format(-days, 'day') : new Date(epochMs).toLocaleDateString('en-US');
  }
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(epochMs).toLocaleDateString('zh-CN');
}

export function formatApprovalAbsoluteTime(epochMs: number, language: 'zh' | 'en' = 'zh'): string {
  return new Date(epochMs).toLocaleString(language === 'en' ? 'en-US' : 'zh-CN');
}

export interface ApprovalLifecyclePresentation {
  label: string;
  tone: 'success' | 'critical' | 'muted';
}

/** The only Hub vocabulary for both active and history renderers. */
export function approvalLifecyclePresentation(item: ApprovalLifecycleProjection): ApprovalLifecyclePresentation {
  if (item.resolution === 'open') return { label: '待决定', tone: 'muted' };
  if (item.resolution === 'rejected') return { label: '已拒绝', tone: 'critical' };
  if (item.resolution === 'closed_without_decision') return { label: '未决定已关闭', tone: 'muted' };
  switch (item.materialization.state) {
    case 'outcome_unknown':
      return { label: '已批准 · 结果待确认', tone: 'muted' };
    case 'in_progress':
      return { label: '已批准 · 执行中', tone: 'muted' };
    case 'succeeded':
      return { label: '已批准 · 已执行', tone: 'success' };
    case 'failed':
      return { label: '已批准 · 执行失败', tone: 'critical' };
    case 'not_started':
      return { label: '已批准', tone: 'success' };
  }
}
