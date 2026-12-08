import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { resolveByAccountRef } from '../src/config/account-resolver.js';
import { deriveAutoCompactTokenLimit } from '../src/config/cat-config-loader.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { resolveCodexAccountLaunch } from '../src/config/codex-account-launch.js';
import { codexExecutionAccountSnapshot } from '../src/config/codex-execution-account.js';
import { writeCredential } from '../src/config/credentials.js';
import { createWin32PrivateDirectory, hardenWin32PrivateDirectoryAcl } from '../src/config/win32-fs-security.js';
import type { AgentServiceOptions } from '../src/domains/cats/services/types.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../src/domains/plugin/bundled-package-index.js';
import type { AgentAdapterRuntimeGrant } from '../src/domains/plugin/declared/agent-adapter-access.js';
import { grantAgentAdapterNativeRuntime } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';
import { codexAdapter } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';
import { invalidateCliCommand, resolveCliCommand } from '../src/utils/cli-resolve.js';
import { findMonorepoRoot } from '../src/utils/monorepo-root.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
  type WindowsProviderHostScope,
} from '../src/utils/windows-provider-host.js';

test(
  'scoped Codex grants one private exec with only the approved MCP and frozen account, model and role',
  { timeout: 120_000 },
  async (t) => {
    const parent = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(join(parent, 'member-root-codex-')));
    assert.equal(resolve(dirname(root)), resolve(parent));
    const originalPath = process.env.PATH;
    const originalConfig = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    const originalHome = process.env.CODEX_HOME;
    const originalData = process.env.CAT_CAFE_DATA_DIR;
    let windowsScope: WindowsProviderHostScope | undefined;
    let jobTakes = 0;
    t.after(async () => {
      if (windowsScope) {
        assert.equal(await windowsScope.close(), true);
        windowsScope.clearEvidence();
      }
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalConfig === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = originalConfig;
      if (originalHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalHome;
      if (originalData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = originalData;
      invalidateCliCommand('codex');
      await rm(root, { recursive: true, force: true });
    });
    const workspace = join(root, 'workspace');
    const bin = join(root, 'bin');
    const home = join(root, 'native-home');
    if (process.platform === 'win32') createWin32PrivateDirectory(workspace);
    else await mkdir(workspace, { mode: 0o700 });
    await Promise.all([mkdir(bin), mkdir(home)]);
    process.env.PATH = bin + delimiter + (originalPath ?? '');
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    process.env.CODEX_HOME = home;
    process.env.CAT_CAFE_DATA_DIR = join(root, 'data');

    const receiptFile = join(root, 'spawn.json');
    const nodeFixture = join(bin, 'codex-fixture.js');
    const fixture = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const stdin = fs.readFileSync(0, "utf8");',
      'const args = process.argv.slice(2);',
      'const env = process.env;',
      'const receipt = { args, stdin, cwd: process.cwd(), home: env.HOME, toolTokenBound: env.CLOWDER_PLUGIN_ACTION_TOKEN === "test-tool-token", callbackTokenAbsent: !env.CAT_CAFE_CALLBACK_TOKEN, apiKeyBound: env.OPENAI_API_KEY === "test-scoped-api", noAuthCopy: !fs.existsSync(path.join(env.CODEX_HOME, "auth.json")), loopbackProxyExcluded: env.NO_PROXY?.split(",").includes("127.0.0.1") };',
      'fs.writeFileSync(' + JSON.stringify(receiptFile) + ', JSON.stringify(receipt));',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "ephemeral-test-only" }));',
      'console.log(JSON.stringify({ type: "turn.completed" }));',
    ].join('\n');
    await writeFile(nodeFixture, fixture);
    const command = process.platform === 'win32' ? join(bin, 'codex.cmd') : join(bin, 'codex');
    await writeFile(
      command,
      process.platform === 'win32'
        ? '@node "%~dp0\\codex-fixture.js" %*\r\n'
        : '#!/bin/sh\nexec "' + process.execPath + '" "' + nodeFixture + '" "$@"\n',
      { mode: 0o700 },
    );
    invalidateCliCommand('codex');
    const executable = resolveCliCommand('codex');
    assert.ok(executable);
    assert.equal(
      await realpath(executable),
      await realpath(command),
      'never launch the installed Codex for this fixture',
    );

    const accountRef = 'scoped-gateway-fixture';
    const baseUrl = 'http://127.0.0.1:47123/v1';
    const apiKey = 'test-scoped-api';
    writeCatalogAccount(root, accountRef, { clientId: 'openai', authType: 'api_key', baseUrl });
    writeCredential(accountRef, { apiKey }, root);
    const selected = resolveByAccountRef(root, accountRef);
    assert.ok(selected);
    const codexAccountLaunch = resolveCodexAccountLaunch(selected, { cwd: findMonorepoRoot(workspace) });
    const executionAccount = codexExecutionAccountSnapshot(selected, codexAccountLaunch);

    const invocationId = 'scoped-invocation';
    if (process.platform === 'win32') {
      const job = await createWindowsProviderHostScope({
        dataDir: root,
        execution: {
          invocationId,
          executionId: 'scoped-execution',
          threadId: 'scoped-thread',
          catId: 'codex',
          userId: 'scoped-user',
        },
      });
      windowsScope = {
        ...job,
        take: () => {
          jobTakes += 1;
          return job.take();
        },
      };
    }
    const instructions = 'fixture scoped developer role';
    const prompt = 'private member prompt';
    let revoked = false;
    const recorded: Parameters<NonNullable<AgentServiceOptions['beforeProviderLaunch']>>[0][] = [];
    const hostOptions = {
      workingDirectory: workspace,
      signal: t.signal,
      invocationId,
      executionAccountProjectRoot: root,
      codexAccountLaunch,
      accountEnv: { OPENAI_BASE_URL: baseUrl },
      callbackEnv: {
        CAT_CAFE_INVOCATION_ID: invocationId,
        CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback',
        CAT_CAFE_OPENAI_MODEL_OVERRIDE: 'gpt-5.4',
        OPENAI_API_KEY: apiKey,
      },
      executionPreferences: {
        clientId: 'openai',
        configurationSource: 'managed_account',
        model: 'gpt-5.3-codex',
        effort: 'medium',
        nativeAuthentication: false,
      },
      reasoningEffortOverride: 'low',
      contextNativeWindowTokens: 64000,
      toolExecutionPolicy: {
        mode: 'plugin_native',
        pluginInstanceId: 'member-plugin',
        contributionId: 'player-tools',
        memberSession: { sessionId: 'member-session', generation: 1, executionId: 'member-execution' },
      },
      pluginNativeLaunch: {
        async assertCurrent() {
          if (revoked) throw new Error('fixture_scope_revoked');
        },
        sandbox: { kind: 'scoped-member', workspaceRoot: workspace },
        server: {
          name: 'game',
          command: process.execPath,
          args: [join(workspace, 'approved-fixture-mcp.mjs')],
          env: { CLOWDER_PLUGIN_ACTION_TOKEN: 'test-tool-token' },
          workingDirectory: workspace,
          transport: 'stdio',
        },
      },
      async beforeProviderLaunch(request) {
        recorded.push(request);
        return { requestGenerationId: 'fixture-request', generationOrdinal: 1, sessionId: invocationId };
      },
    } satisfies AgentServiceOptions;
    const bundled = BUNDLED_PACKAGE_ARCHIVES[codexAdapter.catalogId];
    assert.ok(bundled);
    const request = {
      ...codexAdapter,
      pluginInstanceId: 'reviewed-codex',
      packageDigest: bundled.packageDigest,
      packageProvenance: { kind: 'catalog', catalogId: bundled.catalogId, packageName: codexAdapter.packageName },
      activationSignal: t.signal,
      catId: 'codex',
      action: 'openSession',
      hostSession: { sessionId: invocationId, cwd: workspace, instructions, executionAccount, hostOptions },
    } satisfies Parameters<AgentAdapterRuntimeGrant>[0];
    const localProvenance = { kind: 'local-archive', packageName: codexAdapter.packageName } as const;
    assert.equal(grantAgentAdapterNativeRuntime({ ...request, packageProvenance: localProvenance }), undefined);
    assert.equal(
      grantAgentAdapterNativeRuntime({
        ...request,
        packageDigest:
          'sha512-Kqdf2YhOoEkLrVLqLLmf4GTQUmsvIFgF1mEznMB0CNbq6CGn4qTk1nSGkKPhH19DlepNscujDwB9xBP2LwgYCA==',
        packageProvenance: localProvenance,
      }),
      undefined,
    );
    const plan = {
      hostSessionId: invocationId,
      args: ['exec', '--json', '-c', 'developer_instructions=' + JSON.stringify(instructions), '--', '-'],
      stdin: prompt,
    };
    const open = grantAgentAdapterNativeRuntime(request);
    assert.ok(open?.prepare);
    assert.deepEqual(await open.prepare({ hostSessionId: invocationId, instructions }, t.signal), {
      scopedMcpServer: 'game',
    });
    assert.equal(
      grantAgentAdapterNativeRuntime({
        ...request,
        packageDigest:
          'sha512-TdIsSWJNo/Z7VIn5nTe//IOfBYF5NVl6XCPBK07dy53ibgo2YMjZU4yOAG3Iip45ASRag0S69rkbH9HgH2q4DA==',
      }),
      undefined,
    );
    assert.equal(
      grantAgentAdapterNativeRuntime({
        ...request,
        hostSession: { ...request.hostSession, resumeNativeSessionId: 'ordinary-native-id' },
      }),
      undefined,
    );
    assert.equal(
      grantAgentAdapterNativeRuntime({
        ...request,
        hostSession: { ...request.hostSession, cwd: bin },
      }),
      undefined,
    );
    assert.equal(
      grantAgentAdapterNativeRuntime({
        ...request,
        hostSession: {
          ...request.hostSession,
          hostOptions: {
            ...hostOptions,
            pluginNativeLaunch: {
              ...hostOptions.pluginNativeLaunch,
              server: {
                ...hostOptions.pluginNativeLaunch.server,
                env: { ...hostOptions.pluginNativeLaunch.server.env, openai_api_key: 'fixture-mcp-value' },
              },
            },
          },
        },
      }),
      undefined,
    );

    const turnRequest = (options: AgentServiceOptions) =>
      ({
        ...request,
        action: 'startTurn',
        hostSession: { ...request.hostSession, prompt, hostOptions: options },
      }) satisfies Parameters<AgentAdapterRuntimeGrant>[0];
    if (windowsScope) {
      const launchWithoutOwner = (options: AgentServiceOptions) => grantAgentAdapterNativeRuntime(turnRequest(options));
      assert.throws(() => launchWithoutOwner(hostOptions), /requires its Windows provider Job/);
      const otherScope = {
        ...windowsScope,
        execution: { ...windowsScope.execution, invocationId: 'other-invocation' },
      };
      await assert.rejects(
        bindWindowsProviderHostScope(async function* () {
          yield launchWithoutOwner(hostOptions);
        }, otherScope).next(),
        /requires its Windows provider Job/,
      );
    }
    const start = async (options: AgentServiceOptions = hostOptions) => {
      const admitted = await bindWindowsProviderHostScope(async function* () {
        yield grantAgentAdapterNativeRuntime(turnRequest(options))?.run;
      }, windowsScope).next();
      return admitted.value;
    };
    const run = await start();
    assert.ok(run);
    await assert.rejects(
      run({ ...plan, args: [...plan.args, '--dangerously-bypass-approvals-and-sandbox'] }, t.signal),
      /outside the Host grant/,
    );
    await assert.rejects(run({ ...plan, stdin: 'other prompt' }, t.signal), /outside the Host grant/);

    const stale = await start({
      ...hostOptions,
      async beforeProviderLaunch() {
        revoked = true;
        return { requestGenerationId: 'fixture-revoked', generationOrdinal: 1, sessionId: invocationId };
      },
    });
    assert.ok(stale);
    await assert.rejects(async () => Array.fromAsync(await stale(plan, t.signal)), /fixture_scope_revoked/);
    await assert.rejects(access(receiptFile), { code: 'ENOENT' });
    revoked = false;

    const events = await Array.fromAsync(await run(plan, t.signal));
    if (windowsScope) assert.equal(jobTakes, 2, 'the denied launch and accepted launch each took their owned Job');
    assert.deepEqual(events.at(-1), { kind: 'exit', code: 0 });
    assert.deepEqual(
      recorded.map((value) => value.runtime.model),
      ['gpt-5.4'],
    );
    assert.equal(recorded[0].runtime.reasoningEffort, 'low');
    assert.deepEqual(recorded[0].tools.declaredServerNames, ['game']);
    assert.equal(JSON.stringify(recorded).includes(apiKey), false);
    const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
    assert.equal(receipt.stdin, prompt);
    assert.equal(receipt.cwd, workspace);
    assert.equal(receipt.callbackTokenAbsent, true);
    assert.equal(receipt.toolTokenBound, true);
    assert.equal(receipt.apiKeyBound, true);
    assert.equal(receipt.noAuthCopy, true);
    assert.equal(receipt.loopbackProxyExcluded, true);
    assert.ok(receipt.args.includes('features.respect_system_proxy=false'));
    assert.ok(receipt.args.includes('model="gpt-5.4"'));
    assert.ok(receipt.args.includes('model_reasoning_effort="low"'));
    assert.ok(receipt.args.includes('model_context_window=64000'));
    assert.ok(receipt.args.includes('model_auto_compact_token_limit=' + String(deriveAutoCompactTokenLimit(64000))));
    assert.ok(receipt.args.includes('approval_policy="never"'));
    assert.ok(receipt.args.includes('--ephemeral'));
    assert.ok(receipt.args.includes('default_permissions="plugin_native_public"'));
    assert.ok(
      receipt.args.includes(
        'permissions.plugin_native_public.filesystem={":root"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny"}',
      ),
    );
    assert.ok(receipt.args.includes('permissions.plugin_native_public.network={enabled=false}'));
    assert.equal(receipt.args.includes('--sandbox'), false);
    const mcpArgs = receipt.args.filter((value: string) => value.startsWith('mcp_servers='));
    assert.equal(mcpArgs.length, 1);
    assert.doesNotMatch(mcpArgs[0], /OPENAI_API_KEY/);
    assert.doesNotMatch(JSON.stringify(receipt.args), /test-scoped-api|fixture-callback|test-tool-token/);
    await assert.rejects(access(receipt.home), { code: 'ENOENT' });
    await assert.rejects(run(plan, t.signal), /outside the Host grant/);

    if (windowsScope) {
      // Even after admission, a widened workspace must never launch another provider process.
      await rm(receiptFile);
      const widened = await start({
        ...hostOptions,
        async beforeProviderLaunch() {
          execFileSync('icacls.exe', [workspace, '/grant:r', '*S-1-1-0:(OI)(CI)R'], {
            windowsHide: true,
            timeout: 10_000,
          });
          return { requestGenerationId: 'fixture-acl-widened', generationOrdinal: 1, sessionId: invocationId };
        },
      });
      assert.ok(widened);
      await assert.rejects(
        async () => Array.fromAsync(await widened(plan, t.signal)),
        /plugin_native_workspace_changed/,
      );
      await assert.rejects(access(receiptFile), { code: 'ENOENT' });
      hardenWin32PrivateDirectoryAcl(workspace);
    }

    writeCredential(accountRef, { apiKey: 'fixture-rotated' }, root);
    const changedAccount = await start();
    assert.ok(changedAccount);
    await assert.rejects(async () => Array.fromAsync(await changedAccount(plan, t.signal)), /scoped account changed/);
    assert.equal(recorded.length, 1);
  },
);
