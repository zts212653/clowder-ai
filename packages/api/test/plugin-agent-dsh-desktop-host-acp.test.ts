import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { stringify } from 'yaml';
import { resolveDshDesktopV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-dsh-native-grant.js';
import type { ResolveAgentAdapterV1Grant } from '../src/domains/plugin/declared/agent-adapter-v1-access.js';
import type { AgentAdapterRuntimeGrant } from '../src/domains/plugin/declared/agent-adapter-v1-paired-types.js';
import { dshCliAcpAdapterDigest as dshCliArchiveDigest } from '../src/domains/plugin/declared/official-dsh-adapter.js';
import { DSH_DESKTOP_RUNTIME } from '../src/routes/dsh-desktop-runtime.js';
import { dshDesktopL0Compatibility } from '../src/utils/dsh-desktop-launch.js';
import { readWindowsJobNamesLinkedTo } from '../src/utils/windows-job-execution-links.js';
import { readWindowsJobOwnerRecords } from '../src/utils/windows-job-owner.js';
import { bindWindowsProviderHostScope, createWindowsProviderHostScope } from '../src/utils/windows-provider-host.js';

function grantAgentAdapterNativeRuntime(request: Parameters<AgentAdapterRuntimeGrant>[0]) {
  const { pluginId, pluginInstanceId, packageDigest, ...scope } = request;
  const admission = {
    instance: { pluginId, pluginInstanceId, packageDigest },
    packageRecord: {
      pluginId,
      packageDigest,
      provenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-dsh' },
    },
  } as Parameters<ResolveAgentAdapterV1Grant>[0];
  return resolveDshDesktopV1Grant(admission, {
    id: 'dsh',
    protocolVersion: 1,
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
  })?.nativeRuntime({ ...scope, lifetime: request.activationSignal });
}

test(
  'managed DSH Desktop with ask_user or frozen MCP uses the Host ACP broker',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-desktop-acp-broker-'));
    const activation = new AbortController();
    t.after(async () => {
      activation.abort();
      await rm(root, { recursive: true, force: true });
    });
    const command = join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
    const home = join(root, '.cat-cafe', 'dsh-desktop', 'managed');
    const patch = join(home, 'fixture.patch.yml');
    const bridge = join(dirname(home), 'credentials.mjs');
    const nativeHome = join(root, 'fake-native-home');
    const nativeCwd = join(nativeHome, 'profiles', 'desktop');
    const credentialPath = join(nativeHome, '.credentials.yaml');
    const nativeScope = join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai');
    const fakeProvider = join(nativeScope, 'dsh-desktop-host', 'lib', 'cli.js');
    const packageRoot = join(root, 'paired-package');
    const metadata = join(root, 'resources', 'runtime', 'primary-runtime', 'runtime.json');
    await Promise.all(
      [dirname(command), dirname(metadata), home, nativeCwd, dirname(fakeProvider), join(packageRoot, 'src')].map((p) =>
        mkdir(p, { recursive: true }),
      ),
    );
    const oldConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
    const oldDataRoot = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_CONFIG_ROOT = root;
    process.env.CAT_CAFE_DATA_DIR = root;
    t.after(() => {
      if (oldConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = oldConfigRoot;
      if (oldDataRoot === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = oldDataRoot;
    });
    await Promise.all([
      copyFile(process.execPath, join(root, 'DeepSeek Harness.exe')),
      writeFile(bridge, DSH_DESKTOP_RUNTIME),
      writeFile(credentialPath, '{}\n'),
      writeFile(join(packageRoot, 'src', 'dsh-l0-series.mjs'), 'export function apply() {}\n'),
      writeFile(
        patch,
        stringify([
          {
            insert: [
              {
                id: 'clowder-desktop-credentials',
                name: pathToFileURL(bridge).href,
                config: { nativeScope, nativeHome, nativeCwd, credentialPath },
              },
            ],
          },
          { id: 'acp', config: { provider: 'fixture-provider', model: 'fixture-model' } },
        ]),
      ),
      writeFile(
        fakeProvider,
        [
          "const { readFileSync } = require('node:fs');",
          "const { isAbsolute, relative } = require('node:path');",
          'const { HOME, TEMP, TMP, DSH_HOME } = process.env;',
          'if (HOME !== DSH_HOME || !TEMP || TEMP !== TMP) process.exit(11);',
          'for (const root of [HOME, process.cwd()]) {',
          '  const path = relative(root, TEMP);',
          "  if (!(isAbsolute(path) || path.startsWith('..'))) process.exit(12);",
          '}',
          "const patch = JSON.parse(readFileSync(process.argv.at(-1), 'utf8'));",
          "if (!patch.some((row) => row.insert?.[0]?.id === 'clowder-l0-series')) process.exit(3);",
          "const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');",
          'let pending;',
          "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
          '  const frame = JSON.parse(line);',
          '  const reply = (result) => emit({ id: frame.id, result });',
          "  if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });",
          "  if (frame.method === 'session/new') {",
          "    require('node:fs').writeFileSync(require('node:path').join(frame.params.cwd, 'session-new-received'),",
          "      frame.params.mcpServers[0]?.name ?? 'missing');",
          '  }',
          "  if (frame.method === 'session/load') {",
          "    if (frame.params.sessionId !== 'desktop-native' || frame.params.mcpServers[0]?.name !== 'fixture') process.exit(4);",
          "    reply({ sessionId: 'desktop-native' });",
          '  }',
          "  if (frame.method === 'session/prompt') {",
          "    if (frame.params.prompt[0]?.text !== 'harmless fixture prompt') process.exit(5);",
          '    pending = frame.id;',
          "    emit({ id: 'fixture-permission', method: 'session/request_permission', params: { sessionId: 'desktop-native',",
          "      toolCall: { title: 'Fixture read' }, options: [{ name: 'Proceed', optionId: 'allow', kind: 'allow_once' }] } });",
          '  }',
          "  if (frame.id === 'fixture-permission') {",
          '    const text = frame.result?.outcome?.optionId ?? "cancelled";',
          "    emit({ method: 'session/update', params: { sessionId: 'desktop-native', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });",
          "    emit({ id: pending, result: { stopReason: 'end_turn' } });",
          '  }',
          '});',
        ].join('\n'),
      ),
      writeFile(metadata, JSON.stringify({ desktopVersion: '0.2.3-alpha.2' })),
      writeFile(
        command,
        [
          '@echo off',
          'setlocal DisableDelayedExpansion',
          'set "ELECTRON_RUN_AS_NODE=1"',
          '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
          'exit /b %errorlevel%',
        ].join('\n'),
      ),
    ]);
    const config = { command, startupArgs: ['--profile', 'acp', '--patch', patch], transport: 'stdio' as const };
    assert.equal(dshDesktopL0Compatibility(command, config.startupArgs)?.supported, true);
    const catId = 'dsh-desktop-fixture';
    await writeFile(
      join(root, 'cat-template.json'),
      JSON.stringify({ breeds: [{ variants: [{ catId, acp: config }] }] }),
    );
    const actor = {
      action: 'openSession' as const,
      activationSignal: activation.signal,
      catId,
      pluginId: 'official.agent-dsh',
      contributionId: 'dsh',
      pluginInstanceId: 'fixture',
      packageDigest: dshCliArchiveDigest,
      packageProvenance: {
        kind: 'catalog' as const,
        catalogId: 'official.agent-dsh',
        packageName: '@clowder-ai/agent-dsh',
      },
      packageRoot,
    };
    const hostOptions = {
      auditContext: { userId: 'operator', threadId: 'thread', catId, invocationId: 'turn' },
      executionPreferences: {
        clientId: 'acp' as const,
        carrier: 'acp' as const,
        model: '',
        effort: '',
        nativeAuthentication: true,
      },
      registeredAcpLaunch: { projectRoot: root, config, environment: { DSH_HOME: home } },
    };
    const scope = { sessionId: 'host', cwd: root, instructions: 'fixture identity' };
    const approval = grantAgentAdapterNativeRuntime({
      ...actor,
      hostSession: {
        ...scope,
        hostOptions: {
          ...hostOptions,
          registeredAcpLaunch: { ...hostOptions.registeredAcpLaunch, executionApproval: 'ask_user' },
        },
      },
    });
    assert.ok(approval?.acp, 'ask_user must enter the owner-scoped broker');
    const managedMcp = grantAgentAdapterNativeRuntime({
      ...actor,
      hostSession: {
        ...scope,
        hostOptions: {
          ...hostOptions,
          frozenAcpMcpServers: [{ name: 'fixture', command: process.execPath, args: [], env: [] }],
        },
      },
    });
    assert.ok(managedMcp?.acp, 'only the Host ACP broker can attach frozen MCP credentials');
    assert.equal(grantAgentAdapterNativeRuntime({ ...actor, hostSession: { ...scope, hostOptions } })?.acp, undefined);
    const approvals = [];
    const options = {
      ...hostOptions,
      registeredAcpLaunch: { ...hostOptions.registeredAcpLaunch, executionApproval: 'ask_user' as const },
      frozenAcpMcpServers: [{ name: 'fixture', command: process.execPath, args: [], env: [] }],
      runtimeInteractionPort: {
        async request(input) {
          approvals.push(input);
          return { kind: 'decision' as const, decisionId: 'option-0' };
        },
      },
    };
    const opened = grantAgentAdapterNativeRuntime({
      ...actor,
      hostSession: { ...scope, hostOptions: options, resumeNativeSessionId: 'desktop-native' },
    });
    assert.ok(opened?.acp);
    const signal = AbortSignal.timeout(35_000);
    try {
      const binding = await opened.acp.open({ hostSessionId: 'host', resumeNativeSessionId: 'desktop-native' }, signal);
      assert.deepEqual(binding, { ok: true, nativeSessionId: 'desktop-native' });
      const turn = grantAgentAdapterNativeRuntime({
        ...actor,
        action: 'startTurn',
        hostSession: {
          ...scope,
          hostOptions: options,
          nativeSessionId: 'desktop-native',
          prompt: 'harmless fixture prompt',
        },
      });
      assert.ok(turn?.acp);
      const events = await Array.fromAsync(
        await turn.acp.prompt({ hostSessionId: 'host', prompt: 'harmless fixture prompt' }, signal),
      );
      assert.ok(events.some((event) => event.kind === 'update' && event.update.update.content?.text === 'allow'));
      assert.equal(approvals.length, 1);
      assert.deepEqual(approvals[0].owner, options.auditContext);
      const noApprovalAuthority = grantAgentAdapterNativeRuntime({
        ...actor,
        action: 'startTurn',
        hostSession: {
          ...scope,
          hostOptions: {
            ...options,
            runtimeInteractionPort: undefined,
            auditContext: { ...options.auditContext, invocationId: 'next-turn' },
          },
          nativeSessionId: 'desktop-native',
          prompt: 'harmless fixture prompt',
        },
      });
      assert.ok(noApprovalAuthority?.acp);
      const second = await Array.fromAsync(
        await noApprovalAuthority.acp.prompt(
          {
            hostSessionId: 'host',
            prompt: 'harmless fixture prompt',
          },
          signal,
        ),
      );
      assert.ok(second.some((event) => event.kind === 'update' && event.update.update.content?.text === 'cancelled'));
      assert.equal(approvals.length, 1);
    } finally {
      const release = grantAgentAdapterNativeRuntime({ ...actor, action: 'release', hostSession: scope });
      await release?.acp?.release('host');
    }

    const parkedExecution = {
      ...options.auditContext,
      executionId: 'parked-execution',
      invocationId: 'parked-turn',
    };
    const jobScope = await createWindowsProviderHostScope({ execution: parkedExecution, dataDir: root });
    const stop = new AbortController();
    const parkedSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(35_000)]);
    const parked = bindWindowsProviderHostScope(async function* () {
      const grant = grantAgentAdapterNativeRuntime({
        ...actor,
        hostSession: {
          ...scope,
          sessionId: 'parked-host',
          hostOptions: { ...options, auditContext: parkedExecution },
        },
      });
      assert.ok(grant?.acp);
      yield await grant.acp.open({ hostSessionId: 'parked-host' }, parkedSignal);
    }, jobScope);
    const pending = parked.next();
    void pending.catch(() => {});
    try {
      const marker = join(root, 'session-new-received');
      const deadline = Date.now() + 15_000;
      let overlay: string | undefined;
      while (!overlay && Date.now() < deadline) {
        overlay = await readFile(marker, 'utf8').catch(() => undefined);
        if (!overlay) await delay(50);
      }
      assert.equal(overlay, 'fixture', 'Desktop child must reach session/new with the granted MCP overlay');
      const { records } = await readWindowsJobOwnerRecords(root);
      assert.deepEqual(
        records.filter((record) => record.controller?.pid === process.pid).map((record) => record.jobName),
        await readWindowsJobNamesLinkedTo(parkedExecution.invocationId, root),
        'every provider Job for the parked Desktop launch must be linked to the original turn',
      );
      stop.abort(new Error('operator_stop'));
      await assert.rejects(pending, /operator_stop/u);
      assert.equal(await jobScope.close(), true);
      assert.equal(
        (await readWindowsJobNamesLinkedTo(parkedExecution.invocationId, root))?.length,
        1,
        'durable ownership must remain until the terminal settlement consumes it',
      );
    } finally {
      stop.abort(new Error('test_cleanup'));
      await pending.catch(() => {});
      if (await jobScope.close()) jobScope.clearEvidence();
    }
  },
);
