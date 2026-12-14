import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  AGENT_ACCESS_ACP_SESSION_ACTION,
  AGENT_ACCESS_OPERATIONS,
  OFFICIAL_AGENT_ACCESS_OPERATIONS,
} from '@clowder-ai/agent-contract';
import { roleConfigurationRevision } from '../dist/domains/cats/roles/write-role.js';
import { resolveMemberSessionRef } from '../dist/domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  setupRetiredAgentAccessManager,
  verifyScopedAcpApproval,
} from './helpers/retired-agent-access-manager-fixture.js';

test(
  'Host ACP applies a scoped approval to the held prompt and then receives its final response',
  verifyScopedAcpApproval,
);

test('Manager archive replacement and rollback preserve member access independently of client discovery', async (t) => {
  const {
    pluginId,
    app,
    manager,
    runtime,
    owner,
    template,
    catalogPath,
    sessionImplementations,
    scan,
    archive,
    install,
    installAdapter,
  } = await setupRetiredAgentAccessManager(t);
  const previous = await archive('1.0.0');
  const next = await archive('1.0.1');
  const incompatible = await archive('1.0.2', 2);
  const obsolete = await archive('0.9.0', 1, AGENT_ACCESS_OPERATIONS);
  const emptyDiscovery = { readiness: { state: 'ready' }, candidates: [] };
  assert.deepEqual(await scan(), emptyDiscovery);
  const setupRead = () =>
    app.inject({
      method: 'POST',
      url: '/api/cats/dsh-setup/inspect',
      headers: { host: 'localhost:3004' },
      remoteAddress: '127.0.0.1',
      payload: { runtimeId: 'unregistered-test-runtime', sourceProfile: 'acp' },
    });
  assert.deepEqual((await setupRead()).json(), { error: 'dsh_setup_custom_startup' });
  const installed = await install(previous);
  await assert.rejects(
    manager.setEnabled(pluginId, {
      enabled: true,
      expectedRevision: (await manager.get(pluginId)).plugin.lifecycleRevision,
    }),
    /Legacy Agent Access runtime is retired/,
  );
  assert.deepEqual(await scan(), emptyDiscovery);
  assert.deepEqual((await setupRead()).json(), { error: 'dsh_setup_custom_startup' });

  const readCatalog = async () => JSON.parse(await readFile(catalogPath, 'utf8'));
  const request = {
    kind: 'create',
    receipt: { requestHash: 'a'.repeat(64), payloadHash: 'b'.repeat(64) },
    input: {
      catId: 'isolated-role',
      name: 'Isolated role',
      displayName: 'Isolated role',
      avatar: '/avatars/default.png',
      color: { primary: '#101010', secondary: '#eeeeee' },
      mentionPatterns: ['@isolated-role'],
      roleDescription: 'Host-owned role write',
      clientId: 'acp',
      configurationSource: 'native_tool',
      carrier: 'acp',
      defaultModel: 'fixture',
      mcpSupport: false,
      acp: { command: 'fixture-acp', startupArgs: [] },
    },
  };
  await assert.rejects(runtime.supervisor.invoke(installed.pluginInstanceId, 'writeRole', request));
  await assert.rejects(readFile(catalogPath), { code: 'ENOENT' });

  const mutate = async (input) => {
    const result = await app.inject({
      method: 'POST',
      url: '/fixture/member-role',
      headers: { host: 'localhost:3004', 'x-cat-cafe-user': owner },
      remoteAddress: '127.0.0.1',
      payload: input,
    });
    if (result.statusCode === 409) return { status: 'conflict' };
    assert.equal(result.statusCode, 200, result.payload);
    return result.json();
  };
  assert.deepEqual(await mutate(request), { status: 'committed', catId: request.input.catId });
  assert.deepEqual(await mutate(request), { status: 'committed', catId: request.input.catId, replayed: true });
  assert.equal((await readCatalog()).breeds.length, 1);
  assert.equal((await readCatalog()).breeds[0].catId, request.input.catId);
  assert.equal((await readCatalog()).memberInitialization, 'user_selected_v1');
  const before = roleConfigurationRevision(await readCatalog(), request.input.catId);

  await assert.rejects(install(incompatible), {
    code: 'UNSUPPORTED_TRANSPORT',
    message: 'Invalid official Agent Access declaration',
  });
  await assert.rejects(install(obsolete), {
    code: 'UNSUPPORTED_TRANSPORT',
    message: 'Invalid official Agent Access declaration',
  });
  const previousAcpWire = await archive(
    '1.0.6',
    1,
    OFFICIAL_AGENT_ACCESS_OPERATIONS.map((method) =>
      method === AGENT_ACCESS_ACP_SESSION_ACTION ? 'acpSession' : method,
    ),
  );
  await assert.rejects(install(previousAcpWire), {
    code: 'UNSUPPORTED_TRANSPORT',
    message: 'Invalid official Agent Access declaration',
  });
  assert.equal((await manager.get(pluginId)).plugin.installedVersion, '1.0.0');
  assert.equal((await scan()).readiness.state, 'ready');

  const latest = await install(next);
  assert.equal(latest.pluginInstanceId, installed.pluginInstanceId);
  assert.deepEqual(await scan(), emptyDiscovery);
  const legacyScan = await app.inject({
    method: 'GET',
    url: '/api/cats/native-runtimes?refresh=1',
    headers: { host: 'localhost:3004', 'X-Cat-Cafe-User': owner },
    remoteAddress: '127.0.0.1',
  });
  assert.equal(legacyScan.statusCode, 200, legacyScan.payload);
  assert.deepEqual(legacyScan.json(), { runtimes: [], authenticationStatus: 'local_checked' });
  assert.equal((await manager.get(pluginId)).plugin.installedVersion, '1.0.1');
  assert.equal(roleConfigurationRevision(await readCatalog(), request.input.catId), before);

  assert.deepEqual(
    await mutate({
      kind: 'update',
      catId: request.input.catId,
      expectedRevision: before,
      patch: { displayName: 'Renamed during upgrade' },
    }),
    { status: 'committed', catId: request.input.catId },
  );
  assert.deepEqual(
    await mutate({
      kind: 'delete',
      catId: request.input.catId,
      expectedRevision: before,
    }),
    { status: 'conflict' },
  );

  const rollback = await install(previous);
  assert.equal(rollback.pluginInstanceId, installed.pluginInstanceId);
  assert.equal((await manager.get(pluginId)).plugin.installedVersion, '1.0.0');
  assert.deepEqual(await scan(), emptyDiscovery);
  const restored = await readCatalog();
  assert.equal(restored.breeds[0].displayName, 'Renamed during upgrade');
  assert.deepEqual(
    await mutate({
      kind: 'delete',
      catId: request.input.catId,
      expectedRevision: roleConfigurationRevision(restored, request.input.catId),
    }),
    { status: 'committed', catId: request.input.catId },
  );
  assert.equal((await readCatalog()).breeds.length, 0);

  const call = (method, path, payload, headers = {}) =>
    app.inject({
      method,
      url: path,
      headers: { host: 'localhost:3004', origin: 'http://localhost:3003', ...headers },
      remoteAddress: '127.0.0.1',
      payload,
    });
  const directory = await call('GET', '/api/agent-access/v1/clients');
  assert.ok(directory.json().clients.some((client) => client.id === 'kimi'));
  const previousBindHost = process.env.API_SERVER_HOST;
  t.after(() => {
    if (previousBindHost === undefined) delete process.env.API_SERVER_HOST;
    else process.env.API_SERVER_HOST = previousBindHost;
  });
  process.env.API_SERVER_HOST = '0.0.0.0';
  const lanDetection = await call('POST', '/api/agent-access/v1/detect', { refresh: true });
  assert.equal(lanDetection.statusCode, 200, lanDetection.payload);
  assert.deepEqual(lanDetection.json(), emptyDiscovery);
  const lanDirectory = await call('GET', '/api/agent-access/v1/clients');
  assert.equal(lanDirectory.statusCode, 200, lanDirectory.payload);
  assert.ok(lanDirectory.json().clients.some((client) => client.id === 'kimi'));
  const adapterId = 'local.agent-access-test';
  const selectedProvider = `plugin:${adapterId}/kimi`;
  const declared = {
    clientId: 'acp',
    carrier: 'acp',
    acp: { command: 'plugin-agent', startupArgs: [], agentProvider: selectedProvider },
  };
  const unavailable = await call('POST', '/api/cats', { ...request.input, ...declared });
  assert.equal(unavailable.statusCode, 409, unavailable.payload);
  assert.equal(unavailable.json().code, 'agent_provider_unavailable');
  const unavailableTopLevel = await call('POST', '/api/cats', { ...request.input, agentProvider: selectedProvider });
  assert.equal(unavailableTopLevel.statusCode, 409, unavailableTopLevel.payload);
  assert.equal(unavailableTopLevel.json().code, 'agent_provider_unavailable');
  assert.equal((await readCatalog()).breeds.length, 0);
  const create = await call('POST', '/api/cats', request.input);
  assert.equal(create.statusCode, 201, create.payload);
  const createdRole = create.json().cat;
  assert.equal(createdRole.id, request.input.catId);
  const journey = randomUUID();
  const receipt = {
    'idempotency-key': `onboarding:${journey}:cat:${request.input.catId}`,
    'x-cat-cafe-onboarding-journey': journey,
  };
  const collidingCreate = { ...request.input, ...declared, mentionPatterns: ['@separate-receipt-member'] };
  const blockedCollision = await call('POST', '/api/cats', collidingCreate, receipt);
  assert.equal(blockedCollision.statusCode, 409, blockedCollision.payload);
  assert.equal(blockedCollision.json().code, 'agent_provider_unavailable');
  // Simulate a saved CLI role from before first-party adapters became required.
  const historical = await readCatalog();
  const variant = historical.breeds[0].variants[0];
  variant.clientId = 'kimi';
  variant.carrier = 'cli';
  variant.cli = { command: 'kimi', outputFormat: 'json' };
  delete variant.acp;
  await writeFile(catalogPath, JSON.stringify(historical));
  const historicalRoles = await call('GET', '/api/cats');
  const historicalRole = historicalRoles.json().cats.find((cat) => cat.id === createdRole.id);
  assert.equal(historicalRole.carrier, 'cli');
  const inherited = structuredClone(historical);
  Object.assign(inherited.breeds[0], {
    teamStrengths: 'Template collaboration strength',
    caution: 'Template caution',
    restrictions: ['Template restriction'],
  });
  inherited.breeds[0].variants[0].acp = declared.acp;
  await writeFile(template, JSON.stringify(inherited));
  const roles = await call('GET', '/api/cats');
  const card = roles.json().cats.find((cat) => cat.id === createdRole.id);
  assert.equal(card.client.id, 'kimi');
  assert.equal(card.client.type, 'legacy');
  assert.equal(card.teamStrengths, 'Template collaboration strength');
  assert.equal(card.caution, 'Template caution');
  assert.deepEqual(card.restrictions, ['Template restriction']);
  const rolePath = '/api/cats/' + createdRole.id;
  const unavailableInherited = await call('PATCH', rolePath, {
    carrier: 'acp',
    expectedRevision: historicalRole.configurationRevision,
  });
  assert.equal(unavailableInherited.statusCode, 409, unavailableInherited.payload);
  assert.equal(unavailableInherited.json().code, 'agent_provider_unavailable');
  const staleSelection = await call('PATCH', rolePath, {
    ...declared,
    expectedRevision: historicalRole.configurationRevision,
  });
  assert.equal(staleSelection.statusCode, 409, staleSelection.payload);
  assert.equal(staleSelection.json().code, 'agent_provider_unavailable');
  const firstAdapter = await installAdapter(adapterId, '1.0.0', 'member adapter');
  const installedAdapter = (await manager.get(adapterId)).plugin;
  await manager.setEnabled(adapterId, { enabled: true, expectedRevision: installedAdapter.lifecycleRevision });
  const enabledInherited = await call('PATCH', rolePath, {
    carrier: 'acp',
    expectedRevision: historicalRole.configurationRevision,
  });
  assert.equal(enabledInherited.statusCode, 200, enabledInherited.payload);
  assert.equal(enabledInherited.json().cat.acp.agentProvider, selectedProvider);
  const distinctCreation = await call('POST', '/api/cats', collidingCreate, receipt);
  assert.equal(distinctCreation.statusCode, 201, distinctCreation.payload);
  const receiptRole = distinctCreation.json().cat;
  assert.notEqual(receiptRole.id, createdRole.id);
  assert.equal(receiptRole.acp.agentProvider, selectedProvider);
  const ref = resolveMemberSessionRef(receiptRole.agentProvider, undefined, receiptRole.acp.agentProvider);
  assert.deepEqual(ref, { pluginId: adapterId, contributionId: 'kimi' });
  const member = new RegisteredSessionAgentService({ catId: receiptRole.id, ref, registry: sessionImplementations });
  const send = () =>
    Array.fromAsync(
      member.invoke('hello', {
        hostSessionId: 'fixture-member-session',
        invocationId: 'fixture-member-turn',
        sessionId: 'fixture-existing',
      }),
    );
  const assertMember = async (label) => {
    const messages = await send();
    assert.equal(messages.find(({ type }) => type === 'text')?.content, label + ': hello');
    assert.equal(messages.at(-1)?.metadata.sessionId, 'fixture-existing');
  };
  await assertMember('member adapter');

  const beforeReplacement = (await manager.get(adapterId)).plugin.lifecycleRevision;
  const replacement = await installAdapter(adapterId, '1.0.1', 'replacement adapter');
  assert.equal(replacement.pluginInstanceId, firstAdapter.pluginInstanceId);
  const afterReplacement = (await manager.get(adapterId)).plugin.lifecycleRevision;
  assert.ok(afterReplacement > beforeReplacement);
  await assertMember('replacement adapter');

  const rollbackAdapter = await installAdapter(adapterId, '1.0.0', 'member adapter');
  assert.equal(rollbackAdapter.pluginInstanceId, firstAdapter.pluginInstanceId);
  const enabledAdapter = (await manager.get(adapterId)).plugin;
  assert.ok(enabledAdapter.lifecycleRevision > afterReplacement);
  assert.equal(enabledAdapter.installedVersion, '1.0.0');
  await assertMember('member adapter');
  await manager.setEnabled(adapterId, { enabled: false, expectedRevision: enabledAdapter.lifecycleRevision });
  assert.equal((await send()).at(-1)?.errorCode, 'session_implementation_unavailable');
  const bound = await call('PATCH', rolePath, {
    ...declared,
    expectedRevision: enabledInherited.json().cat.configurationRevision,
  });
  assert.equal(bound.statusCode, 200, bound.payload);
  assert.equal(bound.json().cat.acp.agentProvider, selectedProvider);
  const edited = await call('PATCH', rolePath, {
    displayName: 'Changed using the member API',
    expectedRevision: bound.json().cat.configurationRevision,
  });
  assert.equal(edited.statusCode, 200, edited.payload);
  assert.equal(edited.json().cat.displayName, 'Changed using the member API');
  assert.equal(edited.json().cat.acp.agentProvider, selectedProvider);
  const deleted = await call('DELETE', rolePath, { expectedRevision: edited.json().cat.configurationRevision });
  assert.equal(deleted.statusCode, 200, deleted.payload);
  const replay = await call('POST', '/api/cats', collidingCreate, receipt);
  assert.equal(replay.statusCode, 200, replay.payload);
  assert.equal(replay.json().cat.id, receiptRole.id);
  const removedReplay = await call('DELETE', '/api/cats/' + receiptRole.id, {
    expectedRevision: replay.json().cat.configurationRevision,
  });
  assert.equal(removedReplay.statusCode, 200, removedReplay.payload);
  assert.equal((await readCatalog()).breeds.length, 0);
});
