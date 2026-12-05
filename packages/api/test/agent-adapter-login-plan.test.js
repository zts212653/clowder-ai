import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { agentAdapterDeclaration } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-contract.js';

const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
const catalog = { catalogId: ref.pluginId, packageName: '@clowder-ai/agent-codex' };
const managedArgs = ['-c', 'cli_auth_credentials_store="file"', 'login'];
const required = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];

function loginFixture({ localArchive = false, declaresLogin = true } = {}) {
  const lifetime = new AbortController();
  const calls = [];
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'codex-login-fixture',
    packageDigest: 'sha512-fixture',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleRevision: 1,
  };
  const admission = {
    instance,
    packageRecord: {
      provenance: localArchive
        ? { kind: 'local-archive', packageName: catalog.packageName }
        : { kind: 'catalog', ...catalog },
    },
  };
  const declaration = agentAdapterDeclaration.parse({
    protocolVersion: 2,
    adapters: [
      {
        id: 'codex',
        clientId: 'openai',
        carriers: ['cli'],
        operations: declaresLogin ? [...required, 'login'] : required,
      },
      { id: 'codex-app-server', clientId: 'openai', carriers: ['app_server'], operations: required },
    ],
  });
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => declaration,
      operationActivationSignal: () => lifetime.signal,
      async invoke(id, operation, input, control) {
        assert.equal(id, instance.pluginInstanceId);
        assert.equal(operation, 'codex.login');
        assert.deepEqual(input, {});
        assert.equal(control.nativeRuntime, undefined);
        assert.equal(control.signal.aborted, false);
        calls.push(operation);
        return managedArgs;
      },
    },
    (_admission, _entry, invoke) => invoke,
  );
  const unregister = access.registerSession(admission, new SessionImplementationRegistry());
  return { access, calls, lifetime, unregister };
}

test('the declared official login plan stays scoped to the CLI contribution and caller lifetime', async () => {
  const { access, calls, lifetime, unregister } = loginFixture();
  const user = new AbortController();
  const login = await access.loginPlan(ref, { catalog, signal: user.signal });
  assert.deepEqual(login.args, managedArgs);
  assert.deepEqual(calls, ['codex.login']);
  assert.equal(login.signal.aborted, false);
  user.abort(new Error('owner canceled'));
  assert.match(login.signal.reason.message, /owner canceled/);
  const activationPlan = await access.loginPlan(ref, { catalog, signal: new AbortController().signal });
  lifetime.abort(new Error('activation ended'));
  assert.match(activationPlan.signal.reason.message, /activation ended/);
  unregister();
});

test('registration loss revokes a planned login and a local archive never plans one', async () => {
  const { access, unregister } = loginFixture();
  const login = await access.loginPlan(ref, { catalog, signal: new AbortController().signal });
  unregister();
  assert.match(login.signal.reason.message, /registration changed/);

  const local = loginFixture({ localArchive: true });
  await assert.rejects(
    local.access.loginPlan(ref, { catalog, signal: new AbortController().signal }),
    /official catalog/,
  );
  assert.deepEqual(local.calls, []);
  local.unregister();

  const unlisted = loginFixture({ declaresLogin: false });
  await assert.rejects(
    unlisted.access.loginPlan(ref, { catalog, signal: new AbortController().signal }),
    /active login operation/,
  );
  assert.deepEqual(unlisted.calls, []);
  unlisted.unregister();
});
