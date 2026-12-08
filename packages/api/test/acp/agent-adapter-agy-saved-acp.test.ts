import assert from 'node:assert/strict';
import { rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentAdapterLaunchPlan } from '@clowder-ai/agent-contract';
import { createAgentLaunchHome } from '../../src/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { createAgentLaunchTransport } from '../../src/domains/plugin/declared/agent-adapter/launch/agent-launch-transport.js';
import type { AgentAdapterV2HostContext } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';

test('saved ACP launch admits the original durable session and rejects a mismatched owner, native ID or path', async (t) => {
  const root = await createAgentLaunchHome();
  const packageRoot = await createAgentLaunchHome(root);
  const workspace = await createAgentLaunchHome(root);
  const legacyDataRoot = await createAgentLaunchHome(root);
  const previous = process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS;
  const dataRoot = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = workspace;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS;
    else process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = previous;
    if (dataRoot === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = dataRoot;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    join(packageRoot, 'helper.mjs'),
    [
      "import { readFile } from 'node:fs/promises';",
      "const input = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));",
      'const { legacyHistoryDirectory, nativeSessionBinding } = input;',
      'console.log(JSON.stringify({ legacyHistoryDirectory, nativeSessionBinding }));',
    ].join('\n'),
  );

  const plan = {
    id: 'saved-acp',
    action: 'openSession',
    args: [],
    cwd: 'workspace',
    transport: 'stdio',
    executable: { source: 'packageNode', command: 'helper.mjs', nativeInput: { resumeBinding: true } },
  } satisfies AgentAdapterLaunchPlan;
  const binding = {
    v: 1,
    carrier: 'agy_acp',
    cliSessionId: '76717c81-70fa-417f-82fb-03964cec5b9e',
    workspaceRoot: workspace,
    profileHome: legacyDataRoot,
    l0Hash: 'fixture',
    model: 'fixture-model',
    permissionMode: 'request-review',
    agentName: 'cat-cafe-fixture',
  } as const;
  const profileOwner = { userId: 'fixture-owner', threadId: 'fixture-thread' };
  const stored = {
    id: 'original-host-session',
    status: 'active',
    seq: 1,
    messageCount: 2,
    compressionCount: null,
    createdAt: 1,
    updatedAt: 2,
    catId: 'fixture',
    cliSessionId: binding.cliSessionId,
    nativeSessionBinding: binding,
    ...profileOwner,
  } as const;
  const lookup = t.mock.fn((id: string) => (id === stored.id ? stored : null));
  const context = {
    action: 'openSession',
    cwd: workspace,
    invocationId: 'resume-after-restart',
    roleId: stored.catId,
    requestedNativeSessionId: binding.cliSessionId,
    nativePreferences: { nativeSessionBinding: binding },
    profileOwner,
    nativeHistory: { authority: { legacyDataRoot, store: { get: lookup } }, hostSessionId: stored.id },
  } satisfies AgentAdapterV2HostContext;
  const launch = createAgentLaunchTransport({
    plans: [plan],
    activation: t.signal,
    packageRoot,
    packageDigest: 'fixture-digest',
    managedProfile: { scope: 'session', implementation: 'fixture' },
    readAuthority: async () => ({
      instance: { packageDigest: 'fixture-digest', lifecycleRevision: 1 },
      lifetime: t.signal,
    }),
    assertMember() {},
    async invoke(action, params, signal, ports) {
      if (action === 'release') return;
      const process = await ports!.openProcess!({ hostSessionId: params.sessionId as string, planId: plan.id }, signal);
      try {
        const [output, [exit]] = await Promise.all([Array.fromAsync(process.stdout), Array.fromAsync(process.exit)]);
        assert.equal(exit.code, 0);
        return JSON.parse(Buffer.concat(output).toString());
      } finally {
        await process.terminate();
      }
    },
  });
  const open = (value: AgentAdapterV2HostContext) =>
    launch('openSession', { sessionId: 'next-invocation' }, t.signal, value);
  await assert.rejects(
    open({ ...context, profileOwner: { ...profileOwner, userId: 'foreign' } }),
    /outside its admitted session/,
  );
  await assert.rejects(
    open({
      ...context,
      nativePreferences: {
        nativeSessionBinding: { ...binding, cliSessionId: 'wrong-id' },
      },
    }),
    /outside its admitted session/,
  );
  const linked = join(root, 'foreign-alias');
  await symlink(legacyDataRoot, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    open({
      ...context,
      nativeHistory: {
        ...context.nativeHistory,
        authority: { ...context.nativeHistory.authority, legacyDataRoot: linked },
      },
    }),
    /directory is unsafe/,
  );
  await assert.rejects(open({ ...context, hasNonTextContent: true }), /admitted native input format/);
  assert.deepEqual(await open(context), { legacyHistoryDirectory: legacyDataRoot, nativeSessionBinding: binding });
  assert.ok(lookup.mock.calls.every(({ arguments: args }) => args[0] === stored.id));
  await launch('release', { sessionId: 'next-invocation' }, t.signal);
});
