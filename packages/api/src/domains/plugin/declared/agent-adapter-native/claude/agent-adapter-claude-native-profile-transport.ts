import type { CatId } from '@cat-cafe/shared';
import { captureClaudeMcpConfig } from '../../../../cats/services/agents/providers/claude-mcp-config.js';
import type { AgentService } from '../../../../cats/services/types.js';

export function claudeNativeMemberPreparation(catId: CatId, mcpServerPath: string) {
  const nativePreparation: Pick<AgentService, 'injectsL0Natively' | 'captureInvocationOptions'> = {
    injectsL0Natively: () => true,
    async captureInvocationOptions(input) {
      if (input.mcpSupport === false) return {};
      return captureClaudeMcpConfig({ ...input, catId, mcpServerPath });
    },
  };
  return { nativePreparation };
}
