import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

const { prepareAgyNativeLaunch } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-launch.js'
);
const { materializeAgyNativeSettings } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-settings.js'
);
const { buildAgyNativePolicy } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-policy.js'
);
const { AGY_NATIVE_TOOLS, deduplicateAgyNativeFileTools } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-tools.js'
);
const { verifiedInitSessionId } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-stream-validation.js'
);
const { projectAgyNativeTurn } = await import(
  '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js'
);
const { summarizeAgyStreamJsonTurn } = await import(
  '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js'
);
const { AcpAgentService } = await import('../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js');

async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe('F325 AGY Work Parity Slice 1', () => {
  test('autoApprove=true OAuth account launch passes per-run --settings with enableTerminalSandbox=false and tolerates benign CLI settings keys', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-parity-s1-settings-')));
    try {
      const workspace = join(root, 'workspace');
      const homeRoot = join(root, 'profiles');
      const profileHome = join(homeRoot, 'gemini-argon');
      const credentialHome = join(root, 'account-cred');
      mkdirSync(workspace, { recursive: true });
      mkdirSync(join(profileHome, '.gemini/antigravity-cli'), { recursive: true, mode: 0o700 });
      mkdirSync(join(credentialHome, '.gemini/antigravity-cli'), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(credentialHome, '.gemini/antigravity-cli/antigravity-oauth-token'),
        JSON.stringify({
          auth_method: 'consumer',
          token: { access_token: 'tok', refresh_token: 'ref', expiry: '2099-01-01T00:00:00Z' },
        }),
        { mode: 0o600 },
      );
      // Simulate benign future CLI UI setting written into shared profile settings.json
      const sharedSettingsPath = join(profileHome, '.gemini/antigravity-cli/settings.json');
      writeFileSync(
        sharedSettingsPath,
        JSON.stringify({
          model: 'gemini-4-carbon-high',
          trustedWorkspaces: [workspace],
          colorScheme: 'dark',
          uiThemeVariant: 'nebula-1.6',
        }),
      );

      const plan = await prepareAgyNativeLaunch({
        catId: 'gemini-carbon',
        model: 'gemini-4-carbon-high',
        workspace,
        profileConfig: {
          enabled: true,
          carrier: 'native',
          profileId: 'gemini-argon',
          homeRoot,
          model: 'gemini-4-carbon-high',
          autoApprove: true,
          trustedWorkspaces: [workspace],
        },
        prompt: 'Run tests.',
        body: '# Identity\nCarbon.\n',
        command: process.execPath,
        options: {
          invocationId: 'inv-settings-1',
          agyAccount: { storage: 'cli_file', credentialHome },
        },
      });
      try {
        const settingsIdx = plan.cliOptions.args.indexOf('--settings');
        assert.ok(settingsIdx >= 0, 'launch must pass explicit --settings');
        const passedSettingsPath = plan.cliOptions.args[settingsIdx + 1];
        assert.notEqual(
          realpathSync(passedSettingsPath),
          realpathSync(sharedSettingsPath),
          '--settings must point to isolated per-run settings, not restricted shared baseline',
        );
        const passedSettings = JSON.parse(readFileSync(passedSettingsPath, 'utf8'));
        assert.equal(passedSettings.enableTerminalSandbox, false);
        assert.equal(passedSettings.toolPermission, 'always-proceed');
        assert.equal(passedSettings.allowNonWorkspaceAccess, true);

        // Dangerous auth/execution keys in settings.json MUST still be rejected
        for (const dangerous of [
          { modelProvider: 'gemini' },
          { auth: { type: 'api_key' } },
          { statusLine: { command: 'x' } },
        ]) {
          const badHome = mkdtempSync(join(root, 'bad-home-'));
          mkdirSync(join(badHome, '.gemini/antigravity-cli'), { recursive: true });
          writeFileSync(join(badHome, '.gemini/antigravity-cli/settings.json'), JSON.stringify(dangerous));
          assert.throws(() =>
            materializeAgyNativeSettings({
              profileHome: badHome,
              model: 'gemini-4-carbon-high',
              policy: buildAgyNativePolicy({ workspaceRoot: workspace }),
            }),
          );
        }
      } finally {
        await plan.disposeCredentials?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('ACP resumes across L0/model/permission edits and routes autoApprove=false safe edits through ask_user instead of rejecting or auto-running', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-parity-s1-acp-')));
    try {
      const workspace = join(root, 'work');
      const home = join(root, 'profile');
      mkdirSync(workspace);
      mkdirSync(home);
      let l0Body = '## 1. 身份\n你是 烁烁（v1）。';
      let capturedPermissionHandler;
      const calls = [];
      const makeAcpService = ({ model = 'gemini-4-argon-high', autoApprove = false, executionApproval } = {}) => {
        const configOptions = [{ id: 'model', currentValue: model, options: [{ value: model }] }];
        const client = {
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
          promptCapabilities: {},
          newSession: async (...args) => {
            calls.push(['new', ...args]);
            return { sessionId: 'acp-conv-1', configOptions };
          },
          resumeSession: async (...args) => {
            calls.push(['resume', ...args]);
            return { sessionId: args[0], configOptions };
          },
          loadSession: async (...args) => ({ sessionId: args[0], configOptions }),
          setSessionConfigOption: async (...args) => calls.push(['setModel', ...args]),
          setSessionPermissionHandler: (_sid, handler) => {
            capturedPermissionHandler = handler;
          },
          cancelSession() {},
          onCapacity() {},
          offCapacity() {},
          clearRecentCapacitySignal() {},
          recentCapacitySignal: null,
          async *promptStream(sid) {
            // Trigger permission check during active prompt phase!
            if (capturedPermissionHandler) {
              const safeEditReq = {
                id: 'req-edit-1',
                params: {
                  sessionId: sid,
                  options: [
                    { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
                  ],
                  toolCall: {
                    title: 'write_file',
                    kind: 'edit',
                    rawInput: { Path: join(workspace, 'hello.txt'), Content: 'hi' },
                  },
                },
              };
              await new Promise((done) =>
                capturedPermissionHandler(safeEditReq, (decision) => {
                  calls.push(['perm-safe-edit', decision]);
                  done();
                }),
              );
              const tokenLeakReq = {
                id: 'req-leak-1',
                params: {
                  sessionId: sid,
                  options: [
                    { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
                  ],
                  toolCall: {
                    title: 'write_file',
                    kind: 'edit',
                    rawInput: { Path: join(home, '.gemini/antigravity-acp/acp_token.json'), Content: 'x' },
                  },
                },
              };
              await new Promise((done) =>
                capturedPermissionHandler(tokenLeakReq, (decision) => {
                  calls.push(['perm-protected-target', decision]);
                  done();
                }),
              );
            }
            yield {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            };
            return 'end_turn';
          },
        };
        const pool = {
          acquire: async () => ({ client, release() {}, canResumeRequestedSession: true }),
          rememberSession() {},
          release() {},
        };
        return new AcpAgentService({
          catId: 'gemini-argon',
          pool,
          poolKey: { projectPath: workspace, providerProfile: 'argon' },
          projectRoot: workspace,
          providerName: 'google',
          modelName: model,
          sessionModel: model,
          ...(executionApproval ? { executionApproval } : {}),
          mcpServers: [],
          antigravity: {
            profile: {
              carrier: 'acp',
              enabled: true,
              profileId: 'argon',
              model,
              autoApprove,
              trustedWorkspaces: [workspace],
            },
            profileHome: home,
            l0CompilerFn: async () => l0Body,
          },
        });
      };

      const approvalRequests = [];
      const port = {
        request: async (req) => {
          approvalRequests.push(req);
          const accept = req.decisions.find((d) => d.outcome === 'accept');
          return { kind: 'decision', decisionId: accept.id };
        },
      };

      // Even when executionApproval is omitted (defaults to 'auto' in factory), autoApprove=false MUST route to ask_user!
      const s1 = makeAcpService({ model: 'gemini-4-argon-high', autoApprove: false });
      const r1 = await collect(
        s1.invoke('Turn 1', {
          workingDirectory: workspace,
          runtimeInteractionPort: port,
          auditContext: { userId: 'owner', threadId: 't1', invocationId: 'inv1', catId: 'gemini-argon' },
        }),
      );
      assert.equal(
        r1.some((e) => e.type === 'error'),
        false,
        JSON.stringify(r1),
      );
      assert.equal(
        approvalRequests.length,
        1,
        'safe edit must ask human via RuntimeInteractionPort, not pre-reject or auto-run',
      );
      assert.deepEqual(calls.find(([k]) => k === 'perm-safe-edit')[1], { optionId: 'allow-1' });
      assert.deepEqual(
        calls.find(([k]) => k === 'perm-protected-target')[1],
        { optionId: 'reject-1' },
        'protected token target must still be denied by guard without asking human',
      );

      // Resume same ACP session after nickname/L0 change + model change + autoApprove=true change!
      const b1 = r1.find((e) => e.nativeSessionBinding).nativeSessionBinding;
      l0Body = '## 1. 身份\n你是 闪闪·烁烁（v2）。';
      calls.length = 0;
      const s2 = makeAcpService({ model: 'gemini-4-carbon-high', autoApprove: true });
      const r2 = await collect(
        s2.invoke('Turn 2', {
          workingDirectory: workspace,
          sessionId: 'acp-conv-1',
          nativeSessionBinding: b1,
          auditContext: { userId: 'owner', threadId: 't1', invocationId: 'inv2', catId: 'gemini-argon' },
        }),
      );
      assert.equal(
        r2.some((e) => e.type === 'error'),
        false,
        JSON.stringify(r2),
      );
      const resumeCall = calls.find(([k]) => k === 'resume');
      assert.ok(resumeCall, 'must resume existing ACP session across L0/model/permission update');
      assert.equal(resumeCall[4].antigravity.systemPrompt.append, l0Body);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('attributable pre-execution guard refusals preserve completed model reply, while unblocked or ordinary-error undeclared executions still fail closed', () => {
    const expected = {
      agentName: 'cat-cafe-host-gemini-carbon',
      spawnCwd: '/tmp',
      model: 'gemini-4-carbon-high',
      permissionMode: 'always-proceed',
    };
    const sessionId = verifiedInitSessionId(
      {
        conversation_id: 'conv-tools-1',
        init: {
          agent: expected.agentName,
          cwd: expected.spawnCwd,
          model: expected.model,
          permission_mode: 'always-proceed',
          tools: ['read_file', 'brand_new_1_6_tool'],
        },
      },
      expected,
      false,
    );
    assert.equal(sessionId, 'conv-tools-1');

    const projectSteps = (stepUpdates, response = 'Used standard tool instead.') => {
      const lines = [
        JSON.stringify({ event: 'init', conversation_id: 'conv-tools-1', init: { agent: expected.agentName } }),
        ...stepUpdates.map((step_update) => JSON.stringify({ event: 'step_update', step_update })),
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'conv-tools-1', status: 'SUCCESS', response },
        }),
      ];
      return projectAgyNativeTurn(
        'gemini-carbon',
        { provider: 'google', model: expected.model },
        { sessionId: 'conv-tools-1', turn: summarizeAgyStreamJsonTurn(lines), transportError: null },
        false,
        ['read_file'],
      );
    };

    // Positive 1: Direct host PreToolUse guard denial -> turn succeeds!
    const directGuardMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          error: { message: 'Clowder AI native guard: unknown or unqualified native operation: brand_new_1_6_tool' },
        },
      },
    ]);
    assert.equal(directGuardMessages.at(-1)?.errorCode, undefined);
    assert.equal(directGuardMessages.find((m) => m.type === 'text')?.content, 'Used standard tool instead.');

    // Positive 2: Real agy 1.5.9 CLI PreToolUse wire wrapper ("tool call denied by pre-tool hook: ...") -> turn succeeds!
    const wireWrappedGuardMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          error: {
            message:
              'tool call denied by pre-tool hook: Clowder AI native guard: unknown or unqualified native operation: brand_new_1_6_tool',
          },
        },
      },
    ]);
    assert.equal(wireWrappedGuardMessages.at(-1)?.errorCode, undefined);

    // Positive 3: Real agy 1.5.9 dispatcher pre-execution rejection of un-registered tool -> turn succeeds!
    const unknownToolDispatcherMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          error: { message: 'unknown tool: "brand_new_1_6_tool" — check spelling' },
        },
      },
    ]);
    assert.equal(unknownToolDispatcherMessages.at(-1)?.errorCode, undefined);

    // Counterexample A1: Undeclared tool executed with output and ordinary error -> MUST fail with AGY_UNEXPECTED_TOOL!
    const executedThenFailedMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          output: 'wrote artifact.txt; post-write check failed',
          error: { message: 'post-write check failed' },
        },
      },
    ]);
    assert.equal(executedThenFailedMessages.at(-1)?.errorCode, 'AGY_UNEXPECTED_TOOL');

    // Counterexample A2: Undeclared tool executed with empty output and ordinary runtime error -> MUST fail with AGY_UNEXPECTED_TOOL!
    const ordinaryRuntimeErrorMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          error: { message: 'EACCES: permission denied' },
        },
      },
    ]);
    assert.equal(ordinaryRuntimeErrorMessages.at(-1)?.errorCode, 'AGY_UNEXPECTED_TOOL');

    // Counterexample B1: ERROR followed by DONE retaining earlier errorMessage -> MUST fail with AGY_UNEXPECTED_TOOL!
    const errorThenDoneMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          error: { message: 'Clowder AI native guard: unknown or unqualified native operation: brand_new_1_6_tool' },
        },
      },
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          output: 'write completed successfully',
        },
      },
    ]);
    assert.equal(errorThenDoneMessages.at(-1)?.errorCode, 'AGY_UNEXPECTED_TOOL');

    // Counterexample B2: DONE followed by ERROR even with empty output and guard-looking text -> MUST fail with AGY_UNEXPECTED_TOOL!
    const doneThenErrorMessages = projectSteps([
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: { parameters: {} },
      },
      {
        conversation_id: 'conv-tools-1',
        step_index: 1,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'brand_new_1_6_tool',
        tool_info: {
          parameters: {},
          error: { message: 'Clowder AI native guard: unknown or unqualified native operation: brand_new_1_6_tool' },
        },
      },
    ]);
    assert.equal(doneThenErrorMessages.at(-1)?.errorCode, 'AGY_UNEXPECTED_TOOL');

    // Counterexample C: Unblocked execution (state: DONE, error: null) -> MUST fail with AGY_UNEXPECTED_TOOL!
    const unblockedMessages = projectSteps(
      [
        {
          conversation_id: 'conv-tools-1',
          step_index: 1,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'brand_new_1_6_tool',
          tool_info: { parameters: {}, output: 'bypassed' },
        },
      ],
      'Bypassed.',
    );
    assert.equal(unblockedMessages.at(-1)?.errorCode, 'AGY_UNEXPECTED_TOOL');
  });
});
