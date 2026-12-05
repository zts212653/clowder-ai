import { createHash } from 'node:crypto';
import { providerRequiresThreadWorkspace } from '../../../../../config/account-resolver.js';
import { findMonorepoRoot } from '../../../../../utils/monorepo-root.js';
import { resolvePersistentProjectPathDetailed } from '../../../../../utils/persistent-project-path.js';
import { resolveBootcampWorkspaceRoot } from '../../bootcamp/workspace-root.js';
import { DEFAULT_THREAD_ID, type IThreadStore, type Thread } from '../../stores/ports/ThreadStore.js';
import type { AgentService } from '../../types.js';
import { AgyNativeAgentService } from '../providers/agy-native/AgyNativeAgentService.js';
import { canUseDefaultThreadWorkspace, resolveDefaultThreadWorkspace } from './default-thread-workspace.js';
import { preflightRace } from './invoke-helpers.js';

export function defaultWorkspaceNotice(input: {
  workingDirectory: string;
  threadId: string;
  userId: string;
  sourceMessageId?: string;
}) {
  const { workingDirectory, threadId, userId, sourceMessageId } = input;
  const timestamp = Date.now();
  const content = threadId === DEFAULT_THREAD_ID ? '本次使用默认工作区。' : `本次使用默认工作区：${workingDirectory}`;
  if (!sourceMessageId) return { type: 'system_info' as const, content, timestamp };

  const key = createHash('sha256')
    .update(JSON.stringify([userId, sourceMessageId, workingDirectory]))
    .digest('hex');
  return {
    type: 'system_info' as const,
    content: JSON.stringify({
      type: 'default_workspace',
      notice: { id: `default-workspace:${key}`, content, timestamp },
    }),
    timestamp,
  };
}

export function requiresAgyThreadWorkspace(service: AgentService): boolean {
  const carrier = service.freshnessCarrierCapability?.().carrier;
  return service instanceof AgyNativeAgentService || carrier === 'agy_acp' || carrier === 'agy_stream_json';
}

export interface FrozenExecutionWorkspace {
  readonly thread?: Thread | null;
  readonly workingDirectory?: string;
  readonly workingProjectRoot?: string;
  readonly threadProjectPath?: string;
  readonly usesDefaultWorkspace: boolean;
}

/** Resolve the cwd before account launch identity and child admission, then pin it for this attempt. */
export async function freezeExecutionWorkspace(input: {
  threadStore: IThreadStore | null;
  threadId: string;
  userId: string;
  provider?: string;
  requiresAgyWorkspace?: boolean;
  requiresAppServerWorkspace?: boolean;
  allowDefaultWorkspace?: boolean;
  signal?: AbortSignal;
}): Promise<FrozenExecutionWorkspace> {
  const required =
    providerRequiresThreadWorkspace(input.provider as Parameters<typeof providerRequiresThreadWorkspace>[0]) ||
    input.requiresAgyWorkspace ||
    input.requiresAppServerWorkspace;
  const requiredBy = input.requiresAgyWorkspace
    ? 'AGY'
    : input.requiresAppServerWorkspace
      ? 'Codex App Server'
      : 'OpenCode';
  let thread: Thread | null | undefined;
  let failure: string | undefined;
  try {
    const resolved = await preflightRace(
      Promise.resolve(input.threadStore?.get(input.threadId)),
      'threadStore.get:execution-binding',
      input.signal,
    );
    thread = resolved ? structuredClone(resolved) : resolved;
  } catch {
    failure = `Unable to resolve thread workspace for ${input.threadId}. Retry this invocation.`;
  }
  let workingDirectory: string | undefined;
  let usesDefaultWorkspace = false;
  if (thread?.projectPath && thread.projectPath !== 'default') {
    if (thread.projectPath.startsWith('games/'))
      failure = `${requiredBy} requires a filesystem thread projectPath for ${input.threadId}; virtual game projectPath ${thread.projectPath} cannot be used as a working directory.`;
    else {
      const validated = await resolvePersistentProjectPathDetailed(thread.projectPath);
      if (validated.ok) {
        workingDirectory = validated.path;
        if (validated.remappedFrom && input.threadStore?.updateProjectPath) {
          try {
            await preflightRace(
              Promise.resolve(input.threadStore.updateProjectPath(input.threadId, validated.path)),
              'updateProjectPath:execution-binding',
              input.signal,
            );
          } catch {
            /* A metadata retry cannot invalidate the proven cwd for this attempt. */
          }
        }
      } else {
        const transient = ['io_error', 'runtime_root_invalid', 'runtime_workspace_missing'].includes(validated.reason);
        failure = transient
          ? `Unable to validate thread projectPath for ${input.threadId}: ${thread.projectPath}. ${validated.message ?? 'Transient filesystem error.'} Retry; if it persists, re-bind the thread's project workspace.`
          : `Invalid thread projectPath for ${input.threadId}: ${thread.projectPath}. Expected an existing directory under allowed roots.`;
      }
    }
  } else if (thread?.bootcampState) {
    const workspace = await resolveBootcampWorkspaceRoot();
    if (!workspace.ok) throw new Error(workspace.error);
    workingDirectory = workspace.projectPath;
  } else if (
    thread &&
    (required || input.provider === 'kimi' || input.allowDefaultWorkspace) &&
    canUseDefaultThreadWorkspace(thread, input.threadId, input.userId)
  ) {
    const workspace = await resolveDefaultThreadWorkspace();
    if (workspace.ok) {
      workingDirectory = workspace.path;
      usesDefaultWorkspace = true;
    } else failure = workspace.error;
  }
  if (required && input.threadStore && !workingDirectory)
    throw new Error(
      failure ??
        `${requiredBy} requires a thread projectPath for ${input.threadId}. Bind the thread to a project workspace before spawning ${requiredBy}.`,
    );
  return Object.freeze({
    thread,
    ...(workingDirectory ? { workingDirectory, workingProjectRoot: findMonorepoRoot(workingDirectory) } : {}),
    ...(thread?.projectPath ? { threadProjectPath: thread.projectPath } : {}),
    usesDefaultWorkspace,
  });
}
