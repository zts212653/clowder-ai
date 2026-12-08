import assert from 'node:assert/strict';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { HostProviderLaunchRejected } from '../../../dist/domains/cats/services/agents/session-contract/types.js';
import { createAgentLaunchHome } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { bundledAgentRegistry } from '../../helpers/bundled-agent-registry.js';

const agy = { pluginId: 'official.agent-agy', contributionId: 'agy' };
const dsh = { pluginId: 'official.agent-dsh', contributionId: 'dsh' };
const oldNative = '27eec921-7770-4dee-8b5b-ac418a8379f0';
const savedResume = { nativeSessionId: oldNative, onUnavailable: 'start_new' };
const exactResume = { nativeSessionId: oldNative, onUnavailable: 'fail' };

async function fixture(t, ref, { originalAvailable = false, bound = true, localArchive = false } = {}) {
  const root = await realpath(await createAgentLaunchHome());
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  if (ref === dsh) {
    const previousDataRoot = process.env.CAT_CAFE_DATA_DIR;
    process.env.CAT_CAFE_DATA_DIR = root;
    t.after(() => {
      if (previousDataRoot === undefined) delete process.env.CAT_CAFE_DATA_DIR;
      else process.env.CAT_CAFE_DATA_DIR = previousDataRoot;
    });
  }

  const catId = `fixture-${ref.contributionId}-${basename(root)}`;
  let bootstrapRoot = join(root, 'bootstrap');
  if (ref === dsh && process.platform === 'win32') {
    // The strict ACP bootstrap checks all ancestors, including the runner's TEMP.
    bootstrapRoot = await createAgentLaunchHome(parse(root).root);
    t.after(() => rm(bootstrapRoot, { recursive: true, force: true }));
  }
  const registration = {
    projectRoot: root,
    config: { command: process.execPath, startupArgs: [], transport: 'stdio', bootstrapRoot },
  };
  const configurationTemplatePath = join(root, 'cat-template.json');
  const template = { breeds: [{ variants: [{ catId, acp: registration.config }] }] };
  await writeFile(configurationTemplatePath, JSON.stringify(template));
  catRegistry.register(
    catId,
    {
      id: catId,
      clientId: ref === agy ? 'google' : 'acp',
      carrier: 'acp',
      configurationSource: 'native_tool',
      agentProvider: bound ? `plugin:${ref.pluginId}/${ref.contributionId}` : 'plugin:official.agent-dsh/dsh',
      agyProfile: { homeRoot: join(root, 'profiles'), enabled: true, carrier: 'acp' },
    },
    { configurationTemplatePath },
  );

  const attempts = [];
  const coordinates = [];
  const registry = bundledAgentRegistry({
    ref,
    pluginInstanceId: 'fixture-instance',
    lifetime: t.signal,
    shipped: true,
    localArchive,
    async invoke(_instance, action, input, { nativeRuntime, signal }) {
      if (action === 'describe') {
        return { title: ref.contributionId, input: { readReceipt: true, completionReceipt: true, inspect: true } };
      }
      assert.equal(action, 'openSession');
      assert.equal(typeof nativeRuntime?.openProcess, 'function', 'the bundled plan grants the Worker a process port');
      attempts.push(input.resume);
      if (ref === agy) {
        const prepared = await nativeRuntime.prepare({ hostSessionId: input.sessionId }, signal);
        assert.equal(prepared.carrier, 'acp');
        assert.equal(prepared.cwd, cwd);
        coordinates.push(prepared.nativeSessionId);
      }
      if (input.resume && !originalAvailable)
        return { ok: false, code: 'resume_unavailable', reason: 'Legacy state is unavailable' };
      return { ok: true, binding: { state: 'bound', nativeSessionId: input.resume?.nativeSessionId ?? 'fresh' } };
    },
  });
  const provider = registry.resolve(ref, { catId });
  const service = provider && new RegisteredSessionAgentService({ catId, ref, registry }).forInvocation();
  const request = { sessionId: 'host-fixture', cwd, instructions: 'fixture role', resume: savedResume };
  return { provider, service, signal: t.signal, attempts, coordinates, request, registration };
}

test('the pinned invocation service retains the approved adapter resume policies', async (t) => {
  const { service: agyService } = await fixture(t, agy);
  const { service: dshService, registration } = await fixture(t, dsh);
  assert.equal(agyService.requiresExactSavedResume({}), true);
  assert.equal(dshService.requiresExactSavedResume({}), true);
  assert.equal(dshService.requiresExactSavedResume({ registeredAcpLaunch: registration }), true);
});

test('official AGY retains the saved native ID when legacy state cannot be admitted', async (t) => {
  const { provider, signal, attempts, request } = await fixture(t, agy);
  const result = await provider.openSession(request, signal);
  assert.deepEqual(attempts, [exactResume]);
  assert.deepEqual(result, { ok: false, code: 'resume_unavailable', reason: 'Legacy state is unavailable' });
});

test('official AGY accepts the original ID and keeps the fresh-session path available', async (t) => {
  const { provider, signal, attempts, request } = await fixture(t, agy, { originalAvailable: true });
  const result = await provider.openSession(request, signal);
  assert.equal(result.binding.nativeSessionId, oldNative);
  assert.deepEqual(attempts, [exactResume]);
  const fresh = await provider.openSession({ ...request, sessionId: 'fresh-host', resume: undefined }, signal);
  assert.equal(fresh.binding.nativeSessionId, 'fresh');
  assert.equal(attempts.at(-1), undefined);
});

test('an AGY local archive cannot register the reserved official provider', async (t) => {
  const { provider, attempts } = await fixture(t, agy, { localArchive: true });
  assert.equal(provider, undefined);
  assert.deepEqual(attempts, []);
});

test('signed DSH requires its registered ACP launcher and never replaces a missing saved ID', async (t) => {
  const { provider, signal, attempts, request, registration } = await fixture(t, dsh);
  await assert.rejects(
    provider.openSession(request, signal),
    (error) =>
      error instanceof HostProviderLaunchRejected && error.message === 'The registered ACP launcher is unavailable',
  );
  assert.deepEqual(attempts, []);
  const result = await provider.openSession({ ...request, hostOptions: { registeredAcpLaunch: registration } }, signal);
  assert.deepEqual(attempts, [exactResume]);
  assert.equal(result.code, 'resume_unavailable');
});

test('the paired AGY archive never receives an open request without its native grant', async (t) => {
  const { provider, signal, attempts, request } = await fixture(t, agy, { bound: false });
  await assert.rejects(provider.openSession(request, signal), HostProviderLaunchRejected);
  assert.deepEqual(attempts, []);
});

test('the paired AGY archive receives its original native identity with a granted port', async (t) => {
  const { provider, signal, attempts, coordinates, request } = await fixture(t, agy, { originalAvailable: true });
  const opened = await provider.openSession(request, signal);
  assert.equal(opened.binding.nativeSessionId, oldNative);
  assert.deepEqual(attempts, [exactResume]);
  assert.deepEqual(coordinates, [oldNative]);
});
