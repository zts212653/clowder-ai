import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const guardLaunchModule = import('../dist/domains/cats/services/agents/providers/CodexNativeEffectGuard.js');
const launchProjection = import('../dist/domains/plugin/declared/agent-adapter/project-agent-native-launch.js');

const appServerArgs = import('../dist/domains/cats/services/agents/providers/codex-app-server-args.js');

describe('F306 AC-C7 Codex native guard launch contract', () => {
  test('builds one exact-trusted hook contract for exec and app-server carriers', async () => {
    const { buildCodexNativeEffectGuardArgs, CODEX_NATIVE_GUARD_HOOK_KEY, nativeEffectGuardHookHash } =
      await guardLaunchModule;
    const { buildCodexAppServerArgs } = await appServerArgs;
    const args = buildCodexNativeEffectGuardArgs();

    assert.deepEqual(args.filter((value) => value === '--config').length, 2);
    assert.ok(args.includes('features.hooks=true'));
    const hookConfig = args.find((value) => value.startsWith('hooks='));
    assert.ok(hookConfig, 'launcher must inject inline hooks config');
    assert.match(hookConfig, /PreToolUse/);
    assert.match(hookConfig, /Bash\|Edit\|Write/);
    assert.match(hookConfig, /native-effect-target-guard\.mjs/);
    assert.match(hookConfig, /trusted_hash="sha256:[a-f0-9]{64}"/);
    assert.match(hookConfig, new RegExp(CODEX_NATIVE_GUARD_HOOK_KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(!args.includes('--dangerously-bypass-hook-trust'));
    assert.equal(
      nativeEffectGuardHookHash("'/usr/bin/node' '/repo/scripts/native-effect-target-guard.mjs'"),
      'sha256:35eb8ec31f6cfb7363a2fd9fcae98e87fb04e805f708600f20f220370d156cc2',
    );

    const appServer = buildCodexAppServerArgs(args);
    assert.equal(appServer[0], 'app-server');
    assert.ok(appServer.includes('features.hooks=true'));
    assert.ok(appServer.some((value) => value.startsWith('hooks=')));
  });

  test('every CLI override spelling falls outside the official Codex App Server Host projection', async () => {
    const { projectNativeLaunch } = await launchProjection;
    const unsafe = [
      '--config',
      'hooks={}',
      '-c',
      'hooks.PreToolUse=[]',
      '--config',
      'hooks.NativeShellSafetyCheck=[]',
      '--config=features.hooks=false',
      '-cfeatures={hooks=false}',
      '--disable',
      'hooks',
      '--disable=hooks',
      '--dangerously-bypass-hook-trust',
      '--config',
      'model_verbosity="high"',
    ];
    const options = {
      executionPreferences: { clientId: 'openai' },
      codexOrdinaryNativeProfile: { captured: true },
    };
    assert.equal(projectNativeLaunch('codex-sol', options).unsupportedFeatures, false);
    for (const arg of unsafe) {
      assert.equal(projectNativeLaunch('codex-sol', { ...options, cliConfigArgs: [arg] }).unsupportedFeatures, true);
    }
  });

  test('final checks migrate only this guard Bash matcher with event-specific trust', async () => {
    const { buildCodexNativeEffectGuardArgs } = await guardLaunchModule;
    const { buildCodexAppServerArgs } = await appServerArgs;
    const args = buildCodexNativeEffectGuardArgs({ nativeShellSafetyCheck: true });
    const config = args.find((value) => value.startsWith('hooks='));
    assert.match(config, /PreToolUse=\[\{matcher="Edit\|Write"/);
    assert.match(config, /NativeShellSafetyCheck=\[\{matcher="\^Bash\$"/);
    assert.match(config, /config\.toml:native_shell_safety_check:0:0/);
    assert.equal((config.match(/trusted_hash=/g) ?? []).length, 4);
    assert.match(config, /secret-native-hook\.mjs/);
    assert.match(config, /PostToolUse/);
    assert.doesNotMatch(config, /matcher="Bash\|Edit\|Write"/);
    assert.ok(buildCodexAppServerArgs(args).includes(config));
  });
});
