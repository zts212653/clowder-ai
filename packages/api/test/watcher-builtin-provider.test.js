import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexConfigObjectFromArgs } from './helpers/codex-launch-config.js';
import { watcherNativePort } from '../dist/domains/concierge/watcher/watcher-native-run.js';
import { planCodexV2WatcherProcess } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-watcher-launch.js';
import { signedCodexAppServerArgs } from './helpers/declared-codex-exec.js';
import { nativeWatcherAvailable } from './helpers/watcher-native-fixture.js';

test(
  'the actual CLI accepts the watcher proxy for a builtin OpenAI account without starting a turn',
  {
    timeout: 15000,
    skip: !nativeWatcherAvailable,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'watcher-builtin-provider-'));
    const controller = new AbortController();
    const run = { state: {}, session: {} };
    const port = watcherNativePort({
      run,
      owners: {},
      bridge: { tools: [] },
      surface: { config: {} },
      instructions: '',
      signal: controller.signal,
      accepted: Promise.resolve(),
      acceptToolCalls() {},
      recorder: {},
    });
    try {
      const env = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        HOME: root,
        USERPROFILE: root,
        CODEX_HOME: root,
        CODEX_SQLITE_HOME: root,
      };
      const plan = await planCodexV2WatcherProcess(
        {
          cwd: root,
          mode: 'watcher',
          account: {
            mode: 'managed',
            scope: {
              args: ['app-server', '--stdio'],
              recipe: {
                kind: 'managedOAuth',
                settings: {
                  model_provider: 'openai',
                  forced_login_method: 'chatgpt',
                  cli_auth_credentials_store: 'file',
                  forced_chatgpt_workspace_id: 'fixture-workspace',
                },
              },
              env,
            },
          },
        },
        controller.signal,
      );
      const initial = codexConfigObjectFromArgs(await signedCodexAppServerArgs(t, plan));
      assert.equal(initial.model_provider, 'openai_https');
      assert.equal(initial.model_providers.openai_https.requires_openai_auth, true);
      assert.equal(initial.model_context_window, 30000);
      assert.deepEqual(plan.nativePolicy, { sandbox: 'read-only', approvalPolicy: 'never' });
      const config = await port.configureProvider({ config: initial, account: { type: 'chatgpt' }, transportEnv: {} });
      assert.equal(config.model_provider, initial.model_provider, 'never switch provider identity after CLI startup');
      const providerId = config.model_provider;
      const args = ['app-server', '-c', `model_provider=${JSON.stringify(providerId)}`];
      for (const [key, value] of Object.entries(config.model_providers[providerId]))
        args.push('-c', `model_providers.${providerId}.${key}=${JSON.stringify(value)}`);
      const result = await new Promise((resolve, reject) => {
        const child = spawn('codex', args, {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '',
          stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          reject(new Error('CLI initialize timed out'));
        }, 8000);
        child.on('error', reject);
        child.stderr.on('data', (data) => {
          stderr += data;
        });
        child.stdout.on('data', (data) => {
          stdout += data;
          if (stdout.includes('"id":1') || stdout.includes('"id": 1')) child.kill('SIGTERM');
        });
        child.on('close', () => {
          clearTimeout(timer);
          resolve({ stdout, stderr });
        });
        child.stdin.write(
          JSON.stringify({
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'watcher-init-only', version: '1' } },
          }) + '\n',
        );
      });
      assert.match(result.stdout, /"result"/, result.stderr);
      assert.doesNotMatch(result.stderr, /reserved built-in provider/);
    } finally {
      controller.abort();
      await run.boundary?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
