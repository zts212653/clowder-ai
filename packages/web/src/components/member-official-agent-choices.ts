import type { ClientId } from './hub-cat-editor.model';

export function officialFirstPartyPluginMeta(ref?: string | null):
  | {
      readonly clientId: ClientId;
      readonly memberCarriers: readonly ('sdk' | 'app_server' | 'cli' | 'acp')[];
      readonly isFirstParty: true;
    }
  | undefined {
  switch (ref) {
    case 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk':
    case 'plugin:official.agent-claude-code/claude-sdk':
      return { clientId: 'anthropic', memberCarriers: ['sdk'], isFirstParty: true };
    case 'plugin:official.agent-claude-code/claude-code':
      return { clientId: 'anthropic', memberCarriers: ['cli'], isFirstParty: true };
    case 'plugin:local.agent-codex-app-server-candidate/codex-app-server':
    case 'plugin:official.agent-codex/codex-app-server':
      return { clientId: 'openai', memberCarriers: ['app_server'], isFirstParty: true };
    case 'plugin:official.agent-codex/codex':
      return { clientId: 'openai', memberCarriers: ['cli'], isFirstParty: true };
    case 'plugin:official.agent-agy/agy':
      return { clientId: 'google', memberCarriers: ['cli', 'acp'], isFirstParty: true };
    case 'plugin:official.agent-kimi/kimi':
      return { clientId: 'kimi', memberCarriers: ['cli', 'acp'], isFirstParty: true };
    case 'plugin:local.agent-opencode-run-json-candidate/opencode-run-json':
    case 'plugin:official.agent-opencode/opencode-run-json':
      return { clientId: 'opencode', memberCarriers: ['cli'], isFirstParty: true };
    case 'plugin:official.agent-opencode/opencode':
      return { clientId: 'opencode', memberCarriers: ['acp'], isFirstParty: true };
    case 'plugin:official.agent-a2a/a2a':
      return { clientId: 'a2a', memberCarriers: ['cli'], isFirstParty: true };
    case 'plugin:official.agent-dsh/dsh':
      return { clientId: 'acp', memberCarriers: ['acp'], isFirstParty: true };
    default:
      return undefined;
  }
}

export function matchesOfficialFirstPartyPlugin(
  ref: string | null | undefined,
  clientId: string | undefined,
  carrier: string | undefined,
): boolean {
  const meta = officialFirstPartyPluginMeta(ref);
  if (!meta || !carrier) return false;
  return meta.clientId === clientId && meta.memberCarriers.includes(carrier as 'sdk' | 'app_server' | 'cli' | 'acp');
}
