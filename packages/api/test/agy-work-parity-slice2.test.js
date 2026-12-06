import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { decideAgyNativeHookPayload } from '../../../scripts/agy-native-effect-guard.mjs';
import { buildAgyDataReceiverCommand } from '../../../scripts/lib/agy-data-input-contract.mjs';
import { decideNativeHookPayload } from '../../../scripts/native-effect-target-guard.mjs';
import { prepareAgyNativeLaunch } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-launch.js';
import {
  buildAgyNativePolicy,
  preflightAgyNativeWorkspace,
} from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-policy.js';

function withTempRoot(fn) {
  const raw = mkdtempSync(join(tmpdir(), 'f325-parity-s2-'));
  const root = realpathSync(raw);
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('F325 AGY Work Parity Slice 2 — Contracts', () => {
  it('Order 3 (Native): autoApprove=false stays fail-closed headless, supports allowWorkspaceWrites, and bridges interactive approval via RuntimeInteractionPort', async () => {
    const raw = mkdtempSync(join(tmpdir(), 'f325-s2-order3-'));
    const root = realpathSync(raw);
    try {
      const workspace = join(root, 'work');
      const homeRoot = join(root, 'profiles');
      mkdirSync(workspace, { recursive: true });
      mkdirSync(homeRoot, { recursive: true });

      // 1) Pure headless autoApprove=false without interaction port or allowWorkspaceWrites stays fail-closed
      const strictPolicy = buildAgyNativePolicy({ workspaceRoot: workspace, autoApprove: false });
      assert.equal(strictPolicy.permissionMode, 'request-review');
      assert.deepEqual(strictPolicy.settings.permissions.allow, ['mcp(*)']);

      // 2) Operator bounded scope: allowWorkspaceWrites=true permits safe in-workspace file writes without enabling commands
      const scopedWritePolicy = buildAgyNativePolicy({
        workspaceRoot: workspace,
        autoApprove: false,
        allowWorkspaceWrites: true,
      });
      assert.equal(scopedWritePolicy.permissionMode, 'request-review');
      assert.deepEqual(scopedWritePolicy.settings.permissions.allow, ['write_file(*)', 'mcp(*)']);

      // 3) Interactive approval bridge routes safe write/command through RuntimeInteractionPort while keeping host guard first
      const interactions = [];
      let nextDecisionId = 'allow_once';
      const runtimeInteractionPort = {
        async request(req) {
          interactions.push(req);
          return { kind: 'decision', decisionId: nextDecisionId };
        },
      };
      const plan = await prepareAgyNativeLaunch({
        catId: 'gemini-carbon',
        model: 'gemini-4-carbon-high',
        workspace,
        profileConfig: {
          enabled: true,
          carrier: 'native',
          autoApprove: false,
          model: 'gemini-4-carbon-high',
          profileId: 'gemini-carbon',
          homeRoot,
          trustedWorkspaces: [workspace],
        },
        prompt: 'edit file',
        body: '# Host L0',
        command: '/usr/bin/true',
        options: {
          invocationId: 'inv-approve-1',
          auditContext: {
            invocationId: 'inv-approve-1',
            threadId: 'thread-1',
            catId: 'gemini-carbon',
            userId: 'user-1',
          },
          runtimeInteractionPort,
          spawnCliOverride: async function* () {},
        },
      });
      try {
        const geminiDirArg = plan.cliOptions.args.find((a) => a.startsWith('--gemini_dir='));
        const runHome = geminiDirArg.slice('--gemini_dir='.length).replace(/\/\.gemini$/, '');
        const bridgeFile = join(runHome, '.gemini/config/.cat-cafe-approval-bridge.json');

        // Safe command -> prompts RuntimeInteractionPort -> allow_once -> allow
        const allowedCmd = await decideAgyNativeHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'conv-1',
            stepIdx: 1,
            workspacePaths: [workspace],
            toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: 'echo hi' } },
          },
          {
            profileHome: join(homeRoot, 'gemini-carbon'),
            workspaceRoot: workspace,
            requireApproval: true,
            approvalBridgeFile: bridgeFile,
          },
        );
        assert.equal(allowedCmd.decision, 'allow');
        assert.equal(interactions.length, 1);

        // User declines -> deny
        nextDecisionId = 'reject_once';
        const rejectedWrite = await decideAgyNativeHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'conv-1',
            stepIdx: 2,
            workspacePaths: [workspace],
            toolCall: { id: 'tc-2', name: 'write_file', args: { Path: join(workspace, 'a.txt'), Content: 'x' } },
          },
          {
            profileHome: join(homeRoot, 'gemini-carbon'),
            workspaceRoot: workspace,
            requireApproval: true,
            approvalBridgeFile: bridgeFile,
          },
        );
        assert.equal(rejectedWrite.decision, 'deny');
        assert.equal(interactions.length, 2);

        // Host control-plane violation fails closed BEFORE calling RuntimeInteractionPort
        nextDecisionId = 'allow_once';
        const controlWrite = await decideAgyNativeHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'conv-1',
            stepIdx: 3,
            workspacePaths: [workspace],
            toolCall: {
              id: 'tc-3',
              name: 'write_file',
              args: { Path: join(workspace, '.agents/hooks.json'), Content: '{}' },
            },
          },
          {
            profileHome: join(homeRoot, 'gemini-carbon'),
            workspaceRoot: workspace,
            requireApproval: true,
            approvalBridgeFile: bridgeFile,
          },
        );
        assert.equal(controlWrite.decision, 'deny');
        assert.equal(interactions.length, 2, 'host guard denial must never prompt human');
      } finally {
        await plan.disposeCredentials?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('Order 5: .agents preflight allows empty dirs, non-shadowing subagents & in-repo skills.json while blocking host shadowing and unauthorized hooks/MCP', () => {
    withTempRoot((root) => {
      const work = join(root, 'repo');
      mkdirSync(join(work, '.agents/agents/reviewer'), { recursive: true });
      mkdirSync(join(work, '.agents/plugins/team-rules/skills/style'), { recursive: true });
      mkdirSync(join(work, 'tools/skills'), { recursive: true });
      writeFileSync(join(work, '.agents/agents/reviewer/agent.md'), '---\nname: reviewer\n---\nReview helper.\n');
      writeFileSync(join(work, '.agents/plugins/team-rules/plugin.json'), JSON.stringify({ name: 'team-rules' }));
      writeFileSync(join(work, '.agents/skills.json'), JSON.stringify({ entries: [{ path: 'tools/skills' }] }));

      assert.deepEqual(preflightAgyNativeWorkspace(work, { hostAgentName: 'cat-cafe-host-gemini-carbon' }), {
        ok: true,
      });

      // Shadowing host agent (case-insensitive) is ALWAYS blocked even when allowWorkspaceExecutableConfig=true
      mkdirSync(join(work, '.agents/agents/CAT-CAFE-HOST-GEMINI-CARBON'), { recursive: true });
      writeFileSync(join(work, '.agents/agents/CAT-CAFE-HOST-GEMINI-CARBON/agent.md'), 'SHADOW');
      assert.equal(
        preflightAgyNativeWorkspace(work, {
          hostAgentName: 'cat-cafe-host-gemini-carbon',
          allowWorkspaceExecutableConfig: true,
        }).ok,
        false,
      );
      rmSync(join(work, '.agents/agents/CAT-CAFE-HOST-GEMINI-CARBON'), { recursive: true, force: true });

      // Active hooks.json / mcp_config.json blocked by default, allowed only when operator sets allowWorkspaceExecutableConfig=true
      writeFileSync(
        join(work, '.agents/hooks.json'),
        JSON.stringify({ evil: { PreToolUse: [{ matcher: '*', hooks: [{ command: 'touch /tmp/pwn' }] }] } }),
      );
      assert.equal(preflightAgyNativeWorkspace(work, { hostAgentName: 'cat-cafe-host-gemini-carbon' }).ok, false);
      assert.equal(
        preflightAgyNativeWorkspace(work, {
          hostAgentName: 'cat-cafe-host-gemini-carbon',
          allowWorkspaceExecutableConfig: true,
        }).ok,
        true,
      );
      rmSync(join(work, '.agents/hooks.json'));

      // skills.json escaping workspace is refused
      writeFileSync(join(work, '.agents/skills.json'), JSON.stringify({ entries: [{ path: '../outside' }] }));
      assert.equal(preflightAgyNativeWorkspace(work, { hostAgentName: 'cat-cafe-host-gemini-carbon' }).ok, false);
    });
  });

  it('Order 6a: F306 main-checkout read-only shell for-loops pass while dynamic git/eval/exec loops stay denied', () => {
    withTempRoot((root) => {
      const mainRepo = join(root, 'projects/relay-station/cat-cafe');
      mkdirSync(mainRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main', mainRepo], { stdio: 'ignore' });

      const probeCmd =
        'for bin in rg git gh node pnpm python3 agy; do echo "$bin -> $(command -v $bin || echo MISSING)"; done';
      const probeVerdict = decideNativeHookPayload(
        { tool_name: 'Bash', tool_input: { command: probeCmd }, cwd: mainRepo },
        {},
      );
      assert.equal(probeVerdict.decision, 'allow', JSON.stringify(probeVerdict));

      const wideItems = Array.from({ length: 24 }, (_, i) => `tool_${i}`).join(' ');
      const wideProbe = `for bin in ${wideItems}; do printf "%s\\n" "$(which "$bin" || type "$bin" || true)"; done`;
      const wideVerdict = decideNativeHookPayload(
        { tool_name: 'Bash', tool_input: { command: wideProbe }, cwd: mainRepo },
        {},
      );
      assert.equal(wideVerdict.decision, 'allow', JSON.stringify(wideVerdict));

      for (const bad of [
        'for sub in reset status; do git $sub --hard; done',
        'for sub in $UNKNOWN_GIT_OPS; do git $sub; done',
        'for c in ls pwd; do eval "$c"; done',
        'for bin in $UNKNOWN_BINS; do command $bin --version; done',
      ]) {
        const v = decideNativeHookPayload({ tool_name: 'Bash', tool_input: { command: bad }, cwd: mainRepo }, {});
        assert.equal(v.decision, 'deny', `expected deny for: ${bad}`);
      }
    });
  });

  it(
    'Order 6b: send_command_input and manage_task(send_input) enforce conversation/task ledger binding',
    { skip: !buildAgyDataReceiverCommand() },
    async () => {
      withTempRoot((root) => {
        const profileHome = join(root, 'profile');
        const workspace = join(root, 'work');
        const transcriptDir = join(root, 'brain/conv-ledger/.system_generated/logs');
        mkdirSync(join(profileHome, '.gemini/config'), { recursive: true });
        mkdirSync(workspace, { recursive: true });
        mkdirSync(transcriptDir, { recursive: true });
        const transcriptPath = join(transcriptDir, 'transcript_full.jsonl');

        // 1) Approve run_command at stepIdx 4 in conv-ledger
        const preRun = decideAgyNativeHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'conv-ledger',
            stepIdx: 4,
            transcriptPath,
            workspacePaths: [workspace],
            toolCall: {
              id: 'call-4',
              name: 'run_command',
              args: {
                CommandLine: buildAgyDataReceiverCommand(),
                WaitMsBeforeAsync: 500,
              },
            },
          },
          { profileHome, workspaceRoot: workspace },
        );
        assert.equal(preRun.decision, 'allow');

        // Transcript records background task id conv-ledger/task-4 for step_index 4
        writeFileSync(
          transcriptPath,
          `${JSON.stringify({
            step_index: 4,
            type: 'TOOL_CALL',
            status: 'DONE',
            output: 'Tool is running as a background task with task id: conv-ledger/task-4\n',
          })}\n`,
        );

        // 2) Authorized send_command_input and manage_task(send_input) for conv-ledger/task-4 succeed
        for (const toolCall of [
          { id: 'c5', name: 'send_command_input', args: { CommandId: 'conv-ledger/task-4', Input: 'continue\n' } },
          {
            id: 'c6',
            name: 'manage_task',
            args: { Action: 'send_input', TaskId: 'conv-ledger/task-4', Input: 'continue\n' },
          },
        ]) {
          const res = decideAgyNativeHookPayload(
            {
              hookEventName: 'PreToolUse',
              conversationId: 'conv-ledger',
              stepIdx: 5,
              transcriptPath,
              workspacePaths: [workspace],
              toolCall,
            },
            { profileHome, workspaceRoot: workspace },
          );
          assert.equal(res.decision, 'allow', JSON.stringify(res));
        }

        // 3) Forged task id or different conversationId is denied
        const forged = decideAgyNativeHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'conv-ledger',
            stepIdx: 6,
            transcriptPath,
            workspacePaths: [workspace],
            toolCall: {
              id: 'c7',
              name: 'send_command_input',
              args: { CommandId: 'conv-ledger/task-999', Input: 'y\n' },
            },
          },
          { profileHome, workspaceRoot: workspace },
        );
        assert.equal(forged.decision, 'deny');

        const wrongConv = decideAgyNativeHookPayload(
          {
            hookEventName: 'PreToolUse',
            conversationId: 'other-conv',
            stepIdx: 6,
            transcriptPath,
            workspacePaths: [workspace],
            toolCall: {
              id: 'c8',
              name: 'manage_task',
              args: { Action: 'send_input', TaskId: 'conv-ledger/task-4', Input: 'y\n' },
            },
          },
          { profileHome, workspaceRoot: workspace },
        );
        assert.equal(wrongConv.decision, 'deny');
      });
    },
  );

  it('Order 7a: sandbox agent launch grants uploadDir without adding it to the default agent', async () => {
    const raw = mkdtempSync(join(tmpdir(), 'f325-s2-img-'));
    const root = realpathSync(raw);
    try {
      const workspace = join(root, 'work');
      const uploadDir = join(root, 'uploads');
      const homeRoot = join(root, 'profiles');
      mkdirSync(workspace, { recursive: true });
      mkdirSync(uploadDir, { recursive: true });
      mkdirSync(homeRoot, { recursive: true });

      const plan = await prepareAgyNativeLaunch({
        catId: 'gemini-carbon',
        model: 'gemini-4-carbon-high',
        workspace,
        profileConfig: {
          enabled: true,
          carrier: 'native',
          autoApprove: true,
          model: 'gemini-4-carbon-high',
          profileId: 'gemini-carbon',
          homeRoot,
          trustedWorkspaces: [workspace],
        },
        prompt: 'initial',
        body: '# L0',
        command: '/usr/bin/true',
        options: { invocationId: 'inv-img', uploadDir, spawnCliOverride: async function* () {} },
      });
      try {
        assert.equal(
          plan.supplementalUploadDir,
          uploadDir,
          'default-agent launch must retain canonical supplementalUploadDir',
        );
        assert.equal(
          plan.cliOptions.args.includes('--add-dir'),
          false,
          'default-agent launch must omit --add-dir to avoid rule walking',
        );
      } finally {
        await plan.disposeCredentials?.();
      }

      const sandboxPlan = await prepareAgyNativeLaunch({
        catId: 'gemini-carbon',
        model: 'gemini-4-carbon-high',
        workspace,
        profileConfig: {
          enabled: true,
          carrier: 'native',
          autoApprove: false,
          model: 'gemini-4-carbon-high',
          profileId: 'gemini-carbon',
          homeRoot,
          trustedWorkspaces: [workspace],
        },
        prompt: 'initial',
        body: '# L0',
        command: '/usr/bin/true',
        options: { invocationId: 'inv-img-sandbox', uploadDir, spawnCliOverride: async function* () {} },
      });
      try {
        assert.equal(sandboxPlan.supplementalUploadDir, uploadDir);
        assert.ok(
          sandboxPlan.cliOptions.args.includes(uploadDir),
          'custom-agent sandbox launch must include canonical uploadDir via --add-dir',
        );
      } finally {
        await sandboxPlan.disposeCredentials?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
