import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { writeCatalogAccount } from '../../../dist/config/catalog-accounts.js';
import { writeCredential } from '../../../dist/config/credentials.js';
import { callbacksRoutes } from '../../../dist/routes/callbacks.js';
import '../../helpers/setup-cat-registry.js';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { routeSerial } from '../../../dist/domains/cats/services/agents/routing/route-serial.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { ContextEpochOwner } from '../../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { SessionSealer } from '../../../dist/domains/cats/services/session/SessionSealer.js';
import { TranscriptReader } from '../../../dist/domains/cats/services/session/TranscriptReader.js';
import { TranscriptWriter } from '../../../dist/domains/cats/services/session/TranscriptWriter.js';
import { InMemoryTurnExecutionStore } from '../../../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { InMemoryContextEpochStore } from '../../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { DeliveryCursorStore } from '../../../dist/domains/cats/services/stores/ports/DeliveryCursorStore.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { SessionChainStore } from '../../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../../dist/domains/plugin/bundled-package-index.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';
import { canonicalTestMessageInput } from '../../helpers/message-from-fixtures.js';

const archive = process.env.CLOWDER_KIMI_APPROVED_LOCAL_ARCHIVE;
const cli = process.env.CLOWDER_KIMI_CANDIDATE_EXECUTABLE;
const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
const marker = 'KIMI_RESTART_3D44_CONFIRMED';
const originalL0 = 'KIMI_RESTART_ORIGINAL_RULES';
const currentL0 = 'KIMI_RESTART_CURRENT_RULES';
const task = 'Recall the original confirmation marker and continue this exact task';

const testRecoveryCases = (options, run) => {
  for (const scenario of ['stale projection', 'existing empty successor', 'pre-launch refusal', 'immutable conflict']) {
    test('official Kimi history recovery with ' + scenario, options, (t) => run(t, scenario));
  }
};

testRecoveryCases(
  {
    skip: !archive || !cli,
    timeout: 95_000,
  },
  async (t, scenario) => {
    const scopeId = scenario.replaceAll(' ', '-');
    const catId = 'kimi-cold-' + scopeId;
    const owner = 'fixture-owner-' + scopeId;
    const threadId = 'thread-kimi-cold-history-' + scopeId;
    const invocationKey = (index) => 'inv-kimi-cold-' + scopeId + '-' + index;
    const digest =
      'sha512-' +
      createHash('sha512')
        .update(await readFile(archive))
        .digest('base64');
    const approved = BUNDLED_PACKAGE_ARCHIVES[ref.pluginId];
    assert.ok(approved, 'Kimi has no approved bundled archive');
    assert.equal(digest, approved.packageDigest);
    assert.equal(
      createHash('sha256')
        .update(await readFile(cli))
        .digest('hex'),
      process.env.CLOWDER_KIMI_CANDIDATE_EXECUTABLE_SHA256 ??
        '730057d60c1b0b1b1003a6aa92aea6503ac30431328476750050bc66a018343a',
      'Kimi executable must match the pre-verified candidate',
    );
    const turnExecutionStore = new InMemoryTurnExecutionStore();
    const exposure = [];
    let recoveryInput;
    let lateInput;
    let inactiveInput;
    let coverageAtRejectedOpen;
    const lateContext = 'LATE_AUTHORIZED_INPUT_READY_ON_REPLAY';
    const {
      registry,
      runtime,
      projectRoot: project,
      setEnabled,
    } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
    const home = join(project, 'kimi-home');
    const workspace = join(project, 'workspace');
    const dataDir = join(project, 'data');
    await Promise.all([mkdir(home), mkdir(workspace), mkdir(dataDir)]);
    for (const [key, value] of [
      ['PATH', dirname(cli) + delimiter + process.env.PATH],
      ['KIMI_CODE_HOME', home],
      ['CAT_CAFE_CONFIG_ROOT', project],
      ['CAT_CAFE_GLOBAL_CONFIG_ROOT', project],
      ['CAT_CAFE_DATA_DIR', dataDir],
    ]) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    invalidateCliCommand('kimi');
    t.after(() => invalidateCliCommand('kimi'));
    assert.equal(await realpath(resolveCliCommand('kimi')), await realpath(cli));
    const installed = (await runtime.inventoryStore.snapshot()).packages.find(
      ({ pluginId }) => pluginId === ref.pluginId,
    );
    assert.equal(installed?.packageDigest, digest);

    let identity = originalL0;
    const calls = [];
    const provider = createServer(async (request, response) => {
      if (
        request.method !== 'POST' ||
        !request.url?.endsWith('/chat/completions') ||
        request.headers.authorization !== 'Bearer isolated-fixture-only'
      ) {
        response.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
      calls.push(body);
      const history = JSON.stringify(body.messages);
      const text = history.includes(marker) ? marker : 'NO_PRIOR_CONFIRMATION';
      const chunk = { id: 'kimi-cold-' + calls.length, object: 'chat.completion.chunk', created: 1, model: body.model };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const first = {
        ...chunk,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      };
      const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      response.end('data: ' + JSON.stringify(first) + '\n\ndata: ' + JSON.stringify(finish) + '\n\ndata: [DONE]\n\n');
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    t.after(
      () =>
        new Promise((resolve) => {
          provider.closeAllConnections();
          provider.close(resolve);
        }),
    );
    const accountRef = 'isolated-kimi-history';
    writeCatalogAccount(project, accountRef, {
      clientId: 'kimi',
      authType: 'api_key',
      baseUrl: 'http://127.0.0.1:' + provider.address().port,
    });
    writeCredential(accountRef, { apiKey: 'isolated-fixture-only' }, project);
    const originalConfig = catRegistry.tryGet('kimi')?.config;
    assert.ok(originalConfig);
    catRegistry.register(catId, {
      ...originalConfig,
      id: catId,
      accountRef,
      agentProvider: 'plugin:official.agent-kimi/kimi',
      defaultModel: 'fixture-model',
      mcpSupport: false,
    });

    function service() {
      return new RegisteredSessionAgentService({
        catId,
        ref,
        registry,
        nativePreparation: {
          freshnessCarrierCapability: () => ({
            provider: 'kimi',
            carrier: 'kimi_stream_json',
            deliverySemantics: 'unsupported',
            activeInvocationGuidance: 'unsupported',
          }),
        },
        resolveInstructions: async () => identity,
      });
    }
    const messageStore = new MessageStore();
    const deliveryCursorStore = new DeliveryCursorStore();
    const sessionChainStore = new SessionChainStore();
    const transcriptWriter = new TranscriptWriter({ dataDir });
    const transcriptReader = new TranscriptReader({ dataDir });
    const sessionSealer = new SessionSealer(sessionChainStore, transcriptWriter);
    const seal = sessionSealer.requestSeal.bind(sessionSealer);
    sessionSealer.requestSeal = async (request) => {
      if (request.reason === 'native_binding_changed' && recoveryInput && !lateInput) {
        coverageAtRejectedOpen = turnExecutionStore.get(invocationKey(sequence))?.causal?.coveredMessageIds;
        lateInput = await append(null, lateContext, threadId, owner, recoveryInput.timestamp - 1);
      }
      return seal(request);
    };
    const bindCovered = turnExecutionStore.bindCoveredMessageIds.bind(turnExecutionStore);
    turnExecutionStore.bindCoveredMessageIds = (invocationId, messages) => {
      if (identity === currentL0 && scenario === 'immutable conflict')
        assert.equal(bindCovered(invocationId, ['foreign-committed-source']).outcome, 'bound');
      const result = bindCovered(invocationId, messages);
      if (identity === currentL0 && scenario === 'pre-launch refusal')
        throw new Error('isolated launcher refused after final coverage was prepared');
      return result;
    };
    let activeId = null;
    let sequence = 0;
    const deps = {
      services: { [catId]: service() },
      messageStore,
      deliveryCursorStore,
      invocationDeps: {
        registry: {
          create: () => ({ invocationId: invocationKey(++sequence), callbackToken: 'local' }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => activeId,
          store: async (_u, _c, _t, id) => {
            activeId = id;
          },
          delete: async () => {
            activeId = null;
          },
          resolveWorkingDirectory: () => workspace,
        },
        contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
        turnExecutionStore,
        sessionChainStore,
        sessionSealer,
        transcriptWriter,
        transcriptReader,
        threadStore: {
          get: async () => ({
            id: threadId,
            title: 'Kimi cold history fixture',
            userId: owner,
            createdBy: owner,
            projectPath: workspace,
            createdAt: 1794300000000,
          }),
          getThreadMemory: async () => null,
          updateParticipantActivity: async () => {},
          consumeMentionRoutingFeedback: async () => null,
        },
        apiUrl: 'http://127.0.0.1:0',
      },
    };
    async function append(
      role,
      content,
      thread = threadId,
      user = owner,
      timestamp = 1794340000000 + (sequence + 1) * 60_000,
    ) {
      return messageStore.append(
        canonicalTestMessageInput({
          threadId: thread,
          userId: user,
          catId: role,
          content,
          mentions: role ? [] : [catId],
          timestamp,
        }),
      );
    }
    async function turn(text) {
      const user = await append(null, text);
      if (text === task) recoveryInput = user;
      if (text === 'No model call while the plugin is disabled') inactiveInput = user;
      return Array.fromAsync(
        routeSerial(deps, [catId], text, owner, threadId, {
          cursorBoundaries: new Map(),
          currentUserMessageId: user.id,
          nowMs: user.timestamp,
          persistedPromptMessageIds: [user.id],
          humanDispositionInvocationOrigin: 'direct_owner',
          onPromptMessagesExposed: async (info) => {
            exposure.push({ ...info, providerCalls: calls.length });
          },
        }),
      );
    }
    const first = await turn('Remember this confirmation marker: ' + marker);
    assert.equal(first.find((event) => event.type === 'error')?.error, undefined, JSON.stringify(first));
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0].messages.filter(({ role }) => role === 'system')), new RegExp(originalL0));
    const prior = await sessionChainStore.getActive(catId, threadId, owner);
    assert.ok(
      prior?.cliSessionId,
      JSON.stringify(first.map(({ type, error, errorCode }) => ({ type, error, errorCode }))),
    );
    assert.equal(activeId, prior.cliSessionId);
    await append(catId, marker);
    const same = await turn('Confirm the input was saved');
    assert.equal(same.find((event) => event.type === 'error')?.error, undefined, JSON.stringify(same));
    assert.equal(calls.length, 2);
    assert.equal(activeId, prior.cliSessionId);
    assert.equal((await sessionChainStore.getActive(catId, threadId, owner)).id, prior.id);

    await deps.services[catId].releaseAll('isolated-restart');
    await setEnabled(ref.pluginId, false);
    deps.services[catId] = service();
    const inactive = await turn('No model call while the plugin is disabled');
    assert.equal(calls.length, 2);
    assert.ok(inactive.some((event) => event.type === 'error'));
    assert.equal((await sessionChainStore.getActive(catId, threadId, owner)).id, prior.id);
    await setEnabled(ref.pluginId, true);
    identity = currentL0;
    await append('gemini38', 'FOREIGN_THREAD_MARKER', 'another-thread', 'another-owner');
    let existingSuccessor;
    if (scenario === 'existing empty successor') {
      const seal = await sessionSealer.requestSeal({ sessionId: prior.id, reason: 'native_binding_changed' });
      assert.equal(seal.accepted, true);
      assert.equal((await sessionSealer.finalize({ sessionId: prior.id })).sealed, true);
      existingSuccessor = await sessionChainStore.getOrCreateActive({ catId, threadId, userId: owner });
      assert.equal(existingSuccessor.cliSessionId, undefined);
      activeId = null;
      lateInput = await append(null, lateContext, threadId, owner, 1794340000000 + (sequence + 1) * 60_000 - 1);
    }
    const seenBefore = await deliveryCursorStore.getSeenCursor(owner, catId, threadId);
    const resumed = await turn(task);
    const freshStarts = resumed
      .filter((event) => event.type === 'system_info' && event.content?.startsWith('{"type":"l0_resume_fresh_start",'))
      .map((event) => JSON.parse(event.content));
    assert.deepEqual(
      freshStarts,
      scenario === 'stale projection'
        ? [{ type: 'l0_resume_fresh_start', previousSessionId: prior.cliSessionId, reason: 'stale' }]
        : [],
    );
    const seenAfter = await deliveryCursorStore.getSeenCursor(owner, catId, threadId);
    if (scenario === 'pre-launch refusal' || scenario === 'immutable conflict') {
      assert.equal(seenAfter, seenBefore, 'unexposed input must not advance the unread cursor');
      const callbackRegistry = new InvocationRegistry();
      const auth = await callbackRegistry.create(owner, catId, threadId);
      const app = Fastify();
      t.after(() => app.close());
      await app.register(callbacksRoutes, {
        registry: callbackRegistry,
        messageStore,
        deliveryCursorStore,
        turnExecutionStore,
        socketManager: { emitToUser() {}, broadcastToRoom() {}, broadcastAgentMessage() {} },
      });
      const unread = await app.inject({
        method: 'GET',
        url: '/api/callbacks/thread-context?readIntent=unread&responseMode=anchor',
        headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      });
      assert.equal(unread.statusCode, 200, unread.body);
      assert.ok(
        unread.json().messages.some(({ id }) => id === lateInput.id),
        'the refused late message remains unread',
      );
      assert.equal(calls.length, 2, 'pre-launch failure makes zero new model requests');
      assert.equal(
        exposure.filter((row) => row.invocationId === invocationKey(sequence)).length,
        0,
        'unsent prompt never counts as seen',
      );
      const committed = turnExecutionStore.get(invocationKey(sequence));
      if (scenario === 'immutable conflict') {
        assert.deepEqual(committed?.causal?.coveredMessageIds, ['foreign-committed-source']);
      } else {
        assert.ok(committed?.causal?.coveredMessageIds?.includes(recoveryInput.id));
      }
      assert.equal((await sessionChainStore.getActive(catId, threadId, owner)).cliSessionId, undefined);
      return;
    }
    assert.equal(
      resumed.find((event) => event.type === 'error')?.error,
      undefined,
      JSON.stringify(resumed.filter((e) => e.type === 'error').map((e) => ({ code: e.errorCode, error: e.error }))),
    );
    assert.ok(seenAfter);
    assert.notEqual(seenAfter, seenBefore, 'a visible native response acknowledges the final seen boundary');
    assert.equal(seenAfter, await deliveryCursorStore.getCursor(owner, catId, threadId));
    assert.equal(calls.length, 3, 'one provider call for the original task after stale preflight');
    const request = calls[2];
    const history = JSON.stringify(request.messages);
    assert.match(JSON.stringify(request.messages.filter(({ role }) => role === 'system')), new RegExp(currentL0));
    assert.doesNotMatch(
      JSON.stringify(request.messages.filter(({ role }) => role === 'system')),
      new RegExp(originalL0),
    );
    assert.doesNotMatch(history, /FOREIGN_THREAD_MARKER/);
    assert.equal(history.split(task).length - 1, 1, 'the original task is submitted once');
    const chain = await sessionChainStore.getChain(catId, threadId, owner);
    assert.equal(chain.length, 2);
    assert.equal(chain[0].id, prior.id);
    assert.equal(chain[0].cliSessionId, prior.cliSessionId);
    assert.equal(chain[0].status, 'sealed');
    assert.ok(history.includes(marker), 'the cold generation receives the confirmation from the existing history');
    assert.ok(history.includes(lateContext));
    assert.equal(coverageAtRejectedOpen, undefined, 'unsubmitted provisional Kimi input has no immutable coverage');
    const committed = turnExecutionStore.get(invocationKey(sequence));
    assert.equal(committed.causal.triggerMessageId, recoveryInput.id);
    assert.deepEqual(
      new Set(committed.causal.coveredMessageIds),
      new Set([recoveryInput.id, lateInput.id, inactiveInput.id]),
    );
    const acceptedExposure = exposure.filter((row) => row.invocationId === committed.invocationId);
    assert.equal(acceptedExposure.length, 1);
    assert.equal(acceptedExposure[0].providerCalls, 3);
    assert.deepEqual(new Set(acceptedExposure[0].messageIds), new Set(committed.causal.coveredMessageIds));
    assert.equal(chain[0].sealReason, 'native_binding_changed');
    assert.equal(chain[1].status, 'active');
    if (existingSuccessor) assert.equal(chain[1].id, existingSuccessor.id);
    assert.notEqual(chain[1].cliSessionId, prior.cliSessionId);
    assert.ok(resumed.some((event) => event.type === 'text' && event.content?.includes(marker)));
    t.diagnostic(
      JSON.stringify({
        previous: { host: prior.id, native: prior.cliSessionId },
        next: { host: chain[1].id, native: chain[1].cliSessionId },
        currentIdentity: true,
        historicalConfirmation: true,
        taskSubmissions: 1,
        invocationModelCalls: 1,
        disabledPluginModelCalls: 0,
        modelPort: provider.address().port,
      }),
    );
  },
);
