import { describe, expect, it } from 'vitest';
import { isDshMember } from '../member-model-display';

const DSH_COMMAND = 'G:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';
const DSH_ARGS = ['--profile', 'acp', '--patch', 'member.patch.yml'];
const DSH_PLUGIN_REF = 'plugin:official.agent-dsh/dsh';

const pluginDsh = {
  clientId: 'acp',
  agentProvider: DSH_PLUGIN_REF,
  acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' as const },
};

describe('isDshMember', () => {
  it('recognizes the official DSH adapter member by its binding', () => {
    // The official ref is the Host boundary (#258); the member still launches the real dsh executable.
    expect(isDshMember(pluginDsh)).toBe(true);
  });

  it('recognizes the official DSH adapter even when the plugin bridge is the reported launch', () => {
    expect(isDshMember({ ...pluginDsh, acp: { command: 'plugin-agent', startupArgs: [], transport: 'stdio' } })).toBe(
      true,
    );
  });

  it('recognizes a native DSH member without a provider binding', () => {
    expect(
      isDshMember({
        clientId: 'acp',
        acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' },
      }),
    ).toBe(true);
  });

  it('does not accept the native plugin bridge command as DSH', () => {
    expect(
      isDshMember({
        clientId: 'acp',
        acp: { command: 'plugin-agent', startupArgs: [], transport: 'stdio' },
      }),
    ).toBe(false);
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

  it('does not treat a generic plugin carrying an old DSH launch as the DSH member', () => {
    // Wider than #258: a real dsh executable alone is not enough once a non-official provider binding is set.
    expect(
      isDshMember({
        clientId: 'acp',
        agentProvider: 'plugin:acme/custom-dsh',
        acp: { command: DSH_COMMAND, startupArgs: DSH_ARGS, transport: 'stdio' },
      }),
    ).toBe(false);
  });
});
