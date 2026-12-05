import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOfficialAgentBindings } from '../../src/domains/plugin/declared/agent-adapter/official-agent-bindings.js';

const bindings = createOfficialAgentBindings([
  {
    pluginId: 'official.fixture',
    contributions: [
      {
        id: 'cli',
        clientId: 'fixture',
        carriers: ['cli'],
        legacyRefs: ['plugin:local.fixture-old/cli'],
      },
      { id: 'acp', clientId: 'fixture', carriers: ['acp'], legacyRefs: ['plugin:local.fixture-old/acp'] },
      { id: 'generic-profile', clientId: 'acp', carriers: ['acp'], implicitBinding: false },
    ],
  },
]);
const cli = { pluginId: 'official.fixture', contributionId: 'cli' };
const acp = { pluginId: 'official.fixture', contributionId: 'acp' };
const unavailable = { pluginId: '!invalid', contributionId: '!invalid' };

test('resolves a saved alias and an implicit client/carrier match without changing member data', () => {
  const saved = { clientId: 'fixture', carrier: 'cli', agentProvider: 'plugin:local.fixture-old/cli', accountRef: 'a' };
  assert.deepEqual(bindings.resolve(saved), cli);
  assert.equal(saved.agentProvider, 'plugin:local.fixture-old/cli');
  assert.equal(saved.accountRef, 'a');
  assert.deepEqual(bindings.resolve({ clientId: 'fixture', carrier: 'cli' }), cli);
  assert.deepEqual(
    bindings.resolve({ clientId: 'fixture', carrier: 'acp' }, undefined, 'plugin:local.fixture-old/acp'),
    acp,
  );
  assert.deepEqual(
    bindings.resolve({ clientId: 'fixture', carrier: 'cli' }, { pluginId: 'local.fixture-old', contributionId: 'cli' }),
    cli,
  );
});

test('preserves authoritative choices and rejects an alias outside its declared client and carrier', () => {
  const cliMember = { clientId: 'fixture', carrier: 'cli' };
  const thirdParty = { pluginId: 'local.portable', contributionId: 'other' };
  const existing = { builtin: 'legacy-startup' };
  assert.deepEqual(bindings.resolve({ ...cliMember, agentProvider: 'plugin:local.portable/other' }), thirdParty);
  assert.equal(
    bindings.resolve({ ...cliMember, agentProvider: null }, existing, 'plugin:local.fixture-old/cli'),
    undefined,
  );
  assert.deepEqual(bindings.resolve({ ...cliMember, agentProvider: 'invalid' }, existing), unavailable);
  assert.deepEqual(bindings.resolve({ ...cliMember, agentProvider: 'plugin:local.fixture-old/acp' }), unavailable);
  assert.deepEqual(
    bindings.resolve({ clientId: 'different', carrier: 'cli', agentProvider: 'plugin:local.fixture-old/cli' }),
    unavailable,
  );
  assert.deepEqual(bindings.resolve({ ...cliMember, agentProvider: 'plugin:official.fixture/cli' }), cli);
  assert.deepEqual(bindings.resolve({ ...cliMember, agentProvider: 'plugin:official.fixture/acp' }), unavailable);
  assert.deepEqual(
    bindings.resolve({ ...cliMember, clientId: 'different', agentProvider: 'plugin:official.fixture/cli' }),
    unavailable,
  );
  assert.equal(bindings.resolve({ clientId: 'fixture', carrier: 'sdk' }), undefined);
  assert.equal(bindings.resolve({ clientId: 'acp', carrier: 'acp' }), undefined);
  assert.deepEqual(
    bindings.resolve({ clientId: 'acp', carrier: 'acp' }, existing, 'plugin:local.portable/other'),
    thirdParty,
  );
});

test('an ambiguous implicit pair fails closed while the explicit coordinates stay usable', () => {
  const competing = createOfficialAgentBindings([
    { pluginId: 'official.first', contributions: [{ id: 'cli', clientId: 'fixture', carriers: ['cli'] }] },
    { pluginId: 'official.second', contributions: [{ id: 'cli', clientId: 'fixture', carriers: ['cli'] }] },
  ]);
  const member = { clientId: 'fixture', carrier: 'cli' };
  assert.deepEqual(competing.resolve(member), unavailable);
  assert.deepEqual(competing.resolve({ ...member, agentProvider: 'plugin:official.second/cli' }), {
    pluginId: 'official.second',
    contributionId: 'cli',
  });
});

test('normalizes only the proven adapter revision in a copied history boundary', () => {
  const legacy = 'plugin:local.fixture-old/cli';
  const canonical = 'plugin:official.fixture/cli';
  const v2Revision = (key: string) => JSON.stringify([JSON.stringify([key, 2]), key]);
  const previous = {
    clientId: 'fixture',
    carrier: 'cli',
    implementationKey: legacy,
    implementationGeneration: v2Revision(legacy),
    accountRef: 'carol',
    projectRoot: '/project',
    workspaceRoot: '/worktree',
    nativeSessionId: 'native-original',
  };
  assert.deepEqual(bindings.normalizeHistory(previous), {
    ...previous,
    implementationKey: canonical,
    implementationGeneration: v2Revision(canonical),
  });
  assert.equal(previous.implementationKey, legacy);
  const unknownRevision = { ...previous, implementationGeneration: 'new-incompatible-revision' };
  assert.equal(bindings.normalizeHistory(unknownRevision), unknownRevision);
  const wrongCarrier = { ...previous, carrier: 'acp' };
  assert.equal(bindings.normalizeHistory(wrongCarrier), wrongCarrier);
});
