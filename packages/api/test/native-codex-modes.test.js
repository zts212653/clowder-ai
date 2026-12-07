import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import { captureCodexLaunchPolicy } from '../dist/config/codex-cli.js';
import { projectAgentAdapterPorts } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { projectNativeLaunch } from '../dist/domains/plugin/declared/agent-adapter/project-agent-native-launch.js';
import { bindWindowsProviderHostScope, createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import { environmentFixture, nativeId, readReceipts } from './helpers/issue-1666-codex-environment-fixture.js';
import { executionFixture } from './helpers/module-execution-fixture.js';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

const transportModule = import.meta.resolve(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-process.js',
);
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (
      resolved.url === transportModule &&
      /\/agent-adapter-codex-app-server-transport\.js$/.test(context.parentURL ?? '')
    ) {
      const source = `export * from ${JSON.stringify(transportModule)}; export const resolveCodexExecutable = async () => process.execPath;`;
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return resolved;
  },
});
const { createCodexAppServerTransport } = await import(
  '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js'
);
hook.deregister();

test(
  'signed ordinary App Server preserves explicit planning and effective native settings',
  {
    skip: process.platform !== 'win32',
    timeout: 90_000,
  },
  async (t) => {
    const f = await environmentFixture(t);
    const home = join(f.root, '.codex');
    const accountEnv = { CODEX_HOME: home };
    await mkdir(home);
    await writeFile(join(home, 'config.toml'), 'model_provider="openai"\ncli_auth_credentials_store="file"\n');
    const catId = 'codex-native-mode-fixture';
    const originalRole = catRegistry.tryGet.bind(catRegistry);
    const config = {
      ...originalRole('codex').config,
      id: catId,
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      accountRef: undefined,
      agentProvider: 'plugin:official.agent-codex/codex-app-server',
      mcpSupport: false,
    };
    t.mock.method(catRegistry, 'tryGet', (id) => (id === catId ? { config } : originalRole(id)));
    const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
    const bundled = await executionFixture(t, '// fixture', { manifest: admission.packageRecord.manifest });
    const archive = join(
      import.meta.dirname,
      '../src/domains/plugin/bundled-packages/official.agent-codex',
      admission.packageRecord.version,
      'package.tgz',
    );
    const bytes = await readFile(archive);
    assert.equal(
      'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      admission.packageRecord.packageDigest,
    );
    await promisify(execFile)('tar', ['-xf', archive, '-C', bundled.root, '--strip-components', '1'], {
      windowsHide: true,
    });
    const { packageDigest, provenance } = admission.packageRecord;
    await bundled.runtime.start('instance', { ...bundled.record, packageDigest, provenance });

    let launchError;
    const transport = createCodexAppServerTransport()(admission, declaration, (action, params, signal, native) => {
      const ports = projectAgentAdapterPorts(declaration, action, signal, native);
      if (ports?.openProcess) {
        const openProcess = ports.openProcess;
        ports.openProcess = async (...args) =>
          openProcess(...args).catch((error) => {
            launchError = error;
            throw error;
          });
      }
      return bundled.runtime.invoke('instance', `codex-app-server.${action}`, params, { signal, nativeRuntime: ports });
    });
    assert.ok(transport);
    const { codexOrdinaryNativeProfile: profile } = await transport.captureInvocationOptionsFor(catId)({
      workingDirectory: f.cwd,
      accountEnv,
      mcpSupport: false,
    });
    const policy = captureCodexLaunchPolicy({});
    const threadId = randomUUID();
    const durableSessionId = 'fixture-native-modes';
    const cases = [
      { name: 'inherit plan', routeIntent: { intent: 'ideate', explicit: true }, mode: 'plan' },
      { name: 'infer execute', routeIntent: { intent: 'ideate', explicit: false }, untrustedPlan: true },
      { name: 'role model plan', routeIntent: { intent: 'ideate', explicit: true }, mode: 'plan', model: 'role-model' },
      { name: 'resume execute', routeIntent: { intent: 'execute', explicit: true }, mode: 'default', resume: nativeId },
      { name: 'resume plan', routeIntent: { intent: 'ideate', explicit: true }, mode: 'plan', resume: nativeId },
      { name: 'missing model plan', routeIntent: { intent: 'ideate', explicit: true }, mode: 'plan' },
    ];
    const receipts = [];
    for (const entry of cases) {
      await writeFile(
        f.fixture,
        [
          "const fs = require('node:fs');",
          "const { createInterface } = require('node:readline');",
          `const nativeId = ${JSON.stringify(nativeId)};`,
          `const receipt = ${JSON.stringify(f.receipt)};`,
          `const adoptModel = ${JSON.stringify(entry.name !== 'missing model plan')};`,
          "const note = record => fs.appendFileSync(receipt, JSON.stringify(record) + '\\n');",
          'const send = record => console.log(JSON.stringify(record));',
          'note({ launch: true });',
          'createInterface({ input: process.stdin }).on("line", line => {',
          '  const { id, method, params } = JSON.parse(line);',
          '  if (id === undefined) return;',
          '  note({ method, params });',
          '  const reply = result => send({ id, result });',
          "  if (method === 'initialize') return reply({ userAgent: 'clowder-ai/0.173.0 (fixture)' });",
          "  if (method === 'account/read') return reply({ account: { type: 'chatgpt' }, userId: 'fixture-user', workspaceRouting: { chatgptAccountId: 'fixture-workspace' } });",
          "  if (method === 'mcpServerStatus/list') return reply({ data: [], nextCursor: null });",
          "  if (['thread/start', 'thread/read', 'thread/resume'].includes(method)) {",
          '    return reply({ thread: { id: nativeId, cwd: process.cwd(), modelProvider: "openai" },',
          '      ...(adoptModel ? { model: "native-effective", reasoningEffort: "high" } : {}) });',
          '  }',
          "  if (method !== 'turn/start') return send({ id, error: { code: -32601, message: 'unexpected fixture request' } });",
          "  reply({ turn: { id: 'fixture-turn', status: 'inProgress' } });",
          "  send({ method: 'turn/completed', params: { threadId: nativeId, turn: { id: 'fixture-turn', status: 'completed' } } });",
          '});',
        ].join('\n'),
      );
      await writeFile(f.receipt, '');
      const invocationId = randomUUID();
      const realScope = await createWindowsProviderHostScope({
        execution: { executionId: randomUUID(), invocationId, threadId, catId, userId: 'fixture' },
        dataDir: process.env.CAT_CAFE_DATA_DIR,
      });
      const scope = {
        ...realScope,
        async take() {
          const host = await realScope.take();
          return {
            ...host,
            launch(plan) {
              assert.equal(plan.command, process.execPath);
              assert.equal(plan.args[0], 'app-server');
              return host.launch({ ...plan, args: [f.fixture, ...plan.args] });
            },
          };
        },
      };
      const context = {
        invocationId,
        cwd: f.cwd,
        requestedNativeSessionId: entry.resume,
        accountEnv,
        nativeLaunch: projectNativeLaunch(catId, {
          hostSessionId: durableSessionId,
          executionAccountProjectRoot: f.root,
          workingDirectory: f.cwd,
          codexOrdinaryNativeProfile: profile,
          codexLaunchPolicy: policy,
          routeIntent: entry.routeIntent,
        }),
      };
      let opened;
      let events = [];
      try {
        const sequence = bindWindowsProviderHostScope(async function* () {
          opened = await transport(
            'openSession',
            {
              sessionId: invocationId,
              instructions: 'Fixture role instructions.',
              ...(entry.model ? { model: entry.model } : {}),
              ...(entry.untrustedPlan ? { planMode: true } : {}),
              ...(entry.resume ? { resume: { nativeSessionId: entry.resume, onUnavailable: 'fail' } } : {}),
            },
            t.signal,
            { ...context, action: 'openSession' },
          );
          if (!opened.ok) return;
          const stream = await transport(
            'startTurn',
            { sessionId: invocationId, invocationId, prompt: 'Fixture prompt.' },
            t.signal,
            { ...context, action: 'startTurn' },
          );
          yield* stream;
        }, scope);
        events = await Array.fromAsync({ [Symbol.asyncIterator]: () => sequence });
      } finally {
        await transport('release', { sessionId: invocationId, reason: 'fixture ended' }, t.signal);
        assert.equal(await realScope.close(), true);
        realScope.clearEvidence();
      }
      const records = await readReceipts(f);
      const rpc = (method) => records.find((record) => record.method === method)?.params;
      const thread = rpc(entry.resume ? 'thread/resume' : 'thread/start');
      assert.ok(thread, launchError?.stack ?? JSON.stringify(opened));
      if (entry.resume) assert.equal(thread.threadId, nativeId);
      if (!entry.model) assert.ok(!Object.hasOwn(thread, 'model'));
      const turn = rpc('turn/start');
      receipts.push({
        name: entry.name,
        experimental: rpc('initialize').capabilities.experimentalApi ?? false,
        mode: turn?.collaborationMode?.mode,
        model: turn?.collaborationMode?.settings.model,
        effort: turn?.collaborationMode?.settings.reasoning_effort,
        roleInstructions:
          turn?.collaborationMode?.settings.developer_instructions?.startsWith('Fixture role instructions.'),
        sent: Boolean(turn),
        outcome: events.at(-1)?.outcome ?? (opened.ok ? undefined : 'failed'),
      });
    }
    console.log(JSON.stringify({ version: admission.packageRecord.version, receipts }));
    for (const [index, entry] of cases.entries()) {
      const receipt = receipts[index];
      if (entry.name === 'missing model plan') {
        assert.equal(receipt.sent, false, 'failure must happen before the original text reaches Codex');
        assert.equal(receipt.outcome, 'failed');
      } else {
        assert.equal(receipt.outcome, 'completed', entry.name);
        assert.equal(receipt.mode, entry.mode, entry.name);
        if (entry.mode) {
          assert.equal(receipt.experimental, true, entry.name);
          assert.equal(receipt.model, entry.model ?? 'native-effective', entry.name);
          assert.equal(receipt.effort, 'high', entry.name);
          assert.ok(receipt.roleInstructions, entry.name);
        }
      }
    }
  },
);
