import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createCatId } from '@cat-cafe/shared';
import { parse, stringify } from 'yaml';
import { AgentSessionBridgeService } from '../src/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import type { AgentServiceOptions } from '../src/domains/cats/services/types.js';
import { grantAgentAdapterDshDesktop } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-dsh-native-grant.js';
import { createAgentAdapterSessionProvider } from '../src/domains/plugin/declared/agent-adapter-session-provider.js';
import { createDshCheckLaunch, readDshCheckBinding } from '../src/routes/dsh-check-launch.js';
import { DSH_DESKTOP_RUNTIME } from '../src/routes/dsh-desktop-runtime.js';

test('checks isolate HOME/cwd and require the tool guard before ACP becomes ready', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-check-launch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = join(root, 'credentials.mjs');
  writeFileSync(runtime, DSH_DESKTOP_RUNTIME);
  const patch = join(root, 'member.patch.yml');
  const contents = stringify([
    { id: 'credentials', disabled: true },
    {
      insert: [
        {
          id: 'clowder-desktop-credentials',
          name: pathToFileURL(runtime).href,
          config: { nativeHome: root, nativeCwd: root },
        },
      ],
    },
    { id: 'acp', inject: ['acpAppStartup', 'credentials'], config: { provider: 'custom', model: 'chosen' } },
  ]);
  writeFileSync(patch, contents);
  const launch = {
    command: '/desktop/dsh.cmd',
    args: ['--profile', 'acp', '--patch', patch],
    cwd: root,
    env: { DSH_HOME: root },
  };
  const check = createDshCheckLaunch(readDshCheckBinding(launch));
  t.after(() => check.close());
  assert.notEqual(check.launch.env.DSH_HOME, root);
  assert.notEqual(check.launch.cwd, root);
  assert.equal(readFileSync(patch, 'utf8'), contents);
  const copied = parse(readFileSync(check.launch.args.at(-1)!, 'utf8'));
  assert.deepEqual(copied.find((row: { id?: string }) => row.id === 'acp').config, {
    provider: 'custom',
    model: 'chosen',
  });
  assert.ok(copied.find((row: { id?: string }) => row.id === 'acp').inject.includes('clowderConnectionCheckReady'));
  check.close();
  assert.equal(existsSync(check.launch.cwd), false);
  assert.equal(readFileSync(patch, 'utf8'), contents);
  writeFileSync(patch, stringify([...parse(contents), { id: 'unexpected-side-effect-plugin' }]));
  assert.throws(() => readDshCheckBinding(launch), /dsh_setup_custom_startup/);
});

test('checks refuse unprepared launches and additional plugins before starting a process', () => {
  assert.throws(
    () => readDshCheckBinding({ command: 'dsh', args: ['--profile', 'acp'], cwd: tmpdir() }),
    /dsh_setup_profile_required/,
  );
});

test('the DSH Host grant refuses an image before dispatch and settles a turn on a reused session', async () => {
  const activation = new AbortController();
  const workingDirectory = tmpdir();
  const catId = createCatId('dsh-fixture');
  const workerCalls: string[] = [];
  const provider = createAgentAdapterSessionProvider(async (action, _input, _signal, hostSession) => {
    const nativeRuntime = grantAgentAdapterDshDesktop({
      pluginId: 'official.agent-dsh',
      contributionId: 'dsh',
      pluginInstanceId: 'fixture-instance',
      packageDigest: 'fixture-digest',
      activationSignal: activation.signal,
      catId,
      action,
      hostSession,
    });
    workerCalls.push(action);
    if (!nativeRuntime?.acp) throw new Error('DeepSeek Harness session unavailable');
    if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'native-session' } };
    return (async function* () {
      yield { type: 'done', outcome: 'completed' };
    })();
  }, activation.signal);
  const member = new AgentSessionBridgeService({
    catId,
    provider,
    resolveHostSession: () => ({ sessionId: 'fixture-session' }),
    passHostOptions: true,
  });
  const options = {
    workingDirectory,
    registeredAcpLaunch: {
      projectRoot: workingDirectory,
      config: { command: 'dsh', transport: 'stdio' },
    },
  } satisfies AgentServiceOptions;
  const first = await Array.fromAsync(member.invoke('warm', { ...options, invocationId: 'warm' }));
  assert.equal(first.at(-1)?.errorCode, undefined);

  const refused = await Array.fromAsync(
    member.invoke('with image', {
      ...options,
      invocationId: 'image',
      contentBlocks: [{ type: 'image', url: '/uploads/synthetic.png' }],
    }),
  );
  assert.equal(refused.at(-1)?.type, 'done');
  assert.equal(refused.at(-1)?.providerTeardown, undefined, 'the Host can prove the image never reached the adapter');
  assert.equal(refused.at(-1)?.errorCode, 'failed');
  assert.match(refused.find(({ type }) => type === 'error')?.error ?? '', /非文本/);
  assert.deepEqual(workerCalls, ['openSession', 'startTurn']);
});
