import { expect, it } from 'vitest';
import { initialState } from '../../hub-cat-editor.model';
import { buildNativeCreationPayload } from '../native-creation-payload';

it('creates a plugin-managed ACP member without asking for a native executable', () => {
  const agentProvider = 'plugin:official.agent-dsh/dsh';
  expect(
    buildNativeCreationPayload({
      ...initialState(),
      clientId: 'acp',
      carrier: 'acp',
      catId: 'first-run-role',
      name: 'First Run Role',
      displayName: 'First Run Role',
      mentionPatterns: '@first-run-role',
      configurationSource: 'native_tool',
      acpAgentProvider: agentProvider,
      acpCommand: 'plugin-agent',
    }),
  ).toMatchObject({
    agentProvider,
    clientId: 'acp',
    carrier: 'acp',
    acp: { command: 'plugin-agent', startupArgs: [] },
    defaultModel: '',
  });
});
