import { describe, expect, it } from 'vitest';
import { isDshMember } from '../member-model-display';

const DSH_COMMAND = 'G:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';
const DSH_ARGS = ['--profile', 'acp', '--patch', 'member.patch.yml'];

const pluginDsh = {
  clientId: 'acp',
  agentProvider: 'plugin:official.agent-dsh/dsh',
  acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' as const },
};

describe('isDshMember', () => {
  it('recognizes the official DSH adapter member by its real DSH launch', () => {
    // The plugin binding hosts the adapter; the member still launches the real dsh executable.
    expect(isDshMember(pluginDsh)).toBe(true);
  });

  it('recognizes a native DSH member without a provider binding', () => {
    expect(
      isDshMember({
        clientId: 'acp',
        acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' },
      }),
    ).toBe(true);
  });

  it('never turns another plugin carrier into DSH', () => {
    expect(
      isDshMember({
        clientId: 'acp',
        agentProvider: 'plugin:official.agent-claude-code/claude-code',
        acp: { command: 'plugin-agent', startupArgs: [], transport: 'stdio' },
      }),
    ).toBe(false);
  });

  it('does not accept the plugin bridge command as the DSH launcher', () => {
    expect(
      isDshMember({
        ...pluginDsh,
        acp: { ...pluginDsh.acp, command: 'plugin-agent', startupArgs: [] },
      }),
    ).toBe(false);
  });
});
