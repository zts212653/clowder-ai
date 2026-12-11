import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { stringify } from 'yaml';
import { getResolvedCats } from '../../dist/config/resolved-cats.js';
import { freezeExecutionAccountBinding } from '../../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { resolveMemberSessionRef } from '../../dist/domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import {
  RegisteredSessionAgentService,
  selectSessionAgentService,
} from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../dist/domains/plugin/bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../dist/domains/plugin/bundled-plugin-definitions.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/index.js';
import { registerAgentAccessRoutes } from '../../dist/routes/agent-adapters/agent-access-routes.js';
import { createAgentRoleWrite } from '../../dist/routes/agent-adapters/member-role-routes.js';
import { catsRoutes } from '../../dist/routes/cats.js';
import { prepareDshDesktopSetup, readDshDesktopSetup } from '../../dist/routes/dsh-desktop-setup.js';
import { readWindowsJobNamesLinkedTo } from '../../dist/utils/windows-job-execution-links.js';
import { queryWindowsJobStopEvidence, readWindowsJobOwnerRecords } from '../../dist/utils/windows-job-owner.js';
import {
  createWindowsProviderHostScope,
  withWindowsProviderHostScope,
} from '../../dist/utils/windows-provider-host.js';

const archive = process.env.CLOWDER_DSH_CANDIDATE_ARCHIVE;
const desktop = process.env.CLOWDER_DSH_TEST_DESKTOP_ROOT;
const ref = { pluginId: 'official.agent-dsh', contributionId: 'dsh' };

test(
  'saved DSH Desktop member uses the default catalog grant through resume and cancellation',
  {
    skip: process.platform !== 'win32' || !archive || !desktop,
    timeout: 240_000,
  },
  async (t) => {
    const { desktopVersion } = JSON.parse(
      await readFile(join(desktop, 'resources/runtime/primary-runtime/runtime.json'), 'utf8'),
    );
    assert.ok(['0.2.3-alpha.2', '0.2.2-rc.5'].includes(desktopVersion));
    t.diagnostic('DSH Desktop ' + desktopVersion);

    const registry = new SessionImplementationRegistry();
    const temp = resolve(tmpdir());
    const volume = parse(temp).root;
    assert.equal(parse(resolve(desktop)).root.toLowerCase(), volume.toLowerCase(), 'use a TEMP on the Desktop volume');
    const root = await mkdtemp(join(temp, 'dsh-default-grant-'));
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot: root,
      agentSessionImplementations: registry,
      messageStore: new MessageStore(),
    });
    t.after(async () => {
      await runtime.shutdown();
      assert.equal(dirname(root), temp);
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 });
    });
    const workspace = join(root, 'workspace');
    const nativeHome = join(root, 'fixture-desktop-home');
    const nativeCwd = join(nativeHome, 'profiles', 'desktop');
    // The audited ACP bootstrap requires both a private directory and trusted ancestors.
    const bootstrapRoot = join(volume, `cat-cafe-acp-h9-fixture-${randomUUID()}`);
    t.after(async () => {
      assert.equal(dirname(bootstrapRoot), volume);
      await rm(bootstrapRoot, { recursive: true, force: true, maxRetries: 3 });
    });
    const template = join(root, 'cat-template.json');
    await mkdir(nativeCwd, { recursive: true });
    await mkdir(workspace);
    await writeFile(template, JSON.stringify({ version: 1, breeds: [], roleTemplates: [] }));
    for (const [key, value] of [
      ['CAT_CAFE_CONFIG_ROOT', root],
      ['CAT_TEMPLATE_PATH', template],
      ['CAT_CAFE_DATA_DIR', join(root, 'state')],
      ['CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT', bootstrapRoot],
    ]) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }

    const requests = [];
    const nativeJobs = [];
    const stateDirectory = join(root, 'state');
    const waiting = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const model = createServer(async (request, response) => {
      if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
        response.writeHead(404).end();
        return;
      }
      if (request.headers.authorization !== 'Bearer isolated-dsh-key') {
        response.writeHead(401).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
      requests.push(body);
      const turn = requests.length;
      const invocationId = ['first', 'resumed', 'cancelled', 'after-cancel'][turn - 1];
      const names = await readWindowsJobNamesLinkedTo(invocationId, stateDirectory);
      const linked = (await readWindowsJobOwnerRecords(stateDirectory)).records.filter(({ jobName }) =>
        names?.includes(jobName),
      );
      const outcomes = await Promise.all(
        linked.map(async (record) => ({ record, evidence: await queryWindowsJobStopEvidence(record) })),
      );
      nativeJobs.push(outcomes.find(({ evidence }) => evidence.verdict === 'present' && evidence.activeProcesses >= 2));
      const chunk = { id: 'fixture-' + turn, object: 'chat.completion.chunk', created: 1, model: body.model };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const output = turn === 3 ? 'DSH_CANCEL_PREFIX' : 'DSH_DEFAULT_REPLY_' + turn;
      response.write(
        'data: ' +
          JSON.stringify({
            ...chunk,
            choices: [{ index: 0, delta: { role: 'assistant', content: output }, finish_reason: null }],
          }) +
          '\n\n',
      );
      if (turn === 3) {
        response.once('close', disconnected.resolve);
        waiting.resolve();
        return;
      }
      response.write(
        'data: ' +
          JSON.stringify({
            ...chunk,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }) +
          '\n\n',
      );
      response.end('data: [DONE]\n\n');
    });
    await new Promise((done) => model.listen(0, '127.0.0.1', done));
    t.after(
      () =>
        new Promise((done) => {
          model.close(done);
          model.closeAllConnections();
        }),
    );
    await writeFile(
      join(nativeCwd, 'package.json'),
      JSON.stringify({
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
      }),
    );
    await writeFile(
      join(nativeCwd, 'cordis.patch.yml'),
      stringify([
        { id: 'llm-deepseek', disabled: true },
        {
          id: 'llm-pi-ai',
          config: {
            providers: {
              fixture: {
                api: 'openai-completions',
                baseURL: 'http://127.0.0.1:' + model.address().port + '/v1',
                apiKeyEnv: 'DSH_DEFAULT_GRANT_FIXTURE',
                reasoning: 'high',
                compat: { supportsReasoningEffort: true },
                models: ['selected-model', 'override-model'].map((id) => ({
                  id,
                  contextWindow: 131072,
                  maxTokens: 2048,
                  reasoningEfforts: { low: 'low', high: 'high' },
                })),
              },
            },
          },
        },
      ]),
    );
    await writeFile(join(nativeHome, '.credentials.yaml'), 'DSH_DEFAULT_GRANT_FIXTURE: isolated-dsh-key\n', {
      mode: 0o600,
    });

    const command = join(desktop, 'resources/runtime/cli/bin/dsh.cmd');
    const source = { command, cwd: root, nativeHome, nativeCwd };
    const inspected = await readDshDesktopSetup(source);
    const prepared = await prepareDshDesktopSetup(source, inspected.view.revision, 'fixture', 'selected-model');

    const bytes = await readFile(archive);
    const definition = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === ref.pluginId);
    assert.ok(definition);
    const { catalogId, manifest, producer } = definition;
    const { archiveUrl, packageDigest } = BUNDLED_PACKAGE_ARCHIVES[catalogId];
    assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), packageDigest);
    const entry = {
      catalogId,
      packageName: producer.packageName,
      version: manifest.version,
      pluginId: ref.pluginId,
      distribution: 'bundled',
      bundledFormat: 'archive',
      archiveUrl,
      packageDigest,
    };
    const { manager } = createPluginManagerRuntimeComposition({
      runtime,
      catalogManifests: [manifest],
      catalogProvider: { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: 0 }) },
      fetchOfficialArchive: async () => bytes,
      threads: { get: () => null },
    });
    const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'owner-user';
    const app = Fastify();
    t.after(() => app.close());
    app.addHook('preHandler', async (request) => {
      request.sessionUserId = owner;
    });
    const { dshDesktopOnboardingOwned } = registerAgentAccessRoutes(app, {
      inventory: runtime.inventoryStore,
      agentAdaptersV2: runtime.agentAdaptersV2,
      findDshDesktop: async () => ({
        command,
        startupArgs: ['--profile', 'acp'],
        state: { status: 'ready', version: desktopVersion },
      }),
    });
    await app.register(catsRoutes, {
      agentRoleWrite: createAgentRoleWrite(
        runtime.inventoryStore,
        { isDeclaredAgentProviderAvailable: (ref) => registry.has(ref) },
        dshDesktopOnboardingOwned,
      ),
    });

    const catId = 'dsh-fixture';
    const request = {
      url: '/api/cats',
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:3004', 'X-Cat-Cafe-User': owner },
    };
    const payload = {
      catId,
      name: 'DSH fixture',
      displayName: 'DSH fixture',
      avatar: '/fixture.png',
      color: { primary: '#123456', secondary: '#abcdef' },
      mentionPatterns: ['@dsh-fixture'],
      roleDescription: 'DSH_DEFAULT_ROLE',
      personality: '',
      clientId: 'acp',
      carrier: 'acp',
      configurationSource: 'native_tool',
      defaultModel: JSON.stringify(['fixture', 'selected-model']),
      mcpSupport: false,
      env: prepared.launch.env,
      acp: { command, startupArgs: prepared.launch.args, transport: 'stdio' },
    };
    await manager.install({
      source: { kind: 'catalog', catalogId: entry.catalogId },
      expectedVersion: entry.version,
      expectedDigest: entry.packageDigest,
    });
    const { plugin } = await manager.get(ref.pluginId);
    await manager.setEnabled(ref.pluginId, { enabled: true, expectedRevision: plugin.lifecycleRevision });

    const created = await app.inject({
      ...request,
      method: 'POST',
      payload: { ...payload, agentProvider: 'plugin:official.agent-dsh/dsh' },
    });
    assert.equal(created.statusCode, 201, created.payload);
    const readBack = async () => {
      const response = await app.inject(request);
      assert.equal(response.statusCode, 200, response.payload);
      const { cats } = response.json();
      const saved = cats.find(({ id }) => id === catId);
      assert.equal(saved.agentProvider, 'plugin:official.agent-dsh/dsh');
      assert.equal(saved.defaultModel, JSON.stringify(['fixture', 'selected-model']));
    };
    await readBack();

    const catConfig = getResolvedCats(root)[catId];
    assert.deepEqual(resolveMemberSessionRef(catConfig.agentProvider, undefined), ref);
    const binding = freezeExecutionAccountBinding({
      catId,
      catConfig,
      workspace: { workingDirectory: workspace, usesDefaultWorkspace: false },
    });
    assert.equal(binding.executionAccount, undefined);
    const member = selectSessionAgentService(
      resolveMemberSessionRef(catConfig.agentProvider, undefined),
      (selected) =>
        new RegisteredSessionAgentService({
          catId,
          ref: selected,
          registry,
          resolveInstructions: async () => catConfig.roleDescription,
        }),
      () => assert.fail('Saved DSH member must not start the legacy ACP implementation'),
    );
    t.after(() => member.releaseAll('fixture_cleanup'));
    const preparedInputs = [];
    const options = {
      hostSessionId: 'isolated-dsh-member',
      workingDirectory: workspace,
      registeredAcpLaunch: binding.registeredAcpLaunch,
      executionPreferences: binding.executionPreferences,
      signal: t.signal,
      async beforeProviderLaunch(input) {
        assert.ok(input.nativeInstructions.some(({ body }) => body.includes('clowder-l0:')));
        assert.equal(preparedInputs.length, requests.length);
        preparedInputs.push(input.message.body);
      },
    };
    const invoke = async (prompt, invocationId, extra = {}) => {
      const auditContext = { invocationId, catId, userId: owner, threadId: 'dsh-fixture-thread' };
      const scope = await createWindowsProviderHostScope({
        execution: { executionId: invocationId, ...auditContext },
        dataDir: stateDirectory,
      });
      try {
        return await withWindowsProviderHostScope(scope, () =>
          Array.fromAsync(member.invoke(prompt, { ...options, invocationId, auditContext, ...extra })),
        );
      } finally {
        assert.equal(await scope.close(), true);
        scope.clearEvidence();
      }
    };
    const assertJobPresent = async (index, invocationId) => {
      const observed = nativeJobs[index];
      assert.ok(observed, 'DSH execution has a linked kernel Job');
      assert.equal(observed.evidence.verdict, 'present', observed.evidence.reason);
      assert.ok(observed.evidence.activeProcesses >= 2, 'the Job owns its host and the Desktop carrier');
      assert.deepEqual(await readWindowsJobNamesLinkedTo(invocationId, stateDirectory), []);
      return observed.record;
    };
    const assertTurn = (events, reply) => {
      assert.equal(events.at(-1)?.errorCode, undefined, events.find(({ type }) => type === 'error')?.error);
      assert.ok(
        events
          .filter(({ type }) => type === 'text')
          .map(({ content }) => content)
          .join('')
          .includes(reply),
      );
      return events.at(-1)?.metadata?.sessionId;
    };
    const declaration = producer.adapterDeclaration.adapters.find(({ id }) => id === ref.contributionId);
    const turnPlan = declaration?.launchPlan?.find(
      ({ action, carrier, executable }) =>
        action === 'startTurn' && carrier === 'acp' && executable.nativeInput?.registeredAcp,
    );
    assert.ok(turnPlan?.frozenStdin?.controlMethods?.includes('setConfiguration'));

    const first = await invoke('DSH_DEFAULT_FIRST', 'first', {
      executionPreferences: {
        ...binding.executionPreferences,
        model: JSON.stringify(['fixture', 'override-model']),
        effort: 'low',
      },
    });
    const nativeId = assertTurn(first, 'DSH_DEFAULT_REPLY_1');
    assert.ok(nativeId);
    assert.deepEqual(preparedInputs, ['DSH_DEFAULT_FIRST']);
    const firstJob = await assertJobPresent(0, 'first');
    await t.test('Release the first turn before resuming', async () => {
      await member.releaseAll('first_reopen');
      assert.equal((await queryWindowsJobStopEvidence(firstJob)).verdict, 'absent');
    });
    const resumed = await invoke('DSH_DEFAULT_RESUMED', 'resumed', {
      sessionId: nativeId,
      executionPreferences: { ...binding.executionPreferences, model: '', effort: '' },
    });
    assert.equal(assertTurn(resumed, 'DSH_DEFAULT_REPLY_2'), nativeId);
    assert.match(JSON.stringify(requests[1].messages), /DSH_DEFAULT_FIRST/);
    assert.match(JSON.stringify(requests[1].messages), /DSH_DEFAULT_REPLY_1/);
    const resumedJob = await assertJobPresent(1, 'resumed');
    assert.notEqual(resumedJob.jobName, firstJob.jobName);
    await member.releaseAll('before_disable');
    assert.equal((await queryWindowsJobStopEvidence(resumedJob)).verdict, 'absent');
    await manager.setEnabled(ref.pluginId, {
      enabled: false,
      expectedRevision: (await manager.get(ref.pluginId)).plugin.lifecycleRevision,
    });
    assert.equal(registry.has(ref), false);
    const disabled = await invoke('Must not run while disabled', 'disabled', { sessionId: nativeId });
    assert.equal(disabled.at(-1)?.errorCode, 'session_implementation_unavailable');
    assert.equal(requests.length, 2);
    await readBack();
    const current = (await manager.get(ref.pluginId)).plugin;
    assert.equal(current.pluginInstanceId, plugin.pluginInstanceId);
    await manager.setEnabled(ref.pluginId, { enabled: true, expectedRevision: current.lifecycleRevision });
    assert.equal(registry.has(ref), true);
    await readBack();

    const malformed = await invoke('Must not send this attachment', 'attachment', {
      sessionId: nativeId,
      contentBlocks: [{ type: 'image', data: 'aW1hZ2U=', mediaType: 'image/png' }],
    });
    const attachmentError = turnPlan.executable.nativeInput.messageImages
      ? /图片附件路径或格式无效/
      : /未声明图片输入能力，图片未发送/;
    assert.match(malformed.find(({ type }) => type === 'error')?.error ?? '', attachmentError);
    assert.equal(requests.length, 2);

    const missing = await invoke('Must not create a replacement', 'missing', { sessionId: randomUUID() });
    assert.ok(missing.at(-1)?.errorCode);
    assert.equal(requests.length, 2);

    const cancel = new AbortController();
    const inFlight = invoke('DSH_DEFAULT_CANCELLED', 'cancelled', { sessionId: nativeId, signal: cancel.signal });
    await Promise.race([waiting.promise, inFlight.then(() => assert.fail('DSH did not reach the held model request'))]);
    assert.equal(requests.length, 3);
    cancel.abort();
    const stopped = await inFlight;
    const cancelledJob = await assertJobPresent(2, 'cancelled');
    assert.equal((await queryWindowsJobStopEvidence(cancelledJob)).verdict, 'absent');
    assert.deepEqual(
      stopped.filter(({ type }) => type === 'done').map(({ errorCode }) => errorCode),
      ['cancelled'],
    );
    await Promise.race([
      disconnected.promise,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Cancelled DSH model request did not close')), 8_000);
        timer.unref();
      }),
    ]);
    const next = await invoke('DSH_DEFAULT_AFTER_CANCEL', 'after-cancel', { sessionId: nativeId });
    const afterCancelText = next.filter(({ type }) => type === 'text').map(({ content }) => content);
    t.diagnostic(JSON.stringify({ nativeId, cancelledTurn: 'cancelled', nextTurn: 'after-cancel', afterCancelText }));
    assert.equal(next.at(-1)?.errorCode, undefined, next.find(({ type }) => type === 'error')?.error);
    assert.equal(next.at(-1)?.metadata?.sessionId, nativeId);
    assert.equal(afterCancelText.join(''), 'DSH_DEFAULT_REPLY_4');
    assert.equal(requests.length, 4);
    const afterCancelHistory = JSON.stringify(requests[3].messages);
    assert.match(afterCancelHistory, /DSH_DEFAULT_FIRST/);
    assert.match(afterCancelHistory, /DSH_DEFAULT_REPLY_1/);
    assert.match(afterCancelHistory, /DSH_DEFAULT_RESUMED/);
    assert.match(afterCancelHistory, /DSH_DEFAULT_REPLY_2/);
    assert.deepEqual(
      requests.map(({ model, reasoning_effort, reasoning }) => [model, reasoning_effort ?? reasoning?.effort]),
      [
        ['override-model', 'low'],
        ['selected-model', 'high'],
        ['selected-model', 'high'],
        ['selected-model', 'high'],
      ],
    );
    for (const [index, body] of requests.entries()) {
      const roles = body.messages.map(({ role, content }) => [
        role,
        JSON.stringify(content).includes('DSH_DEFAULT_ROLE'),
      ]);
      assert.match(
        JSON.stringify(body.messages.filter(({ role }) => role === 'system' || role === 'developer')),
        /DSH_DEFAULT_ROLE/,
        JSON.stringify({ index, model: body.model, roles }),
      );
      assert.doesNotMatch(JSON.stringify(body.messages.filter(({ role }) => role === 'user')), /DSH_DEFAULT_ROLE/);
    }
    t.diagnostic(
      JSON.stringify({
        desktopVersion,
        nativeId,
        modelRequests: requests.length,
        cancelled: true,
        resumedAfterCancel: true,
      }),
    );
    const nextJob = await assertJobPresent(3, 'after-cancel');
    assert.notEqual(nextJob.jobName, cancelledJob.jobName);
    await member.releaseAll('done');
    assert.equal((await queryWindowsJobStopEvidence(nextJob)).verdict, 'absent');
    assert.deepEqual(await readWindowsJobOwnerRecords(stateDirectory), { records: [], invalidPaths: [] });
    await t.test('Manager uninstall retires the DSH member implementation', async () => {
      const beforeUninstall = (await manager.get(ref.pluginId)).plugin;
      await manager.uninstall(ref.pluginId, { expectedRevision: beforeUninstall.lifecycleRevision });
      const retired = await runtime.inventoryStore.readAuthority(beforeUninstall.pluginInstanceId);
      assert.equal(retired?.instance.lifecycleState, 'retired');
      assert.equal(registry.has(ref), false);
      assert.equal(getResolvedCats(root)[catId]?.agentProvider, 'plugin:official.agent-dsh/dsh');
      const unavailable = await invoke('Must not run after uninstall', 'uninstalled', { sessionId: nativeId });
      assert.equal(unavailable.at(-1)?.errorCode, 'session_implementation_unavailable');
      assert.equal(requests.length, 4);
    });
  },
);
