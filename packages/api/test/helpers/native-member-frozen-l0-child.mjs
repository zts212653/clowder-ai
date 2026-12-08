import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureFrozenL0Input } from '@cat-cafe/shared/l0-input-capture';

const scenario = process.argv[2];
assert.ok(['frozen', 'missing'].includes(scenario));
await using directory = await mkdtempDisposable(join(tmpdir(), 'member-frozen-l0-'));
const home = directory.path;
const entry = join(home, 'dist', 'main.mjs');
await mkdir(join(home, 'dist'));
await writeFile(entry, 'throw new Error("No provider should start while rendering L0");\n');
await writeFile(join(home, 'package.json'), JSON.stringify({ name: '@moonshot-ai/kimi-code', version: '2.3.1' }));
const profile = { id: 'native-fixture', authType: 'oauth' };
const account = { profile, home, model: 'native-model', accountEnv: {} };
// Native account discovery has separate qualification tests. Keep this boundary
// deterministic while exercising the actual carrier and real L0 compiler child.
mock.module(new URL('../../dist/config/native-accounts/kimi-account.js', import.meta.url).href, {
  namedExports: { readKimiNativeAccount: async () => account },
});
const { kimiScopedAcpMemberPreparation } = await import(
  '../../dist/domains/cats/services/agents/session-contract/kimi-member-preparation.js'
);
const catId = 'programmatic-native-frozen-member';
const member = { displayName: 'Frozen native', roleDescription: 'captured-native-role', personality: 'precise' };
const frozen = captureFrozenL0Input({
  catId,
  projection: 'scoped-member',
  member,
  model: account.model,
  installRoot: fileURLToPath(new URL('../../../../', import.meta.url)),
});
member.roleDescription = 'mutated-live-native-role';
const preparation = kimiScopedAcpMemberPreparation(catId, () => ({
  command: process.execPath,
  args: [entry, 'acp'],
  env: {},
  projectRoot: home,
  accountRef: profile.id,
  model: account.model,
}));
const options = { pluginNativeLaunch: { sandbox: { kind: 'scoped-member', workspaceRoot: home } } };
if (scenario === 'frozen') {
  const rendered = await preparation.resolveInstructions({ ...options, frozenL0Input: frozen });
  assert.match(rendered, /captured-native-role/);
  assert.doesNotMatch(rendered, /mutated-live-native-role/);
} else {
  await assert.rejects(preparation.resolveInstructions(options), /frozen.*required/i);
}
