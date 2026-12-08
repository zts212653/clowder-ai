import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectDshNativeLaunch } from '../src/config/native-accounts/dsh-installation.js';
import { resolveAcpBootstrap } from '../src/domains/cats/services/agents/providers/acp/bootstrap/acp-bootstrap-context.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../src/domains/plugin/bundled-package-index.js';
import { grantAgentAdapterNativeRuntime as grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-native-grant.js';

const catId = 'dsh-cli-parity';
const nativeId = 'expected-native-session';
const seenMcp = { name: 'fixture-only', command: process.execPath, args: [], env: [] };
const initialPrompt = 'request harmless permission';
const harness = [
  "const readline = require('node:readline');",
  "const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');",
  'let pending;',
  "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
  '  const frame = JSON.parse(line);',
  '  const reply = (result) => emit({ id: frame.id, result });',
  "  if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });",
  "  if (frame.method === 'session/load' || frame.method === 'session/new') {",
  "    if (frame.params.mcpServers[0]?.name !== 'fixture-only') process.exit(4);",
  "    if (frame.method === 'session/load' && frame.params.sessionId !== 'expected-native-session') process.exit(5);",
  "    reply({ sessionId: 'expected-native-session' });",
  '  }',
  "  if (frame.method === 'session/prompt') {",
  '    pending = frame.id;',
  '    const sessionId = frame.params.sessionId;',
  "    const options = [{ optionId: 'allow', name: 'Proceed', kind: 'allow_once' },",
  "      { optionId: 'deny', name: 'Decline', kind: 'reject_once' }];",
  "    emit({ id: 'server-foreign', method: 'session/request_permission', params: { sessionId: 'other', options } });",
  "    emit({ id: 'server-local', method: 'session/request_permission', params: {",
  "      sessionId, options, toolCall: { title: 'Fixture approval', rawInput: { harmless: true } },",
  '    } });',
  '  }',
  "  if (frame.id === 'server-foreign' && frame.result.outcome.outcome !== 'cancelled') process.exit(6);",
  "  if (frame.id === 'server-local') {",
  "    const text = frame.result.outcome.optionId ?? 'cancelled';",
  "    emit({ method: 'session/update', params: { sessionId: 'expected-native-session',",
  "      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });",
  "    emit({ id: pending, result: { stopReason: 'end_turn' } });",
  '  }',
  '});',
].join('\n');

test('saved DSH CLI uses the admitted ACP port, exact native history and only the owner-approved permission', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cli-parity-'));
  const workspace = join(root, 'workspace');
  const packageRoot = join(root, 'node_modules', '@deepseek-ai', 'dsh');
  const script = join(packageRoot, 'lib', 'bin.js');
  const activation = new AbortController();
  let release: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await release?.();
    } finally {
      activation.abort();
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(packageRoot, 'lib'), { recursive: true });
  await mkdir(workspace);
  await writeFile(
    join(packageRoot, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-rc.2' }),
  );
  await writeFile(script, harness);
  const config = {
    command: process.execPath,
    startupArgs: [script, '--profile', 'acp'],
    transport: 'stdio',
    mcpWhitelist: ['fixture-only'],
    bootstrapRoot: join(root, 'acp-bootstrap'),
  };
  const saved = { projectRoot: root, config, executionApproval: 'ask_user' };
  const bootstrap = resolveAcpBootstrap(root, catId, config, '');
  assert.ok(inspectDshNativeLaunch({ ...bootstrap, env: {} }), JSON.stringify(bootstrap));
  const template = join(root, 'cat-template.json');
  await writeFile(template, JSON.stringify({ breeds: [{ variants: [{ catId, acp: config }] }] }));
  const approvals = [];
  const options = {
    registeredAcpLaunch: saved,
    executionPreferences: { clientId: 'acp', carrier: 'acp', model: '', effort: '' },
    auditContext: { userId: 'owner', threadId: 'thread', catId, invocationId: 'turn' },
    frozenAcpMcpServers: [seenMcp],
    workingDirectory: workspace,
    runtimeInteractionPort: {
      async request(input) {
        approvals.push(input);
        return { kind: 'decision', decisionId: 'option-0' };
      },
    },
  };
  const args = {
    pluginId: 'official.agent-dsh',
    contributionId: 'dsh',
    pluginInstanceId: 'dsh-test',
    catId,
    activationSignal: activation.signal,
    packageDigest: BUNDLED_PACKAGE_ARCHIVES['official.agent-dsh'].packageDigest,
    packageProvenance: {
      kind: 'catalog' as const,
      catalogId: 'official.agent-dsh',
      packageName: '@clowder-ai/agent-dsh',
    },
  };
  const scope = { sessionId: 'host', cwd: workspace, instructions: 'Fixture identity', hostOptions: options };
  const signal = AbortSignal.timeout(30_000);
  for (const untrusted of [
    { ...args, packageDigest: 'sha512-unverified-dsh-fixture' },
    { ...args, packageProvenance: { kind: 'local-archive' as const, packageName: args.packageProvenance.packageName } },
  ]) {
    assert.equal(grant({ ...untrusted, action: 'openSession', hostSession: scope }), undefined);
  }
  const oldScopedPolicy = {
    mode: 'plugin_native' as const,
    pluginInstanceId: 'fixture-instance',
    contributionId: 'fixture-member',
    memberSession: { sessionId: 'scoped-session', generation: 1, executionId: 'fixture-turn' },
  };
  assert.equal(
    grant({
      ...args,
      action: 'openSession',
      hostSession: { ...scope, hostOptions: { ...options, toolExecutionPolicy: oldScopedPolicy } },
    }),
    undefined,
    'the official DSH Worker grant must not admit the retired scoped-member launch',
  );
  const open = grant({ ...args, action: 'openSession', hostSession: { ...scope, resumeNativeSessionId: nativeId } });
  assert.ok(open?.acp);
  assert.deepEqual(await open.acp.open({ hostSessionId: 'host', resumeNativeSessionId: nativeId }, signal), {
    ok: true,
    nativeSessionId: nativeId,
  });
  release = () => grant({ ...args, action: 'release', hostSession: scope }).acp.release('host');
  const turn = grant({
    ...args,
    action: 'startTurn',
    hostSession: { ...scope, nativeSessionId: nativeId, prompt: initialPrompt },
  });
  const events = await Array.fromAsync(await turn.acp.prompt({ hostSessionId: 'host', prompt: initialPrompt }, signal));
  assert.ok(events.some((event) => event.kind === 'update' && event.update.update.content.text === 'allow'));
  assert.equal(approvals.length, 1);
  assert.deepEqual(approvals[0].owner, options.auditContext);
  assert.equal(approvals[0].provider.requestId, 'server-local');
  await writeFile(
    template,
    JSON.stringify({
      breeds: [{ variants: [{ catId, acp: { ...config, startupArgs: [script, '--profile', 'different'] } }] }],
    }),
  );
  const stale = grant({
    ...args,
    action: 'startTurn',
    hostSession: { ...scope, nativeSessionId: nativeId, prompt: initialPrompt },
  });
  await assert.rejects(stale.acp.prompt({ hostSessionId: 'host', prompt: initialPrompt }, signal), /saved|changed/);
});
