import { agentAdapterSessionIdPatternSchema } from '@clowder-ai/agent-contract';
import bundledAgentInputs from '../../src/domains/plugin/bundled-agent-archive-inputs.json' with { type: 'json' };

const historyPatterns = new Map(
  bundledAgentInputs.packages.flatMap(({ adapterDeclaration }) =>
    adapterDeclaration.adapters.flatMap(({ id, operations, sessionIdPattern }) =>
      operations.includes('listLocalSessions') || operations.includes('inspectLocalSession')
        ? [[id, agentAdapterSessionIdPatternSchema.parse(sessionIdPattern)]]
        : [],
    ),
  ),
);

/** Route fixtures select a real bundled grammar for each synthetic active member. */
export function localHistoryAccess(bindings = { codex: 'codex' }) {
  return {
    supportsLocalSessionRead: (catId) => Object.hasOwn(bindings, catId),
    localSessionIdPattern: async (catId) => historyPatterns.get(bindings[catId]) ?? null,
  };
}
