import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type AgentAdapterNativeRuntime,
  agentAdapterDeclaration,
  agentAdapterEntries,
} from '@clowder-ai/agent-contract';
import { projectAgentAdapterPorts } from '../../src/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../src/domains/plugin/bundled-plugin-definitions.js';

test('declared native compaction receives scoped preparation only for its existing profile plan', async () => {
  const bundle = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === 'official.agent-claude-code');
  assert.ok(bundle);
  const declaration = agentAdapterDeclaration.parse(bundle.producer.adapterDeclaration);
  const entry = agentAdapterEntries(declaration).find(({ id }) => id === 'claude-code');
  assert.ok(entry && 'launchPlan' in entry);
  assert.deepEqual([...entry.carriers].sort(), ['cli', 'sdk']);
  assert.ok('legacyRefs' in entry && entry.legacyRefs?.includes('plugin:official.agent-claude-code/claude-sdk'));
  assert.ok(
    'legacyRefs' in entry && entry.legacyRefs?.includes('plugin:local.agent-claude-code-sdk-candidate/claude-sdk'),
  );

  const execution = new AbortController();
  const request = new AbortController();
  const profile = { cwd: '/fixture', profileHome: '/fixture/.claude', existingProfile: true, readOnly: true } as const;
  let prepareSignal: AbortSignal | undefined;
  const native: AgentAdapterNativeRuntime = {
    async openProcess() {
      assert.fail('preparing a profile must never launch a process');
    },
    async prepare({ hostSessionId }, signal) {
      assert.equal(hostSessionId, 'fixture-session');
      prepareSignal = signal;
      return profile;
    },
  };
  const compact = projectAgentAdapterPorts(entry, 'compact', execution.signal, native);
  assert.ok(compact?.prepare);
  assert.deepEqual(
    await compact.prepare({ hostSessionId: 'fixture-session', instructions: 'fixture instructions' }, request.signal),
    profile,
  );
  assert.equal(prepareSignal?.aborted, false);
  execution.abort();
  assert.equal(prepareSignal?.aborted, true);

  const controlWithoutProfilePlan = {
    ...entry,
    launchPlan: entry.launchPlan?.map((plan) => {
      const { executable } = plan;
      if (plan.action !== 'compact' || executable.source !== 'packageNode') return plan;
      const { existingProfile: _profile, ...nativeInput } = executable.nativeInput ?? {};
      return { ...plan, executable: { ...executable, nativeInput } };
    }),
  };
  assert.equal(
    projectAgentAdapterPorts(controlWithoutProfilePlan, 'compact', request.signal, native)?.prepare,
    undefined,
  );
  assert.equal(projectAgentAdapterPorts(entry, 'fork', request.signal, native)?.prepare, undefined);
});
