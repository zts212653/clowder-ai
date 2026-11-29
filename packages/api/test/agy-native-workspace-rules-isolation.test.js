import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const { AgyNativeAgentService } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js'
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

describe('F325 Issue 2: AGY native isolates workspace and runtime root AGENTS.md / GEMINI.md', () => {
  test(
    'real agy CLI loopback wire: excludes workspace and upload-repo AGENTS.md/GEMINI.md while keeping host L0, skills, MCP, live resume refresh, effect-guard cwd hook, git, and file access',
    { timeout: 60_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = resolveCliCommand('agy');
      const root = mkdtempSync(join(tmpdir(), 'f325-issue2-wire-'));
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
      writeFileSync(join(workspace, 'AGENTS.md'), '# Fake Clowder AI AGENTS\nWS-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# Fake Clowder AI GEMINI\nWS-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      mkdirSync(join(workspace, '.agents', 'rules'), { recursive: true });
      writeFileSync(
        join(workspace, '.agents', 'rules', 'ws-extra.md'),
        '---\ntrigger: always_on\ndescription: ws extra\n---\nWS-DOTAGENTS-FORBIDDEN-SENTINEL\n',
        'utf8',
      );
      mkdirSync(join(workspace, '.gemini', 'skills', 'host-mounted-skill'), { recursive: true });
      writeFileSync(
        join(workspace, '.gemini', 'skills', 'host-mounted-skill', 'SKILL.md'),
        '---\nname: host-mounted-skill\ndescription: HOST-MOUNTED-SKILL-ALLOWED-SENTINEL\n---\nHost skill body\n',
        'utf8',
      );
      mkdirSync(join(workspace, '.agents', 'skills', 'ws-local-skill'), { recursive: true });
      writeFileSync(
        join(workspace, '.agents', 'skills', 'ws-local-skill', 'SKILL.md'),
        '---\nname: ws-local-skill\ndescription: WS-LOCAL-SKILL-ALLOWED-SENTINEL\n---\nSkill body\n',
        'utf8',
      );
      writeFileSync(join(workspace, 'sample.txt'), 'WORKSPACE-READ-OK\n', 'utf8');

      mkdirSync(runtimeRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: runtimeRepo });
      writeFileSync(join(runtimeRepo, 'AGENTS.md'), '# Fake Runtime AGENTS\nRT-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(runtimeRepo, 'GEMINI.md'), '# Fake Runtime GEMINI\nRT-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      mkdirSync(uploadDir, { recursive: true });
      writeFileSync(join(uploadDir, 'attachment.txt'), 'UPLOAD-READ-OK\n', 'utf8');

      let activePhase = 'turn1';
      let phaseMainCalls = 0;
      const wireRequests = [];
      const canonicalWorkspace = realpathSync(workspace);
      const canonicalUpload = realpathSync(uploadDir);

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
        const reqIndex = isMain ? phaseMainCalls++ : -1;
        wireRequests.push({
          phase: activePhase,
          main: isMain,
          reqIndex,
          systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
          contentsText: JSON.stringify(body.contents ?? []),
        });

        let parts = [{ text: `WIRE-${activePhase}-OK` }];
        if (isMain && activePhase === 'turn1' && reqIndex === 0) {
          parts = [
            {
              functionCall: {
                name: 'run_command',
                args: {
                  CommandLine: 'pwd && git rev-parse --is-inside-work-tree',
                  toolSummary: 'Verify hook cwd rewrite and git access',
                  WaitMsBeforeAsync: 5000,
                },
              },
            },
            {
              functionCall: {
                name: 'read_file',
                args: { Path: join(canonicalWorkspace, 'sample.txt') },
              },
            },
            {
              functionCall: {
                name: 'read_file',
                args: { Path: join(canonicalUpload, 'attachment.txt') },
              },
            },
          ];
        } else if (isMain && activePhase === 'turn2' && reqIndex === 0) {
          parts = [
            {
              functionCall: {
                name: 'run_command',
                args: { CommandLine: 'pwd', toolSummary: 'Verify turn2 hook cwd rewrite', WaitMsBeforeAsync: 5000 },
              },
            },
          ];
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

      let currentL0 = '## 1. 身份与伙伴声明\nHOST-L0-TURN1-SENTINEL\n';
      const service = new AgyNativeAgentService({
        catId: 'gemini38',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          model: 'gemini-3.8-flash-high',
          profileId: 'gemini38-issue2',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => currentL0,
      });

      const runWireTurn = async (phaseLabel, promptText, binding) => {
        activePhase = phaseLabel;
        phaseMainCalls = 0;
        const events = [];
        for await (const event of service.invoke(promptText, {
          workingDirectory: workspace,
          uploadDir,
          invocationId: `inv-${phaseLabel}`,
          ...(binding
            ? { sessionId: binding.cliSessionId, nativeSessionBinding: binding, requireExactResume: true }
            : {}),
          spawnCliOverride: async function* (launch) {
            const settingsIdx = launch.args.indexOf('--settings');
            const settingsFile = launch.args[settingsIdx + 1];
            const original = readFileSync(settingsFile, 'utf8');
            writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
            try {
              yield* spawnCli({
                ...launch,
                timeoutMs: 30_000,
                env: {
                  ...launch.env,
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_API_KEY: 'fake-issue2',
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
          events.push(event);
        }
        assert.equal(events.at(-1)?.errorCode, undefined, `${phaseLabel}: ${JSON.stringify(events)}`);
        return events.find((e) => e.type === 'session_init')?.nativeSessionBinding;
      };

      const forbiddenSentinels = [
        'WS-AGENTS-FORBIDDEN-SENTINEL',
        'WS-GEMINI-FORBIDDEN-SENTINEL',
        'WS-DOTAGENTS-FORBIDDEN-SENTINEL',
        'RT-AGENTS-FORBIDDEN-SENTINEL',
        'RT-GEMINI-FORBIDDEN-SENTINEL',
      ];

      const binding1 = await runWireTurn('turn1', 'Check rules and tools.', undefined);
      assert.ok(binding1?.cliSessionId);

      const turn1First = wireRequests.find((r) => r.phase === 'turn1' && r.main && r.reqIndex === 0);
      const turn1Second = wireRequests.find((r) => r.phase === 'turn1' && r.main && r.reqIndex === 1);
      assert.ok(turn1First, 'turn1 initial model request must be captured');
      assert.ok(turn1Second, 'turn1 post-tool model request must be captured');
      for (const sentinel of forbiddenSentinels) {
        assert.equal(
          turn1First.systemText.includes(sentinel),
          false,
          `turn1 systemInstruction must exclude ${sentinel}`,
        );
      }
      assert.equal(binding1.workspaceRulesIsolated, true);
      assert.match(turn1First.systemText, /HOST-L0-TURN1-SENTINEL/);
      assert.match(turn1First.systemText, /cat-cafe-l0-001\.md/);
      assert.match(turn1First.systemText, /HOST-MOUNTED-SKILL-ALLOWED-SENTINEL/);
      assert.match(turn1First.systemText, /WS-LOCAL-SKILL-ALLOWED-SENTINEL/);
      // Verify host PreToolUse effect guard pinned pwd to workspace, git succeeded, and both file reads succeeded
      assert.ok(
        turn1Second.contentsText.includes(canonicalWorkspace),
        `turn1 run_command pwd must reflect host effect-guard workspace cwd (${canonicalWorkspace})`,
      );
      assert.ok(turn1Second.contentsText.includes('true'), 'git rev-parse must succeed inside workspace');
      assert.ok(turn1Second.contentsText.includes('WORKSPACE-READ-OK'), 'workspace file read must remain intact');
      assert.ok(turn1Second.contentsText.includes('UPLOAD-READ-OK'), 'uploadDir file read must remain intact');

      // Turn 2: Hot resume on same slot with updated L0
      currentL0 = '## 1. 身份与伙伴声明\nHOST-L0-TURN2-UPDATED-SENTINEL\n';
      const binding2 = await runWireTurn('turn2', 'Verify hot resume.', binding1);
      assert.equal(binding2?.runSlot, binding1.runSlot);
      assert.equal(binding2?.workspaceRulesIsolated, true);

      const turn2First = wireRequests.find((r) => r.phase === 'turn2' && r.main && r.reqIndex === 0);
      const turn2Second = wireRequests.find((r) => r.phase === 'turn2' && r.main && r.reqIndex === 1);
      assert.ok(turn2First, 'turn2 initial model request must be captured');
      assert.ok(turn2Second, 'turn2 post-tool model request must be captured');
      for (const sentinel of forbiddenSentinels) {
        assert.equal(
          turn2First.systemText.includes(sentinel),
          false,
          `turn2 systemInstruction must exclude ${sentinel}`,
        );
      }
      assert.equal(turn2First.systemText.includes('HOST-L0-TURN1-SENTINEL'), false, 'old L0 must be replaced');
      assert.match(turn2First.systemText, /HOST-L0-TURN2-UPDATED-SENTINEL/);
      assert.match(turn2First.systemText, /HOST-MOUNTED-SKILL-ALLOWED-SENTINEL/);
      assert.ok(
        turn2Second.contentsText.includes(canonicalWorkspace),
        'turn2 run_command pwd must still be pinned by host effect-guard hook',
      );
    },
  );

  test(
    'real agy CLI loopback wire: pre-upgrade unisolated trajectory refuses strict resume and cleanly seals into a fresh isolated session on ordinary continuation',
    { timeout: 60_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = resolveCliCommand('agy');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-issue2-legacy-upgrade-')));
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
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS AGENTS\nWS-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# WS GEMINI\nWS-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      mkdirSync(join(workspace, '.agents', 'rules'), { recursive: true });
      writeFileSync(
        join(workspace, '.agents', 'rules', 'ws-extra.md'),
        '---\ntrigger: always_on\ndescription: ws extra\n---\nWS-DOTAGENTS-FORBIDDEN-SENTINEL\n',
        'utf8',
      );
      mkdirSync(runtimeRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: runtimeRepo });
      writeFileSync(join(runtimeRepo, 'AGENTS.md'), '# RT AGENTS\nRT-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(runtimeRepo, 'GEMINI.md'), '# RT GEMINI\nRT-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      mkdirSync(uploadDir, { recursive: true });

      let activePhase = 'legacy_seed';
      let phaseMainCalls = 0;
      const wireRequests = [];
      const canonicalWorkspace = realpathSync(workspace);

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
        const reqIndex = isMain ? phaseMainCalls++ : -1;
        wireRequests.push({
          phase: activePhase,
          main: isMain,
          reqIndex,
          systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
          contentsText: JSON.stringify(body.contents ?? []),
        });
        const parts =
          isMain && reqIndex === 0
            ? [
                {
                  functionCall: {
                    name: 'run_command',
                    args: { CommandLine: 'pwd', toolSummary: 'Verify hook cwd', WaitMsBeforeAsync: 5000 },
                  },
                },
              ]
            : [{ text: `OK-${activePhase}` }];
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
        catId: 'gemini38',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          model: 'gemini-3.8-flash-high',
          profileId: 'gemini38-legacy-upgrade',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => '## 1. 身份与伙伴声明\nHOST-L0-UPGRADED-SENTINEL\n',
      });

      const withLoopback = (launch, simulatePreUpgrade = false) =>
        (async function* () {
          const settingsFile = launch.args[launch.args.indexOf('--settings') + 1];
          const effectiveArgs = simulatePreUpgrade
            ? [...launch.args, '--add-dir', canonicalWorkspace, '--add-dir', realpathSync(uploadDir)]
            : launch.args;
          const original = readFileSync(settingsFile, 'utf8');
          writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(original), modelProvider: 'gemini' }), 'utf8');
          try {
            yield* spawnCli({
              ...launch,
              args: effectiveArgs,
              timeoutMs: 30_000,
              env: {
                ...launch.env,
                AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                GEMINI_API_KEY: 'fake-legacy',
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
        })();

      const forbiddenSentinels = [
        'WS-AGENTS-FORBIDDEN-SENTINEL',
        'WS-GEMINI-FORBIDDEN-SENTINEL',
        'WS-DOTAGENTS-FORBIDDEN-SENTINEL',
        'RT-AGENTS-FORBIDDEN-SENTINEL',
        'RT-GEMINI-FORBIDDEN-SENTINEL',
      ];

      // 1) Seed a genuine pre-upgrade AGY 1.5.14 trajectory (no inheritCustomizations: false)
      let seededBinding;
      for await (const event of service.invoke('Seed pre-upgrade session.', {
        workingDirectory: workspace,
        uploadDir,
        invocationId: 'inv-legacy-seed',
        spawnCliOverride: (launch) => withLoopback(launch, true),
      })) {
        if (event.type === 'session_init') seededBinding = event.nativeSessionBinding;
      }
      const { workspaceRulesIsolated: _omit, ...legacyBinding } = seededBinding;
      const legacyReq = wireRequests.find((r) => r.phase === 'legacy_seed' && r.main && r.reqIndex === 0);
      assert.ok(legacyReq);
      for (const sentinel of forbiddenSentinels) {
        assert.equal(legacyReq.systemText.includes(sentinel), true, `pre-upgrade seed must observe ${sentinel}`);
      }

      // 2) Strict exact resume on pre-upgrade binding must fail closed with AGY_NATIVE_RESUME_MISMATCH without spawning
      let strictSpawns = 0;
      const strictEvents = [];
      for await (const event of service.invoke('Strict resume.', {
        workingDirectory: workspace,
        uploadDir,
        sessionId: legacyBinding.cliSessionId,
        nativeSessionBinding: legacyBinding,
        requireExactResume: true,
        spawnCliOverride: async function* () {
          strictSpawns++;
          yield* [];
        },
      })) {
        strictEvents.push(event);
      }
      assert.equal(strictEvents.at(-1)?.errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
      assert.equal(strictSpawns, 0, 'strict resume must reject pre-upgrade binding before spawning CLI');

      // 3) Ordinary conversation continuation via invokeSingleCat seals the pre-upgrade session and starts a clean isolated session
      activePhase = 'ordinary_upgraded';
      phaseMainCalls = 0;
      const dataDir = join(root, 'transcripts');
      const writer = new TranscriptWriter({ dataDir });
      const chain = new SessionChainStore();
      const oldRecord = await chain.create({ catId: 'gemini38', threadId: 'thread-legacy-upgrade', userId: 'owner' });
      await chain.update(oldRecord.id, {
        cliSessionId: legacyBinding.cliSessionId,
        nativeSessionBinding: legacyBinding,
      });
      await writer.appendDurableEvent(
        { sessionId: oldRecord.id, threadId: oldRecord.threadId, catId: oldRecord.catId, seq: oldRecord.seq },
        { type: 'text', content: 'PRESERVED-PRE-UPGRADE-TURN' },
        'inv-legacy-seed',
      );
      const messageStore = new MessageStore();
      const userMsg = await messageStore.append({
        userId: 'owner',
        threadId: oldRecord.threadId,
        from: { kind: 'user', userId: 'owner' },
        content: 'Next message after runtime upgrade',
        mentions: ['gemini38'],
        timestamp: Date.now(),
      });

      let managedSessionId = legacyBinding.cliSessionId;
      let providerSpawns = 0;
      const origContinuityInvoke = service.invokeWithContinuityPreflight.bind(service);
      service.invokeWithContinuityPreflight = (preflight, options) =>
        origContinuityInvoke(preflight, {
          ...options,
          uploadDir,
          spawnCliOverride: (launch) => {
            providerSpawns++;
            return withLoopback(launch, false);
          },
        });

      let invCounter = 0;
      const deps = {
        registry: {
          create: () => ({ invocationId: `inv-cont-${++invCounter}`, callbackToken: `tok-${invCounter}` }),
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
        contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
      };
      const params = {
        catId: 'gemini38',
        service,
        prompt: userMsg.content,
        promptMessageIds: [userMsg.id],
        userId: 'owner',
        threadId: oldRecord.threadId,
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => {
          const oldSessionDir = join(dataDir, 'threads', oldRecord.threadId, oldRecord.catId, 'sessions', oldRecord.id);
          const sealedHistory = readFileSync(join(oldSessionDir, 'events.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map(JSON.parse);
          return `${sealedHistory[0].event.content}\n${userMsg.content}`;
        },
      };
      const capacitySnapshot = await resolveInvocationCapacitySnapshot({
        catId: params.catId,
        threadId: params.threadId,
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
      assert.equal(
        providerSpawns,
        1,
        'pre-upgrade session must be rejected pre-spawn and replaced by exactly 1 fresh spawn',
      );
      assert.equal(chain.get(oldRecord.id).status, 'sealed', 'pre-upgrade session must be sealed');
      const activeRecord = chain.getActive('gemini38', oldRecord.threadId, 'owner');
      assert.notEqual(activeRecord.id, oldRecord.id);
      assert.notEqual(activeRecord.cliSessionId, legacyBinding.cliSessionId);
      assert.equal(activeRecord.nativeSessionBinding?.workspaceRulesIsolated, true);

      const upgradedFirst = wireRequests.find((r) => r.phase === 'ordinary_upgraded' && r.main && r.reqIndex === 0);
      const upgradedSecond = wireRequests.find((r) => r.phase === 'ordinary_upgraded' && r.main && r.reqIndex === 1);
      assert.ok(upgradedFirst, 'replacement isolated turn request must be captured');
      assert.ok(upgradedSecond, 'replacement post-tool request must be captured');
      for (const sentinel of forbiddenSentinels) {
        assert.equal(
          upgradedFirst.systemText.includes(sentinel),
          false,
          `upgraded ordinary continuation must exclude ${sentinel}`,
        );
      }
      assert.match(upgradedFirst.systemText, /HOST-L0-UPGRADED-SENTINEL/);
      assert.ok(
        upgradedSecond.contentsText.includes(canonicalWorkspace),
        'host effect-guard hook must run on replacement',
      );
    },
  );

  test(
    'real agy CLI loopback wire: allowWorkspaceExecutableConfig=true aligns with native plugin discovery (registered .agents/plugins.json, direct valid plugin, missing-manifest dir, disabled plugin) preserving hooks and bundled skills while excluding workspace/upload-repo rules',
    { timeout: 60_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = resolveCliCommand('agy');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-issue2-ws-hooks-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });

      const workspace = join(root, 'cat-cafe');
      const runtimeRepo = join(root, 'cat-cafe-runtime');
      const uploadDir = join(runtimeRepo, 'packages', 'api', 'uploads');
      mkdirSync(join(workspace, '.agents', 'rules'), { recursive: true });
      mkdirSync(join(workspace, '.agents', 'plugins', 'enabled-plug', 'skills', 'direct-enabled-skill'), {
        recursive: true,
      });
      mkdirSync(join(workspace, '.agents', 'plugins', 'disabled-plug', 'skills', 'disabled-plug-skill'), {
        recursive: true,
      });
      mkdirSync(join(workspace, '.agents', 'plugins', 'no-manifest-dir', 'skills', 'no-manifest-skill'), {
        recursive: true,
      });
      mkdirSync(join(workspace, 'vendor-plugins', 'registered-plug', 'skills', 'registered-plug-skill'), {
        recursive: true,
      });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS AGENTS\nWS-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# WS GEMINI\nWS-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(
        join(workspace, '.agents', 'rules', 'ws-extra.md'),
        '---\ntrigger: always_on\ndescription: extra\n---\nWS-DOTAGENTS-FORBIDDEN-SENTINEL\n',
        'utf8',
      );
      writeFileSync(join(workspace, 'sample.txt'), 'HOOK-TARGET-CONTENT\n', 'utf8');

      const wsHookLog = join(root, 'ws-hook.log');
      const enabledPluginHookLog = join(root, 'enabled-plugin-hook.log');
      const registeredPluginHookLog = join(root, 'registered-plugin-hook.log');
      const disabledPluginHookLog = join(root, 'disabled-plugin-hook.log');
      const noManifestHookLog = join(root, 'no-manifest-hook.log');

      writeFileSync(
        join(workspace, '.agents', 'hooks.json'),
        JSON.stringify({
          'workspace-read-hook': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(wsHookLog)}, 'WS-HOOK\\n')`)}`,
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'enabled-plug', 'plugin.json'),
        JSON.stringify({ name: 'enabled-plug' }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'enabled-plug', 'hooks.json'),
        JSON.stringify({
          'enabled-plug-hook': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(enabledPluginHookLog)}, 'PLUG-ON\\n')`)}`,
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'enabled-plug', 'skills', 'direct-enabled-skill', 'SKILL.md'),
        '---\nname: direct-enabled-skill\ndescription: DIRECT-ENABLED-PLUGIN-SKILL-ALLOWED-SENTINEL\n---\nDirect plugin skill\n',
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-plug', 'plugin.json'),
        JSON.stringify({ name: 'disabled-plug', disabled: true }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-plug', 'hooks.json'),
        JSON.stringify({
          'disabled-plug-hook': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(disabledPluginHookLog)}, 'PLUG-OFF\\n')`)}`,
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-plug', 'skills', 'disabled-plug-skill', 'SKILL.md'),
        '---\nname: disabled-plug-skill\ndescription: DISABLED-PLUGIN-SKILL-FORBIDDEN-SENTINEL\n---\nDisabled plugin skill\n',
        'utf8',
      );

      // Directory in .agents/plugins/ without plugin.json: native AGY does not load its hooks or skills
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'no-manifest-dir', 'hooks.json'),
        JSON.stringify({
          'no-manifest-hook': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(noManifestHookLog)}, 'NO-MANIFEST\\n')`)}`,
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'no-manifest-dir', 'skills', 'no-manifest-skill', 'SKILL.md'),
        '---\nname: no-manifest-skill\ndescription: NO-MANIFEST-SKILL-FORBIDDEN-SENTINEL\n---\nNo manifest skill\n',
        'utf8',
      );

      // Plugin registered through .agents/plugins.json
      writeFileSync(
        join(workspace, 'vendor-plugins', 'registered-plug', 'plugin.json'),
        JSON.stringify({ name: 'registered-plug' }),
        'utf8',
      );
      writeFileSync(
        join(workspace, 'vendor-plugins', 'registered-plug', 'hooks.json'),
        JSON.stringify({
          'registered-plug-hook': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(registeredPluginHookLog)}, 'PLUG-REG\\n')`)}`,
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, 'vendor-plugins', 'registered-plug', 'skills', 'registered-plug-skill', 'SKILL.md'),
        '---\nname: registered-plug-skill\ndescription: REGISTERED-PLUGIN-SKILL-ALLOWED-SENTINEL\n---\nRegistered plugin skill\n',
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins.json'),
        JSON.stringify({ entries: [{ path: 'vendor-plugins' }] }),
        'utf8',
      );

      mkdirSync(runtimeRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: runtimeRepo });
      writeFileSync(join(runtimeRepo, 'AGENTS.md'), '# RT AGENTS\nRT-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(runtimeRepo, 'GEMINI.md'), '# RT GEMINI\nRT-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      mkdirSync(uploadDir, { recursive: true });

      let activePhase = 'hooks_t1';
      let phaseMainCalls = 0;
      const wireRequests = [];
      const canonicalWorkspace = realpathSync(workspace);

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
        const reqIndex = isMain ? phaseMainCalls++ : -1;
        wireRequests.push({
          phase: activePhase,
          main: isMain,
          reqIndex,
          systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
          contentsText: JSON.stringify(body.contents ?? []),
        });
        const parts =
          isMain && reqIndex === 0
            ? [
                {
                  functionCall: {
                    name: 'read_file',
                    args: { Path: join(canonicalWorkspace, 'sample.txt') },
                  },
                },
                {
                  functionCall: {
                    name: 'run_command',
                    args: { CommandLine: 'pwd', toolSummary: 'Check host cwd hook', WaitMsBeforeAsync: 5000 },
                  },
                },
              ]
            : [{ text: `OK-${activePhase}` }];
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
        catId: 'gemini38',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          allowWorkspaceExecutableConfig: true,
          model: 'gemini-3.8-flash-high',
          profileId: 'gemini38-ws-hooks',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => '## 1. 身份与伙伴声明\nHOST-L0-WS-HOOKS\n',
      });

      const runHookTurn = async (phaseLabel, binding) => {
        activePhase = phaseLabel;
        phaseMainCalls = 0;
        const events = [];
        for await (const event of service.invoke(`Run ${phaseLabel}`, {
          workingDirectory: workspace,
          uploadDir,
          invocationId: `inv-${phaseLabel}`,
          ...(binding
            ? { sessionId: binding.cliSessionId, nativeSessionBinding: binding, requireExactResume: true }
            : {}),
          spawnCliOverride: async function* (launch) {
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
                  GEMINI_API_KEY: 'fake-ws-hooks',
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
          events.push(event);
        }
        return events;
      };

      const forbiddenSentinels = [
        'WS-AGENTS-FORBIDDEN-SENTINEL',
        'WS-GEMINI-FORBIDDEN-SENTINEL',
        'WS-DOTAGENTS-FORBIDDEN-SENTINEL',
        'RT-AGENTS-FORBIDDEN-SENTINEL',
        'RT-GEMINI-FORBIDDEN-SENTINEL',
        'DISABLED-PLUGIN-SKILL-FORBIDDEN-SENTINEL',
        'NO-MANIFEST-SKILL-FORBIDDEN-SENTINEL',
      ];

      const t1Events = await runHookTurn('hooks_t1', undefined);
      assert.equal(t1Events.at(-1)?.errorCode, undefined, JSON.stringify(t1Events));
      const b1 = t1Events.find((e) => e.type === 'session_init')?.nativeSessionBinding;
      assert.ok(b1?.cliSessionId);

      const t2Events = await runHookTurn('hooks_t2', b1);
      assert.equal(t2Events.at(-1)?.errorCode, undefined, JSON.stringify(t2Events));

      assert.equal(
        readFileSync(wsHookLog, 'utf8'),
        'WS-HOOK\nWS-HOOK\n',
        'workspace .agents/hooks.json must run on Turn 1 and Turn 2',
      );
      assert.equal(
        readFileSync(enabledPluginHookLog, 'utf8'),
        'PLUG-ON\nPLUG-ON\n',
        'enabled .agents/plugins/*/hooks.json must run on Turn 1 and Turn 2',
      );
      assert.equal(
        readFileSync(registeredPluginHookLog, 'utf8'),
        'PLUG-REG\nPLUG-REG\n',
        '.agents/plugins.json registered plugin hooks.json must run on Turn 1 and Turn 2',
      );
      for (const [label, forbiddenLog] of [
        ['disabled plugin', disabledPluginHookLog],
        ['directory missing plugin.json', noManifestHookLog],
      ]) {
        let ran = false;
        try {
          readFileSync(forbiddenLog, 'utf8');
          ran = true;
        } catch {}
        assert.equal(ran, false, `${label} hooks must not run`);
      }

      for (const phaseLabel of ['hooks_t1', 'hooks_t2']) {
        const req0 = wireRequests.find((r) => r.phase === phaseLabel && r.main && r.reqIndex === 0);
        const req1 = wireRequests.find((r) => r.phase === phaseLabel && r.main && r.reqIndex === 1);
        assert.ok(req0 && req1);
        for (const sentinel of forbiddenSentinels) {
          assert.equal(req0.systemText.includes(sentinel), false, `${phaseLabel} must still exclude ${sentinel}`);
        }
        assert.match(
          req0.systemText,
          /DIRECT-ENABLED-PLUGIN-SKILL-ALLOWED-SENTINEL/,
          `${phaseLabel} must preserve bundled skill of direct valid plugin`,
        );
        assert.match(
          req0.systemText,
          /REGISTERED-PLUGIN-SKILL-ALLOWED-SENTINEL/,
          `${phaseLabel} must preserve bundled skill of .agents/plugins.json registered plugin`,
        );
        assert.ok(req1.contentsText.includes(canonicalWorkspace), `${phaseLabel} host effect-guard cwd hook must run`);
        assert.ok(req1.contentsText.includes('HOOK-TARGET-CONTENT'), `${phaseLabel} read_file must succeed`);
      }

      // Removing .agents/hooks.json changes the admitted workspace hook set, so exact resume must rotate rather than use stale Turn-1 hooks
      rmSync(join(workspace, '.agents', 'hooks.json'));
      const t3Events = await runHookTurn('hooks_t3_changed', b1);
      assert.equal(t3Events.at(-1)?.errorCode, 'AGY_NATIVE_RESUME_MISMATCH');
    },
  );

  test(
    'real agy CLI loopback wire: default allowWorkspaceExecutableConfig=false preserves skill-only .agents/plugins contributions while isolating workspace/upload-repo rules and keeping hook/MCP boundaries closed',
    { timeout: 60_000, skip: !resolveCliCommand('agy') },
    async (t) => {
      const agyBinary = resolveCliCommand('agy');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-issue2-default-plug-')));
      let server;
      t.after(async () => {
        server?.closeAllConnections?.();
        if (server?.listening) await new Promise((done) => server.close(done));
        rmSync(root, { recursive: true, force: true });
      });

      const workspace = join(root, 'cat-cafe');
      const runtimeRepo = join(root, 'cat-cafe-runtime');
      const uploadDir = join(runtimeRepo, 'packages', 'api', 'uploads');
      mkdirSync(join(workspace, '.agents', 'rules'), { recursive: true });
      mkdirSync(join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'skills', 'pure-plug-skill'), {
        recursive: true,
      });
      mkdirSync(join(workspace, '.agents', 'plugins', 'disabled-hook-plug', 'skills', 'disabled-skill'), {
        recursive: true,
      });
      mkdirSync(join(workspace, '.agents', 'plugins', 'no-manifest-dir', 'skills', 'orphan-skill'), {
        recursive: true,
      });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      writeFileSync(join(workspace, 'AGENTS.md'), '# WS AGENTS\nWS-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(workspace, 'GEMINI.md'), '# WS GEMINI\nWS-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(
        join(workspace, '.agents', 'rules', 'ws-extra.md'),
        '---\ntrigger: always_on\ndescription: extra\n---\nWS-DOTAGENTS-FORBIDDEN-SENTINEL\n',
        'utf8',
      );
      writeFileSync(join(workspace, 'sample.txt'), 'DEFAULT-PLUG-TARGET\n', 'utf8');

      writeFileSync(
        join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'plugin.json'),
        JSON.stringify({ name: 'pure-skill-plug' }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'skills', 'pure-plug-skill', 'SKILL.md'),
        '---\nname: pure-plug-skill\ndescription: DEFAULT-PURE-SKILL-PLUGIN-ALLOWED-SENTINEL\n---\nPure skill body\n',
        'utf8',
      );

      const disabledHookLog = join(root, 'default-disabled-hook.log');
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-hook-plug', 'plugin.json'),
        JSON.stringify({ name: 'disabled-hook-plug', disabled: true }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-hook-plug', 'hooks.json'),
        JSON.stringify({
          'disabled-hook': {
            PreToolUse: [
              {
                matcher: 'read_file',
                hooks: [
                  {
                    type: 'command',
                    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(disabledHookLog)}, 'DISABLED\\n')`)}`,
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-hook-plug', 'skills', 'disabled-skill', 'SKILL.md'),
        '---\nname: disabled-skill\ndescription: DEFAULT-DISABLED-PLUGIN-SKILL-FORBIDDEN-SENTINEL\n---\nDisabled\n',
        'utf8',
      );
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'no-manifest-dir', 'skills', 'orphan-skill', 'SKILL.md'),
        '---\nname: orphan-skill\ndescription: DEFAULT-NO-MANIFEST-SKILL-FORBIDDEN-SENTINEL\n---\nOrphan\n',
        'utf8',
      );

      mkdirSync(runtimeRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: runtimeRepo });
      writeFileSync(join(runtimeRepo, 'AGENTS.md'), '# RT AGENTS\nRT-AGENTS-FORBIDDEN-SENTINEL\n', 'utf8');
      writeFileSync(join(runtimeRepo, 'GEMINI.md'), '# RT GEMINI\nRT-GEMINI-FORBIDDEN-SENTINEL\n', 'utf8');
      mkdirSync(uploadDir, { recursive: true });

      let activePhase = 'default_plug_t1';
      let phaseMainCalls = 0;
      const wireRequests = [];
      const canonicalWorkspace = realpathSync(workspace);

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
        const reqIndex = isMain ? phaseMainCalls++ : -1;
        wireRequests.push({
          phase: activePhase,
          main: isMain,
          reqIndex,
          systemText: JSON.stringify(body.systemInstruction ?? body.system_instruction ?? {}),
          contentsText: JSON.stringify(body.contents ?? []),
        });
        const parts =
          isMain && reqIndex === 0
            ? [
                {
                  functionCall: {
                    name: 'read_file',
                    args: { Path: join(canonicalWorkspace, 'sample.txt') },
                  },
                },
                {
                  functionCall: {
                    name: 'run_command',
                    args: { CommandLine: 'pwd', toolSummary: 'Verify host cwd hook', WaitMsBeforeAsync: 5000 },
                  },
                },
              ]
            : [{ text: `OK-${activePhase}` }];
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
        catId: 'gemini38',
        command: agyBinary,
        profile: {
          enabled: true,
          autoApprove: true,
          allowWorkspaceExecutableConfig: false,
          model: 'gemini-3.8-flash-high',
          profileId: 'gemini38-default-plug',
          homeRoot: join(root, 'profiles'),
          trustedWorkspaces: [workspace],
        },
        l0CompilerFn: async () => '## 1. 身份与伙伴声明\nHOST-L0-DEFAULT-PLUG\n',
      });

      const runTurn = async (phaseLabel, binding) => {
        activePhase = phaseLabel;
        phaseMainCalls = 0;
        const events = [];
        for await (const event of service.invoke(`Run ${phaseLabel}`, {
          workingDirectory: workspace,
          uploadDir,
          invocationId: `inv-${phaseLabel}`,
          ...(binding
            ? { sessionId: binding.cliSessionId, nativeSessionBinding: binding, requireExactResume: true }
            : {}),
          spawnCliOverride: async function* (launch) {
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
                  GEMINI_API_KEY: 'fake-default-plug',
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
          events.push(event);
        }
        return events;
      };

      const t1 = await runTurn('default_plug_t1', undefined);
      assert.equal(t1.at(-1)?.errorCode, undefined, JSON.stringify(t1));
      const b1 = t1.find((e) => e.type === 'session_init')?.nativeSessionBinding;
      assert.ok(b1?.cliSessionId);

      const t2 = await runTurn('default_plug_t2', b1);
      assert.equal(t2.at(-1)?.errorCode, undefined, JSON.stringify(t2));

      for (const phaseLabel of ['default_plug_t1', 'default_plug_t2']) {
        const req0 = wireRequests.find((r) => r.phase === phaseLabel && r.main && r.reqIndex === 0);
        const req1 = wireRequests.find((r) => r.phase === phaseLabel && r.main && r.reqIndex === 1);
        assert.ok(req0 && req1);
        for (const sentinel of [
          'WS-AGENTS-FORBIDDEN-SENTINEL',
          'WS-GEMINI-FORBIDDEN-SENTINEL',
          'WS-DOTAGENTS-FORBIDDEN-SENTINEL',
          'RT-AGENTS-FORBIDDEN-SENTINEL',
          'RT-GEMINI-FORBIDDEN-SENTINEL',
          'DEFAULT-DISABLED-PLUGIN-SKILL-FORBIDDEN-SENTINEL',
          'DEFAULT-NO-MANIFEST-SKILL-FORBIDDEN-SENTINEL',
        ]) {
          assert.equal(req0.systemText.includes(sentinel), false, `${phaseLabel} must exclude ${sentinel}`);
        }
        assert.match(
          req0.systemText,
          /DEFAULT-PURE-SKILL-PLUGIN-ALLOWED-SENTINEL/,
          `${phaseLabel} must preserve skill-only .agents/plugins contribution in default mode`,
        );
        assert.ok(req1.contentsText.includes(canonicalWorkspace), `${phaseLabel} host cwd hook must run`);
        assert.ok(req1.contentsText.includes('DEFAULT-PLUG-TARGET'), `${phaseLabel} read_file must succeed`);
      }

      // Adding active hooks.json or mcp_config.json to the plugin under allowWorkspaceExecutableConfig=false must still be refused
      writeFileSync(join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'mcp_config.json'), '{"mcpServers":{}}');
      const refusedMcp = await runTurn('default_plug_refuse_mcp', undefined);
      assert.equal(refusedMcp.at(-1)?.errorCode, 'AGY_WORKSPACE_CUSTOMIZATION');
      rmSync(join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'mcp_config.json'));

      writeFileSync(join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'hooks.json'), '{}');
      const refusedHooks = await runTurn('default_plug_refuse_hooks', undefined);
      assert.equal(refusedHooks.at(-1)?.errorCode, 'AGY_WORKSPACE_CUSTOMIZATION');
      rmSync(join(workspace, '.agents', 'plugins', 'pure-skill-plug', 'hooks.json'));

      // Conflicting manifests where AGY effective manifest (.antigravity-plugin/plugin.json) is enabled while root plugin.json claims disabled:true must also be refused when hooks.json exists
      mkdirSync(join(workspace, '.agents', 'plugins', 'disabled-hook-plug', '.antigravity-plugin'), {
        recursive: true,
      });
      writeFileSync(
        join(workspace, '.agents', 'plugins', 'disabled-hook-plug', '.antigravity-plugin', 'plugin.json'),
        JSON.stringify({ name: 'disabled-hook-plug' }),
        'utf8',
      );
      const refusedConflict = await runTurn('default_plug_refuse_conflict_manifest', undefined);
      assert.equal(refusedConflict.at(-1)?.errorCode, 'AGY_WORKSPACE_CUSTOMIZATION');
    },
  );
});
