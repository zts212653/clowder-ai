import type { WorkTopic, WorkTopicAgentContext, WorkTopicDirectoryBinding } from '@cat-cafe/shared';
import { WORK_TOPIC_AGENT_CONTEXT_MAX_DIRECTORIES } from '@cat-cafe/shared';
import { resolveBindingEffectivePath } from './work-topic-directory-probe.js';

/**
 * Build the read-only WorkTopic snapshot handed to an agent prompt.
 *
 * Bounded by design: at most 12 bound directories, label + path only, never a
 * directory walk. `currentThreadWorkingDirectory` is `null` when the Host could
 * not freeze an absolute cwd, so the renderer never presents a sentinel as real.
 */
export async function buildAgentContextSnapshot(input: {
  topic: WorkTopic;
  bindings: readonly WorkTopicDirectoryBinding[];
  currentThreadWorkingDirectory: string | null;
}): Promise<WorkTopicAgentContext> {
  const boundDirectories: Array<{ label: string; path: string; isCurrentCwd: boolean }> = [];
  for (const binding of input.bindings.slice(0, WORK_TOPIC_AGENT_CONTEXT_MAX_DIRECTORIES)) {
    const effective = await resolveBindingEffectivePath(binding);
    const path = effective.ok ? effective.path : binding.canonicalPath;
    boundDirectories.push({
      label: binding.label,
      path,
      isCurrentCwd:
        effective.ok &&
        input.currentThreadWorkingDirectory !== null &&
        effective.path === input.currentThreadWorkingDirectory,
    });
  }
  return {
    topicId: input.topic.id,
    title: input.topic.title,
    ...(input.topic.objective ? { objective: input.topic.objective } : {}),
    currentThreadWorkingDirectory: input.currentThreadWorkingDirectory,
    boundDirectories,
  };
}

/** Collapse any text to a single bounded line so it cannot break the prompt structure. */
function oneLine(value: string, maxLength: number): string {
  return value
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/[`*_{}[\]<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Render the D22 prompt segment.
 *
 * The fixed boundary sentence is not optional: bound directories are background
 * only, and the conversation's own frozen cwd remains the single write scope.
 * When no cwd could be frozen the block says so instead of naming a sentinel.
 */
export function formatWorkTopicAgentContext(context: WorkTopicAgentContext): string {
  const lines: string[] = [`- 工作主题：${oneLine(context.title, 120)}`];
  if (context.objective) lines.push(`- 事项目标：${oneLine(context.objective, 500)}`);
  const cwd = context.currentThreadWorkingDirectory;
  lines.push(
    cwd ? `- 当前会话工作目录：${cwd}` : '- 当前会话工作目录：未冻结（由 Host 按默认工作区决定，此快照不声明具体路径）',
  );
  if (context.boundDirectories.length > 0) {
    lines.push('- 本主题关联目录（仅背景参考）：');
    for (const directory of context.boundDirectories) {
      const marker = directory.isCurrentCwd ? '（当前目录）' : '';
      lines.push(`  - ${oneLine(directory.label, 60)}：${directory.path}${marker}`);
    }
  } else {
    lines.push('- 本主题暂无其他绑定目录。');
  }
  lines.push(
    cwd
      ? `- 边界：当前会话唯一执行工作目录为 ${cwd}；列出的其他主题绑定目录仅作背景协作参考，不得假设已拥有其写权限，任何文件读写均须遵守当前工具与客户端沙箱边界。`
      : '- 边界：当前会话未冻结明确工作目录；以上目录仅作背景协作参考，不得假设已拥有其写权限，任何文件读写均须遵守当前工具与客户端沙箱边界。',
  );
  return lines.join('\n');
}
