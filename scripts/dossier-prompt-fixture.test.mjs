import '../packages/api/test/helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry, resolveL0Projections } from '@cat-cafe/shared';
import { renderFrozenL0Input } from '@cat-cafe/shared/l0-input';
import { captureFrozenL0Input } from '@cat-cafe/shared/l0-input-capture';
import { buildTeammateRoster } from '../packages/api/dist/domains/cats/services/context/SystemPromptBuilder.js';
import { writeDossierFixture } from '../packages/api/test/helpers/dossier-fixture.js';
import { compileL0 } from './compile-system-prompt-l0.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dossier-consumer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profileDir = join(root, 'profile');
  mkdirSync(profileDir);
  writeDossierFixture(root);
  return { root, profileDir };
}

// M130: one household line in the dossier reaches both rosters; per-cat pronouns stay out of both.
const HOUSEHOLD_LINE = '- 家里的猫：fixture-household-canary';
function householdFixture(t) {
  const paths = fixture(t);
  appendFileSync(
    join(paths.root, 'docs/team/cat-dossier.md'),
    `
\`\`\`yaml
# structured-family-baselines
families:
  - id: "*"
    label: "家里的猫"
    baseline: "fixture-household-canary"
\`\`\`
`,
  );
  return paths;
}

test('API roster consumes the household line and summary from the explicit dossier root', (t) => {
  const { root } = householdFixture(t);
  const roster = buildTeammateRoster('codex', root);
  assert.ok(roster.startsWith(`## 队友名册\n${HOUSEHOLD_LINE}\n\n|`), roster.slice(0, 80));
  assert.doesNotMatch(roster, /（戊）/);
  assert.match(roster, /fixture-roster-canary/);
  assert.doesNotMatch(buildTeammateRoster('codex', join(root, 'absent')), /fixture-|（戊）/);
});

test('compiled roster consumes the household line and routing note, excluding the capability summary', async (t) => {
  const { root: dossierRoot, profileDir } = householdFixture(t);
  const l0 = await compileL0({ catId: 'codex', dossierRoot, profileDir });
  assert.ok(l0.includes(`## 队友名册\n${HOUSEHOLD_LINE}\n\n|猫猫|`), 'household line sits above the table');
  assert.doesNotMatch(l0, /（戊）/);
  assert.match(l0, /fixture-route-canary/);
  assert.doesNotMatch(l0, /fixture-roster-canary/);
  const absent = await compileL0({ catId: 'codex', dossierRoot: join(dossierRoot, 'absent'), profileDir });
  assert.doesNotMatch(absent, /fixture-household-canary/);
});

test('a lone available cat still sees the household line on both paths', (t) => {
  const { root: dossierRoot, profileDir } = householdFixture(t);
  const installRoot = fileURLToPath(new URL('..', import.meta.url));
  const l0 = renderFrozenL0Input(
    captureFrozenL0Input({
      catId: 'codex',
      projection: 'owner',
      installRoot,
      overlayRoot: installRoot,
      dossierRoot,
      profileDir,
      governanceText: '## 3. 家规',
      member: { name: '缅因猫', displayName: '缅因猫', nickname: '砚砚', relationshipKey: 'maine-coon' },
      model: 'gpt-test-lone',
      coCreator: { name: 'You', mentionPatterns: ['@co-creator'] },
      teammates: [],
    }),
  );
  assert.ok(
    l0.includes(`## 队友名册\n${HOUSEHOLD_LINE}\n\n（无其他可用队友）`),
    'compiled L0 keeps the household line',
  );

  const configs = catRegistry.getAllConfigs();
  catRegistry.reset();
  try {
    catRegistry.register('codex', configs.codex);
    assert.equal(buildTeammateRoster('codex', dossierRoot), `## 队友名册\n${HOUSEHOLD_LINE}`);
  } finally {
    catRegistry.reset();
    for (const [id, config] of Object.entries(configs)) catRegistry.register(id, config);
  }
});

test('compiled identity consumes self description and preserves absent-dossier fallback', async (t) => {
  const { root: dossierRoot, profileDir } = fixture(t);
  const l0 = await compileL0({ catId: 'fable-5', dossierRoot, profileDir });
  assert.match(l0, /角色与自我校准：fixture-self-canary/);
  const absent = await compileL0({ catId: 'fable-5', dossierRoot: join(dossierRoot, 'absent'), profileDir });
  assert.doesNotMatch(absent, /fixture-self-canary/);
  assert.match(absent, /角色：/);
});

test('public participation ignores the owner dossier even when explicitly supplied', async (t) => {
  const { root: dossierRoot, profileDir } = fixture(t);
  const l0 = await compileL0({ catId: 'fable-5', dossierRoot, profileDir, projection: 'public' });
  assert.doesNotMatch(l0, /fixture-|（戊）|队友名册/);
  assert.match(l0, /Identity constant: `@fable-5`/);
});

test('compiler enforces edition projection support without losing owner dossier behavior', async (t) => {
  const { root: dossierRoot, profileDir } = fixture(t);
  const options = { catId: 'fable-5', dossierRoot, profileDir, projection: 'collective-work' };
  if (resolveL0Projections().includes('collective-work')) {
    const work = await compileL0(options);
    assert.match(work, /fixture-self-canary/);
    assert.match(work, /队友名册/);
  } else {
    await assert.rejects(compileL0(options), /unsupported projection/);
    const owner = await compileL0({ ...options, projection: 'owner' });
    assert.match(owner, /fixture-self-canary/);
  }
  await assert.rejects(compileL0({ ...options, projection: 'unknown' }), /unsupported projection/);
});
