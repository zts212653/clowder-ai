import type { AgentServiceOptions } from '../../types.js';
import { compileL0ViaSubprocess } from '../providers/l0-compiler.js';

export function compileAgyAcpRoleInstructions(
  catId: string,
  options: AgentServiceOptions | undefined,
  compile = compileL0ViaSubprocess,
) {
  return compile({
    frozenInput: options?.frozenL0Input,
    requireFrozenInput: true,
    catId,
    userId: options?.callbackEnv?.CAT_CAFE_USER_ID ?? options?.auditContext?.userId,
    projection: 'owner',
  });
}

export function agyAcpMemberPreparation(catId: string) {
  return {
    async resolveInstructions(options: AgentServiceOptions) {
      return options.registeredAcpLaunch?.agyProfile
        ? compileAgyAcpRoleInstructions(catId, options)
        : (options.systemPrompt ?? '');
    },
  };
}
