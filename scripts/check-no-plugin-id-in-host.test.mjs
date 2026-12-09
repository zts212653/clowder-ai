import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentNames, findAgentNames, isProductionSource, newAgentNames } from './check-no-plugin-id-in-host.mjs';

const path = 'packages/api/src/routes/session.ts';
const names = agentNames({
  packages: [
    {
      manifest: { pluginId: 'official.agent-fixture' },
      adapterDeclaration: {
        adapters: [{ id: 'fixture', clientId: 'fixture-client', legacyRefs: ['plugin:local.fixture-v1/fixture'] }],
      },
    },
  ],
});
const scan = (contents) => findAgentNames(path, contents, names, '2026-12-08');
const scanNeutral = (contents) =>
  findAgentNames(
    'packages/api/src/domains/plugin/declared/agent-adapter/transport.ts',
    contents,
    names,
    '2026-12-08',
  );

test('scans production source and leaves test fixtures free to name adapters', () => {
  assert.equal(isProductionSource('packages/web/src/pdl/member-actions.ts'), true);
  assert.equal(isProductionSource('packages/web/src/pdl/__tests__/member-actions.ts'), false);
  assert.equal(isProductionSource('packages/web/src/pdl/member-actions.spec.ts'), false);
});

test('detects manifest IDs and migration aliases in code, along with client-specific branches', () => {
  const source = [
    `const ref = 'plugin:official.agent-fixture/fixture';`,
    `const oldRef = \`plugin:local.fixture-v1/\${adapter}\`;`,
    `if (cat.clientId === 'fixture-client') open();`,
    `if (['fixture-client'].includes(cat.clientId)) open();`,
    `switch (provider) { case 'fixture': break; }`,
    `// cat.clientId === 'fixture-client'`,
    `const route = 'official.agent-fixture-extension';`,
    `if (transport === 'fixture') open();`,
  ].join('\n');
  assert.deepEqual(scan(source).findings, [
    { line: 1, key: 'plugin ID official.agent-fixture' },
    { line: 2, key: 'plugin ID local.fixture-v1' },
    { line: 3, key: 'client branch fixture-client' },
    { line: 4, key: 'client branch fixture-client' },
    { line: 5, key: 'client branch fixture' },
  ]);
});

test('fails additions by occurrence and permits removal of baseline uses', () => {
  const source = `const ref = 'plugin:official.agent-fixture/fixture';`;
  const old = scan(source);
  assert.deepEqual(newAgentNames(path, scan(''), old), []);
  assert.deepEqual(newAgentNames(path, scan(`\n${source}`), old), []);
  assert.deepEqual(newAgentNames(path, scan(`${source}\n${source.replace('ref', 'ref2')}`), old), [
    `${path}:2 plugin ID official.agent-fixture`,
  ]);
});

test('requires a valid unexpired issue exception on the preceding line', () => {
  const source = `const ref = 'plugin:official.agent-fixture/fixture';`;
  const directive = '// host-agent-id-exception: #2286 expires ';
  assert.deepEqual(scan(`${directive}2026-12-09\n${source}`), { findings: [], issues: [] });
  assert.match(scan(`${directive}2026-12-08\n${source}`).issues[0], /expired exception/);
  assert.match(scan(`${directive}2026-02-30\n${source}`).issues[0], /invalid exception/);
  assert.match(scan(`${directive}2026-12-09\nconst other = 1;`).issues[0], /unused exception/);
});

test('ratchets vendor keywords in the neutral adapter directory without flagging generic providers', () => {
  const current = scanNeutral("const adapter = 'codex';\nconst source = 'provider';\nconst runtime = 'acp';");
  assert.deepEqual(current.findings, [{ line: 1, key: 'vendor keyword codex' }]);
  assert.deepEqual(newAgentNames('neutral.ts', current, { findings: [] }), ['neutral.ts:1 vendor keyword codex']);
  assert.deepEqual(
    newAgentNames('neutral.ts', current, { findings: [{ line: 1, key: 'vendor keyword codex' }] }),
    [],
  );
  assert.deepEqual(
    findAgentNames('packages/api/src/domains/plugin/other/codex.ts', "const adapter = 'codex';", names, '2026-12-08')
      .findings,
    [],
  );
});
