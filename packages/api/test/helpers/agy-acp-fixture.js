import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';

const roots = [];
export function cleanupAgyAcpFixtures() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function createAgyAcpFixture({
  resumeFails = false,
  replacement = false,
  empty = false,
  capability = true,
  stopReason = 'end_turn',
  providerError = false,
  wrongModel = false,
  mcpServers = [],
  onResume = () => {},
  onPrompt = () => {},
  reusedSessionHost = true,
  allowWorkspaceExecutableConfig = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-integration-'));
  roots.push(root);
  const workspace = join(root, 'work');
  const home = join(root, 'profile');
  mkdirSync(workspace);
  mkdirSync(home);
  const calls = [];
  const configOptions = [
    {
      id: 'model',
      currentValue: wrongModel ? 'other-model' : 'model',
      options: [{ value: wrongModel ? 'other-model' : 'model' }],
    },
  ];
  const client = {
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
      _meta: { antigravity: { systemPrompt: { append: capability } } },
    },
    promptCapabilities: {},
    newSession: async (...args) => {
      calls.push(['new', ...args]);
      return { sessionId: 'acp-original', configOptions };
    },
    loadSession: async (...args) => {
      calls.push(['load', ...args]);
      if (resumeFails) throw new Error('trajectory missing');
      return { sessionId: replacement ? 'replacement' : args[0], configOptions };
    },
    resumeSession: async (...args) => {
      calls.push(['resume', ...args]);
      onResume(args);
      if (resumeFails) throw new Error('trajectory missing');
      return { sessionId: replacement ? 'replacement' : args[0], configOptions };
    },
    setSessionConfigOption: async (...args) => calls.push(['model', ...args]),
    setSessionPermissionHandler: (...args) => calls.push(['permission', ...args]),
    cancelSession: (...args) => calls.push(['cancel', ...args]),
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
    recentCapacitySignal: null,
    async *promptStream(id, input) {
      calls.push(['prompt', id, input]);
      await onPrompt(id, input);
      if (!empty)
        yield {
          sessionId: id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } },
        };
      if (providerError) throw new Error('AGY ACP provider execution failed (session-scoped stderr diagnostic)');
      return stopReason;
    },
  };
  const pool = {
    reusedSessionHost,
    acquire: async () => ({
      client,
      release: () => calls.push(['release']),
      canResumeRequestedSession: true,
      reusedSessionHost: pool.reusedSessionHost,
    }),
    rememberSession() {},
    release: () => calls.push(['release']),
  };
  const service = new AcpAgentService({
    catId: 'gemini-argon',
    pool,
    poolKey: { projectPath: workspace, providerProfile: 'argon' },
    projectRoot: workspace,
    providerName: 'google',
    modelName: 'model',
    sessionModel: 'model',
    mcpServers,
    antigravity: {
      profile: {
        carrier: 'acp',
        enabled: true,
        profileId: 'argon',
        model: 'model',
        autoApprove: true,
        allowWorkspaceExecutableConfig,
      },
      profileHome: home,
      l0CompilerFn: async () => 'CANONICAL-L0-NONCE',
    },
  });
  const options = {
    workingDirectory: workspace,
    auditContext: { userId: 'owner', threadId: 'thread', invocationId: 'invocation', catId: 'gemini-argon' },
  };
  return { service, calls, options, workspace, home, pool };
}
