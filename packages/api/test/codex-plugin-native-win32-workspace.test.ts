import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { areWin32DirectoriesAclPrivate, hardenWin32PrivateDirectoryAcl } from '../src/config/win32-fs-security.js';
import { CodexAgentService } from '../src/domains/cats/services/agents/providers/CodexAgentService.js';
import { prepareCodexNativeLaunch } from '../src/domains/cats/services/agents/providers/codex-plugin-native-launch.js';
import type { AgentServiceOptions } from '../src/domains/cats/services/types.js';

test(
  'Windows scoped Codex accepts a private DACL and refuses broad access before spawn',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'codex-scoped-win32-acl-')));
    t.after(() => rmdirSync(workspace));
    hardenWin32PrivateDirectoryAcl(workspace);
    assert.equal(areWin32DirectoriesAclPrivate([workspace]), true);
    assert.notEqual(statSync(workspace).mode & 0o077, 0, 'Win32 stat does not express the private DACL as mode 0700');

    let admissionChecks = 0;
    const options = {
      workingDirectory: workspace,
      signal: new AbortController().signal,
      callbackEnv: {
        CODEX_AUTH_MODE: 'api_key',
        CAT_CAFE_INVOCATION_ID: 'fixture-invocation',
        CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback-token',
      },
      accountEnv: { OPENAI_API_KEY: 'fixture-key' },
      toolExecutionPolicy: {
        mode: 'plugin_native',
        pluginInstanceId: 'fixture-member-plugin',
        contributionId: 'fixture-member-tools',
        memberSession: { sessionId: 'fixture-session', generation: 1, executionId: 'fixture-execution' },
      },
      pluginNativeLaunch: {
        sandbox: { kind: 'scoped-member', workspaceRoot: workspace },
        server: {
          name: 'fixture-server',
          command: process.execPath,
          args: [],
          env: { CLOWDER_PLUGIN_ACTION_TOKEN: 'fixture-action-token' },
          workingDirectory: workspace,
          transport: 'stdio',
        },
        async assertCurrent() {
          admissionChecks++;
        },
      },
    } satisfies AgentServiceOptions;
    const prepare = () => prepareCodexNativeLaunch(options, 'exec_json', true, 'codex', 'fixture-model');
    const prepared = await prepare();
    t.after(() => prepared.dispose());
    assert.equal(prepared.kind, 'scoped-member');
    assert.equal(areWin32DirectoriesAclPrivate([prepared.env.HOME, prepared.env.CODEX_HOME]), true);
    await prepared.assertLaunchCurrent();

    let spawnCalls = 0;
    const carrier = new CodexAgentService({
      carrierMode: 'exec_json',
      cliCommand: process.execPath,
      l0CompilerFn: async () => 'fixture-scoped-identity',
      spawnFn() {
        spawnCalls++;
        assert.fail('a widened workspace must not reach the native process');
      },
    });
    let widenedBeforeSpawn = false;
    await assert.rejects(async () => {
      for await (const _ of carrier.invoke('fixture', {
        ...options,
        async beforeProviderLaunch() {
          execFileSync('icacls.exe', [workspace, '/grant:r', '*S-1-1-0:(OI)(CI)R'], {
            windowsHide: true,
            timeout: 10_000,
          });
          widenedBeforeSpawn = true;
        },
      })) {
      }
    }, /plugin_native_workspace_changed/);
    assert.equal(widenedBeforeSpawn, true);
    assert.equal(spawnCalls, 0);
    assert.equal(areWin32DirectoriesAclPrivate([workspace]), false);
    await assert.rejects(() => prepared.assertLaunchCurrent(), /plugin_native_workspace_changed/);
    assert.equal(prepared.options.signal?.aborted, true);
    const checksBeforeRetry = admissionChecks;
    await assert.rejects(prepare, /plugin_native_workspace_not_private/);
    assert.equal(admissionChecks, checksBeforeRetry);
  },
);
