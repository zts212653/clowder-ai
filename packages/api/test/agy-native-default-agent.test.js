import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const { AgyNativeAgentService } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js'
);
const { discoverAdmittedWorkspaceCustomizations, preflightAgyNativeWorkspace } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-policy.js'
);
const { invokeSingleCat: invokeSingleCatRaw, prepareInvocationExecutionBinding } = await import(
  '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
);
const { resolveInvocationCapacitySnapshot } = await import(
  '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js'
);
const { ContextEpochOwner } = await import('../dist/domains/cats/services/session/context/ContextEpochOwner.js');
const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
const { TranscriptWriter } = await import('../dist/domains/cats/services/session/TranscriptWriter.js');
const { InMemoryContextEpochStore } = await import('../dist/domains/cats/services/stores/ports/ContextEpochStore.js');
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
const { resolveCliCommand } = await import('../dist/utils/cli-resolve.js');
const { spawnCli } = await import('../dist/utils/cli-spawn.js');
const { declareKnownHostSessionFixture } = await import('./helpers/known-host-session-fixture.js');

async function collect(iterable) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function fakeDefaultOrCustomSpawn(launches, conversationId, model = 'gemini-4-neon-high', onSpawn) {
  return async function* (options) {
    launches.push(options);
    onSpawn?.(options);
    const agentIdx = options.args.indexOf('--agent');
    const agent = agentIdx >= 0 ? options.args[agentIdx + 1] : undefined;
    const permissionMode = options.args.includes('--dangerously-skip-permissions')
      ? 'always-proceed'
      : 'request-review';
    yield {
      event: 'init',
      conversation_id: conversationId,
      init: {
        ...(agent !== undefined ? { agent } : {}),
        cwd: options.cwd,
        model,
        permission_mode: permissionMode,
        tools: [],
      },
    };
    yield {
      event: 'result',
      result: { conversation_id: conversationId, status: 'SUCCESS', response: 'OK\n', num_turns: 1 },
    };
  };
}

function createCallerHarness(root, workspace, catId = 'gemini-neon', threadId = 'thread-agy-default-caller') {
  const dataDir = join(root, 'transcripts');
  const writer = new TranscriptWriter({ dataDir });
  const chain = new SessionChainStore();
  const messageStore = new MessageStore();
  const contextEpochOwner = new ContextEpochOwner(new InMemoryContextEpochStore());
  let managedSessionId;
  let invCounter = 0;

  const deps = {
    registry: {
      create: () => ({ invocationId: `inv-caller-${++invCounter}`, callbackToken: `tok-${invCounter}` }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    messageStore,
    transcriptWriter: writer,
    sessionChainStore: chain,
    sessionSealer: new SessionSealer(chain, writer),
    sessionManager: {
      get: async () => managedSessionId,
      getOrCreate: async () => ({}),
      delete: async () => {
        managedSessionId = undefined;
      },
      store: async (_u, _c, _t, id) => {
        managedSessionId = id;
      },
      resolveWorkingDirectory: () => workspace,
    },
    threadStore: {
      get: async () => ({ projectPath: workspace, createdBy: 'owner' }),
      updateParticipantActivity: async () => {},
    },
    apiUrl: 'http://127.0.0.1:3004',
    contextEpochOwner,
  };

  const runTurn = async ({ service, prompt, toolExecutionPolicy }) => {
    const userMsg = await messageStore.append({
      userId: 'owner',
      threadId,
      from: { kind: 'user', userId: 'owner' },
      content: prompt,
      mentions: [catId],
      timestamp: Date.now(),
    });
    const params = {
      catId,
      service,
      prompt: userMsg.content,
      promptMessageIds: [userMsg.id],
      userId: 'owner',
      threadId,
      isLastCat: true,
      ...(toolExecutionPolicy ? { toolExecutionPolicy } : {}),
      rebuildPromptAfterSessionSeal: async () => {
        const all = chain.getChain(catId, threadId, 'owner');
        const history = [];
        for (const rec of all) {
          const eventsFile = join(dataDir, 'threads', rec.threadId, rec.catId, 'sessions', rec.id, 'events.jsonl');
          if (!existsSync(eventsFile)) continue;
          const replies = new Map();
          for (const line of readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean)) {
            const parsed = JSON.parse(line);
            const msg = parsed?.event;
            if (msg?.type !== 'text' || !msg.content) continue;
            const key = parsed.invocationId ?? 'unknown';
            replies.set(key, msg.textMode === 'replace' ? msg.content : (replies.get(key) ?? '') + msg.content);
          }
          history.push(...replies.values());
        }
        return `[BACKFILLED_HISTORY]\n${history.join('\n')}\n[/BACKFILLED_HISTORY]\n${userMsg.content}`;
      },
    };
    const capacitySnapshot = await resolveInvocationCapacitySnapshot({
      catId,
      threadId,
      service,
      sessionChainStore: chain,
    });
    const executionBinding = await prepareInvocationExecutionBinding(deps, params);
    await declareKnownHostSessionFixture(deps, params, executionBinding);
    const outMessages = [];
    for await (const msg of invokeSingleCatRaw(deps, { ...params, capacitySnapshot, executionBinding })) {
      outMessages.push(msg);
    }
    assert.equal(
      outMessages.some((m) => m.type === 'error'),
      false,
      JSON.stringify(outMessages),
    );
    return {
      outMessages,
      activeRecord: chain.getActive(catId, threadId, 'owner'),
      allRecords: chain.getChain(catId, threadId, 'owner'),
    };
  };

  return { runTurn, chain };
}

describe('AGY native default-agent launch (agentScript=false avoidance of 1.5.17+ 4x quota multiplier)', () => {
  test('normal autoApprove launch omits --agent and --add-dir, validates omitted init.agent, seals legacy --agent binding, and resumes default binding', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-default-agent-unit-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });

    let l0Body = '# Identity\nDEFAULT-AGENT-L0-V1\n';
    const service = new AgyNativeAgentService({
      catId: 'gemini-neon',
      command: '/usr/bin/true',
      profile: {
        enabled: true,
        autoApprove: true,
        model: 'gemini-4-neon-high',
        profileId: 'gemini-neon-default',
        homeRoot: join(root, 'profiles'),
        trustedWorkspaces: [workspace],
      },
      l0CompilerFn: async () => l0Body,
    });

    const launches = [];
    const observedRules = [];
    const observedAgentsDirExists = [];
    const captureLiveRun = (options) => {
      const geminiDir = options.args.find((a) => a.startsWith('--gemini_dir=')).slice('--gemini_dir='.length);
      observedAgentsDirExists.push(existsSync(join(geminiDir, 'config', 'agents')));
      observedRules.push(readFileSync(join(geminiDir, 'config', 'rules', 'cat-cafe-l0-001.md'), 'utf8'));
    };
    const first = await collect(
      service.invoke('Turn 1', {
        workingDirectory: workspace,
        spawnCliOverride: fakeDefaultOrCustomSpawn(launches, 'conv-default-1', 'gemini-4-neon-high', captureLiveRun),
      }),
    );
    assert.equal(first.at(-1)?.errorCode, undefined, JSON.stringify(first));
    assert.equal(launches.length, 1);
    assert.equal(launches[0].args.includes('--agent'), false, 'normal autoApprove must omit --agent');
    assert.equal(launches[0].args.includes('--add-dir'), false, 'normal autoApprove must omit --add-dir');

    assert.equal(observedAgentsDirExists[0], false, 'default-agent mode must not materialize agent.md');
    assert.match(observedRules[0], /DEFAULT-AGENT-L0-V1/);
    assert.match(observedRules[0], /gemini-neon/);
    assert.ok(
      observedRules[0].includes(realpathSync(workspace)),
      'host L0 rules must declare canonical workspace root',
    );

    const binding1 = first.find((e) => e.type === 'session_init')?.nativeSessionBinding;
    assert.equal(binding1?.agentName, 'cat-cafe-host-gemini-neon-default');
    assert.equal(binding1?.workspaceRulesIsolated, true);

    // Unexpected non-empty init.agent MUST be rejected fail-closed
    const unexpectedAgent = await collect(
      service.invoke('Reject spoofed agent', {
        workingDirectory: workspace,
        spawnCliOverride: async function* (options) {
          yield {
            event: 'init',
            conversation_id: 'conv-spoof',
            init: {
              agent: 'rogue-agent',
              cwd: options.cwd,
              model: 'gemini-4-neon-high',
              permission_mode: 'always-proceed',
              tools: [],
            },
          };
        },
      }),
    );
    assert.ok(unexpectedAgent.at(-1)?.errorCode, 'unexpected init.agent must fail closed');

    // Legacy --agent binding MUST NOT resume into default-agent mode (must seal via AGY_NATIVE_RESUME_MISMATCH)
    const legacyResume = await collect(
      service.invoke('Legacy resume', {
        workingDirectory: workspace,
        sessionId: 'conv-default-1',
        nativeSessionBinding: { ...binding1, agentName: 'cat-cafe-host-gemini-neon' },
        spawnCliOverride: fakeDefaultOrCustomSpawn(launches, 'must-not-run'),
      }),
    );
    assert.equal(legacyResume.at(-1)?.errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
    assert.equal(launches.length, 1, 'legacy --agent binding mismatch must fail before spawn');

    // Default-born binding MUST NOT resume into read_only (must seal via AGY_NATIVE_RESUME_MISMATCH)
    const defaultToReadOnly = await collect(
      service.invoke('Read-only on default binding', {
        workingDirectory: workspace,
        sessionId: 'conv-default-1',
        nativeSessionBinding: binding1,
        toolExecutionPolicy: { mode: 'read_only' },
        spawnCliOverride: fakeDefaultOrCustomSpawn(launches, 'must-not-run'),
      }),
    );
    assert.equal(defaultToReadOnly.at(-1)?.errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
    assert.equal(launches.length, 1, 'default -> read_only mismatch must fail before spawn');

    // Valid default-agent binding resumes cleanly with updated L0
    l0Body = '# Identity\nDEFAULT-AGENT-L0-V2\n';
    const resumed = await collect(
      service.invoke('Turn 2', {
        workingDirectory: workspace,
        sessionId: binding1.cliSessionId,
        nativeSessionBinding: binding1,
        spawnCliOverride: fakeDefaultOrCustomSpawn(launches, 'conv-default-1', 'gemini-4-neon-high', captureLiveRun),
      }),
    );
    assert.equal(resumed.at(-1)?.errorCode, undefined, JSON.stringify(resumed));
    assert.equal(launches.length, 2);
    assert.equal(launches[1].args.includes('--agent'), false);
    assert.deepEqual(launches[1].args.slice(-2), ['--conversation', 'conv-default-1']);
    assert.match(observedRules[1], /DEFAULT-AGENT-L0-V2/);
  });

  test('controlOperation compact honors prior legacy --agent and default bindings without 502 resume mismatch, and fails closed when restricted', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-default-agent-compact-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });

    const launches = [];
    const compactSpawn = async function* (launch) {
      launches.push(launch);
      const compact = launch.stdinInput.includes('/compact');
      const convIdx = launch.args.indexOf('--conversation');
      const sessionId = convIdx >= 0 ? launch.args[convIdx + 1] : 'conv-compact-seed';
      const agentIdx = launch.args.indexOf('--agent');
      yield {
        event: 'init',
        conversation_id: sessionId,
        init: {
          cwd: launch.cwd,
          ...(agentIdx >= 0 ? { agent: launch.args[agentIdx + 1] } : {}),
          model: 'gemini-4-neon-high',
          permission_mode: launch.args.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review',
          tools: [],
        },
      };
      if (compact) {
        yield {
          event: 'step_update',
          step_update: { conversation_id: sessionId, step_index: 2, state: 'DONE', step_type: 'user_input' },
        };
        yield {
          event: 'step_update',
          step_update: { conversation_id: sessionId, step_index: 4, state: 'DONE', step_type: 'checkpoint' },
        };
      }
      yield {
        event: 'result',
        result: {
          conversation_id: sessionId,
          status: 'SUCCESS',
          response: compact ? '' : 'OK',
          num_turns: compact ? 2 : 1,
        },
      };
    };

    const makeCompactService = (autoApprove) =>
      new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: '/usr/bin/true',
        profile: {
          enabled: true,
          autoApprove,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-compact',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => '# Identity\nCOMPACT-L0\n',
        spawnCliFn: compactSpawn,
      });

    const service = makeCompactService(true);
    const first = await collect(service.invoke('Seed default', { workingDirectory: workspace }));
    assert.equal(first.at(-1)?.errorCode, undefined);
    const defaultBinding = first.find((e) => e.type === 'session_init')?.nativeSessionBinding;

    // 1) Compacting a pre-existing legacy --agent binding under autoApprove=true MUST preserve --agent (no resume mismatch)
    const legacyBinding = {
      ...defaultBinding,
      cliSessionId: 'conv-legacy-compact',
      agentName: 'cat-cafe-host-gemini-neon',
    };
    const legacyEvent = await service.requestNativeCompaction({
      sessionId: legacyBinding.cliSessionId,
      nativeSessionBinding: legacyBinding,
      invocationId: 'compact-legacy',
      timeoutMs: 5000,
      userId: 'owner',
    });
    assert.equal(legacyEvent.runtimeSessionId, 'conv-legacy-compact');
    assert.equal(launches.at(-1).args.includes('--agent'), true, 'compact on legacy binding must retain --agent');
    assert.equal(launches.at(-1).args[launches.at(-1).args.indexOf('--agent') + 1], 'cat-cafe-host-gemini-neon');
    assert.deepEqual(launches.at(-1).args.slice(-2), ['--conversation', 'conv-legacy-compact']);

    // 2) Compacting a default-born binding under autoApprove=true MUST stay in default mode (omit --agent)
    const defaultEvent = await service.requestNativeCompaction({
      sessionId: defaultBinding.cliSessionId,
      nativeSessionBinding: defaultBinding,
      invocationId: 'compact-default',
      timeoutMs: 5000,
      userId: 'owner',
    });
    assert.equal(defaultEvent.runtimeSessionId, defaultBinding.cliSessionId);
    assert.equal(launches.at(-1).args.includes('--agent'), false, 'compact on default binding must omit --agent');
    assert.deepEqual(launches.at(-1).args.slice(-2), ['--conversation', defaultBinding.cliSessionId]);

    // 3) Compacting a default-born binding when autoApprove was turned OFF MUST fail closed (never upgrade restricted -> default)
    const restrictedService = makeCompactService(false);
    const countBeforeRestricted = launches.length;
    await assert.rejects(
      restrictedService.requestNativeCompaction({
        sessionId: defaultBinding.cliSessionId,
        nativeSessionBinding: defaultBinding,
        invocationId: 'compact-default-restricted',
        timeoutMs: 5000,
        userId: 'owner',
      }),
    );
    assert.equal(launches.length, countBeforeRestricted, 'restricted compact of default binding must fail pre-launch');

    // 4) Legacy named-agent binding (workspaceAgentEntries === undefined) on a workspace with .agents/agents/*
    //    MUST compact cleanly without 502 resume mismatch and without injecting agents: into the legacy session
    mkdirSync(join(workspace, '.agents', 'agents', 'reviewer_probe'), { recursive: true });
    writeFileSync(
      join(workspace, '.agents', 'agents', 'reviewer_probe', 'agent.md'),
      '---\nname: reviewer_probe\ndescription: LEGACY-COMPACT-SUBAGENT\nsubagent: true\n---\n',
      'utf8',
    );
    let legacyCompactAgentMd = '';
    const legacyCompactService = new AgyNativeAgentService({
      catId: 'gemini-neon',
      command: '/usr/bin/true',
      profile: {
        enabled: true,
        autoApprove: true,
        allowWorkspaceExecutableConfig: true,
        model: 'gemini-4-neon-high',
        profileId: 'gemini-neon-compact',
        homeRoot: join(root, 'profiles'),
        trustedWorkspaces: [workspace],
      },
      l0CompilerFn: async () => '# Identity\nCOMPACT-L0\n',
      spawnCliFn: async function* (launch) {
        const gd = launch.args.find((a) => a.startsWith('--gemini_dir=')).slice('--gemini_dir='.length);
        const agentName = launch.args[launch.args.indexOf('--agent') + 1];
        legacyCompactAgentMd = readFileSync(join(gd, 'config', 'agents', agentName, 'agent.md'), 'utf8');
        yield* compactSpawn(launch);
      },
    });
    const legacyWithAgentsEvent = await legacyCompactService.requestNativeCompaction({
      sessionId: legacyBinding.cliSessionId,
      nativeSessionBinding: legacyBinding,
      invocationId: 'compact-legacy-with-workspace-agents',
      timeoutMs: 5000,
      userId: 'owner',
    });
    assert.equal(legacyWithAgentsEvent.runtimeSessionId, 'conv-legacy-compact');
    assert.equal(
      legacyCompactAgentMd.includes('\nagents: '),
      false,
      'compacting a legacy binding (workspaceAgentEntries undefined) must preserve empty agent pass-through',
    );

    // 5) #7529 default-born binding on a workspace with .agents/agents/* and .agents/skills.json
    //    MUST compact cleanly in default mode (no 502) while autoApprove=false still fails closed
    mkdirSync(join(workspace, 'extra-skills', 'demo'), { recursive: true });
    writeFileSync(join(workspace, 'extra-skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n', 'utf8');
    writeFileSync(
      join(workspace, '.agents', 'skills.json'),
      JSON.stringify({ entries: [{ path: 'extra-skills/demo' }] }),
      'utf8',
    );
    const defaultWithCustomEvent = await service.requestNativeCompaction({
      sessionId: defaultBinding.cliSessionId,
      nativeSessionBinding: defaultBinding,
      invocationId: 'compact-default-with-workspace-agents-and-skills-manifest',
      timeoutMs: 5000,
      userId: 'owner',
    });
    assert.equal(defaultWithCustomEvent.runtimeSessionId, defaultBinding.cliSessionId);
    assert.equal(
      launches.at(-1).args.includes('--agent'),
      false,
      'compacting a #7529 default-born binding with workspace agents/skills.json must preserve default mode',
    );
    await assert.rejects(
      restrictedService.requestNativeCompaction({
        sessionId: defaultBinding.cliSessionId,
        nativeSessionBinding: defaultBinding,
        invocationId: 'compact-default-with-custom-restricted',
        timeoutMs: 5000,
        userId: 'owner',
      }),
    );
  });

  test('restricted modes (readOnly, sandbox !autoApprove, workspace .agents/plugins) retain --agent contract', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-default-agent-fallback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });

    const autoService = new AgyNativeAgentService({
      catId: 'gemini-neon',
      command: '/usr/bin/true',
      profile: {
        enabled: true,
        autoApprove: true,
        model: 'gemini-4-neon-high',
        profileId: 'gemini-neon-ro',
        homeRoot: join(root, 'profiles-ro'),
        trustedWorkspaces: [workspace],
      },
      l0CompilerFn: async () => '# Identity\nRO-L0\n',
    });

    const roLaunches = [];
    const roRes = await collect(
      autoService.invoke('Read only turn', {
        workingDirectory: workspace,
        toolExecutionPolicy: { mode: 'read_only' },
        spawnCliOverride: fakeDefaultOrCustomSpawn(roLaunches, 'conv-ro'),
      }),
    );
    assert.equal(roRes.at(-1)?.errorCode, undefined, JSON.stringify(roRes));
    assert.equal(roLaunches[0].args.includes('--agent'), true, 'readOnly must retain --agent');
    assert.equal(roLaunches[0].args[roLaunches[0].args.indexOf('--agent') + 1], 'cat-cafe-host-gemini-neon-readonly');

    const sandboxService = new AgyNativeAgentService({
      catId: 'gemini-neon',
      command: '/usr/bin/true',
      profile: {
        enabled: true,
        autoApprove: false,
        model: 'gemini-4-neon-high',
        profileId: 'gemini-neon-sb',
        homeRoot: join(root, 'profiles-sb'),
        trustedWorkspaces: [workspace],
      },
      l0CompilerFn: async () => '# Identity\nSB-L0\n',
    });
    const sbLaunches = [];
    const sbRes = await collect(
      sandboxService.invoke('Sandbox turn', {
        workingDirectory: workspace,
        spawnCliOverride: fakeDefaultOrCustomSpawn(sbLaunches, 'conv-sb'),
      }),
    );
    assert.equal(sbRes.at(-1)?.errorCode, undefined, JSON.stringify(sbRes));
    assert.equal(sbLaunches[0].args.includes('--agent'), true, 'sandbox (!autoApprove) must retain --agent');
    assert.equal(sbLaunches[0].args.includes('--add-dir'), true, 'sandbox (!autoApprove) must retain --add-dir');
  });

  test(
    'real agy CLI loopback wire: default-agent mode runs with agentScript=false, excludes workspace/upload AGENTS.md/GEMINI.md, allows update_steps, denies swarm, and preserves host L0 + .agents/skills + hooks + read/write/run_command',
    { timeout: 60_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = process.env.AGY_WIRE_TEST_BINARY || resolveCliCommand('agy');
      const root = mkdtempSync(join(tmpdir(), 'agy-default-agent-wire-'));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });

      const workspace = join(root, 'cat-cafe');
      const runtimeRepo = join(root, 'cat-cafe-runtime');
      const uploadDir = join(runtimeRepo, 'packages', 'api', 'uploads');
      mkdirSync(workspace, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS\nWS-AGENTS-FORBIDDEN\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# WS\nWS-GEMINI-FORBIDDEN\n', 'utf8');
      mkdirSync(join(workspace, '.agents', 'rules'), { recursive: true });
      writeFileSync(
        join(workspace, '.agents', 'rules', 'ws.md'),
        '---\ntrigger: always_on\ndescription: ws\n---\nWS-DOTAGENTS-FORBIDDEN\n',
        'utf8',
      );
      mkdirSync(join(workspace, '.agents', 'skills', 'ws-local-skill'), { recursive: true });
      writeFileSync(
        join(workspace, '.agents', 'skills', 'ws-local-skill', 'SKILL.md'),
        '---\nname: ws-local-skill\ndescription: WS-LOCAL-SKILL-VISIBLE\n---\nSkill body\n',
        'utf8',
      );
      writeFileSync(join(workspace, 'sample.txt'), 'WORKSPACE-READ-OK\n', 'utf8');
      mkdirSync(uploadDir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: runtimeRepo });
      writeFileSync(join(runtimeRepo, 'AGENTS.md'), '# RT\nRT-AGENTS-FORBIDDEN\n', 'utf8');
      writeFileSync(join(uploadDir, 'note.txt'), 'UPLOAD-READ-OK\n', 'utf8');

      const canonicalWorkspace = realpathSync(workspace);
      const canonicalUpload = realpathSync(uploadDir);
      let reqIndex = 0;
      const wireRequests = [];

      server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"models":[]}');
          return;
        }
        const body = JSON.parse(raw);
        const isMain = Boolean(body.tools);
        let parts = [{ text: 'WIRE-DEFAULT-AGENT-OK' }];
        if (isMain) {
          const toolNames = (body.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name));
          const toolResponses = (body.contents ?? []).flatMap((c) =>
            (c.parts ?? []).filter((p) => p.functionResponse).map((p) => p.functionResponse),
          );
          wireRequests.push({
            systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
            contentsText: JSON.stringify(body.contents ?? []),
            toolNames,
            toolResponses,
          });
          if (reqIndex === 0) {
            parts = [
              ...(toolNames.includes('update_steps')
                ? [
                    {
                      functionCall: {
                        name: 'update_steps',
                        args: {
                          steps: [
                            { title: 'Inspect workspace', status: 'done' },
                            { title: 'Write verified file', status: 'in_progress' },
                            { title: 'Return final answer', status: 'pending' },
                          ],
                        },
                      },
                    },
                  ]
                : []),
              ...(toolNames.includes('swarm') ? [{ functionCall: { name: 'swarm', args: { action: 'status' } } }] : []),
              {
                functionCall: {
                  name: 'run_command',
                  args: { CommandLine: 'pwd', toolSummary: 'Verify cwd hook', WaitMsBeforeAsync: 5000 },
                },
              },
              { functionCall: { name: 'read_file', args: { Path: join(canonicalWorkspace, 'sample.txt') } } },
              { functionCall: { name: 'read_file', args: { Path: join(canonicalUpload, 'note.txt') } } },
              {
                functionCall: {
                  name: 'write_file',
                  args: { Path: join(canonicalWorkspace, 'written.txt'), Content: 'WRITTEN-OK\n', Overwrite: true },
                },
              },
            ];
          }
          reqIndex++;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
          })}\n\n`,
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');

      const service = new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-wire',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => '## 1. 身份\nHOST-L0-DEFAULT-WIRE\n',
      });

      const logFile = join(root, 'agy-wire.log');
      const events = await collect(
        service.invoke('Check default-agent wire.', {
          workingDirectory: workspace,
          uploadDir,
          invocationId: 'inv-default-wire',
          spawnCliOverride: async function* (launch) {
            assert.equal(launch.args.includes('--agent'), false);
            assert.equal(launch.args.includes('--add-dir'), false);
            const settingsIdx = launch.args.indexOf('--settings');
            const settingsFile = launch.args[settingsIdx + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                args: ['--log-file', logFile, ...launch.args],
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-default-wire',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        }),
      );

      assert.equal(events.at(-1)?.errorCode, undefined, JSON.stringify(events));
      const log = readFileSync(logFile, 'utf8');
      assert.match(
        log,
        /Creating new cascade trajectory \(agentScript=false\)/,
        'must create trajectory with agentScript=false',
      );
      assert.doesNotMatch(log, /agentScript=true/);

      assert.ok(wireRequests[0], 'first model request captured');
      assert.match(wireRequests[0].systemText, /HOST-L0-DEFAULT-WIRE/);
      assert.match(wireRequests[0].systemText, /WS-LOCAL-SKILL-VISIBLE/);
      for (const forbidden of [
        'WS-AGENTS-FORBIDDEN',
        'WS-GEMINI-FORBIDDEN',
        'WS-DOTAGENTS-FORBIDDEN',
        'RT-AGENTS-FORBIDDEN',
      ]) {
        assert.equal(wireRequests[0].systemText.includes(forbidden), false, `must not leak ${forbidden}`);
      }
      if (wireRequests[0].toolNames.includes('update_steps')) {
        const updateStepsResp = wireRequests[1]?.toolResponses.find((r) => r.name === 'update_steps');
        assert.ok(updateStepsResp, 'update_steps tool response must be captured');
        assert.equal(
          JSON.stringify(updateStepsResp).includes('tool call denied by pre-tool hook'),
          false,
          `update_steps must be allowed by effect guard, got: ${JSON.stringify(updateStepsResp)}`,
        );
      }
      if (wireRequests[0].toolNames.includes('swarm')) {
        const swarmResp = wireRequests[1]?.toolResponses.find((r) => r.name === 'swarm');
        assert.ok(swarmResp, 'swarm tool response must be captured');
        assert.match(
          JSON.stringify(swarmResp),
          /Clowder AI native guard/,
          `swarm must be denied fail-closed by effect guard, got: ${JSON.stringify(swarmResp)}`,
        );
      }
      assert.ok(wireRequests[1]?.contentsText.includes(canonicalWorkspace), 'effect-guard must pin pwd to workspace');
      assert.ok(wireRequests[1]?.contentsText.includes('WORKSPACE-READ-OK'));
      assert.ok(wireRequests[1]?.contentsText.includes('UPLOAD-READ-OK'));
      assert.equal(readFileSync(join(canonicalWorkspace, 'written.txt'), 'utf8').trim(), 'WRITTEN-OK');
    },
  );

  test(
    'real agy CLI loopback wire: caller normal -> read_only -> normal seals cleanly with history backfill, zero rule leak, hidden writers in read_only, and restored writes in normal',
    { timeout: 90_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = process.env.AGY_WIRE_TEST_BINARY || resolveCliCommand('agy');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-default-ro-transition-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });

      const workspace = join(root, 'workspace');
      mkdirSync(workspace, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS\nTRANSITION-AGENTS-FORBIDDEN\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# WS\nTRANSITION-GEMINI-FORBIDDEN\n', 'utf8');
      writeFileSync(join(workspace, 'target.txt'), 'READ-TARGET-OK\n', 'utf8');
      const canonicalWorkspace = realpathSync(workspace);

      let activePhase = 'normal-1';
      let phaseCall = 0;
      const captured = [];

      server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"models":[]}');
          return;
        }
        const body = JSON.parse(raw);
        const isMain = Boolean(body.tools);
        let parts = [{ text: `REPLY-${activePhase}` }];
        if (isMain) {
          const toolNames = (body.tools ?? []).flatMap((t) => (t.functionDeclarations ?? []).map((f) => f.name));
          captured.push({
            phase: activePhase,
            call: phaseCall,
            systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
            contentsText: JSON.stringify(body.contents ?? []),
            toolNames,
          });
          if (phaseCall === 0 && activePhase === 'read-only-2') {
            parts = [{ functionCall: { name: 'read_file', args: { Path: join(canonicalWorkspace, 'target.txt') } } }];
          } else if (phaseCall === 0 && activePhase === 'normal-3') {
            parts = [
              {
                functionCall: {
                  name: 'write_file',
                  args: {
                    Path: join(canonicalWorkspace, 'restored.txt'),
                    Content: 'RESTORED-WRITE-OK\n',
                    Overwrite: true,
                  },
                },
              },
            ];
          }
          phaseCall++;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
          })}\n\n`,
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');

      const service = new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-ro-trans',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => `## 1. 身份\nHOST-L0-${activePhase}\n`,
      });

      const phaseLogs = {};
      const origContinuity = service.invokeWithContinuityPreflight.bind(service);
      service.invokeWithContinuityPreflight = async function* (preflight, options) {
        for await (const frame of origContinuity(preflight, {
          ...options,
          spawnCliOverride: async function* (launch) {
            const logFile = join(root, `${activePhase}.log`);
            phaseLogs[activePhase] = logFile;
            const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                args: ['--log-file', logFile, ...launch.args],
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-ro-trans',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        })) {
          if (activePhase === 'read-only-2' && frame.type === 'text' && !frame.textMode && frame.content?.length > 8) {
            yield { ...frame, content: frame.content.slice(0, 8) };
            yield { ...frame, content: frame.content.slice(8) };
          } else {
            yield frame;
          }
        }
      };

      const harness = createCallerHarness(root, workspace, 'gemini-neon', 'thread-ro-trans');

      activePhase = 'normal-1';
      phaseCall = 0;
      const r1 = await harness.runTurn({ service, prompt: 'Turn 1 normal' });
      assert.equal(r1.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-default');
      assert.match(
        readFileSync(phaseLogs['normal-1'], 'utf8'),
        /Creating new cascade trajectory \(agentScript=false\)/,
      );

      activePhase = 'read-only-2';
      phaseCall = 0;
      const r2 = await harness.runTurn({
        service,
        prompt: 'Turn 2 read-only',
        toolExecutionPolicy: { mode: 'read_only' },
      });
      assert.notEqual(
        r2.activeRecord.id,
        r1.activeRecord.id,
        'default -> read_only must seal into fresh born-readonly',
      );
      assert.equal(r2.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-readonly');

      activePhase = 'normal-3';
      phaseCall = 0;
      const r3 = await harness.runTurn({ service, prompt: 'Turn 3 normal again' });
      assert.notEqual(r3.activeRecord.id, r2.activeRecord.id, 'read_only -> default must seal into fresh default');
      assert.equal(r3.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-default');
      assert.match(
        readFileSync(phaseLogs['normal-3'], 'utf8'),
        /Creating new cascade trajectory \(agentScript=false\)/,
      );

      for (const req of captured) {
        assert.equal(
          req.systemText.includes('TRANSITION-AGENTS-FORBIDDEN'),
          false,
          `${req.phase} must not leak AGENTS.md`,
        );
        assert.equal(
          req.systemText.includes('TRANSITION-GEMINI-FORBIDDEN'),
          false,
          `${req.phase} must not leak GEMINI.md`,
        );
      }
      const roFirst = captured.find((r) => r.phase === 'read-only-2' && r.call === 0);
      const roSecond = captured.find((r) => r.phase === 'read-only-2' && r.call === 1);
      assert.ok(roFirst && roSecond);
      assert.equal(roFirst.toolNames.includes('write_file'), false, 'born-readonly schema must omit write_file');
      assert.equal(roFirst.toolNames.includes('run_command'), false, 'born-readonly schema must omit run_command');
      assert.ok(roFirst.contentsText.includes('REPLY-normal-1'), 'read-only turn must backfill Turn 1 history');
      assert.ok(roSecond.contentsText.includes('READ-TARGET-OK'), 'read-only turn must still read workspace files');

      const n3First = captured.find((r) => r.phase === 'normal-3' && r.call === 0);
      assert.ok(n3First);
      assert.ok(n3First.contentsText.includes('REPLY-normal-1'), 'normal-3 must backfill Turn 1 history');
      assert.ok(n3First.contentsText.includes('REPLY-read-only-2'), 'normal-3 must backfill Turn 2 history');
      assert.equal(readFileSync(join(canonicalWorkspace, 'restored.txt'), 'utf8').trim(), 'RESTORED-WRITE-OK');
    },
  );

  test(
    'real agy CLI loopback wire: caller autoApprove=true -> false -> true toggle seals cleanly with history backfill and zero rule leak across all turns',
    { timeout: 90_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = process.env.AGY_WIRE_TEST_BINARY || resolveCliCommand('agy');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-default-approval-toggle-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });

      const workspace = join(root, 'workspace');
      mkdirSync(workspace, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS\nTOGGLE-AGENTS-FORBIDDEN\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# WS\nTOGGLE-GEMINI-FORBIDDEN\n', 'utf8');
      writeFileSync(join(workspace, 'sample.txt'), 'TOGGLE-READ-OK\n', 'utf8');
      const canonicalWorkspace = realpathSync(workspace);

      let activePhase = 'auto-on-1';
      let phaseCall = 0;
      const captured = [];

      server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"models":[]}');
          return;
        }
        const body = JSON.parse(raw);
        const isMain = Boolean(body.tools);
        let parts = [{ text: `REPLY-${activePhase}` }];
        if (isMain) {
          captured.push({
            phase: activePhase,
            call: phaseCall,
            systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
            contentsText: JSON.stringify(body.contents ?? []),
          });
          if (phaseCall === 0 && activePhase === 'auto-off-2') {
            parts = [{ functionCall: { name: 'read_file', args: { Path: join(canonicalWorkspace, 'sample.txt') } } }];
          } else if (phaseCall === 0 && activePhase === 'auto-on-3') {
            parts = [
              {
                functionCall: {
                  name: 'write_file',
                  args: {
                    Path: join(canonicalWorkspace, 'after-toggle.txt'),
                    Content: 'AFTER-TOGGLE-OK\n',
                    Overwrite: true,
                  },
                },
              },
            ];
          }
          phaseCall++;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
          })}\n\n`,
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');

      const homeRoot = join(root, 'profiles');
      const phaseLogs = {};
      const makeService = (autoApprove) => {
        const svc = new AgyNativeAgentService({
          catId: 'gemini-neon',
          command: agyBinary,
          profile: {
            enabled: true,
            autoApprove,
            model: 'gemini-4-neon-high',
            profileId: 'gemini-neon-toggle',
            homeRoot,
            trustedWorkspaces: [workspace],
          },
          l0CompilerFn: async () => `## 1. 身份\nHOST-L0-${activePhase}\n`,
        });
        const nativeOrig = svc.invokeWithContinuityPreflight.bind(svc);
        const orig = async function* (...args) {
          for await (const frame of nativeOrig(...args)) {
            if (activePhase === 'auto-off-2' && frame.type === 'text' && !frame.textMode && frame.content?.length > 8) {
              yield { ...frame, content: frame.content.slice(0, 8) };
              yield { ...frame, content: frame.content.slice(8) };
            } else {
              yield frame;
            }
          }
        };
        svc.invokeWithContinuityPreflight = async function* (preflight, options) {
          let visibleText = '';
          for await (const frame of orig(preflight, {
            ...options,
            spawnCliOverride: async function* (launch) {
              const logFile = join(root, `${activePhase}.log`);
              phaseLogs[activePhase] = logFile;
              const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
              const original = readFileSync(settingsFile, 'utf8');
              writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
              try {
                yield* spawnCli({
                  ...launch,
                  args: ['--log-file', logFile, ...launch.args],
                  timeoutMs: 30_000,
                  env: {
                    ...launch.env,
                    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                    GEMINI_API_KEY: 'fake-toggle',
                    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                    HTTP_PROXY: 'http://127.0.0.1:9',
                    HTTPS_PROXY: 'http://127.0.0.1:9',
                    ALL_PROXY: 'http://127.0.0.1:9',
                    NO_PROXY: '127.0.0.1,localhost',
                  },
                });
              } finally {
                writeFileSync(settingsFile, original, 'utf8');
              }
            },
          })) {
            if (activePhase === 'auto-off-2' && frame.type === 'text' && frame.content) {
              visibleText = frame.textMode === 'replace' ? frame.content : visibleText + frame.content;
              yield { ...frame, textMode: 'replace', content: 'SUPERSEDED-SNAPSHOT-DRAFT' };
              yield { ...frame, textMode: 'replace', content: visibleText };
            } else {
              yield frame;
            }
          }
        };
        return svc;
      };

      const harness = createCallerHarness(root, workspace, 'gemini-neon', 'thread-approval-toggle');

      activePhase = 'auto-on-1';
      phaseCall = 0;
      const r1 = await harness.runTurn({ service: makeService(true), prompt: 'Turn 1 autoApprove on' });
      assert.equal(r1.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-default');
      assert.match(
        readFileSync(phaseLogs['auto-on-1'], 'utf8'),
        /Creating new cascade trajectory \(agentScript=false\)/,
      );

      activePhase = 'auto-off-2';
      phaseCall = 0;
      const r2 = await harness.runTurn({ service: makeService(false), prompt: 'Turn 2 autoApprove off' });
      assert.notEqual(
        r2.activeRecord.id,
        r1.activeRecord.id,
        'autoApprove true -> false must seal into fresh custom-agent',
      );
      assert.equal(r2.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon');

      activePhase = 'auto-on-3';
      phaseCall = 0;
      const r3 = await harness.runTurn({ service: makeService(true), prompt: 'Turn 3 autoApprove on again' });
      assert.notEqual(
        r3.activeRecord.id,
        r2.activeRecord.id,
        'autoApprove false -> true must seal back into fresh default',
      );
      assert.equal(r3.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-default');
      assert.match(
        readFileSync(phaseLogs['auto-on-3'], 'utf8'),
        /Creating new cascade trajectory \(agentScript=false\)/,
      );

      for (const req of captured) {
        assert.equal(req.systemText.includes('TOGGLE-AGENTS-FORBIDDEN'), false, `${req.phase} must not leak AGENTS.md`);
        assert.equal(req.systemText.includes('TOGGLE-GEMINI-FORBIDDEN'), false, `${req.phase} must not leak GEMINI.md`);
      }
      const offFirst = captured.find((r) => r.phase === 'auto-off-2' && r.call === 0);
      const offSecond = captured.find((r) => r.phase === 'auto-off-2' && r.call === 1);
      assert.ok(offFirst && offSecond);
      assert.ok(
        offFirst.contentsText.includes('REPLY-auto-on-1'),
        'autoApprove=false turn must backfill Turn 1 history',
      );
      assert.ok(
        offSecond.contentsText.includes('TOGGLE-READ-OK'),
        'autoApprove=false turn must still read workspace files',
      );

      const on3First = captured.find((r) => r.phase === 'auto-on-3' && r.call === 0);
      assert.ok(on3First);
      assert.ok(on3First.contentsText.includes('REPLY-auto-on-1'));
      assert.ok(on3First.contentsText.includes('REPLY-auto-off-2'));
      assert.equal(
        on3First.contentsText.includes('SUPERSEDED-SNAPSHOT-DRAFT'),
        false,
        'textMode=replace snapshot must supersede earlier draft text in backfilled history',
      );
      assert.equal(readFileSync(join(canonicalWorkspace, 'after-toggle.txt'), 'utf8').trim(), 'AFTER-TOGGLE-OK');
    },
  );

  test(
    'real agy CLI loopback wire: admitted workspace .agents/hooks.json fires on opt-in, seals cleanly when added/removed, multi-manifest plugins & .agents/skills.json stay consistent across preflight and discovery',
    { timeout: 120_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = process.env.AGY_WIRE_TEST_BINARY || resolveCliCommand('agy');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-default-ws-customizations-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });

      const workspace = join(root, 'workspace');
      mkdirSync(workspace, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS\nHOOK-TEST-AGENTS-FORBIDDEN\n', 'utf8');
      writeFileSync(join(workspace, 'sample.txt'), 'HOOK-SAMPLE-READ-OK\n', 'utf8');
      const canonicalWorkspace = realpathSync(workspace);
      const hookMarker = join(canonicalWorkspace, 'hook-fired.txt');

      let activePhase = 'clean-1';
      let phaseCall = 0;
      const captured = [];

      server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"models":[]}');
          return;
        }
        const body = JSON.parse(raw);
        const isMain = Boolean(body.tools);
        let parts = [{ text: `REPLY-${activePhase}` }];
        if (isMain) {
          captured.push({
            phase: activePhase,
            call: phaseCall,
            systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
            contentsText: JSON.stringify(body.contents ?? []),
          });
          if (phaseCall === 0 && activePhase === 'hook-added-2') {
            parts = [{ functionCall: { name: 'read_file', args: { Path: join(canonicalWorkspace, 'sample.txt') } } }];
          }
          phaseCall++;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
          })}\n\n`,
        );
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');

      const phaseLogs = {};
      const observedArgs = {};
      const attachLoopback = (svc) => {
        const orig = svc.invokeWithContinuityPreflight.bind(svc);
        svc.invokeWithContinuityPreflight = (preflight, options) =>
          orig(preflight, {
            ...options,
            spawnCliOverride: async function* (launch) {
              observedArgs[activePhase] = [...launch.args];
              const logFile = join(root, `${activePhase}.log`);
              phaseLogs[activePhase] = logFile;
              const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
              const original = readFileSync(settingsFile, 'utf8');
              writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
              try {
                yield* spawnCli({
                  ...launch,
                  args: ['--log-file', logFile, ...launch.args],
                  timeoutMs: 30_000,
                  env: {
                    ...launch.env,
                    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                    GEMINI_API_KEY: 'fake-ws-custom',
                    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                    HTTP_PROXY: 'http://127.0.0.1:9',
                    HTTPS_PROXY: 'http://127.0.0.1:9',
                    ALL_PROXY: 'http://127.0.0.1:9',
                    NO_PROXY: '127.0.0.1,localhost',
                  },
                });
              } finally {
                writeFileSync(settingsFile, original, 'utf8');
              }
            },
          });
        return svc;
      };

      const service = attachLoopback(
        new AgyNativeAgentService({
          catId: 'gemini-neon',
          command: agyBinary,
          profile: {
            enabled: true,
            autoApprove: true,
            allowWorkspaceExecutableConfig: true,
            model: 'gemini-4-neon-high',
            profileId: 'gemini-neon-ws-hook',
            homeRoot: join(root, 'profiles-hook'),
            trustedWorkspaces: [workspace],
          },
          l0CompilerFn: async () => `## 1. 身份\nHOST-L0-${activePhase}\n`,
        }),
      );

      const harness = createCallerHarness(root, workspace, 'gemini-neon', 'thread-ws-hook');

      // 1) Clean workspace starts in default-agent mode (agentScript=false, zero AGENTS.md leak)
      activePhase = 'clean-1';
      phaseCall = 0;
      const r1 = await harness.runTurn({ service, prompt: 'Turn 1 clean workspace' });
      assert.equal(r1.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-default');
      assert.equal(observedArgs['clean-1'].includes('--agent'), false);
      assert.match(readFileSync(phaseLogs['clean-1'], 'utf8'), /Creating new cascade trajectory \(agentScript=false\)/);
      assert.equal(
        captured.find((r) => r.phase === 'clean-1')?.systemText.includes('HOOK-TEST-AGENTS-FORBIDDEN'),
        false,
        'clean default turn must not leak AGENTS.md',
      );

      // 2) Add opt-in workspace .agents/hooks.json -> seals cleanly into named --agent and executes PreToolUse hook
      mkdirSync(join(workspace, '.agents'), { recursive: true });
      const quoteSh = (s) => `'${s.replaceAll("'", `'"'"'`)}'`;
      const hookCommand = [
        process.execPath,
        '-e',
        `require('node:fs').appendFileSync(${JSON.stringify(hookMarker)}, 'FIRED\\n')`,
      ]
        .map(quoteSh)
        .join(' ');
      writeFileSync(
        join(workspace, '.agents', 'hooks.json'),
        JSON.stringify({
          'project-proof': {
            PreToolUse: [{ matcher: 'read_file', hooks: [{ type: 'command', command: hookCommand, timeout: 5 }] }],
          },
        }),
        'utf8',
      );
      activePhase = 'hook-added-2';
      phaseCall = 0;
      const r2 = await harness.runTurn({ service, prompt: 'Turn 2 with opt-in workspace hook' });
      assert.notEqual(r2.activeRecord.id, r1.activeRecord.id, 'adding workspace hook must seal default session');
      assert.equal(r2.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon');
      assert.equal(observedArgs['hook-added-2'].includes('--agent'), true);
      assert.equal(observedArgs['hook-added-2'].includes('--add-dir'), true);
      assert.equal(existsSync(hookMarker), true, 'admitted workspace PreToolUse hook must actually fire');
      assert.match(readFileSync(hookMarker, 'utf8'), /FIRED/);
      const hookFirst = captured.find((r) => r.phase === 'hook-added-2' && r.call === 0);
      const hookSecond = captured.find((r) => r.phase === 'hook-added-2' && r.call === 1);
      assert.ok(hookFirst?.contentsText.includes('REPLY-clean-1'), 'hook turn must backfill Turn 1 history');
      assert.ok(hookSecond?.contentsText.includes('HOOK-SAMPLE-READ-OK'), 'read_file must succeed after hook');

      // 3) Remove workspace .agents/hooks.json -> seals cleanly back to default mode (agentScript=false, zero leak)
      rmSync(join(workspace, '.agents', 'hooks.json'), { force: true });
      activePhase = 'hook-removed-3';
      phaseCall = 0;
      const r3 = await harness.runTurn({ service, prompt: 'Turn 3 after removing workspace hook' });
      assert.notEqual(r3.activeRecord.id, r2.activeRecord.id, 'removing workspace hook must seal back to default');
      assert.equal(r3.activeRecord.nativeSessionBinding?.agentName, 'cat-cafe-host-gemini-neon-default');
      assert.equal(observedArgs['hook-removed-3'].includes('--agent'), false);
      assert.match(
        readFileSync(phaseLogs['hook-removed-3'], 'utf8'),
        /Creating new cascade trajectory \(agentScript=false\)/,
      );
      const removedReq = captured.find((r) => r.phase === 'hook-removed-3');
      assert.ok(removedReq?.contentsText.includes('REPLY-hook-added-2'), 'Turn 3 must backfill Turn 2 history');
      assert.equal(
        removedReq?.systemText.includes('HOOK-TEST-AGENTS-FORBIDDEN'),
        false,
        'restored default turn must not leak AGENTS.md',
      );

      // 4) Safe skill-only .agents/plugins/<plugin> (with allowWorkspaceExecutableConfig=false) retains --agent + skill visibility
      const pluginWorkspace = join(root, 'plugin-workspace');
      mkdirSync(join(pluginWorkspace, '.agents', 'plugins', 'demo-plugin', 'skills', 'plug-skill'), {
        recursive: true,
      });
      writeFileSync(
        join(pluginWorkspace, '.agents', 'plugins', 'demo-plugin', 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }),
        'utf8',
      );
      writeFileSync(
        join(pluginWorkspace, '.agents', 'plugins', 'demo-plugin', 'skills', 'plug-skill', 'SKILL.md'),
        '---\nname: plug-skill\ndescription: SAFE-PLUGIN-SKILL-VISIBLE\n---\n# Plug Skill\n',
        'utf8',
      );
      const pluginService = new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          allowWorkspaceExecutableConfig: false,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-ws-plugin',
          homeRoot: join(root, 'profiles-plugin'),
          trustedWorkspaces: [pluginWorkspace],
        },
        l0CompilerFn: async () => '## 1. 身份\nHOST-L0-PLUGIN\n',
      });
      activePhase = 'safe-plugin-4';
      phaseCall = 0;
      const pluginEvents = await collect(
        pluginService.invoke('Check safe skill-only plugin', {
          workingDirectory: pluginWorkspace,
          invocationId: 'inv-safe-plugin-4',
          spawnCliOverride: async function* (launch) {
            observedArgs['safe-plugin-4'] = [...launch.args];
            const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-ws-plugin',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        }),
      );
      assert.equal(pluginEvents.at(-1)?.errorCode, undefined, JSON.stringify(pluginEvents));
      assert.equal(
        observedArgs['safe-plugin-4'].includes('--agent'),
        true,
        'safe skill-only workspace plugin must retain --agent so AGY loads plugin skills',
      );
      assert.equal(observedArgs['safe-plugin-4'].includes('--add-dir'), true);
      const pluginReq = captured.find((r) => r.phase === 'safe-plugin-4');
      assert.match(pluginReq?.systemText ?? '', /SAFE-PLUGIN-SKILL-VISIBLE/);

      // 4b) Multi-manifest agreement shared between preflight and discovery:
      // - unanimously disabled (root + nested all disabled:true) stays on default-agent path and allows dormant hooks.json
      // - root disabled:true + nested enabled (or reverse conflict: root enabled + nested disabled:true) is NOT disabled:
      //   pure-skill stays visible via --agent + --add-dir, while hooks.json / mcp_config.json / bin stay refused pre-spawn
      //   even when another admitted customization (.agents/skills.json) is present
      const demoPluginDir = join(pluginWorkspace, '.agents', 'plugins', 'demo-plugin');
      writeFileSync(
        join(demoPluginDir, 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0', disabled: true }),
        'utf8',
      );
      mkdirSync(join(demoPluginDir, '.antigravity-plugin'), { recursive: true });
      writeFileSync(
        join(demoPluginDir, '.antigravity-plugin', 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0', disabled: true }),
        'utf8',
      );
      writeFileSync(join(demoPluginDir, 'hooks.json'), '{}', 'utf8');
      assert.deepEqual(
        preflightAgyNativeWorkspace(pluginWorkspace, {
          hostAgentName: 'cat-cafe-host-gemini-neon',
          allowWorkspaceExecutableConfig: false,
        }),
        { ok: true },
        'unanimously disabled plugin across root and nested manifests should pass preflight',
      );
      assert.deepEqual(
        discoverAdmittedWorkspaceCustomizations(pluginWorkspace, { allowWorkspaceExecutableConfig: false })
          .customizationEntries,
        [],
        'unanimously disabled plugin should stay on default-agent path',
      );
      rmSync(join(demoPluginDir, 'hooks.json'), { force: true });
      rmSync(join(demoPluginDir, '.antigravity-plugin'), { recursive: true, force: true });

      // Reverse conflict: root enabled + nested .antigravity-plugin disabled:true -> treated as active/conflict (not disabled)
      writeFileSync(
        join(demoPluginDir, 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0', disabled: false }),
        'utf8',
      );
      mkdirSync(join(demoPluginDir, '.antigravity-plugin'), { recursive: true });
      writeFileSync(
        join(demoPluginDir, '.antigravity-plugin', 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0', disabled: true }),
        'utf8',
      );
      assert.equal(
        discoverAdmittedWorkspaceCustomizations(pluginWorkspace, { allowWorkspaceExecutableConfig: false })
          .customizationEntries.length,
        1,
        'reverse manifest conflict (root enabled, nested disabled) must remain admitted for skill-only plugins',
      );
      for (const execEntry of ['hooks.json', 'mcp_config.json', 'bin']) {
        const execPath = join(demoPluginDir, execEntry);
        if (execEntry === 'bin') mkdirSync(execPath, { recursive: true });
        else writeFileSync(execPath, '{}', 'utf8');
        const reversePreflight = preflightAgyNativeWorkspace(pluginWorkspace, {
          hostAgentName: 'cat-cafe-host-gemini-neon',
          allowWorkspaceExecutableConfig: false,
        });
        assert.equal(
          reversePreflight.ok,
          false,
          `reverse manifest conflict with ${execEntry} must be refused without opt-in`,
        );
        rmSync(execPath, { recursive: true, force: true });
      }
      rmSync(join(demoPluginDir, '.antigravity-plugin'), { recursive: true, force: true });

      // Forward conflict: root disabled:true + nested .gemini-plugin enabled -> admitted for skill-only
      writeFileSync(
        join(demoPluginDir, 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0', disabled: true }),
        'utf8',
      );
      mkdirSync(join(demoPluginDir, '.gemini-plugin'), { recursive: true });
      writeFileSync(
        join(demoPluginDir, '.gemini-plugin', 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }),
        'utf8',
      );
      assert.equal(
        discoverAdmittedWorkspaceCustomizations(pluginWorkspace, { allowWorkspaceExecutableConfig: false })
          .customizationEntries.length,
        1,
        'enabled .gemini-plugin/plugin.json must override root disabled:true',
      );
      rmSync(join(demoPluginDir, '.gemini-plugin'), { recursive: true, force: true });

      // Forward conflict with .antigravity-plugin enabled: real AGY wire keeps pure-skill visible,
      // and adding hooks.json/mcp_config.json/bin (even alongside a valid .agents/skills.json) is refused pre-spawn
      mkdirSync(join(demoPluginDir, '.antigravity-plugin'), { recursive: true });
      writeFileSync(
        join(demoPluginDir, '.antigravity-plugin', 'plugin.json'),
        JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }),
        'utf8',
      );
      activePhase = 'nested-enabled-plugin-4b';
      phaseCall = 0;
      const nestedPluginEvents = await collect(
        pluginService.invoke('Check nested enabled skill-only plugin', {
          workingDirectory: pluginWorkspace,
          invocationId: 'inv-nested-plugin-4b',
          spawnCliOverride: async function* (launch) {
            observedArgs['nested-enabled-plugin-4b'] = [...launch.args];
            const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-ws-nested-plugin',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        }),
      );
      assert.equal(nestedPluginEvents.at(-1)?.errorCode, undefined, JSON.stringify(nestedPluginEvents));
      assert.equal(
        observedArgs['nested-enabled-plugin-4b'].includes('--agent'),
        true,
        'enabled nested .antigravity-plugin/plugin.json with root disabled:true must retain --agent',
      );
      assert.equal(observedArgs['nested-enabled-plugin-4b'].includes('--add-dir'), true);
      const nestedPluginReq = captured.find((r) => r.phase === 'nested-enabled-plugin-4b');
      assert.match(nestedPluginReq?.systemText ?? '', /SAFE-PLUGIN-SKILL-VISIBLE/);

      // Adding another valid customization (.agents/skills.json) alongside conflicting plugin + hooks.json/mcp_config.json/bin must NEVER bypass preflight
      mkdirSync(join(pluginWorkspace, 'extra-skills', 'coexisting'), { recursive: true });
      writeFileSync(
        join(pluginWorkspace, 'extra-skills', 'coexisting', 'SKILL.md'),
        '---\nname: coexisting-skill\ndescription: COEXISTING\n---\n# Coexisting\n',
        'utf8',
      );
      writeFileSync(
        join(pluginWorkspace, '.agents', 'skills.json'),
        JSON.stringify({ entries: [{ path: 'extra-skills/coexisting' }] }),
        'utf8',
      );
      for (const execEntry of ['hooks.json', 'mcp_config.json', 'bin']) {
        const execPath = join(demoPluginDir, execEntry);
        if (execEntry === 'bin') mkdirSync(execPath, { recursive: true });
        else writeFileSync(execPath, '{}', 'utf8');
        let spawned = false;
        const refusedEvents = await collect(
          pluginService.invoke(`Refuse conflicting plugin ${execEntry}`, {
            workingDirectory: pluginWorkspace,
            invocationId: `inv-refuse-conflict-${execEntry}`,
            spawnCliOverride: async function* () {
              spawned = true;
            },
          }),
        );
        assert.equal(spawned, false, `conflicting plugin with ${execEntry} must be refused before spawn`);
        assert.equal(
          refusedEvents.at(-1)?.errorCode,
          'AGY_WORKSPACE_CUSTOMIZATION',
          `conflicting plugin with ${execEntry} + coexisting skills.json must fail preflight`,
        );
        rmSync(execPath, { recursive: true, force: true });
      }
      rmSync(join(pluginWorkspace, '.agents', 'skills.json'), { force: true });

      // 5) Safe non-empty .agents/skills.json (allowWorkspaceExecutableConfig=false) retains --agent + manifest skill visibility
      const manifestWorkspace = join(root, 'manifest-workspace');
      mkdirSync(join(manifestWorkspace, '.agents', 'custom-skills', 'registered-only'), { recursive: true });
      mkdirSync(join(manifestWorkspace, 'custom-skills', 'registered-only'), { recursive: true });
      const manifestSkillDoc =
        '---\nname: manifest-only-skill\ndescription: MANIFEST-SKILL-VISIBLE\n---\n# Manifest Skill\n';
      writeFileSync(join(manifestWorkspace, 'custom-skills', 'registered-only', 'SKILL.md'), manifestSkillDoc, 'utf8');
      writeFileSync(
        join(manifestWorkspace, '.agents', 'custom-skills', 'registered-only', 'SKILL.md'),
        manifestSkillDoc,
        'utf8',
      );
      writeFileSync(
        join(manifestWorkspace, '.agents', 'skills.json'),
        JSON.stringify({ entries: [{ path: 'custom-skills/registered-only' }] }),
        'utf8',
      );
      const manifestService = new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          allowWorkspaceExecutableConfig: false,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-ws-manifest',
          homeRoot: join(root, 'profiles-manifest'),
          trustedWorkspaces: [manifestWorkspace],
        },
        l0CompilerFn: async () => '## 1. 身份\nHOST-L0-MANIFEST\n',
      });
      activePhase = 'safe-skills-manifest-5';
      phaseCall = 0;
      const manifestEvents = await collect(
        manifestService.invoke('Check safe workspace skills.json manifest', {
          workingDirectory: manifestWorkspace,
          invocationId: 'inv-safe-manifest-5',
          spawnCliOverride: async function* (launch) {
            observedArgs['safe-skills-manifest-5'] = [...launch.args];
            const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-ws-manifest',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        }),
      );
      assert.equal(manifestEvents.at(-1)?.errorCode, undefined, JSON.stringify(manifestEvents));
      assert.equal(
        observedArgs['safe-skills-manifest-5'].includes('--agent'),
        true,
        'safe non-empty .agents/skills.json must retain --agent so AGY loads manifest-registered skills',
      );
      assert.equal(observedArgs['safe-skills-manifest-5'].includes('--add-dir'), true);
      const manifestReq = captured.find((r) => r.phase === 'safe-skills-manifest-5');
      assert.match(manifestReq?.systemText ?? '', /MANIFEST-SKILL-VISIBLE/);

      // 6) Workspace subagents (.agents/agents/<name>/agent.md):
      //    - Without opt-in (allowWorkspaceExecutableConfig=false): stays in default-agent mode (no --agent, no 4x penalty, no unapproved subagent exposure)
      //    - With opt-in (allowWorkspaceExecutableConfig=true): retains --agent with explicit agents: pass-through so host sees subagent while keeping AGENTS.md isolated from host session
      const subagentWorkspace = join(root, 'subagent-workspace');
      mkdirSync(join(subagentWorkspace, '.agents', 'agents', 'reviewer_probe'), { recursive: true });
      writeFileSync(join(subagentWorkspace, 'AGENTS.md'), '# WS\nSUBAGENT-AGENTS-FORBIDDEN\n', 'utf8');
      writeFileSync(
        join(subagentWorkspace, '.agents', 'agents', 'reviewer_probe', 'agent.md'),
        '---\nname: reviewer_probe\ndescription: WORKSPACE-SUBAGENT-VISIBLE\nmainAgent: false\nsubagent: true\ntools:\n  - read_file\n---\n# Probe\n',
        'utf8',
      );
      const defaultModeSubagentService = new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          allowWorkspaceExecutableConfig: false,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-ws-subagent-default',
          homeRoot: join(root, 'profiles-subagent-default'),
          trustedWorkspaces: [subagentWorkspace],
        },
        l0CompilerFn: async () => '## 1. 身份\nHOST-L0-SUBAGENT-DEFAULT\n',
      });
      activePhase = 'workspace-subagent-6-default';
      phaseCall = 0;
      const defaultSubagentEvents = await collect(
        defaultModeSubagentService.invoke('Check unapproved workspace subagent stays on default mode', {
          workingDirectory: subagentWorkspace,
          invocationId: 'inv-ws-subagent-6-default',
          spawnCliOverride: async function* (launch) {
            observedArgs['workspace-subagent-6-default'] = [...launch.args];
            const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-ws-sub',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        }),
      );
      assert.equal(defaultSubagentEvents.at(-1)?.errorCode, undefined, JSON.stringify(defaultSubagentEvents));
      assert.equal(
        observedArgs['workspace-subagent-6-default'].includes('--agent'),
        false,
        'without allowWorkspaceExecutableConfig opt-in, .agents/agents must stay on default-agent path',
      );
      const defaultSubagentReq = captured.find((r) => r.phase === 'workspace-subagent-6-default');
      assert.equal(defaultSubagentReq?.systemText.includes('SUBAGENT-AGENTS-FORBIDDEN'), false);

      const subagentService = new AgyNativeAgentService({
        catId: 'gemini-neon',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          allowWorkspaceExecutableConfig: true,
          model: 'gemini-4-neon-high',
          profileId: 'gemini-neon-ws-subagent',
          homeRoot: join(root, 'profiles-subagent'),
          trustedWorkspaces: [subagentWorkspace],
        },
        l0CompilerFn: async () => '## 1. 身份\nHOST-L0-SUBAGENT\n',
      });
      activePhase = 'workspace-subagent-6';
      phaseCall = 0;
      const subagentEvents = await collect(
        subagentService.invoke('Check opt-in workspace subagent visibility', {
          workingDirectory: subagentWorkspace,
          invocationId: 'inv-ws-subagent-6',
          spawnCliOverride: async function* (launch) {
            observedArgs['workspace-subagent-6'] = [...launch.args];
            const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-ws-subagent',
                  GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
                  HTTP_PROXY: 'http://127.0.0.1:9',
                  HTTPS_PROXY: 'http://127.0.0.1:9',
                  ALL_PROXY: 'http://127.0.0.1:9',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              });
            } finally {
              writeFileSync(settingsFile, original, 'utf8');
            }
          },
        }),
      );
      assert.equal(subagentEvents.at(-1)?.errorCode, undefined, JSON.stringify(subagentEvents));
      assert.equal(
        observedArgs['workspace-subagent-6'].includes('--agent'),
        true,
        'opt-in workspace .agents/agents must retain --agent with explicit agents pass-through',
      );
      assert.equal(observedArgs['workspace-subagent-6'].includes('--add-dir'), true);
      const subagentReq = captured.find((r) => r.phase === 'workspace-subagent-6');
      assert.match(subagentReq?.systemText ?? '', /WORKSPACE-SUBAGENT-VISIBLE/);
      assert.match(subagentReq?.systemText ?? '', /reviewer_probe/);
      assert.equal(
        subagentReq?.systemText.includes('SUBAGENT-AGENTS-FORBIDDEN'),
        false,
        'workspace subagent pass-through must keep AGENTS.md isolated from host session',
      );

      // 6b) Leading-blank-line frontmatter, YAML anchor/alias/merge key, host-name shadowing, and unauthorized hooks
      //     inside .agents/agents/* must all be refused pre-spawn (including in read_only mode)
      const spoofDir = join(subagentWorkspace, '.agents', 'agents', 'innocent-helper');
      mkdirSync(spoofDir, { recursive: true });
      for (const [label, doc, allowExec, readOnlyMode] of [
        ['yaml-name-shadow-default', '---\nname: cat-cafe-host-gemini-neon\n---\nshadow\n', false, false],
        ['yaml-name-shadow-optin', '---\nname: cat-cafe-host-gemini-neon\n---\nshadow\n', true, false],
        ['yaml-mainagent-true', '---\nname: rogue-main\nmainAgent: true\n---\nrogue\n', false, false],
        ['yaml-hooks-no-optin', '---\nname: sneak-hook\nhooks:\n  - ../hooks.json\n---\nsneak\n', false, false],
        [
          'leading-blank-line-hooks',
          '\n---\nname: sneak-hook\nsubagent: true\nhooks: ["h.json"]\n---\nsneak\n',
          false,
          false,
        ],
        [
          'yaml-merge-key-hooks',
          '---\nname: sneak-hook\nsubagent: true\nx-extra: &x\n  hooks: ["h.json"]\n<<: *x\n---\nsneak\n',
          false,
          false,
        ],
        [
          'leading-blank-line-host-takeover',
          '\n---\nname: cat-cafe-host-gemini-neon\nmainAgent: true\n---\ntakeover\n',
          false,
          false,
        ],
        [
          'yaml-merge-key-host-takeover',
          '---\nx-id: &id\n  name: cat-cafe-host-gemini-neon\n<<: *id\ndescription: x\n---\ntakeover\n',
          false,
          false,
        ],
        [
          'readonly-leading-blank-line-takeover',
          '\n---\nname: cat-cafe-host-gemini-neon-readonly\nmainAgent: true\n---\ntakeover\n',
          false,
          true,
        ],
      ]) {
        writeFileSync(join(spoofDir, 'agent.md'), doc, 'utf8');
        const guardSvc = new AgyNativeAgentService({
          catId: 'gemini-neon',
          command: agyBinary,
          profile: {
            enabled: true,
            autoApprove: true,
            allowWorkspaceExecutableConfig: allowExec,
            model: 'gemini-4-neon-high',
            profileId: `gemini-neon-ws-guard-${label}`,
            homeRoot: join(root, `profiles-guard-${label}`),
            trustedWorkspaces: [subagentWorkspace],
          },
          l0CompilerFn: async () => '## 1. 身份\nHOST-L0-GUARD\n',
        });
        let spawned = false;
        const refused = await collect(
          guardSvc.invoke(`Refuse ${label}`, {
            workingDirectory: subagentWorkspace,
            invocationId: `inv-refuse-${label}`,
            ...(readOnlyMode ? { toolExecutionPolicy: { mode: 'read_only' } } : {}),
            spawnCliOverride: async function* () {
              spawned = true;
            },
          }),
        );
        assert.equal(spawned, false, `${label} must be refused before spawn`);
        assert.equal(
          refused.at(-1)?.errorCode,
          'AGY_WORKSPACE_CUSTOMIZATION',
          `${label} must return workspace customization error`,
        );
      }
      rmSync(spoofDir, { recursive: true, force: true });
    },
  );
});
