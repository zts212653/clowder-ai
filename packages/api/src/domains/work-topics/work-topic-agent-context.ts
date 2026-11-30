import type { WorkTopic, WorkTopicAgentContext, WorkTopicDirectoryBinding } from '@cat-cafe/shared';
import { WORK_TOPIC_AGENT_CONTEXT_MAX_DIRECTORIES } from '@cat-cafe/shared';
import { resolveBindingEffectivePath } from './work-topic-directory-probe.js';

/**
 * Build the read-only WorkTopic snapshot handed to an agent prompt.
 *
 * Bounded by design: at most 12 bound directories, label + path only, never a
 * directory walk. The caller has already proven topic ownership and that the
 * conversation belongs to the topic owner.
 */
export async function buildAgentContextSnapshot(input: {
  topic: WorkTopic;
  bindings: readonly WorkTopicDirectoryBinding[];
  currentThreadWorkingDirectory: string;
}): Promise<WorkTopicAgentContext> {
  const boundDirectories: Array<{ label: string; path: string; isCurrentCwd: boolean }> = [];
  for (const binding of input.bindings.slice(0, WORK_TOPIC_AGENT_CONTEXT_MAX_DIRECTORIES)) {
    const effective = await resolveBindingEffectivePath(binding);
    const path = effective.ok ? effective.path : binding.canonicalPath;
    boundDirectories.push({
      label: binding.label,
      path,
      isCurrentCwd: effective.ok && effective.path === input.currentThreadWorkingDirectory,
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
 */
export function formatWorkTopicAgentContext(context: WorkTopicAgentContext): string {
  const lines: string[] = [`- 工作主题：${oneLine(context.title, 120)}`];
  if (context.objective) lines.push(`- 事项目标：${oneLine(context.objective, 500)}`);
  lines.push(`- 当前会话工作目录：${context.currentThreadWorkingDirectory}`);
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
    `- 边界：当前会话唯一执行工作目录为 ${context.currentThreadWorkingDirectory}；列出的其他主题绑定目录仅作背景协作参考，不得假设已拥有其写权限，任何文件读写均须遵守当前工具与客户端沙箱边界。`,
  );
  return lines.join('\n');
}
