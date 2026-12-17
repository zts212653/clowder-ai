import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCatId, type ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { captureHostExecutionBoundary } from '../../src/domains/cats/services/agents/invocation/host-execution-boundary.js';
import { invokeSingleCat } from '../../src/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { AgentSessionBridgeService } from '../../src/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { ContextEpochOwner } from '../../src/domains/cats/services/session/context/ContextEpochOwner.js';
import { SessionSealer } from '../../src/domains/cats/services/session/SessionSealer.js';
import { TranscriptWriter } from '../../src/domains/cats/services/session/TranscriptWriter.js';
import { InMemoryContextEpochStore } from '../../src/domains/cats/services/stores/ports/ContextEpochStore.js';
import { MessageStore } from '../../src/domains/cats/services/stores/ports/MessageStore.js';
import { SessionChainStore } from '../../src/domains/cats/services/stores/ports/SessionChainStore.js';
import { createAgentAdapterSessionProvider } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';

test('official Claude credential refresh seals the prior binding, starts a fresh native session with Host history, and submits turn input once', async (t) => {
  const lifetime = new AbortController();
  const catId = createCatId('claude-cred-refresh-e2e');
  const workspace = await mkdtemp(join(tmpdir(), 'claude-cred-refresh-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const events: string[] = [];
  const submittedPrompts: string[] = [];
  let openedCounter = 0;

  const provider = createAgentAdapterSessionProvider(
    async (action, params, _signal, hostSession) => {
      if (action === 'release') {
        events.push(`release:${String(params.sessionId)}:${String(params.reason)}`);
        return { ok: true };
      }
      if (action === 'openSession') {
        openedCounter += 1;
        const nativeId = `native-claude-${openedCounter}`;
        events.push(
          `open:${String(params.sessionId)}:${hostSession?.executionAccount?.credentialVersion ?? 'none'}:${hostSession?.resumeNativeSessionId ?? 'fresh'}`,
        );
        return { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } };
      }
      if (action === 'startTurn') {
        const prompt = String(params.prompt);
        await hostSession?.hostOptions?.beforeProviderLaunch?.({
          v: 1,
          message: { body: prompt },
          nativeInstructions: [{ body: hostSession.instructions, injectionDecision: 'native_l0_compiled' }],
          runtime: { provider: 'anthropic', carrier: 'print_sdk', protocol: 'stream-json' },
          tools: { finalSurface: 'unknown' },
          providerNativeVisibility: 'unknown',
        });
        submittedPrompts.push(prompt);
        events.push(
          `turn:${String(params.sessionId)}:${hostSession?.nativeSessionId ?? 'none'}:${hostSession?.executionAccount?.credentialVersion ?? 'none'}`,
        );
        return (async function* () {
          if (hostSession?.nativeSessionId) {
            yield { type: 'native_bound', nativeSessionId: hostSession.nativeSessionId };
          }
          yield { type: 'output', text: `reply:${hostSession?.nativeSessionId}`, textMode: 'append' };
          yield { type: 'done', outcome: 'completed' };
        })();
      }
      assert.fail(`Unexpected adapter action: ${action}`);
    },
    lifetime.signal,
    { restoreHistoryOnIdentityChange: true },
  );

  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  registry.register(ref, () => provider);
  const service = new RegisteredSessionAgentService({ catId, ref, registry });
  t.after(() => service.releaseAll('fixture_complete'));

  const chain = new SessionChainStore();
  const writer = new TranscriptWriter({ dataDir: workspace });
  const sealer = new SessionSealer(chain, writer);
  const messageStore = new MessageStore();
  let storedNativeSessionId: string | undefined;
  let invCounter = 0;
  const deps = {
    registry: {
      create: () => ({ invocationId: `inv-cred-${++invCounter}`, callbackToken: `tok-cred-${invCounter}` }),
      verify: async () => ({ ok: false as const, reason: 'unknown_invocation' as const }),
    },
    sessionManager: {
      get: async () => storedNativeSessionId,
      getOrCreate: async () => ({}),
      store: async (_u: string, _c: string, _t: string, id: string) => {
        storedNativeSessionId = id;
      },
      delete: async () => {
        storedNativeSessionId = undefined;
      },
      resolveWorkingDirectory: () => workspace,
    },
    threadStore: {
      get: async () => ({ projectPath: workspace, createdBy: 'owner' }),
      updateParticipantActivity: async () => {},
    },
    apiUrl: 'http://127.0.0.1:3004',
    contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
    messageStore,
    transcriptWriter: writer,
    sessionChainStore: chain,
    sessionSealer: sealer,
  } as unknown as Parameters<typeof invokeSingleCat>[0];

  const accountV1: ExecutionAccountSnapshot = {
    accountRef: 'claude-oauth-primary',
    displayName: 'Claude Primary',
    authType: 'oauth',
    accountRevision: 'rev-v1',
    credentialVersion: 'cred-v1',
  };
  const accountV2: ExecutionAccountSnapshot = {
    accountRef: 'claude-oauth-primary',
    displayName: 'Claude Primary',
    authType: 'oauth',
    accountRevision: 'rev-v2',
    credentialVersion: 'cred-v2',
  };

  const makeBinding = (executionAccount: ExecutionAccountSnapshot) => {
    const implementation = service.implementationSnapshot();
    const base = {
      workspace: { workingDirectory: workspace, usesDefaultWorkspace: false },
      projectRoot: workspace,
      effectiveAccountRef: executionAccount.accountRef,
      resolvedAccount: null,
      sharedMcpLaunch: { transport: 'stdio' },
      implementation,
      executionAccount,
    };
    return {
      ...base,
      hostExecutionBoundary: captureHostExecutionBoundary(base, 'undeclared', {
        clientId: implementation.clientId,
        implementation,
      }),
    };
  };

  // Turn 1: opens initial native binding under cred-v1
  const turn1 = await Array.fromAsync(
    invokeSingleCat(deps, {
      catId,
      service: service.forInvocation(),
      prompt: 'TURN_1_INPUT',
      userId: 'owner',
      threadId: 'thread-cred-refresh',
      isLastCat: true,
      executionBinding: makeBinding(accountV1),
      rebuildPromptAfterSessionSeal: async () => 'UNEXPECTED_TURN1_REBUILD',
    }),
  );
  assert.equal(
    turn1.find((m) => m.type === 'error'),
    undefined,
    JSON.stringify(turn1),
  );
  assert.equal(turn1.find((m) => m.type === 'text')?.content, 'reply:native-claude-1', JSON.stringify(turn1));
  const firstLogical = await chain.getActive(catId, 'thread-cred-refresh', 'owner');
  assert.ok(firstLogical);
  assert.equal(firstLogical.cliSessionId, 'native-claude-1');

  // Turn 2: same accountRef + authType + same credentialVersion continues reusing the open binding
  const turn2 = await Array.fromAsync(
    invokeSingleCat(deps, {
      catId,
      service: service.forInvocation(),
      prompt: 'TURN_2_SAME_CRED',
      userId: 'owner',
      threadId: 'thread-cred-refresh',
      isLastCat: true,
      executionBinding: makeBinding(accountV1),
      rebuildPromptAfterSessionSeal: async () => 'UNEXPECTED_TURN2_REBUILD',
    }),
  );
  assert.equal(
    turn2.find((m) => m.type === 'error'),
    undefined,
    JSON.stringify(turn2),
  );
  assert.equal(turn2.find((m) => m.type === 'text')?.content, 'reply:native-claude-1');
  assert.equal(openedCounter, 1, 'unchanged account continues on the same native binding');

  // Turn 3: same accountRef + authType, refreshed accountRevision + credentialVersion
  let rebuildCount = 0;
  const turn3 = await Array.fromAsync(
    invokeSingleCat(deps, {
      catId,
      service: service.forInvocation(),
      prompt: 'TURN_3_REFRESHED_INPUT',
      userId: 'owner',
      threadId: 'thread-cred-refresh',
      isLastCat: true,
      executionBinding: makeBinding(accountV2),
      rebuildPromptAfterSessionSeal: async () => {
        rebuildCount += 1;
        return 'HOST_AUTHORIZED_HISTORY\nTURN_3_REFRESHED_INPUT';
      },
    }),
  );
  assert.equal(
    turn3.find((m) => m.type === 'error'),
    undefined,
    JSON.stringify(turn3),
  );
  assert.equal(turn3.find((m) => m.type === 'text')?.content, 'reply:native-claude-2');
  assert.equal(rebuildCount, 1, 'Host history rebuild runs once after sealing the old binding');

  const sealedFirst = await chain.get(firstLogical.id);
  assert.equal(sealedFirst?.status, 'sealed');
  assert.equal(sealedFirst?.sealReason, 'native_binding_changed');
  const activeSecond = await chain.getActive(catId, 'thread-cred-refresh', 'owner');
  assert.ok(activeSecond);
  assert.notEqual(activeSecond.id, firstLogical.id);
  assert.equal(activeSecond.seq, firstLogical.seq + 1);
  assert.equal(activeSecond.cliSessionId, 'native-claude-2');

  // Verify strict single submission for Turn 3 (no double submit on old + new session)
  const turn3Submissions = submittedPrompts.filter((p) => p.includes('TURN_3_REFRESHED_INPUT'));
  assert.equal(turn3Submissions.length, 1, `expected Turn 3 submitted once, got: ${JSON.stringify(turn3Submissions)}`);
  assert.equal(turn3Submissions[0], 'HOST_AUTHORIZED_HISTORY\nTURN_3_REFRESHED_INPUT');
  assert.deepEqual(events, [
    `open:${firstLogical.id}:cred-v1:fresh`,
    `turn:${firstLogical.id}:native-claude-1:cred-v1`,
    `turn:${firstLogical.id}:native-claude-1:cred-v1`,
    `release:${firstLogical.id}:execution_account_credentials_refreshed`,
    `open:${activeSecond.id}:cred-v2:fresh`,
    `turn:${activeSecond.id}:native-claude-2:cred-v2`,
  ]);
});

test('execution account isolation still rejects different accounts, missing credential proof, and requireExactResume', async () => {
  const lifetime = new AbortController();
  const catId = createCatId('claude-cred-isolation');

  let openCalls = 0;
  let releaseCalls = 0;
  let turnCalls = 0;
  const provider = createAgentAdapterSessionProvider(
    async (action) => {
      if (action === 'openSession') {
        openCalls += 1;
        return { ok: true, binding: { state: 'bound', nativeSessionId: `native-iso-${openCalls}` } };
      }
      if (action === 'release') {
        releaseCalls += 1;
        return { ok: true };
      }
      if (action === 'startTurn') {
        turnCalls += 1;
        return (async function* () {
          yield { type: 'done', outcome: 'completed' };
        })();
      }
      assert.fail(`Unexpected adapter action: ${action}`);
    },
    lifetime.signal,
    { restoreHistoryOnIdentityChange: true },
  );

  const bridge = new AgentSessionBridgeService({
    catId,
    provider,
    passHostOptions: true,
    resolveHostSession: (opts) => ({ sessionId: opts?.hostSessionId ?? '', resumeNativeSessionId: opts?.sessionId }),
  });

  const baseAccount: ExecutionAccountSnapshot = {
    accountRef: 'claude-acct-a',
    displayName: 'Account A',
    authType: 'oauth',
    accountRevision: 'rev-1',
    credentialVersion: 'cred-1',
  };

  const invoke = (
    invocationId: string,
    executionAccount: ExecutionAccountSnapshot | undefined,
    extra: { requireExactResume?: boolean; sessionId?: string } = {},
  ) =>
    Array.fromAsync(
      bridge.invoke('isolation check', {
        invocationId,
        hostSessionId: 'iso-host',
        executionAccount,
        ...extra,
      }),
    );

  // Establish initial open binding under baseAccount
  const initial = await invoke('turn-1', baseAccount);
  assert.equal(initial.at(-1)?.errorCode, undefined);
  assert.equal(openCalls, 1);
  assert.equal(turnCalls, 1);

  // 1. Different accountRef -> rejected, no reopen, no worker turn
  const diffRef = await invoke('turn-diff-ref', {
    ...baseAccount,
    accountRef: 'claude-acct-b',
    accountRevision: 'rev-2',
    credentialVersion: 'cred-2',
  });
  assert.equal(diffRef.at(-1)?.errorCode, 'session_unavailable');

  // 2. Different authType -> rejected
  const diffAuth = await invoke('turn-diff-auth', {
    ...baseAccount,
    authType: 'api_key',
    accountRevision: 'rev-2',
    credentialVersion: 'cred-2',
  });
  assert.equal(diffAuth.at(-1)?.errorCode, 'session_unavailable');

  // 3. Missing credential proof on incoming turn -> rejected
  const missingProof = await invoke('turn-missing-proof', {
    accountRef: baseAccount.accountRef,
    displayName: baseAccount.displayName,
    authType: baseAccount.authType,
    accountRevision: 'rev-2',
  });
  assert.equal(missingProof.at(-1)?.errorCode, 'session_unavailable');

  // 4. Unchanged credentialVersion with changed accountRevision -> rejected
  const configDrift = await invoke('turn-config-drift', {
    ...baseAccount,
    accountRevision: 'rev-2',
  });
  assert.equal(configDrift.at(-1)?.errorCode, 'session_unavailable');

  // 5. Same-account credential refresh with requireExactResume -> rejected, no release or fresh open
  const exactResume = await invoke(
    'turn-exact',
    {
      ...baseAccount,
      accountRevision: 'rev-2',
      credentialVersion: 'cred-2',
    },
    { requireExactResume: true, sessionId: 'native-iso-1' },
  );
  assert.equal(exactResume.at(-1)?.errorCode, 'resume_unavailable');

  assert.equal(openCalls, 1, 'none of the isolated cases may open a new native session');
  assert.equal(releaseCalls, 0, 'rejected isolated calls must not release the active binding');
  assert.equal(turnCalls, 1, 'none of the isolated cases may dispatch startTurn to the adapter');

  // Original account still continues cleanly, while a binding without initial credentialVersion also stays isolated
  const stillWorks = await invoke('turn-original', baseAccount);
  assert.equal(stillWorks.at(-1)?.errorCode, undefined);
  assert.equal(turnCalls, 2);

  // Separate session established WITHOUT credentialVersion (missing prior credential proof)
  const noProofFirst = await Array.fromAsync(
    bridge.invoke('no-proof-first', {
      invocationId: 'turn-np-1',
      hostSessionId: 'iso-host-no-proof',
      executionAccount: {
        accountRef: 'claude-acct-np',
        displayName: 'No Proof',
        authType: 'oauth',
        accountRevision: 'rev-1',
      },
    }),
  );
  assert.equal(noProofFirst.at(-1)?.errorCode, undefined);
  const noProofSecond = await Array.fromAsync(
    bridge.invoke('no-proof-second', {
      invocationId: 'turn-np-2',
      hostSessionId: 'iso-host-no-proof',
      executionAccount: {
        accountRef: 'claude-acct-np',
        displayName: 'No Proof',
        authType: 'oauth',
        accountRevision: 'rev-2',
        credentialVersion: 'cred-2',
      },
    }),
  );
  assert.equal(noProofSecond.at(-1)?.errorCode, 'session_unavailable');
  assert.equal(turnCalls, 3);

  await bridge.releaseAll('fixture_complete');
});
