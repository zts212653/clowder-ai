import { realpath } from 'node:fs/promises';
import type { NativeSessionBinding } from '@cat-cafe/shared';
import type { AcpPermissionHandler } from '../../../cats/services/agents/providers/acp/AcpClient.js';
import { createAgyAcpPermissionHandler } from '../../../cats/services/agents/providers/acp/agy/agy-acp-permission.js';
import { createAcpPermissionHandler } from '../../../cats/services/agents/providers/acp/permissions/acp-permission-interaction.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';

type Saved = NonNullable<AgentServiceOptions['registeredAcpLaunch']>;

export const fileTools = ['view_file', 'read_file', 'write_to_file', 'write_file', 'replace_file_content', 'edit_file'];
export async function workspaceFileMode(saved: Saved, options: AgentServiceOptions, cwd: string) {
  const profile = saved.agyProfile;
  if (!profile || options.toolExecutionPolicy || !profile.trustedWorkspaces?.length) return;
  const roots = await Promise.all(profile.trustedWorkspaces.map((path) => realpath(path).catch(() => undefined)));
  if (!roots.includes(cwd)) return;
  if (saved.executionApproval !== 'ask_user' && (profile.allowWorkspaceWrites || profile.autoApprove))
    return 'auto' as const;
  if (options.auditContext && options.runtimeInteractionPort) return 'ask_user' as const;
}

export function currentSavedAgyPermission(input: {
  launch: { fileMode?: 'auto' | 'ask_user'; mcpNames?: readonly string[] };
  binding: NativeSessionBinding;
  options: AgentServiceOptions;
  active: AbortSignal;
  isActive: () => boolean;
}): AcpPermissionHandler {
  const { launch, binding, options, active, isActive } = input;
  const guard = createAgyAcpPermissionHandler({
    sessionId: binding.cliSessionId,
    workspace: binding.workspaceRoot,
    profileHome: binding.profileHome,
    autoApprove: launch.fileMode === 'auto',
    delegateApprovalToHost: launch.fileMode === 'ask_user',
    readOnly: !launch.fileMode,
    mcpServers: launch.mcpNames ?? [],
    workspaceFileTools: options.requiredTools?.length ? options.requiredTools : fileTools,
    isActive,
  });
  const audit = options.auditContext;
  return launch.fileMode === 'ask_user' && audit
    ? createAcpPermissionHandler({
        mode: 'ask_user',
        sessionId: binding.cliSessionId,
        guard,
        owner: {
          userId: audit.userId,
          threadId: audit.threadId,
          catId: audit.catId,
          invocationId: audit.invocationId,
        },
        port: options.runtimeInteractionPort,
        signal: active,
        isActive,
      })
    : guard;
}
