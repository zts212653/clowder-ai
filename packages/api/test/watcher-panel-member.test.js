import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { watcherPanelSessionChainKey } from '../dist/domains/cats/services/session/session-scope.js';
import { runWatcherPanelMember } from '../dist/domains/concierge/watcher/panel/watcher-panel-member.js';
import { MEMBER, memberWorld, OWNER } from './helpers/watcher-member-world.js';
import { watcherWorld } from './helpers/watcher-world.js';

test('a declared capability cannot silently widen through a carrier without the policy', async () => {
  const f = await memberWorld();
  f.service.supportsToolExecutionPolicy = () => false;
  const result = await f.run();
  assert.equal(result.status, 'failed');
  assert.match(result.failure, /cannot enforce/);
  assert.equal(result.invocationId, undefined);
  assert.equal(result.sessionId, undefined);
  assert.equal(f.invocations.length, 0);
});

test('a member runs as an ordinary read-only Codex turn behind the panel fence', async () => {
  const f = await memberWorld();
  const admitted = [];
  const result = await f.run({ onAdmitted: (invocationId) => admitted.push(invocationId) });
  assert.equal(result.status, 'quiet');
  assert.deepEqual(admitted, [result.invocationId]);
  assert.equal(result.context.mode, 'cold');
  assert.ok(result.context.messageCount >= 1);

  const [{ prompt, options }] = f.invocations;
  assert.match(prompt, /<守望猫说明>\n只在有把握时说。\n<\/守望猫说明>/);
  assert.match(prompt, new RegExp(f.cutoff.id));
  assert.match(prompt, /把 A 改成了 B/);
  assert.equal(options.sessionId, undefined, 'a fresh member starts cold');
  assert.equal(options.codexLaunchPolicy.sandboxMode, 'read-only');
  assert.equal(options.codexLaunchPolicy.approvalPolicy, 'never');
  assert.ok(options.frozenL0Input, 'ordinary L0, frozen like any member turn');
  assert.equal(options.toolExecutionPolicy.mode, 'watcher_panel', 'the actual carrier receives the same fence');
  assert.equal(options.boundedWatcher, undefined, 'ordinary context never takes the 30k request-boundary path');

  const auth = await f.registry.peekRecord(result.invocationId);
  assert.equal(auth.toolExecutionPolicy.mode, 'watcher_panel');
  assert.deepEqual(auth.toolExecutionPolicy, options.toolExecutionPolicy);
  assert.equal(auth.parentInvocationId, `watcher-panel:wpr:${f.source.invocationId}:${MEMBER}`);
  assert.equal(options.callbackEnv.CAT_CAFE_INVOCATION_ID, result.invocationId);

  const execution = await f.executions.get(result.invocationId);
  assert.equal(execution.executionKind, 'watcher');
  assert.ok(execution.providerStartedAt);
  assert.ok(execution.providerTeardownAt >= execution.providerStartedAt);
  assert.equal(execution.status, 'succeeded');
  assert.equal(execution.parentInvocationId, auth.parentInvocationId, 'observer reads are recognised');
  assert.equal(execution.causal.watcherPanelRoundId, `wpr:${f.source.invocationId}`);
  assert.ok(execution.responseSettlement);

  const session = await f.sessions.get(result.sessionId);
  assert.equal(session.sessionPurpose, 'watcher');
  assert.equal(session.chainKey, watcherPanelSessionChainKey(OWNER, MEMBER, f.thread.id));
  assert.equal(session.cliSessionId, 'native-1');
});

test('the next round resumes the member and reads only what is new', async () => {
  const f = await memberWorld();
  const first = await f.run();
  assert.equal(first.status, 'quiet');
  const second = await f.run({
    previous: { cutoffAt: f.source.responseSettlement.settledAt, settledReplyIds: [], sessionId: first.sessionId },
  });
  assert.equal(second.status, 'quiet');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(f.invocations[1].options.sessionId, 'native-1');
  assert.equal(second.context.mode, 'hot');
  assert.equal(second.context.messageCount, 0);
});

test('proposals, desk deliveries and memory writes are counted only when the tool succeeded', async () => {
  const f = await memberWorld(() => [
    { type: 'tool_use', toolName: 'mcp__cat-cafe-collab__cat_cafe_offer_suggestion', toolUseId: 't1' },
    { type: 'tool_result', toolUseId: 't1', toolResultStatus: 'ok' },
    { type: 'tool_use', toolName: 'cat_cafe_remember', toolUseId: 't2' },
    { type: 'tool_result', toolUseId: 't2', toolResultStatus: 'error' },
    { type: 'tool_use', toolName: 'cat_cafe_remember', toolUseId: 't3' },
    { type: 'tool_result', toolUseId: 't3', toolResultStatus: 'ok' },
    { type: 'tool_use', toolName: 'cat_cafe_get_thread_context', toolUseId: 't4' },
    { type: 'tool_result', toolUseId: 't4', toolResultStatus: 'ok' },
  ]);
  const result = await f.run();
  assert.deepEqual(result.actions, { proposed: 1, broughtToDesk: 0, remembered: 1 });
});

test('a provider error fails the member and settles its execution', async () => {
  const f = await memberWorld(() => [{ type: 'error', error: 'boom' }]);
  const result = await f.run();
  assert.equal(result.status, 'failed');
  assert.equal(result.failure, 'boom');
  assert.equal((await f.executions.get(result.invocationId)).status, 'failed');
});

test('a user-canceled member stays interrupted when the provider stream ends normally', async () => {
  const f = await memberWorld(async function* () {
    const id = f.invocations[0].options.invocationId;
    await f.executions.transitionTerminal(id, {
      status: 'canceled',
      endedAt: Date.now(),
      terminalReason: 'user_cancel',
    });
    yield { type: 'done' };
  });
  const result = await f.run();
  assert.equal(result.status, 'interrupted');
  assert.match(result.failure, /user_cancel/);
  const execution = await f.executions.get(result.invocationId);
  assert.equal(execution.status, 'canceled');
  assert.equal(execution.terminalReason, 'user_cancel');
  assert.ok(execution.responseSettlement);
});

test('an aborted round is not quiet even when the stream drains without throwing', async () => {
  const abort = new AbortController();
  const f = await memberWorld(function* () {
    abort.abort(new DOMException('fixture stop', 'AbortError'));
    yield { type: 'done' };
  });
  const result = await f.run({ signal: abort.signal });
  assert.equal(result.status, 'interrupted');
  assert.equal((await f.executions.get(result.invocationId)).status, 'canceled');
});

test('a cancellation racing the final transition wins over the drained-stream outcome', async () => {
  const f = await memberWorld();
  const transition = f.executions.transitionTerminal.bind(f.executions);
  f.executions.transitionTerminal = async (id, terminal) => {
    if (terminal.terminalReason === 'watcher_panel_quiet')
      await transition(id, {
        status: 'canceled',
        endedAt: Date.now(),
        terminalReason: 'user_cancel',
      });
    return transition(id, terminal);
  };
  const result = await f.run();
  assert.equal(result.status, 'interrupted');
  assert.equal(result.executionStatus, 'canceled');
  assert.equal(result.failure, 'user_cancel');
});

test('a member without a configured carrier is refused before anything launches', async () => {
  const f = await memberWorld();
  const result = await runWatcherPanelMember(
    { ...f, transcript: { appendDurableEvent: async () => {} }, apiUrl: 'x', service: () => undefined },
    {
      round: { roundId: 'r', userId: OWNER, threadId: f.thread.id, workerCatId: 'codex', cutoffAt: Date.now() },
      source: f.source,
      cutoff: f.cutoff,
      catId: 'opus',
      guidance: { text: 'g', digest: 'd' },
      signal: new AbortController().signal,
    },
  );
  assert.deepEqual(result, { status: 'failed', failure: 'watcher_panel_member_service_unavailable' });
});

test('pre-upgrade unisolated AGY watcher session seals on AGY_NATIVE_RESUME_MISMATCH, switches to cold fresh isolated session, and hot-resumes next round', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'watcher-agy-legacy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, '.cat-cafe'), { recursive: true });
  writeFileSync(
    join(workspace, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: ['cat-cafe-collab', 'cat-cafe-memory'].map((id) => ({
        id,
        type: 'mcp',
        source: 'cat-cafe',
        enabled: true,
        mcpServer: { command: 'node', args: [] },
      })),
    }),
  );

  const w = await watcherWorld();
  await w.threads.updateProjectPath(w.thread.id, workspace);
  const [source0] = await w.work('升级前的第零轮消息');
  const cutoff0 = await w.messages.getById(source0.responseSettlement.messageId);

  const spawned = [];
  let seq = 0;
  const fakeSpawnCli = async function* (launch) {
    const convIdx = launch.args.indexOf('--conversation');
    const resumedConv = convIdx >= 0 ? launch.args[convIdx + 1] : null;
    const agentIdx = launch.args.indexOf('--agent');
    const agentName = launch.args[agentIdx + 1];
    const cid = resumedConv ?? `agy-watcher-conv-${++seq}`;
    spawned.push({ resumedConv, cid, agentName });
    yield {
      event: 'init',
      conversation_id: cid,
      init: {
        cwd: launch.cwd,
        agent: agentName,
        model: 'gemini-3.8-flash-high',
        permission_mode: 'request-review',
        tools: ['call_mcp_tool'],
      },
    };
    yield {
      event: 'result',
      result: { conversation_id: cid, status: 'SUCCESS', response: '观察完毕。', denied_actions: [], num_turns: 1 },
    };
  };

  const agyService = new AgyNativeAgentService({
    catId: 'gemini38',
    command: '/usr/bin/true',
    l0CompilerFn: async () => '## 1. 身份与伙伴声明\nWATCHER-L0\n',
    profile: {
      enabled: true,
      autoApprove: true,
      profileId: 'gemini38-watcher',
      homeRoot: join(root, 'profiles'),
      model: 'gemini-3.8-flash-high',
      trustedWorkspaces: [workspace],
    },
  });

  const serviceWrapper = {
    freshnessCarrierCapability: () => agyService.freshnessCarrierCapability(),
    watcherMemberCapability: () => agyService.watcherMemberCapability(),
    supportsToolExecutionPolicy: (policy) => agyService.supportsToolExecutionPolicy(policy),
    invoke: (prompt, options) => agyService.invoke(prompt, { ...options, spawnCliOverride: fakeSpawnCli }),
  };

  const owners = {
    ...w,
    transcript: { appendDurableEvent: async () => {} },
    apiUrl: 'http://127.0.0.1:3102',
    service: (catId) => (catId === 'gemini38' ? serviceWrapper : undefined),
  };

  const runForSource = (src, cut, previous) =>
    runWatcherPanelMember(owners, {
      round: {
        roundId: `wpr:${src.invocationId}`,
        userId: OWNER,
        threadId: w.thread.id,
        workerCatId: 'codex',
        cutoffAt: src.responseSettlement.settledAt,
      },
      source: src,
      cutoff: cut,
      threadTitle: 'AGY 守望升级测试',
      catId: 'gemini38',
      guidance: { text: '只在有把握时说。', digest: 'sha256:test' },
      ...(previous ? { previous } : {}),
      signal: new AbortController().signal,
    });

  // Establish initial bound watcher session, then downgrade its binding to pre-upgrade (no workspaceRulesIsolated)
  const r0 = await runForSource(source0, cutoff0, undefined);
  assert.equal(r0.status, 'quiet', r0.failure);
  const legacyRecord = await w.sessions.get(r0.sessionId);
  assert.equal(legacyRecord.nativeSessionBinding.workspaceRulesIsolated, true);
  const { workspaceRulesIsolated: _removed, ...preUpgradeBinding } = legacyRecord.nativeSessionBinding;
  await w.sessions.update(legacyRecord.id, { nativeSessionBinding: preUpgradeBinding });

  const [source1] = await w.work('升级后的第一轮新消息');
  const cutoff1 = await w.messages.getById(source1.responseSettlement.messageId);
  const r1 = await runForSource(source1, cutoff1, {
    cutoffAt: source0.responseSettlement.settledAt,
    settledReplyIds: [],
    sessionId: legacyRecord.id,
  });

  assert.equal((await w.sessions.get(legacyRecord.id)).status, 'sealed', 'pre-upgrade watcher session must be sealed');
  assert.equal(r1.status, 'quiet', 'round 1 must recover into a fresh isolated watcher session without failing');
  assert.notEqual(r1.sessionId, legacyRecord.id, 'must bind a new watcher session record');
  assert.equal(r1.context.mode, 'cold', 'fresh replacement watcher session must receive cold context');
  assert.ok(r1.context.messageCount >= 2, 'cold replacement window must include pre-upgrade messages');

  const execution = await w.executions.get(r1.invocationId);
  assert.ok(execution.providerStartedAt);
  assert.ok(execution.providerTeardownAt >= execution.providerStartedAt);
  const upgradedRecord = await w.sessions.get(r1.sessionId);
  assert.equal(upgradedRecord.status, 'active');
  assert.equal(upgradedRecord.cliSessionId, 'agy-watcher-conv-2');
  assert.equal(upgradedRecord.nativeSessionBinding.workspaceRulesIsolated, true);

  // Next round hot-resumes the upgraded isolated session cleanly
  const [source2] = await w.work('升级后的第二轮增量消息');
  const cutoff2 = await w.messages.getById(source2.responseSettlement.messageId);
  const r2 = await runForSource(source2, cutoff2, {
    cutoffAt: source1.responseSettlement.settledAt,
    settledReplyIds: [],
    sessionId: r1.sessionId,
  });
  assert.equal(r2.status, 'quiet');
  assert.equal(r2.sessionId, r1.sessionId);
  assert.equal(r2.context.mode, 'hot');
  assert.equal(spawned.at(-1).resumedConv, 'agy-watcher-conv-2');
});

test('watcher panel still seals active session if AGY_NATIVE_RESUME_MISMATCH cannot complete replacement in the same round', async () => {
  const f = await memberWorld();
  const chainKey = watcherPanelSessionChainKey(OWNER, MEMBER, f.thread.id);
  const stale = await f.sessions.getOrCreateActive({
    userId: OWNER,
    catId: MEMBER,
    threadId: f.thread.id,
    sessionPurpose: 'watcher',
    chainKey,
  });
  await f.sessions.bindCliSessionIdIfUnbound(stale.id, 'stale-cli-1');

  let calls = 0;
  f.service.invoke = async function* (_prompt, options) {
    calls++;
    f.invocations.push({ options });
    if (options.sessionId === 'stale-cli-1') {
      yield {
        type: 'error',
        catId: MEMBER,
        errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
        error: 'Native session binding is missing',
        metadata: { diagnostics: { agyNative: { resumeMismatchPhase: 'pre_launch' } } },
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: MEMBER, errorCode: 'AGY_NATIVE_RESUME_MISMATCH', timestamp: Date.now() };
      return;
    }
    if (calls === 2) {
      yield {
        type: 'error',
        catId: MEMBER,
        errorCode: 'AGY_NATIVE_PREFLIGHT',
        error: 'temporary_down',
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: MEMBER, errorCode: 'AGY_NATIVE_PREFLIGHT', timestamp: Date.now() };
      return;
    }
    yield { type: 'session_init', catId: MEMBER, sessionId: 'fresh-cli-2', timestamp: Date.now() };
    yield { type: 'text', catId: MEMBER, content: '已恢复。', timestamp: Date.now() };
    yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
  };

  const first = await f.run();
  assert.equal(first.status, 'failed');
  assert.equal((await f.sessions.get(stale.id)).status, 'sealed');

  const second = await f.run();
  assert.equal(second.status, 'quiet');
  assert.notEqual(second.sessionId, stale.id);
  assert.equal((await f.sessions.get(second.sessionId)).cliSessionId, 'fresh-cli-2');
});

test('watcher panel seals cold-start and cold-replacement sessions on missing_session when store returns cloned snapshots', async () => {
  const f = await memberWorld();
  const rawSessions = f.sessions;
  const clone = (record) => (record ? structuredClone(record) : record);
  const snapshotSessions = {
    get: async (id) => clone(await rawSessions.get(id)),
    getOrCreateActive: async (opts) => clone(await rawSessions.getOrCreateActive(opts)),
    bindCliSessionIdIfUnbound: async (id, cliId) => clone(await rawSessions.bindCliSessionIdIfUnbound(id, cliId)),
    update: async (id, patch) => clone(await rawSessions.update(id, patch)),
  };
  const owners = {
    ...f,
    sessions: snapshotSessions,
    transcript: { appendDurableEvent: async () => {} },
    apiUrl: 'http://127.0.0.1:3102',
    service: (catId) => (catId === MEMBER ? f.service : undefined),
  };

  let mode = 'cold_fail';
  f.service.invoke = async function* (_prompt, options) {
    f.invocations.push({ options });
    if (mode === 'cold_fail') {
      yield { type: 'session_init', catId: MEMBER, sessionId: 'cold-bound-cli-1', timestamp: Date.now() };
      yield { type: 'error', catId: MEMBER, error: 'Session not found: cold-bound-cli-1', timestamp: Date.now() };
      yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
      return;
    }
    if (mode === 'replace_then_fail') {
      if (options.sessionId === 'stale-cli-before-replace') {
        yield {
          type: 'error',
          catId: MEMBER,
          errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
          error: 'Native session binding is missing',
          metadata: { diagnostics: { agyNative: { resumeMismatchPhase: 'pre_launch' } } },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: MEMBER, errorCode: 'AGY_NATIVE_RESUME_MISMATCH', timestamp: Date.now() };
        return;
      }
      yield { type: 'session_init', catId: MEMBER, sessionId: 'replacement-bound-cli-2', timestamp: Date.now() };
      yield {
        type: 'error',
        catId: MEMBER,
        error: 'Session not found: replacement-bound-cli-2',
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
      return;
    }
    yield { type: 'session_init', catId: MEMBER, sessionId: 'clean-cli-3', timestamp: Date.now() };
    yield { type: 'text', catId: MEMBER, content: '已恢复。', timestamp: Date.now() };
    yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
  };

  // 1) First cold start binds cliSessionId then hits Session not found -> must seal persisted session
  const rCold = await runWatcherPanelMember(owners, {
    round: {
      roundId: 'wpr:snapshot-cold',
      userId: OWNER,
      threadId: f.thread.id,
      workerCatId: 'codex',
      cutoffAt: f.source.responseSettlement.settledAt,
    },
    source: f.source,
    cutoff: f.cutoff,
    catId: MEMBER,
    guidance: { text: '只在有把握时说。', digest: 'sha256:test' },
    signal: new AbortController().signal,
  });
  assert.equal(rCold.status, 'failed');
  const afterCold = await snapshotSessions.get(rCold.sessionId);
  assert.equal(afterCold.cliSessionId, 'cold-bound-cli-1');
  assert.equal(afterCold.status, 'sealed', 'newly bound cold-start session must be sealed on Session not found');

  // 2) Pre-launch mismatch replaces stale session, replacement binds cliSessionId then hits Session not found -> both sealed
  const chainKey = watcherPanelSessionChainKey(OWNER, MEMBER, f.thread.id);
  const stale = await snapshotSessions.getOrCreateActive({
    userId: OWNER,
    catId: MEMBER,
    threadId: f.thread.id,
    sessionPurpose: 'watcher',
    chainKey,
  });
  await snapshotSessions.bindCliSessionIdIfUnbound(stale.id, 'stale-cli-before-replace');

  mode = 'replace_then_fail';
  const rReplace = await runWatcherPanelMember(owners, {
    round: {
      roundId: 'wpr:snapshot-replace',
      userId: OWNER,
      threadId: f.thread.id,
      workerCatId: 'codex',
      cutoffAt: f.source.responseSettlement.settledAt,
    },
    source: f.source,
    cutoff: f.cutoff,
    catId: MEMBER,
    guidance: { text: '只在有把握时说。', digest: 'sha256:test' },
    signal: new AbortController().signal,
  });
  assert.equal(rReplace.status, 'failed');
  assert.equal((await snapshotSessions.get(stale.id)).status, 'sealed');
  assert.notEqual(rReplace.sessionId, stale.id);
  const afterReplace = await snapshotSessions.get(rReplace.sessionId);
  assert.equal(afterReplace.cliSessionId, 'replacement-bound-cli-2');
  assert.equal(
    afterReplace.status,
    'sealed',
    'newly bound cold-replacement session must also be sealed on Session not found',
  );
});

test('watcher panel does not replay prompt in same round if AGY_NATIVE_RESUME_MISMATCH happens after CLI spawn, while sealing broken session', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-watcher-postspawn-mismatch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, '.cat-cafe'), { recursive: true });
  writeFileSync(
    join(workspace, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: ['cat-cafe-collab', 'cat-cafe-memory'].map((id) => ({
        id,
        type: 'mcp',
        source: 'cat-cafe',
        enabled: true,
        mcpServer: { command: 'node', args: [] },
      })),
    }),
  );

  const w = await watcherWorld();
  await w.threads.updateProjectPath(w.thread.id, workspace);
  const [source0] = await w.work('首轮建立守望会话');
  const cutoff0 = await w.messages.getById(source0.responseSettlement.messageId);

  const spawned = [];
  let injectReplacedInit = false;
  const fakeSpawnCli = async function* (launch) {
    const agentIdx = launch.args.indexOf('--agent');
    const agentName = agentIdx >= 0 ? launch.args[agentIdx + 1] : '';
    const convIdx = launch.args.indexOf('--conversation');
    const resumedConv = convIdx >= 0 ? launch.args[convIdx + 1] : null;
    spawned.push({ resumedConv, stdinInput: launch.stdinInput });
    const convId = injectReplacedInit
      ? 'agy-unexpected-replaced-conv'
      : (resumedConv ?? `agy-watcher-ok-${spawned.length}`);
    yield {
      event: 'init',
      conversation_id: convId,
      init: {
        agent: agentName,
        cwd: launch.cwd,
        model: 'gemini-3.8-flash-high',
        permission_mode: 'request-review',
        tools: ['call_mcp_tool'],
      },
    };
    yield {
      event: 'result',
      result: { conversation_id: convId, status: 'SUCCESS', response: '观察完毕。', denied_actions: [], num_turns: 1 },
    };
  };

  const agyService = new AgyNativeAgentService({
    catId: 'gemini38',
    command: process.execPath,
    l0CompilerFn: async () => '## 1. 身份与伙伴声明\nWATCHER-POSTSPAWN-L0\n',
    profile: {
      enabled: true,
      autoApprove: true,
      profileId: 'gemini38-watcher-postspawn',
      homeRoot: join(root, 'profiles'),
      model: 'gemini-3.8-flash-high',
      trustedWorkspaces: [workspace],
    },
  });
  const serviceWrapper = {
    freshnessCarrierCapability: () => agyService.freshnessCarrierCapability(),
    watcherMemberCapability: () => agyService.watcherMemberCapability(),
    supportsToolExecutionPolicy: (policy) => agyService.supportsToolExecutionPolicy(policy),
    invoke: (prompt, options) => agyService.invoke(prompt, { ...options, spawnCliOverride: fakeSpawnCli }),
  };
  const owners = {
    ...w,
    transcript: { appendDurableEvent: async () => {} },
    apiUrl: 'http://127.0.0.1:3102',
    service: (catId) => (catId === 'gemini38' ? serviceWrapper : undefined),
  };
  const runForSource = (src, cut, previous) =>
    runWatcherPanelMember(owners, {
      round: {
        roundId: `wpr:${src.invocationId}`,
        userId: OWNER,
        threadId: w.thread.id,
        workerCatId: 'codex',
        cutoffAt: src.responseSettlement.settledAt,
      },
      source: src,
      cutoff: cut,
      catId: 'gemini38',
      guidance: { text: '只在有把握时说。', digest: 'sha256:test' },
      ...(previous ? { previous } : {}),
      signal: new AbortController().signal,
    });

  const r0 = await runForSource(source0, cutoff0, undefined);
  assert.equal(r0.status, 'quiet', r0.failure);
  assert.equal(spawned.length, 1);

  injectReplacedInit = true;
  const [source1] = await w.work('次轮 CLI 在启动后返回了错误 conversation_id');
  const cutoff1 = await w.messages.getById(source1.responseSettlement.messageId);
  const r1 = await runForSource(source1, cutoff1, {
    cutoffAt: source0.responseSettlement.settledAt,
    settledReplyIds: [],
    sessionId: r0.sessionId,
  });

  assert.equal(
    spawned.length,
    2,
    'must NOT replay watcher prompt in same round after CLI process already spawned with stdinInput (AC-B4)',
  );
  assert.equal(r1.status, 'failed');
  assert.equal(
    (await w.sessions.get(r0.sessionId)).status,
    'sealed',
    'broken session must still be sealed for next round',
  );

  injectReplacedInit = false;
  const [source2] = await w.work('第三轮应当从全新会话冷启动');
  const cutoff2 = await w.messages.getById(source2.responseSettlement.messageId);
  const r2 = await runForSource(source2, cutoff2, undefined);
  assert.equal(r2.status, 'quiet', r2.failure);
  assert.notEqual(r2.sessionId, r0.sessionId);
});

test('watcher panel requires explicit pre_launch phase for same-round retry: omitted phase dispatches once, seals session, and recovers next round', async () => {
  const f = await memberWorld();
  const chainKey = watcherPanelSessionChainKey(OWNER, MEMBER, f.thread.id);
  const stale = await f.sessions.getOrCreateActive({
    userId: OWNER,
    catId: MEMBER,
    threadId: f.thread.id,
    sessionPurpose: 'watcher',
    chainKey,
  });
  await f.sessions.bindCliSessionIdIfUnbound(stale.id, 'stale-unknown-phase-1');

  let callsPerRound = 0;
  f.service.invoke = async function* (_prompt, options) {
    callsPerRound++;
    f.invocations.push({ options });
    if (options.sessionId === 'stale-unknown-phase-1') {
      // Synthetic AGY_NATIVE_RESUME_MISMATCH with omitted resumeMismatchPhase -> must NOT retry in the same round
      yield {
        type: 'error',
        catId: MEMBER,
        errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
        error: 'Ambiguous mismatch without explicit pre_launch phase',
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: MEMBER, errorCode: 'AGY_NATIVE_RESUME_MISMATCH', timestamp: Date.now() };
      return;
    }
    yield { type: 'session_init', catId: MEMBER, sessionId: 'recovered-next-round-2', timestamp: Date.now() };
    yield { type: 'text', catId: MEMBER, content: '次轮恢复。', timestamp: Date.now() };
    yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
  };

  callsPerRound = 0;
  const first = await f.run();
  assert.equal(callsPerRound, 1, 'omitted resumeMismatchPhase must dispatch only once in the round (AC-B4)');
  assert.equal(first.status, 'failed');
  assert.equal(
    (await f.sessions.get(stale.id)).status,
    'sealed',
    'omitted-phase mismatch must still seal stale session',
  );

  callsPerRound = 0;
  const second = await f.run();
  assert.equal(callsPerRound, 1);
  assert.equal(second.status, 'quiet');
  assert.notEqual(second.sessionId, stale.id);
  assert.equal((await f.sessions.get(second.sessionId)).cliSessionId, 'recovered-next-round-2');
});

test('a hold during member preparation fences provider invocation through the final launch hook', async () => {
  const f = await memberWorld(),
    controller = new AbortController();
  let checks = 0;
  const result = await f.run({
    signal: controller.signal,
    launch: async () => {
      checks++;
      controller.abort(new Error('watcher_shadow_sealed'));
      throw new Error('watcher_shadow_held_before_provider');
    },
  });
  assert.equal(checks, 1);
  assert.equal(f.invocations.length, 0);
  assert.equal(result.status, 'interrupted');
  const execution = await f.executions.get(result.invocationId);
  assert.equal(execution.providerStartedAt, undefined);
  assert.equal(execution.providerTeardownAt, undefined);
});

test('AGY cold recovery repeats the final launch hook and cannot launch after a new hold', async () => {
  const f = await memberWorld();
  const stale = await f.sessions.getOrCreateActive({
    userId: OWNER,
    catId: MEMBER,
    threadId: f.thread.id,
    sessionPurpose: 'watcher',
    chainKey: watcherPanelSessionChainKey(OWNER, MEMBER, f.thread.id),
  });
  await f.sessions.bindCliSessionIdIfUnbound(stale.id, 'stale-shadow-recovery');
  f.service.invoke = async function* (_prompt, options) {
    f.invocations.push({ options });
    yield {
      type: 'error',
      catId: MEMBER,
      errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
      error: 'Pre-launch mismatch',
      timestamp: Date.now(),
      metadata: { diagnostics: { agyNative: { resumeMismatchPhase: 'pre_launch' } } },
    };
  };
  const controller = new AbortController();
  let checks = 0;
  const result = await f.run({
    signal: controller.signal,
    launch: async (operation) => {
      if (++checks === 1) return operation();
      controller.abort(new Error('watcher_shadow_sealed'));
      throw new Error('watcher_shadow_held_before_provider');
    },
  });
  assert.equal(checks, 2);
  assert.equal(f.invocations.length, 1, 'the cold replacement must not call the provider');
  const execution = await f.executions.get(result.invocationId);
  assert.ok(execution.providerStartedAt);
  assert.ok(execution.providerTeardownAt >= execution.providerStartedAt);
  assert.equal(result.status, 'interrupted');
  assert.equal((await f.sessions.get(stale.id)).status, 'sealed');
});
