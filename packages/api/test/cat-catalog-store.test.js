import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectFakeCodexHome } from './helpers/fake-codex-home.js';

const { bootstrapCatCatalog, resolveCatCatalogPath, writeCatCatalog } = await import(
  '../dist/config/cat-catalog-store.js'
);
const { createRuntimeCat, deleteRuntimeCat, readRuntimeCatCatalog, updateRuntimeCat } = await import(
  '../dist/config/runtime-cat-catalog.js'
);
const { resolveCatGitAuthorName } = await import('../dist/config/cat-git-identity.js');
const { FileProfileRepository } = await import('../dist/domains/cats/services/profile/ProfileRepository.js');
const { getAcpConfig, getRoster, loadResolvedCatConfig, toAllCatConfigs, _resetCachedConfig } = await import(
  '../dist/config/cat-config-loader.js'
);
const { readCapabilitiesConfig, writeCapabilitiesConfig } = await import(
  '../dist/config/capabilities/capability-orchestrator.js'
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_TEMPLATE_PATH = join(__dirname, '..', '..', '..', 'cat-template.json');

function validConfig() {
  return {
    version: 2,
    breeds: [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: '布偶猫',
        displayName: '布偶猫',
        avatar: '/avatars/opus.png',
        color: { primary: '#9B7EBD', secondary: '#E8DFF5' },
        mentionPatterns: ['@opus', '@布偶猫'],
        roleDescription: '主架构师',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            provider: 'anthropic',
            defaultModel: 'claude-sonnet-4-5-20250929',
            mcpSupport: true,
            cli: { command: 'claude', outputFormat: 'stream-json' },
          },
        ],
      },
    ],
    roster: {
      opus: {
        family: 'ragdoll',
        roles: ['architect'],
        lead: true,
        available: true,
        evaluation: 'primary',
      },
    },
    reviewPolicy: {
      requireDifferentFamily: true,
      preferActiveInThread: true,
      preferLead: true,
      excludeUnavailable: true,
    },
    coCreator: {
      name: 'Co-worker',
      aliases: ['共创伙伴'],
      mentionPatterns: ['@co-worker', '@owner'],
    },
  };
}

function makeF127BootstrapTemplate() {
  return {
    version: 2,
    breeds: [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: '布偶猫',
        displayName: '布偶猫',
        avatar: '/avatars/opus.png',
        color: { primary: '#9B7EBD', secondary: '#E8DFF5' },
        mentionPatterns: ['@opus', '@布偶猫'],
        roleDescription: 'Claude 系主力',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            provider: 'anthropic',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            cli: { command: 'claude', outputFormat: 'stream-json' },
          },
          {
            id: 'opus-sonnet',
            catId: 'sonnet',
            displayName: '布偶猫',
            mentionPatterns: ['@sonnet'],
            provider: 'anthropic',
            defaultModel: 'claude-sonnet-4',
            mcpSupport: true,
            cli: { command: 'claude', outputFormat: 'stream-json' },
          },
        ],
      },
      {
        id: 'maine-coon',
        catId: 'codex',
        name: '缅因猫',
        displayName: '缅因猫',
        avatar: '/avatars/codex.png',
        color: { primary: '#5B8C5A', secondary: '#D4E6D3' },
        mentionPatterns: ['@codex', '@缅因猫'],
        roleDescription: 'Codex 系主力',
        defaultVariantId: 'codex-default',
        variants: [
          {
            id: 'codex-default',
            provider: 'openai',
            defaultModel: 'gpt-5.4',
            mcpSupport: true,
            cli: { command: 'codex', outputFormat: 'json' },
          },
          {
            id: 'codex-spark',
            catId: 'spark',
            displayName: '缅因猫',
            mentionPatterns: ['@spark'],
            provider: 'openai',
            defaultModel: 'gpt-5.3-codex-spark',
            mcpSupport: true,
            cli: { command: 'codex', outputFormat: 'json' },
          },
        ],
      },
      {
        id: 'siamese',
        catId: 'gemini',
        name: '暹罗猫',
        displayName: '暹罗猫',
        avatar: '/avatars/gemini.png',
        color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
        mentionPatterns: ['@gemini', '@暹罗猫'],
        roleDescription: 'Gemini 系主力',
        defaultVariantId: 'gemini-default',
        variants: [
          {
            id: 'gemini-default',
            provider: 'google',
            defaultModel: 'gemini-3.1-pro',
            mcpSupport: true,
            cli: { command: 'gemini', outputFormat: 'stream-json' },
          },
        ],
      },
      {
        id: 'golden-chinchilla',
        catId: 'opencode',
        name: '金渐层',
        displayName: '金渐层',
        avatar: '/avatars/opencode.png',
        color: { primary: '#C08457', secondary: '#FDE7D3' },
        mentionPatterns: ['@opencode', '@金渐层'],
        roleDescription: 'OpenCode',
        defaultVariantId: 'opencode-default',
        variants: [
          {
            id: 'opencode-default',
            provider: 'opencode',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            cli: { command: 'opencode', outputFormat: 'json' },
          },
        ],
      },
    ],
    roster: {
      opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'claude' },
      sonnet: { family: 'ragdoll', roles: ['assistant'], lead: false, available: true, evaluation: 'claude-2' },
      codex: { family: 'maine-coon', roles: ['reviewer'], lead: true, available: true, evaluation: 'codex' },
      spark: { family: 'maine-coon', roles: ['coder'], lead: false, available: true, evaluation: 'spark' },
      gemini: { family: 'siamese', roles: ['designer'], lead: true, available: true, evaluation: 'gemini' },
      opencode: { family: 'golden-chinchilla', roles: ['coding'], lead: true, available: true, evaluation: 'opencode' },
    },
    reviewPolicy: {
      requireDifferentFamily: true,
      preferActiveInThread: true,
      preferLead: true,
      excludeUnavailable: true,
    },
    coCreator: {
      name: 'Co-worker',
      aliases: ['共创伙伴'],
      mentionPatterns: ['@co-worker', '@owner'],
    },
  };
}

function makeSiblingTemplate(seedCatId) {
  const config = validConfig();
  config.breeds[0].catId = seedCatId;
  config.breeds[0].displayName = '影子猫';
  config.breeds[0].mentionPatterns = [`@${seedCatId}`];
  config.roster = {
    [seedCatId]: {
      family: 'ragdoll',
      roles: ['architect'],
      lead: true,
      available: true,
      evaluation: 'shadow',
    },
  };
  return config;
}

function writeRepoTemplateWithStaleAgyOpusCatalog(projectRoot) {
  const templatePath = join(projectRoot, 'cat-template.json');
  const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
  writeFileSync(templatePath, JSON.stringify(template, null, 2));

  const catalog = JSON.parse(JSON.stringify(template));
  delete catalog.roster['agy-opus'];
  const bengal = catalog.breeds.find((breed) => breed.id === 'bengal');
  bengal.variants = bengal.variants.filter((variant) => variant.id !== 'agy-opus');
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(catalog, null, 2));

  return templatePath;
}

function writeRepoTemplateWithStaleAgyOpusAndLegacyDeletedAntigOpus(projectRoot) {
  const templatePath = join(projectRoot, 'cat-template.json');
  const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
  writeFileSync(templatePath, JSON.stringify(template, null, 2));

  const catalog = JSON.parse(JSON.stringify(template));
  delete catalog.roster['agy-opus'];
  const bengal = catalog.breeds.find((breed) => breed.id === 'bengal');
  bengal.variants = bengal.variants.filter(
    (variant) => variant.id !== 'agy-opus' && variant.id !== 'antigravity-claude',
  );
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(catalog, null, 2));

  return templatePath;
}

function writeRepoTemplateWithStaleAgyOpusAndCustomAgyOpus(projectRoot) {
  const templatePath = join(projectRoot, 'cat-template.json');
  const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
  writeFileSync(templatePath, JSON.stringify(template, null, 2));

  const catalog = JSON.parse(JSON.stringify(template));
  const bengal = catalog.breeds.find((breed) => breed.id === 'bengal');
  bengal.variants = bengal.variants.filter((variant) => variant.id !== 'agy-opus');
  catalog.breeds.push({
    id: 'custom-agy-opus',
    catId: 'agy-opus',
    name: 'Custom AGY Opus',
    displayName: 'Custom AGY Opus',
    avatar: '/avatars/custom-agy-opus.png',
    color: { primary: '#334155', secondary: '#e2e8f0' },
    mentionPatterns: ['@custom-agy-opus'],
    roleDescription: 'Custom runtime member using the agy-opus catId',
    defaultVariantId: 'custom-agy-opus-default',
    variants: [
      {
        id: 'custom-agy-opus-default',
        clientId: 'openai',
        defaultModel: 'gpt-5.4',
        mcpSupport: true,
        cli: { command: 'codex', outputFormat: 'json' },
      },
    ],
  });
  catalog.roster['agy-opus'] = {
    family: 'custom-agy-opus',
    roles: ['assistant'],
    lead: false,
    available: true,
    evaluation: 'custom runtime member',
  };
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(catalog, null, 2));

  return templatePath;
}

function writeRepoTemplateWithStaleAgyOpusAndCustomAgyOpusAlias(projectRoot) {
  const templatePath = join(projectRoot, 'cat-template.json');
  const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
  writeFileSync(templatePath, JSON.stringify(template, null, 2));

  const catalog = JSON.parse(JSON.stringify(template));
  const bengal = catalog.breeds.find((breed) => breed.id === 'bengal');
  bengal.variants = bengal.variants.filter((variant) => variant.id !== 'agy-opus');
  catalog.breeds.push({
    id: 'custom-agy-opus-alias',
    catId: 'custom-agy-opus-alias',
    name: 'Custom AGY Opus Alias',
    displayName: 'Custom AGY Opus Alias',
    avatar: '/avatars/custom-agy-opus-alias.png',
    color: { primary: '#334155', secondary: '#e2e8f0' },
    mentionPatterns: ['@agy-opus'],
    roleDescription: 'Custom runtime member using the agy-opus mention alias',
    defaultVariantId: 'custom-agy-opus-alias-default',
    variants: [
      {
        id: 'custom-agy-opus-alias-default',
        clientId: 'openai',
        defaultModel: 'gpt-5.4',
        mcpSupport: true,
        cli: { command: 'codex', outputFormat: 'json' },
      },
    ],
  });
  catalog.roster['custom-agy-opus-alias'] = {
    family: 'custom-agy-opus-alias',
    roles: ['assistant'],
    lead: false,
    available: true,
    evaluation: 'custom runtime alias owner',
  };
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(catalog, null, 2));

  return templatePath;
}

function writeRepoTemplateAsRuntimeCatalog(projectRoot) {
  const templatePath = join(projectRoot, 'cat-template.json');
  const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
  writeFileSync(templatePath, JSON.stringify(template, null, 2));
  mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
  writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(template, null, 2));
  return templatePath;
}

function collectCatalogCatIds(catalog) {
  const catIds = new Set();
  for (const breed of catalog.breeds ?? []) {
    if (typeof breed.catId === 'string') catIds.add(breed.catId);
    for (const variant of breed.variants ?? []) {
      const catId = typeof variant.catId === 'string' ? variant.catId : breed.catId;
      if (catId) catIds.add(catId);
    }
  }
  return [...catIds].sort();
}

describe('cat-catalog-store', () => {
  // Isolate provider profiles to a clean tmpdir so tests don't read from ~/.cat-cafe/
  let savedGlobalRoot;
  let savedCodexHome;
  let savedCodexSqliteHome;
  const isolationRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-isolation-'));
  before(() => {
    savedGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = isolationRoot;
  });
  beforeEach(() => {
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = isolationRoot;
    savedCodexHome = process.env.CODEX_HOME;
    savedCodexSqliteHome = process.env.CODEX_SQLITE_HOME;
  });
  afterEach(() => {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    if (savedCodexSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
    else process.env.CODEX_SQLITE_HOME = savedCodexSqliteHome;
  });
  after(() => {
    if (savedGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = savedGlobalRoot;
  });

  it('bootstraps with an empty member list while preserving non-member template settings (#1651)', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-f127-default-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const runtimeCatalog = JSON.parse(readFileSync(catalogPath, 'utf-8'));

    assert.equal(runtimeCatalog.breeds.length, 0, 'members require explicit owner confirmation');
    assert.equal(runtimeCatalog.memberInitialization, 'user_selected_v1');
    assert.deepEqual(runtimeCatalog.roster?.owner, {
      family: 'owner',
      roles: ['owner'],
      lead: false,
      available: true,
      evaluation: 'co-creator / 大当家',
    });
    assert.deepEqual(
      Object.keys(runtimeCatalog.roster ?? {}).sort(),
      ['owner'],
      'the initial roster should only expose its owner',
    );
    // Non-breed config (reviewPolicy, coCreator) is preserved from template.
    assert.deepEqual(runtimeCatalog.reviewPolicy, template.reviewPolicy);
    assert.deepEqual(runtimeCatalog.coCreator, template.coCreator);
    bootstrapCatCatalog(projectRoot, templatePath);
    assert.deepEqual(
      JSON.parse(readFileSync(catalogPath, 'utf-8')),
      runtimeCatalog,
      'a second bootstrap must not enroll unconfirmed template members',
    );
  });

  it('preserves allowlisted glm52 dragon-li upgrades for a legacy runtime catalog', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-glm52-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    template.breeds.push({
      id: 'dragon-li',
      catId: 'glm52',
      name: '狸花猫',
      displayName: '狸花猫',
      avatar: '/avatars/glm52.png',
      color: { primary: '#D4A76A', secondary: '#F5EBD7' },
      mentionPatterns: ['@glm52', '@小狸花'],
      roleDescription: 'GLM-5.2',
      defaultVariantId: 'glm52-default',
      variants: [
        {
          id: 'glm52-default',
          catId: 'glm52',
          clientId: 'opencode',
          provider: 'zhipu',
          defaultModel: 'zhipu/glm-5.2',
          mcpSupport: true,
          cli: { command: 'opencode', outputFormat: 'ndjson' },
        },
      ],
    });
    template.roster.glm52 = {
      family: 'dragon-li',
      roles: ['chat'],
      lead: true,
      available: true,
      evaluation: 'GLM-5.2',
    };
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, { ...template, breeds: [template.breeds[0]] });
    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const runtimeCatalog = JSON.parse(readFileSync(catalogPath, 'utf-8'));

    assert.deepEqual(
      runtimeCatalog.breeds.map((breed) => breed.id),
      ['ragdoll', 'dragon-li'],
      'legacy runtime catalog should keep existing members and its allowlisted upgrade',
    );
    assert.equal(runtimeCatalog.roster?.glm52?.family, 'dragon-li', 'glm52 roster entry should be persisted');
  });

  it('backfills allowlisted grok-build, dsh, zcode, and qoder breeds into a legacy runtime catalog', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-harness-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    template.breeds.push(
      {
        id: 'grok-build',
        catId: 'grok-build',
        name: 'Grok Build',
        displayName: 'Grok Build',
        avatar: '/avatars/default.png',
        color: { primary: '#111111', secondary: '#E8E8E8' },
        mentionPatterns: ['@grok', '@grok-build'],
        roleDescription: 'Grok Build harness',
        defaultVariantId: 'grok-build-default',
        variants: [
          {
            id: 'grok-build-default',
            catId: 'grok-build',
            clientId: 'acp',
            defaultModel: 'grok-build',
            mcpSupport: true,
            acp: { command: 'grok', startupArgs: ['agent', '--always-approve', 'stdio'] },
          },
        ],
      },
      {
        id: 'dsh',
        catId: 'dsh',
        name: 'DeepSeek Harness',
        displayName: 'DeepSeek Harness',
        avatar: '/avatars/default.png',
        color: { primary: '#4D6BFE', secondary: '#D6DFFF' },
        mentionPatterns: ['@dsh', '@deepseek-harness'],
        roleDescription: 'DeepSeek Harness',
        defaultVariantId: 'dsh-default',
        variants: [
          {
            id: 'dsh-default',
            catId: 'dsh',
            clientId: 'acp',
            defaultModel: 'deepseek-v4-pro',
            mcpSupport: true,
            acp: { command: 'dsh', startupArgs: [] },
          },
        ],
      },
      {
        id: 'zcode',
        catId: 'zcode',
        name: 'ZCode',
        displayName: 'ZCode',
        avatar: '/avatars/default.png',
        color: { primary: '#3859FF', secondary: '#D9E1FF' },
        mentionPatterns: ['@zcode'],
        roleDescription: 'ZCode ADE',
        defaultVariantId: 'zcode-default',
        variants: [
          {
            id: 'zcode-default',
            catId: 'zcode',
            clientId: 'acp',
            defaultModel: 'GLM-5.2',
            mcpSupport: false,
            acp: { command: 'zcode', startupArgs: [] },
          },
        ],
      },
      {
        id: 'qoder',
        catId: 'qoder',
        name: '俄罗斯蓝猫 Qoder',
        displayName: '俄罗斯蓝猫 Qoder',
        nickname: '银线',
        avatar: '/avatars/default.png',
        color: { primary: '#7A8BA6', secondary: '#E4EAF2' },
        mentionPatterns: ['@qoder', '@银线'],
        roleDescription: 'Qoder CN L2 controlled tools',
        defaultVariantId: 'qoder-default',
        variants: [
          {
            id: 'qoder-default',
            catId: 'qoder',
            clientId: 'qoder',
            defaultModel: 'Qwen3.8-Max',
            mcpSupport: true,
            cli: { command: 'qodercn', outputFormat: 'json' },
          },
        ],
      },
    );
    template.roster['grok-build'] = {
      family: 'grok-build',
      roles: ['coder'],
      lead: false,
      available: true,
      evaluation: 'Grok Build',
    };
    template.roster.dsh = {
      family: 'dsh',
      roles: ['coder'],
      lead: false,
      available: true,
      evaluation: 'DeepSeek Harness',
    };
    template.roster.zcode = {
      family: 'zcode',
      roles: ['coder'],
      lead: false,
      available: true,
      evaluation: 'ZCode ADE',
    };
    template.roster.qoder = {
      family: 'qoder',
      roles: ['coder'],
      lead: false,
      available: true,
      evaluation: 'Qoder CN L2',
    };
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, makeF127BootstrapTemplate());

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const runtimeCatalog = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    const breedIds = runtimeCatalog.breeds.map((breed) => breed.id);
    assert.ok(breedIds.includes('grok-build'), 'allowlisted grok-build breed should be persisted');
    assert.ok(breedIds.includes('dsh'), 'allowlisted dsh breed should be persisted');
    assert.ok(breedIds.includes('zcode'), 'allowlisted zcode breed should be persisted');
    assert.ok(breedIds.includes('qoder'), 'allowlisted qoder breed should be persisted');
    assert.equal(runtimeCatalog.roster?.['grok-build']?.family, 'grok-build');
    assert.equal(runtimeCatalog.roster?.dsh?.family, 'dsh');
    assert.equal(runtimeCatalog.roster?.zcode?.family, 'zcode');
    assert.equal(runtimeCatalog.roster?.qoder?.family, 'qoder');
  });

  it('blocks qoder breed backfill when a hand-built cat already occupies the qoder identity', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-qoder-occupancy-'));
    const templatePath = join(projectRoot, 'cat-template.json');

    // Pre-upgrade template: the repo template before this PR — no qoder breed/roster.
    const legacyTemplate = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    legacyTemplate.breeds = legacyTemplate.breeds.filter((breed) => breed.id !== 'qoder');
    delete legacyTemplate.roster.qoder;
    writeFileSync(templatePath, JSON.stringify(legacyTemplate, null, 2));
    writeCatCatalog(projectRoot, legacyTemplate);
    bootstrapCatCatalog(projectRoot, templatePath);

    // Hand-built member occupying the qoder identity under a DIFFERENT breed id,
    // so the breed-id early-exit cannot mask the occupancy check under test.
    // `createRuntimeCat` only nests into an existing breed (the editor's contract),
    // so this uses a template breed id instead of inventing a runtime breed id.
    createRuntimeCat(projectRoot, {
      catId: 'qoder',
      breedId: 'ragdoll',
      name: '银线（手建）',
      displayName: '银线（手建）',
      nickname: '银线',
      avatar: '/avatars/default.png',
      color: { primary: '#7A8BA6', secondary: '#E4EAF2' },
      mentionPatterns: ['@qoder', '@银线'],
      accountRef: 'qoder-main',
      roleDescription: '手建占位：升级回填不得覆盖',
      personality: '本人自述',
      clientId: 'qoder',
      defaultModel: 'Qwen3.8-Max',
      mcpSupport: true,
      cli: { command: 'qodercn', outputFormat: 'json' },
    });
    const customRoster = readRuntimeCatCatalog(projectRoot).roster?.qoder;
    assert.ok(customRoster, 'hand-built cat must have a runtime roster entry');

    // Upgrade: swap in the current template (with the allowlisted qoder breed) and bootstrap.
    const currentTemplate = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(currentTemplate, null, 2));
    bootstrapCatCatalog(projectRoot, templatePath);

    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    assert.equal(
      hydrated.breeds.some((breed) => breed.id === 'qoder'),
      false,
      'template qoder breed must not backfill over the occupied qoder identity',
    );
    const custom = hydrated.breeds.find((breed) => breed.id === 'ragdoll');
    assert.ok(custom, 'hand-built member breed must survive the upgrade bootstrap');
    const customVariant = (custom.variants ?? []).find((variant) => variant.id === 'qoder-default');
    assert.ok(customVariant, 'hand-built qoder member must survive the upgrade bootstrap');
    assert.equal(customVariant.displayName, '银线（手建）', 'runtime displayName must be preserved');
    assert.equal(customVariant.personality, '本人自述', 'runtime personality must be preserved');
    assert.equal(customVariant.accountRef, 'qoder-main', 'runtime accountRef must be preserved');
    assert.deepEqual(
      hydrated.roster?.qoder,
      customRoster,
      'runtime roster entry must not be replaced by the template roster',
    );
  });

  it('records mcpSupport provenance on an explicit Hub update and keeps it on later edits', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-mcp-provenance-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);
    bootstrapCatCatalog(projectRoot, templatePath);

    updateRuntimeCat(projectRoot, 'qoder', { mcpSupport: false });
    const raw = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const variant = raw.breeds.flatMap((breed) => breed.variants ?? []).find((entry) => entry.catId === 'qoder');
    assert.equal(variant.mcpSupport, false, 'the switch value itself is unchanged');
    assert.equal(variant.mcpSupportExplicit, true, 'a Hub save records the explicit decision');
    assert.equal(
      toAllCatConfigs(readRuntimeCatCatalog(projectRoot)).qoder.mcpSupportExplicit,
      true,
      'the loader projects the provenance for the upgrade check',
    );

    // Saving unrelated fields must not erase the recorded decision.
    updateRuntimeCat(projectRoot, 'qoder', { roleDescription: '银线' });
    const after = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const afterVariant = after.breeds.flatMap((breed) => breed.variants ?? []).find((entry) => entry.catId === 'qoder');
    assert.equal(afterVariant.mcpSupportExplicit, true, 'unrelated saves preserve provenance');
  });

  it('keeps a hand-built qoder member nested under a template breed id (promotion provenance required)', async () => {
    // Reviewer repro (F317 Slice 3 r3): the editor accepts template breed ids
    // via createRuntimeCat({ breedId: 'ragdoll' }); parent-breed template
    // membership must NOT mark the variant as template-owned promotion debris.
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-qoder-ragdoll-'));
    const templatePath = join(projectRoot, 'cat-template.json');

    const legacyTemplate = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    legacyTemplate.breeds = legacyTemplate.breeds.filter((breed) => breed.id !== 'qoder');
    delete legacyTemplate.roster.qoder;
    writeFileSync(templatePath, JSON.stringify(legacyTemplate, null, 2));
    writeCatCatalog(projectRoot, legacyTemplate);
    bootstrapCatCatalog(projectRoot, templatePath);

    createRuntimeCat(projectRoot, {
      catId: 'qoder',
      breedId: 'ragdoll',
      name: '银线（手建）',
      displayName: '银线（手建）',
      nickname: '银线',
      avatar: '/avatars/default.png',
      color: { primary: '#7A8BA6', secondary: '#E4EAF2' },
      mentionPatterns: ['@qoder', '@银线'],
      accountRef: 'qoder-main',
      roleDescription: '手建占位：升级回填不得覆盖',
      personality: '本人自述',
      clientId: 'qoder',
      defaultModel: 'Qwen3.8-Max',
      mcpSupport: true,
      cli: { command: 'qodercn', outputFormat: 'json' },
    });
    const beforeRoster = readRuntimeCatCatalog(projectRoot).roster?.qoder;
    assert.ok(beforeRoster, 'hand-built cat must have a runtime roster entry');

    const currentTemplate = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(currentTemplate, null, 2));
    bootstrapCatCatalog(projectRoot, templatePath);

    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    assert.equal(
      hydrated.breeds.some((breed) => breed.id === 'qoder'),
      false,
      'template qoder breed must stay blocked by the occupying hand-built member',
    );
    const customBreed = hydrated.breeds.find((breed) => breed.id === 'ragdoll');
    assert.ok(customBreed, 'hand-built qoder member breed must survive the upgrade');
    const customVariant = (customBreed.variants ?? []).find((v) => v.id === 'qoder-default');
    assert.ok(customVariant, 'hand-built qoder variant under the template breed id must survive');
    assert.equal(customVariant.personality, '本人自述', 'runtime personality must be preserved');
    assert.equal(customVariant.accountRef, 'qoder-main', 'runtime accountRef must be preserved');
    assert.deepEqual(hydrated.roster?.qoder, beforeRoster, 'runtime roster entry must not be replaced');
  });

  it('does not re-add deleted qoder allowlisted breed during bootstrap or resolved reads', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-qoder-delete-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    writeCatCatalog(projectRoot, template);
    bootstrapCatCatalog(projectRoot, templatePath);
    await deleteRuntimeCat(projectRoot, 'qoder');
    bootstrapCatCatalog(projectRoot, templatePath);

    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    assert.equal(
      hydrated.breeds.some((breed) => breed.id === 'qoder'),
      false,
      'deleted qoder template breed must stay tombstoned after bootstrap',
    );
    assert.equal(hydrated.roster?.qoder, undefined);

    const all = toAllCatConfigs(loadResolvedCatConfig(templatePath));
    assert.equal(all.qoder, undefined, 'resolved reads must not revive deleted qoder');
  });

  it('does not re-add deleted glm52 allowlisted breed during bootstrap or resolved reads', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-glm52-delete-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);
    bootstrapCatCatalog(projectRoot, templatePath);
    await deleteRuntimeCat(projectRoot, 'glm52');
    bootstrapCatCatalog(projectRoot, templatePath);

    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    assert.equal(
      hydrated.breeds.some((breed) => breed.id === 'dragon-li'),
      false,
      'deleted glm52 template breed must stay tombstoned after bootstrap',
    );
    assert.equal(hydrated.roster?.glm52, undefined);

    const all = toAllCatConfigs(loadResolvedCatConfig(templatePath));
    assert.equal(all.glm52, undefined, 'resolved reads must not revive deleted glm52');
  });

  it('creates catalog file at .cat-cafe/cat-catalog.json', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    assert.equal(catalogPath, resolveCatCatalogPath(projectRoot));
    assert.ok(existsSync(catalogPath), 'runtime catalog should be created');
  });

  it('keeps existing .cat-cafe/cat-catalog.json runtime edits and leaves unbound variants alone', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));

    const runtimeConfig = validConfig();
    runtimeConfig.breeds[0].displayName = '运行时布偶猫';
    mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
    writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(runtimeConfig, null, 2));

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    assert.equal(hydrated.breeds[0]?.displayName, '运行时布偶猫');
    // clowder-ai#340: migration does NOT backfill accountRef — unbound variants stay unbound
    assert.equal(hydrated.breeds[0]?.variants[0]?.accountRef, undefined);
  });

  it('keeps existing custom runtime cats unbound during catalog migration', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-custom-runtime-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));

    const runtimeConfig = validConfig();
    runtimeConfig.breeds.push({
      id: 'custom-openai',
      catId: 'custom-openai',
      name: '自定义猫',
      displayName: '自定义猫',
      avatar: '/avatars/custom.png',
      color: { primary: '#22c55e', secondary: '#dcfce7' },
      mentionPatterns: ['@custom-openai'],
      roleDescription: '自定义运行时猫',
      defaultVariantId: 'custom-openai-default',
      variants: [
        {
          id: 'custom-openai-default',
          provider: 'openai',
          defaultModel: 'gpt-5.4-mini',
          mcpSupport: false,
          cli: { command: 'codex', outputFormat: 'json' },
        },
      ],
    });
    runtimeConfig.roster['custom-openai'] = {
      family: 'custom-openai',
      roles: ['assistant'],
      lead: false,
      available: true,
      evaluation: 'runtime custom',
    };

    mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
    writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(runtimeConfig, null, 2));

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    const customBreed = hydrated.breeds.find((breed) => breed.catId === 'custom-openai');
    assert.ok(customBreed, 'custom runtime breed should be preserved');
    assert.equal(customBreed?.variants[0]?.accountRef, undefined);
  });

  it('persists new template variants into matching existing runtime breeds during bootstrap', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-agy-opus-'));
    const templatePath = writeRepoTemplateWithStaleAgyOpusCatalog(projectRoot);

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    const bengal = hydrated.breeds.find((breed) => breed.id === 'bengal');
    const agyOpus = bengal?.variants.find((variant) => variant.id === 'agy-opus');

    assert.ok(agyOpus, 'bootstrap should persist agy-opus into the runtime catalog');
    assert.equal(agyOpus.catId, 'agy-opus');
    assert.ok(hydrated.roster['agy-opus'], 'bootstrap should persist the agy-opus roster entry');
  });

  it('extends fully blocked MCPs when bootstrap backfills AGY Opus', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-agy-opus-blocked-mcp-'));
    const templatePath = writeRepoTemplateWithStaleAgyOpusCatalog(projectRoot);
    const staleCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const existingCatIds = collectCatalogCatIds(staleCatalog);
    await writeCapabilitiesConfig(projectRoot, {
      version: 2,
      capabilities: [
        {
          id: 'project-disabled-tool',
          type: 'mcp',
          enabled: true,
          globalEnabled: true,
          source: 'external',
          mcpServer: { command: 'echo', args: [] },
          blockedCats: existingCatIds,
        },
        {
          id: 'enabled-tool',
          type: 'mcp',
          enabled: true,
          globalEnabled: true,
          source: 'external',
          mcpServer: { command: 'echo', args: [] },
          blockedCats: [],
        },
      ],
    });

    bootstrapCatCatalog(projectRoot, templatePath);

    const config = await readCapabilitiesConfig(projectRoot);
    const projectDisabledTool = config?.capabilities.find((cap) => cap.id === 'project-disabled-tool');
    const enabledTool = config?.capabilities.find((cap) => cap.id === 'enabled-tool');
    assert.deepEqual(projectDisabledTool?.blockedCats, [...existingCatIds, 'agy-opus']);
    assert.deepEqual(enabledTool?.blockedCats, []);
  });

  it('does not resurrect legacy-deleted template variants while backfilling agy-opus', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-legacy-deleted-'));
    const templatePath = writeRepoTemplateWithStaleAgyOpusAndLegacyDeletedAntigOpus(projectRoot);

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    const bengal = hydrated.breeds.find((breed) => breed.id === 'bengal');
    assert.ok(
      bengal?.variants.some((variant) => variant.id === 'agy-opus'),
      'F210 agy-opus should still backfill into an existing bengal runtime breed',
    );
    assert.equal(
      bengal?.variants.some((variant) => variant.id === 'antigravity-claude' || variant.catId === 'antig-opus'),
      false,
      'legacy-deleted built-in variants must not be resurrected by template backfill',
    );

    const resolved = loadResolvedCatConfig(templatePath);
    assert.ok(toAllCatConfigs(resolved)['agy-opus'], 'resolved reads should expose the F210 backfilled variant');
    assert.equal(toAllCatConfigs(resolved)['antig-opus'], undefined);
  });

  it('does not backfill AGY Opus when that catId is already used by a runtime member', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-agy-opus-conflict-'));
    const templatePath = writeRepoTemplateWithStaleAgyOpusAndCustomAgyOpus(projectRoot);

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    const bengal = hydrated.breeds.find((breed) => breed.id === 'bengal');
    const hasTemplateAgyOpus = bengal?.variants.some((variant) => {
      if (variant.id === 'agy-opus') return true;
      return variant.catId === 'agy-opus';
    });
    assert.equal(
      hasTemplateAgyOpus,
      false,
      'bootstrap must not add template agy-opus when the catId is already occupied',
    );
    assert.equal(hydrated.roster['agy-opus']?.family, 'custom-agy-opus');

    const all = toAllCatConfigs(loadResolvedCatConfig(templatePath));
    assert.equal(all['agy-opus']?.breedId, 'custom-agy-opus');
  });

  it('does not backfill AGY Opus when its mention alias is already used by a runtime member', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-agy-opus-alias-conflict-'));
    const templatePath = writeRepoTemplateWithStaleAgyOpusAndCustomAgyOpusAlias(projectRoot);

    const catalogPath = bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(catalogPath, 'utf-8'));
    const bengal = hydrated.breeds.find((breed) => breed.id === 'bengal');
    assert.equal(
      bengal?.variants.some((variant) => variant.id === 'agy-opus'),
      false,
      'bootstrap must not add template agy-opus when its alias is already occupied',
    );
    assert.equal(hydrated.roster['custom-agy-opus-alias']?.family, 'custom-agy-opus-alias');

    const all = toAllCatConfigs(loadResolvedCatConfig(templatePath));
    assert.equal(all['agy-opus'], undefined);
    assert.equal(all['custom-agy-opus-alias']?.breedId, 'custom-agy-opus-alias');
  });

  it('allows runtime writes to template-injected variants after bootstrap persists them', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-agy-opus-write-'));
    const templatePath = writeRepoTemplateWithStaleAgyOpusCatalog(projectRoot);

    bootstrapCatCatalog(projectRoot, templatePath);
    await updateRuntimeCat(projectRoot, 'agy-opus', { available: false });

    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    assert.equal(hydrated.roster['agy-opus']?.available, false);
  });

  it('backfills allowlisted codex-sol maine-coon variant into an existing runtime catalog (F203 Case C)', () => {
    // F203 Case C (F278 exact-source owner): codex-sol was previously runtime-only
    // (present in routing/detection code but not in catRegistry). Now registered
    // in cat-template.json + TEMPLATE_VARIANT_BACKFILL_ALLOWLIST — must backfill
    // into stale runtime catalogs without touching other variants or breaking
    // existing catalog roster entries. See PR #3329 review 4829735601.
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-codex-sol-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    // Real repo template already contains codex-sol variant (post-F203-Case-C)
    const template = JSON.parse(readFileSync(REPO_TEMPLATE_PATH, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    // Seed a stale runtime catalog that lacks codex-sol (simulates pre-F203 state)
    const staleCatalog = JSON.parse(readFileSync(templatePath, 'utf-8'));
    const staleMaine = staleCatalog.breeds.find((breed) => breed.id === 'maine-coon');
    staleMaine.variants = staleMaine.variants.filter((v) => v.catId !== 'codex-sol');
    delete staleCatalog.roster['codex-sol'];
    mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
    writeFileSync(resolveCatCatalogPath(projectRoot), JSON.stringify(staleCatalog, null, 2));

    // Bootstrap must backfill codex-sol from template into the stale catalog
    bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const maine = hydrated.breeds.find((breed) => breed.id === 'maine-coon');
    assert.ok(
      maine?.variants.some((variant) => variant.catId === 'codex-sol'),
      'codex-sol must backfill into existing maine-coon runtime breed',
    );
    assert.equal(
      hydrated.roster['codex-sol']?.family,
      'maine-coon',
      'bootstrap must persist the codex-sol roster entry for roster-driven surfaces',
    );
    assert.equal(hydrated.roster['codex-sol']?.available, true);

    // Resolved reads must expose both codex-sol identity and roster membership.
    const resolved = loadResolvedCatConfig(templatePath);
    const solConfig = toAllCatConfigs(resolved)['codex-sol'];
    assert.ok(solConfig, 'resolved reads must expose the F203 backfilled codex-sol variant');
    assert.equal(solConfig?.breedId, 'maine-coon');
    assert.equal(solConfig?.defaultModel, 'gpt-5.6-sol');
    assert.equal(resolved.roster['codex-sol']?.family, 'maine-coon');
    assert.equal(resolved.roster['codex-sol']?.available, true);
    assert.equal(
      getRoster(resolved)['codex-sol']?.roles.includes('peer-reviewer'),
      true,
      'roster-driven reviewer and Eval Hub surfaces must see codex-sol after upgrade',
    );
  });

  for (const catId of ['agy-opus', 'antig-opus']) {
    it(`does not re-add deleted template variant ${catId} during bootstrap or resolved reads`, async () => {
      const projectRoot = mkdtempSync(join(tmpdir(), `cat-catalog-store-${catId}-delete-`));
      const templatePath = writeRepoTemplateAsRuntimeCatalog(projectRoot);

      bootstrapCatCatalog(projectRoot, templatePath);
      await deleteRuntimeCat(projectRoot, catId);
      bootstrapCatCatalog(projectRoot, templatePath);

      const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
      const rawVariants = hydrated.breeds.flatMap((breed) => breed.variants ?? []);
      assert.equal(
        rawVariants.some((variant) => (variant.catId ?? '') === catId || variant.id === catId),
        false,
      );
      assert.equal(hydrated.roster?.[catId], undefined);

      const resolved = loadResolvedCatConfig(templatePath);
      assert.equal(toAllCatConfigs(resolved)[catId], undefined);
    });
  }

  it('creates a new runtime member without corrupting v2 top-level fields', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    selectFakeCodexHome(projectRoot);
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    await createRuntimeCat(projectRoot, {
      catId: 'spark-lite',
      breedId: 'spark-lite',
      name: '火花猫',
      displayName: '火花猫',
      avatar: '/avatars/spark.png',
      color: { primary: '#f97316', secondary: '#fed7aa' },
      mentionPatterns: ['@spark-lite', '@火花猫'],
      roleDescription: '快速执行',
      personality: '利落',
      clientId: 'openai',
      defaultModel: 'gpt-5.4-mini',
      mcpSupport: false,
      cli: { command: 'codex', outputFormat: 'json' },
    });

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(catalog.version, 2);
    assert.equal(catalog.coCreator?.name, 'Co-worker');
    assert.equal(catalog.reviewPolicy?.preferLead, true);
    assert.ok(catalog.roster?.opus, 'existing roster must be preserved');
    assert.deepEqual(catalog.roster?.['spark-lite'], {
      family: 'spark-lite',
      roles: ['assistant'],
      lead: false,
      available: true,
      evaluation: '火花猫 runtime member',
    });
    const created = catalog.breeds.find((breed) => breed.catId === 'spark-lite');
    assert.ok(created, 'spark-lite breed should be created');
    assert.equal(created.displayName, '火花猫');
    assert.deepEqual(created.mentionPatterns, ['@spark-lite', '@火花猫']);
    assert.equal(created.variants[0]?.clientId, 'openai');
  });

  it('persists voiceConfig when creating a runtime member', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    selectFakeCodexHome(projectRoot);
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    await createRuntimeCat(projectRoot, {
      catId: 'voice-cat',
      breedId: 'voice-cat',
      name: '声音猫',
      displayName: '声音猫',
      avatar: '/avatars/voice.png',
      color: { primary: '#0f766e', secondary: '#ccfbf1' },
      mentionPatterns: ['@voice-cat'],
      roleDescription: '声音配置验证',
      clientId: 'openai',
      defaultModel: 'gpt-5.4',
      mcpSupport: true,
      cli: { command: 'codex', outputFormat: 'json' },
      voiceConfig: {
        voice: 'clone-voice',
        langCode: 'zh',
        refAudio: '/uploads/ref-audio-1234-abcd.wav',
        refText: '参考文本',
        instruct: 'calm',
        speed: 1.1,
      },
    });

    const catalog = readRuntimeCatCatalog(projectRoot);
    const created = catalog.breeds.find((breed) => breed.catId === 'voice-cat');
    assert.ok(created, 'voice-cat breed should be created');
    assert.deepEqual(created.variants[0]?.voiceConfig, {
      voice: 'clone-voice',
      langCode: 'zh',
      refAudio: '/uploads/ref-audio-1234-abcd.wav',
      refText: '参考文本',
      instruct: 'calm',
      speed: 1.1,
    });
  });

  it('creates a member inside an existing breed without replacing its identity', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const template = validConfig();
    writeFileSync(join(projectRoot, 'cat-template.json'), JSON.stringify(template));
    writeCatCatalog(projectRoot, template);

    createRuntimeCat(projectRoot, {
      catId: 'opus55',
      breedId: 'ragdoll',
      name: '布偶猫 Opus 5.5',
      displayName: '宪宪',
      nickname: '宪宪',
      avatar: '/avatars/opus55.png',
      color: { primary: '#123456', secondary: '#abcdef' },
      mentionPatterns: ['@opus55'],
      roleDescription: '独立成员',
      personality: '直率',
      clientId: 'anthropic',
      defaultModel: 'claude-opus-5-5',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(catalog.breeds.filter((breed) => breed.id === 'ragdoll').length, 1);
    assert.equal(catalog.breeds.length, 1);
    assert.equal(catalog.roster.opus55.family, 'ragdoll');
    const resolved = toAllCatConfigs(catalog);
    assert.equal(resolved.opus55.breedId, 'ragdoll');
    assert.equal(resolved.opus55.relationshipKey, 'opus55', 'new member keeps an independent relationship persona');
    assert.equal(resolved.opus55.name, '布偶猫 Opus 5.5');
    assert.equal(resolved.opus55.displayName, '宪宪');
    assert.equal(resolved.opus55.avatar, '/avatars/opus55.png');
    assert.deepEqual(resolved.opus55.mentionPatterns, ['@opus55']);
    assert.equal(resolved.opus.name, '布偶猫');
  });

  it('moves a standalone member into an existing breed without losing member fields', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const template = validConfig();
    writeFileSync(join(projectRoot, 'cat-template.json'), JSON.stringify(template));
    writeCatCatalog(projectRoot, template);

    createRuntimeCat(projectRoot, {
      catId: 'opus55',
      name: '布偶猫 Opus 5.5',
      displayName: '宪宪',
      nickname: '小宪',
      avatar: '/avatars/opus55.png',
      color: { primary: '#123456', secondary: '#abcdef' },
      mentionPatterns: ['@opus55', '@小宪'],
      roleDescription: '独立成员',
      personality: '直率',
      teamStrengths: '设计',
      caution: null,
      sessionChain: false,
      clientId: 'anthropic',
      defaultModel: 'claude-opus-5-5',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    const before = toAllCatConfigs(readRuntimeCatCatalog(projectRoot)).opus55;
    const beforeProfiles = new FileProfileRepository({
      dataDir: projectRoot,
      relationshipKeyForCat: () => before.relationshipKey,
    });
    const beforePrimer = beforeProfiles.primerPath(beforeProfiles.scope('default-user', 'opus55'));

    updateRuntimeCat(projectRoot, 'opus55', { breedId: 'ragdoll' });

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(
      catalog.breeds.some((breed) => breed.id === 'opus55'),
      false,
    );
    assert.equal(catalog.roster.opus55.family, 'ragdoll');
    const after = toAllCatConfigs(catalog).opus55;
    for (const key of [
      'id',
      'name',
      'displayName',
      'nickname',
      'avatar',
      'color',
      'mentionPatterns',
      'roleDescription',
      'personality',
      'teamStrengths',
      'caution',
      'sessionChain',
      'clientId',
      'defaultModel',
      'mcpSupport',
      'cli',
    ]) {
      assert.deepEqual(after[key], before[key], `${key} must survive the move`);
    }
    assert.equal(after.breedId, 'ragdoll');
    assert.equal(
      after.relationshipKey,
      before.relationshipKey,
      'breed migration must not collapse relationship identity',
    );
    const afterProfiles = new FileProfileRepository({
      dataDir: projectRoot,
      relationshipKeyForCat: () => after.relationshipKey,
    });
    assert.equal(afterProfiles.primerPath(afterProfiles.scope('default-user', 'opus55')), beforePrimer);
    assert.equal(
      afterProfiles.scopeForPinnedPrimerTarget('default-user', 'opus55', 'relationship/opus55-primer.md')
        .relationshipKey,
      'opus55',
    );
    assert.equal(resolveCatGitAuthorName('opus55', after.breedId, after.defaultModel), 'Ragdoll-Opus-5.5');
    assert.equal(toAllCatConfigs(catalog).opus.name, '布偶猫');
  });

  it('updates an existing runtime member in place', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    await updateRuntimeCat(projectRoot, 'opus', {
      displayName: '运行时布偶猫',
      mentionPatterns: ['@opus', '@布偶猫', '@运行时布偶'],
      defaultModel: 'claude-opus-4-1',
      personality: '更严格',
    });

    const catalog = readRuntimeCatCatalog(projectRoot);
    const updated = catalog.breeds.find((breed) => breed.catId === 'opus');
    assert.ok(updated, 'opus breed should still exist');
    assert.equal(updated.displayName, '运行时布偶猫');
    assert.deepEqual(updated.mentionPatterns, ['@opus', '@布偶猫', '@运行时布偶']);
    assert.equal(updated.variants[0]?.defaultModel, 'claude-opus-4-1');
    assert.equal(updated.variants[0]?.personality, '更严格');
    assert.equal(catalog.coCreator?.mentionPatterns[0], '@co-worker');
  });

  it('keeps identity updates scoped to the edited default variant', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].nickname = '宪宪';
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    const before = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(before.opus.name, '布偶猫');
    assert.equal(before.opus.displayName, '布偶猫');
    assert.equal(before.opus.nickname, '宪宪');
    assert.equal(before['opus-sonnet'].name, '布偶猫');
    assert.equal(before['opus-sonnet'].displayName, '布偶猫');
    assert.equal(before['opus-sonnet'].nickname, '宪宪');

    await updateRuntimeCat(projectRoot, 'opus', {
      name: '默认布偶名',
      displayName: '默认布偶显示名',
      nickname: '默认布偶昵称',
    });

    const after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(after.opus.name, '默认布偶名');
    assert.equal(after.opus.displayName, '默认布偶显示名');
    assert.equal(after.opus.nickname, '默认布偶昵称');
    assert.equal(after['opus-sonnet'].name, '布偶猫');
    assert.equal(after['opus-sonnet'].displayName, '布偶猫');
    assert.equal(after['opus-sonnet'].nickname, '宪宪');

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.name, '布偶猫');
    assert.equal(breed.displayName, '布偶猫');
    assert.equal(breed.nickname, '宪宪');
    const defaultVariant = breed.variants.find((variant) => variant.id === 'opus-default');
    assert.ok(defaultVariant, 'opus-default variant should still exist');
    assert.equal(defaultVariant.name, '默认布偶名');
    assert.equal(defaultVariant.displayName, '默认布偶显示名');
    assert.equal(defaultVariant.nickname, '默认布偶昵称');
  });

  it('preserves displayName when only name changes on a member variant', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].displayName = '布偶显示名';
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus', {
      name: '默认布偶名',
    });

    let after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(after.opus.name, '默认布偶名');
    assert.equal(after.opus.displayName, '布偶显示名');
    assert.equal(after['opus-sonnet'].name, '布偶猫');
    assert.equal(after['opus-sonnet'].displayName, '布偶显示名');

    await updateRuntimeCat(projectRoot, 'opus-sonnet', {
      name: 'Sonnet 布偶名',
    });

    after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(after.opus.name, '默认布偶名');
    assert.equal(after.opus.displayName, '布偶显示名');
    assert.equal(after['opus-sonnet'].name, 'Sonnet 布偶名');
    assert.equal(after['opus-sonnet'].displayName, '布偶显示名');

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.name, '布偶猫');
    assert.equal(breed.displayName, '布偶显示名');
    const defaultVariant = breed.variants.find((variant) => variant.id === 'opus-default');
    assert.ok(defaultVariant, 'opus-default variant should still exist');
    assert.equal(defaultVariant.name, '默认布偶名');
    assert.equal(defaultVariant.displayName, undefined);
    const sonnetVariant = breed.variants.find((variant) => variant.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant should still exist');
    assert.equal(sonnetVariant.name, 'Sonnet 布偶名');
    assert.equal(sonnetVariant.displayName, undefined);
  });

  it('preserves name when only displayName changes on a member variant', async () => {
    // Fresh-catalog symmetric of P1 (name-only vs displayName-only):
    // patching displayName alone on a multi-variant breed member must NOT flip the
    // resolved `name` to the new displayName via the `variant.name ?? variant.displayName`
    // fallback chain in toAllCatConfigs.
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].displayName = '布偶显示名';
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    // (a) Default variant, no prior override: patch displayName only
    await updateRuntimeCat(projectRoot, 'opus', {
      displayName: '新布偶显示名',
    });

    let after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(after.opus.name, '布偶猫', 'opus resolved name must stay breed.name');
    assert.equal(after.opus.displayName, '新布偶显示名');
    assert.equal(after['opus-sonnet'].name, '布偶猫');
    assert.equal(after['opus-sonnet'].displayName, '布偶显示名');

    // (b) Non-default variant, no prior override: patch displayName only
    await updateRuntimeCat(projectRoot, 'opus-sonnet', {
      displayName: 'Sonnet 新显示名',
    });

    after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(after.opus.name, '布偶猫');
    assert.equal(after.opus.displayName, '新布偶显示名');
    assert.equal(after['opus-sonnet'].name, '布偶猫', 'opus-sonnet resolved name must stay breed.name');
    assert.equal(after['opus-sonnet'].displayName, 'Sonnet 新显示名');
  });

  it('preserves legacy variant.displayName-derived name when patching displayName only', async () => {
    // Legacy-catalog case: variant.displayName is set as an F32-b override but
    // variant.name (the field added in this PR) is unset. Pre-fix resolved name
    // comes from the `variant.name ?? variant.displayName ?? breed.name` fallback
    // chain and equals variant.displayName. A displayName-only patch on such a
    // legacy variant must snapshot the previously resolved name so partial edits
    // don't silently rename the member.
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].displayName = '布偶显示名';
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      // Legacy override: displayName only, no name field.
      displayName: 'Sonnet 独立显示名',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    // Baseline: legacy fallback resolves name from variant.displayName.
    const before = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(before['opus-sonnet'].name, 'Sonnet 独立显示名', 'legacy fallback baseline');

    await updateRuntimeCat(projectRoot, 'opus-sonnet', {
      displayName: 'Sonnet 新显示名',
    });

    const after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(
      after['opus-sonnet'].name,
      'Sonnet 独立显示名',
      'legacy displayName-derived name must persist across displayName-only patch',
    );
    assert.equal(after['opus-sonnet'].displayName, 'Sonnet 新显示名');
  });

  it('keeps identity updates scoped to the edited non-default variant', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].nickname = '宪宪';
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus-sonnet', {
      name: 'Sonnet 布偶名',
      displayName: 'Sonnet 布偶显示名',
      nickname: 'Sonnet 布偶昵称',
    });

    const after = toAllCatConfigs(readRuntimeCatCatalog(projectRoot));
    assert.equal(after.opus.name, '布偶猫');
    assert.equal(after.opus.displayName, '布偶猫');
    assert.equal(after.opus.nickname, '宪宪');
    assert.equal(after['opus-sonnet'].name, 'Sonnet 布偶名');
    assert.equal(after['opus-sonnet'].displayName, 'Sonnet 布偶显示名');
    assert.equal(after['opus-sonnet'].nickname, 'Sonnet 布偶昵称');

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.name, '布偶猫');
    assert.equal(breed.displayName, '布偶猫');
    assert.equal(breed.nickname, '宪宪');
    const sonnetVariant = breed.variants.find((variant) => variant.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant should still exist');
    assert.equal(sonnetVariant.name, 'Sonnet 布偶名');
    assert.equal(sonnetVariant.displayName, 'Sonnet 布偶显示名');
    assert.equal(sonnetVariant.nickname, 'Sonnet 布偶昵称');
  });

  it('persists and clears voiceConfig when updating a runtime member', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    await updateRuntimeCat(projectRoot, 'opus', {
      voiceConfig: {
        voice: 'updated-clone',
        langCode: 'zh',
        refAudio: '/uploads/ref-audio-5678-efab.mp3',
        refText: '更新后的参考文本',
      },
    });

    let catalog = readRuntimeCatCatalog(projectRoot);
    let updated = catalog.breeds.find((breed) => breed.catId === 'opus');
    assert.ok(updated, 'opus breed should still exist');
    assert.deepEqual(updated.variants[0]?.voiceConfig, {
      voice: 'updated-clone',
      langCode: 'zh',
      refAudio: '/uploads/ref-audio-5678-efab.mp3',
      refText: '更新后的参考文本',
    });

    await updateRuntimeCat(projectRoot, 'opus', { voiceConfig: null });

    catalog = readRuntimeCatCatalog(projectRoot);
    updated = catalog.breeds.find((breed) => breed.catId === 'opus');
    assert.ok(updated, 'opus breed should still exist after clearing voiceConfig');
    assert.equal(updated.variants[0]?.voiceConfig, undefined);
  });

  it('persists acp tombstone when disabling template-inherited ACP transport', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    selectFakeCodexHome(projectRoot);
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].variants[0].clientId = 'google';
    template.breeds[0].variants[0].acp = { command: 'gemini', startupArgs: ['--acp'] };
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus', { clientId: 'openai', acp: null });

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    assert.equal(rawCatalog.breeds[0].variants[0].acp, null, 'runtime overlay must keep an ACP tombstone');

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      assert.equal(getAcpConfig('opus'), undefined, 'template ACP must not reappear after runtime acp:null');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('migrates legacy built-in Gemini consumer carrier to AGY without touching custom Google cats', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    const siameseVariant = template.breeds.find((breed) => breed.id === 'siamese').variants[0];
    siameseVariant.clientId = 'google';
    siameseVariant.cli = { command: 'agy', outputFormat: 'plainText', defaultArgs: [] };
    delete siameseVariant.provider;
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    const catalog = makeF127BootstrapTemplate();
    const legacyVariant = catalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    legacyVariant.clientId = 'google';
    legacyVariant.defaultModel = 'gemini-3.1-pro-preview';
    legacyVariant.cli = { command: 'gemini', outputFormat: 'stream-json', defaultArgs: [] };
    legacyVariant.acp = {
      command: 'gemini',
      startupArgs: ['--acp', '--approval-mode', 'yolo'],
      supportsMultiplexing: true,
    };
    delete legacyVariant.provider;
    catalog.breeds.push({
      id: 'custom-google',
      catId: 'custom-google',
      name: 'Custom Google',
      displayName: 'Custom Google',
      avatar: '/avatars/gemini.png',
      color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
      mentionPatterns: ['@custom-google'],
      roleDescription: 'Custom Google fallback',
      defaultVariantId: 'custom-google-default',
      variants: [
        {
          id: 'custom-google-default',
          clientId: 'google',
          defaultModel: 'enterprise-model',
          mcpSupport: true,
          cli: { command: 'gemini', outputFormat: 'stream-json', defaultArgs: ['--enterprise'] },
          acp: { command: 'gemini', startupArgs: ['--acp'] },
        },
      ],
    });
    writeCatCatalog(projectRoot, catalog);

    bootstrapCatCatalog(projectRoot, templatePath);

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const migrated = rawCatalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    assert.deepEqual(migrated.cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
    assert.equal(migrated.acp, null, 'legacy built-in Gemini ACP must be tombstoned so getAcpConfig cannot revive it');
    assert.equal(
      migrated.defaultModel,
      'Gemini 3.1 Pro (High)',
      'legacy built-in Gemini model ids must migrate to AGY selector labels',
    );

    const custom = rawCatalog.breeds.find((breed) => breed.id === 'custom-google').variants[0];
    assert.deepEqual(custom.cli, { command: 'gemini', outputFormat: 'stream-json', defaultArgs: ['--enterprise'] });
    assert.deepEqual(custom.acp, { command: 'gemini', startupArgs: ['--acp'] });
  });

  it('migrates existing gemini35 catalogs from Gemini 3.5 identity to Gemini 3.6', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-gemini36-from35-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    const templateBreed = template.breeds.find((breed) => breed.id === 'siamese');
    templateBreed.catId = 'gemini35';
    templateBreed.name = '暹罗猫 Gemini 3.6 Flash';
    templateBreed.mentionPatterns = [
      '@gemini35',
      '@gemini-35',
      '@gemini3.5',
      '@gemini36',
      '@gemini-36',
      '@gemini3.6',
      '@暹罗gemini35',
      '@暹罗gemini36',
    ];
    templateBreed.roleDescription = '暹罗猫 Gemini 3.6 Flash，视觉设计和创意顾问';
    templateBreed.variants[0].clientId = 'google';
    templateBreed.variants[0].variantLabel = 'Gemini 3.6 Flash';
    templateBreed.variants[0].defaultModel = 'Gemini 3.6 Flash (High)';
    templateBreed.variants[0].cli = { command: 'agy', outputFormat: 'plainText', defaultArgs: [] };
    delete templateBreed.variants[0].provider;
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    const catalog = makeF127BootstrapTemplate();
    const legacyBreed = catalog.breeds.find((breed) => breed.id === 'siamese');
    legacyBreed.catId = 'gemini35';
    legacyBreed.name = '暹罗猫 Gemini 3.5 Flash';
    legacyBreed.mentionPatterns = ['@gemini35', '@gemini-35', '@gemini3.5', '@暹罗gemini35'];
    legacyBreed.roleDescription = '暹罗猫 Gemini 3.5 Flash，视觉设计和创意顾问';
    const legacyVariant = legacyBreed.variants[0];
    legacyVariant.clientId = 'google';
    legacyVariant.variantLabel = 'Gemini 3.5 Flash';
    legacyVariant.defaultModel = 'gemini-3.5-flash';
    legacyVariant.cli = { command: 'gemini', outputFormat: 'stream-json', defaultArgs: [] };
    legacyVariant.acp = { command: 'gemini', startupArgs: ['--acp'] };
    delete legacyVariant.provider;
    writeCatCatalog(projectRoot, catalog);

    bootstrapCatCatalog(projectRoot, templatePath);

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const migratedBreed = rawCatalog.breeds.find((breed) => breed.id === 'siamese');
    const migrated = migratedBreed.variants[0];
    assert.equal(migratedBreed.name, '暹罗猫 Gemini 3.6 Flash');
    assert.equal(migratedBreed.roleDescription, '暹罗猫 Gemini 3.6 Flash，视觉设计和创意顾问');
    for (const alias of ['@gemini36', '@gemini-36', '@gemini3.6', '@暹罗gemini36']) {
      assert.ok(migratedBreed.mentionPatterns.includes(alias), `existing catalog gains ${alias}`);
    }
    assert.equal(migratedBreed.mentionPatterns.includes('@flash'), false);
    assert.equal(migratedBreed.mentionPatterns.includes('@暹罗flash'), false);
    assert.equal(migrated.variantLabel, 'Gemini 3.6 Flash');
    assert.equal(migrated.defaultModel, 'Gemini 3.6 Flash (High)');
    assert.deepEqual(migrated.cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
    assert.equal(migrated.acp, null);
  });

  it('migrates already-normalized gemini35 3.5 labels to the Gemini 3.6 selector', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-gemini36-label-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    const templateBreed = template.breeds.find((breed) => breed.id === 'siamese');
    templateBreed.catId = 'gemini35';
    templateBreed.variants[0].clientId = 'google';
    templateBreed.variants[0].cli = { command: 'agy', outputFormat: 'plainText', defaultArgs: [] };
    delete templateBreed.variants[0].provider;
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    const catalog = makeF127BootstrapTemplate();
    const legacyBreed = catalog.breeds.find((breed) => breed.id === 'siamese');
    legacyBreed.catId = 'gemini35';
    const legacyVariant = legacyBreed.variants[0];
    legacyVariant.clientId = 'google';
    legacyVariant.defaultModel = 'Gemini 3.5 Flash (High)';
    legacyVariant.cli = { command: 'agy', outputFormat: 'plainText', defaultArgs: [] };
    delete legacyVariant.provider;
    writeCatCatalog(projectRoot, catalog);

    bootstrapCatCatalog(projectRoot, templatePath);

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const migrated = rawCatalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    assert.equal(migrated.defaultModel, 'Gemini 3.6 Flash (High)');
  });

  it('splits transient in-place 3.8 catalogs into disabled gemini35 plus current gemini38', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-gemini38-split-'));
    const templatePath = REPO_TEMPLATE_PATH;
    const catalog = makeF127BootstrapTemplate();
    const legacyBreed = catalog.breeds.find((breed) => breed.id === 'siamese');
    legacyBreed.id = 'gemini35';
    legacyBreed.catId = 'gemini35';
    legacyBreed.name = '暹罗猫 Gemini 3.8 Flash';
    legacyBreed.mentionPatterns = ['@gemini35', '@gemini36', '@gemini38', '@gemini-38', '@gemini3.8', '@flash'];
    legacyBreed.roleDescription = '暹罗猫 Gemini 3.8 Flash，视觉设计和创意顾问';
    legacyBreed.defaultVariantId = 'gemini35-default';
    const legacyVariant = legacyBreed.variants[0];
    legacyVariant.id = 'gemini35-default';
    legacyVariant.clientId = 'google';
    legacyVariant.variantLabel = 'Gemini 3.8 Flash';
    legacyVariant.defaultModel = 'Gemini 3.8 Flash (High)';
    legacyVariant.cli = { command: 'agy', outputFormat: 'plainText', defaultArgs: [] };
    delete legacyVariant.provider;
    catalog.roster.gemini35 = {
      family: 'siamese',
      roles: ['designer'],
      lead: false,
      available: true,
      evaluation: 'transient in-place 3.8',
    };
    writeCatCatalog(projectRoot, catalog);

    bootstrapCatCatalog(projectRoot, templatePath);

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const migratedBreed = rawCatalog.breeds.find((breed) => breed.id === 'gemini35');
    const gemini35 = migratedBreed.variants.find((variant) => variant.id === 'gemini35-default');
    const gemini38 = migratedBreed.variants.find((variant) => variant.catId === 'gemini38');
    assert.equal(migratedBreed.name, '暹罗猫 Gemini 3.6 Flash');
    assert.equal(gemini35.variantLabel, 'Gemini 3.6 Flash');
    assert.equal(gemini35.defaultModel, 'Gemini 3.6 Flash (High)');
    assert.equal(rawCatalog.roster.gemini35.available, false);
    assert.ok(!migratedBreed.mentionPatterns.some((alias) => alias.includes('3.8')));
    assert.equal(migratedBreed.mentionPatterns.includes('@flash'), false);
    assert.ok(gemini38, 'gemini38 variant is backfilled into the existing Siamese breed');
    assert.equal(gemini38.defaultModel, 'Gemini 3.8 Flash (High)');
    assert.ok(gemini38.mentionPatterns.includes('@flash'));
    assert.equal(rawCatalog.roster.gemini38.available, true);
  });

  it('migrates persisted Gemini 2.5 ids to AGY selector labels when carrier is already AGY', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    const catalog = makeF127BootstrapTemplate();
    const legacyVariant = catalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    legacyVariant.catId = 'gemini25';
    legacyVariant.clientId = 'google';
    legacyVariant.defaultModel = 'gemini-2.5-pro';
    legacyVariant.cli = { command: 'agy', outputFormat: 'plainText', defaultArgs: [] };
    delete legacyVariant.provider;
    writeCatCatalog(projectRoot, catalog);

    bootstrapCatCatalog(projectRoot, templatePath);

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const migrated = rawCatalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    assert.deepEqual(migrated.cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
    assert.equal(migrated.defaultModel, 'Gemini 3.1 Pro (High)');
  });

  it('preserves built-in Gemini fallback model ids when custom CLI args prevent carrier migration', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = makeF127BootstrapTemplate();
    writeFileSync(templatePath, JSON.stringify(template, null, 2));

    const catalog = makeF127BootstrapTemplate();
    const legacyVariant = catalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    legacyVariant.clientId = 'google';
    legacyVariant.defaultModel = 'gemini-enterprise-fallback';
    legacyVariant.cli = { command: 'gemini', outputFormat: 'stream-json', defaultArgs: ['--enterprise'] };
    delete legacyVariant.provider;
    writeCatCatalog(projectRoot, catalog);

    bootstrapCatCatalog(projectRoot, templatePath);

    const rawCatalog = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));
    const preserved = rawCatalog.breeds.find((breed) => breed.id === 'siamese').variants[0];
    assert.deepEqual(preserved.cli, { command: 'gemini', outputFormat: 'stream-json', defaultArgs: ['--enterprise'] });
    assert.equal(preserved.defaultModel, 'gemini-enterprise-fallback');
  });

  it('keeps sessionChain updates scoped to non-default variants', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].features = { sessionChain: true };
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus-sonnet', { sessionChain: false });

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.features?.sessionChain, true);
    const sonnetVariant = breed.variants.find((variant) => variant.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant should still exist');
    assert.equal(sonnetVariant.sessionChain, false);
    const defaultVariant = breed.variants.find((variant) => variant.id === 'opus-default');
    assert.ok(defaultVariant, 'opus-default variant should still exist');
    assert.equal(defaultVariant.sessionChain, undefined);
  });

  it('keeps roleDescription updates scoped to non-default variants', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus-sonnet', { roleDescription: '副手架构师' });

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.roleDescription, '主架构师');
    const sonnetVariant = breed.variants.find((variant) => variant.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant should still exist');
    assert.equal(sonnetVariant.roleDescription, '副手架构师');
    const defaultVariant = breed.variants.find((variant) => variant.id === 'opus-default');
    assert.ok(defaultVariant, 'opus-default variant should still exist');
    assert.equal(defaultVariant.roleDescription, undefined);
  });

  it('keeps roleDescription updates scoped to the default variant', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus', { roleDescription: '默认成员专属职责' });

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.roleDescription, '主架构师');
    const defaultVariant = breed.variants.find((variant) => variant.id === 'opus-default');
    assert.ok(defaultVariant, 'opus-default variant should still exist');
    assert.equal(defaultVariant.roleDescription, '默认成员专属职责');
    const sonnetVariant = breed.variants.find((variant) => variant.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant should still exist');
    assert.equal(sonnetVariant.roleDescription, undefined);
  });

  it('keeps sessionChain updates scoped to the default variant', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    const template = validConfig();
    template.breeds[0].features = { sessionChain: true };
    template.breeds[0].variants.push({
      id: 'opus-sonnet',
      catId: 'opus-sonnet',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-4-5-20250929',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    writeFileSync(templatePath, JSON.stringify(template, null, 2));
    writeCatCatalog(projectRoot, template);

    await updateRuntimeCat(projectRoot, 'opus', { sessionChain: false });

    const catalog = readRuntimeCatCatalog(projectRoot);
    const breed = catalog.breeds.find((item) => item.id === 'ragdoll');
    assert.ok(breed, 'ragdoll breed should still exist');
    assert.equal(breed.features?.sessionChain, true);
    const defaultVariant = breed.variants.find((variant) => variant.id === 'opus-default');
    assert.ok(defaultVariant, 'opus-default variant should still exist');
    assert.equal(defaultVariant.sessionChain, false);
    const sonnetVariant = breed.variants.find((variant) => variant.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant should still exist');
    assert.equal(sonnetVariant.sessionChain, undefined);
  });

  it('does not overwrite runtime catalog when validation fails', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    // Trigger eager migration (F136 Phase 4d backfills accountRef on first read)
    readRuntimeCatCatalog(projectRoot);
    const catalogPath = resolveCatCatalogPath(projectRoot);

    // Empty defaultModel is now allowed (OAuth/subscription CLIs use built-in defaults;
    // api_key accounts are validated at the route level in validateAccountBindingOrThrow).
    updateRuntimeCat(projectRoot, 'opus', { defaultModel: '' });
    const afterRaw = readFileSync(catalogPath, 'utf-8');
    const afterConfig = JSON.parse(afterRaw);
    const variant = afterConfig.breeds[0].variants[0];
    assert.equal(variant.defaultModel, '', 'empty defaultModel should persist for OAuth accounts');
  });

  it('rejects runtime members that reuse an alias from another cat', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    selectFakeCodexHome(projectRoot);
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    // Trigger eager migration (F136 Phase 4d backfills accountRef on first read)
    readRuntimeCatCatalog(projectRoot);
    const catalogPath = resolveCatCatalogPath(projectRoot);
    const beforeRaw = readFileSync(catalogPath, 'utf-8');

    assert.throws(() => {
      createRuntimeCat(projectRoot, {
        catId: 'spark-lite',
        breedId: 'spark-lite',
        name: '火花猫',
        displayName: '火花猫',
        avatar: '/avatars/spark.png',
        color: { primary: '#f97316', secondary: '#fed7aa' },
        mentionPatterns: ['@opus', '@spark-lite'],
        roleDescription: '快速执行',
        clientId: 'openai',
        defaultModel: 'gpt-5.4',
        mcpSupport: false,
        cli: { command: 'codex', outputFormat: 'json' },
      });
    }, /mention alias "@opus" is already used by cat "opus"/i);

    const afterRaw = readFileSync(catalogPath, 'utf-8');
    assert.equal(afterRaw, beforeRaw, 'failed create must not mutate runtime catalog');
  });

  it('deletes a runtime-created member without touching the rest of the catalog', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-'));
    selectFakeCodexHome(projectRoot);
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    await createRuntimeCat(projectRoot, {
      catId: 'temp-cat',
      breedId: 'temp-cat',
      name: '临时猫',
      displayName: '临时猫',
      avatar: '/avatars/temp.png',
      color: { primary: '#64748b', secondary: '#cbd5e1' },
      mentionPatterns: ['@temp-cat'],
      roleDescription: '临时成员',
      personality: '临时',
      clientId: 'openai',
      defaultModel: 'gpt-5.4',
      mcpSupport: false,
      cli: { command: 'codex', outputFormat: 'json' },
    });

    await deleteRuntimeCat(projectRoot, 'temp-cat');

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(
      catalog.breeds.some((breed) => breed.catId === 'temp-cat'),
      false,
    );
    assert.equal(
      catalog.breeds.some((breed) => breed.catId === 'opus'),
      true,
    );
    assert.ok(catalog.roster?.opus, 'existing v2 metadata must stay intact');
  });

  it('allows deletion of any cat regardless of legacy source field', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-delete-any-'));
    const templatePath = join(projectRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    deleteRuntimeCat(projectRoot, 'opus');

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(
      catalog.breeds.some((breed) => breed.catId === 'opus'),
      false,
    );
  });

  it('ignores sibling CAT_TEMPLATE_PATH prefixes during runtime cat operations', async () => {
    const parentRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-boundary-'));
    const projectRoot = join(parentRoot, 'clowder-ai');
    const siblingRoot = join(parentRoot, 'clowder-ai-old');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(siblingRoot, { recursive: true });
    selectFakeCodexHome(projectRoot);

    const templatePath = join(projectRoot, 'cat-template.json');
    const siblingTemplatePath = join(siblingRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeFileSync(siblingTemplatePath, JSON.stringify(makeSiblingTemplate('shadow-seed'), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    const previousTemplatePath = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = siblingTemplatePath;
    try {
      await createRuntimeCat(projectRoot, {
        catId: 'temp-cat',
        breedId: 'temp-cat',
        name: '临时猫',
        displayName: '临时猫',
        avatar: '/avatars/temp.png',
        color: { primary: '#64748b', secondary: '#cbd5e1' },
        mentionPatterns: ['@temp-cat'],
        roleDescription: '临时成员',
        personality: '临时',
        clientId: 'openai',
        defaultModel: 'gpt-5.4',
        mcpSupport: false,
        cli: { command: 'codex', outputFormat: 'json' },
      });
    } finally {
      if (previousTemplatePath === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = previousTemplatePath;
    }

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(
      catalog.breeds.some((breed) => breed.catId === 'opus'),
      true,
      'local catalog breeds should be preserved',
    );
    assert.equal(
      catalog.breeds.some((breed) => breed.catId === 'shadow-seed'),
      false,
      'sibling template must not leak into this project',
    );
  });

  it('does not treat sibling-template seeds as local seeds during delete checks', async () => {
    const parentRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-delete-boundary-'));
    const projectRoot = join(parentRoot, 'clowder-ai');
    const siblingRoot = join(parentRoot, 'clowder-ai-old');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(siblingRoot, { recursive: true });
    selectFakeCodexHome(projectRoot);

    const templatePath = join(projectRoot, 'cat-template.json');
    const siblingTemplatePath = join(siblingRoot, 'cat-template.json');
    writeFileSync(templatePath, JSON.stringify(validConfig(), null, 2));
    writeFileSync(siblingTemplatePath, JSON.stringify(makeSiblingTemplate('shadow-seed'), null, 2));
    writeCatCatalog(projectRoot, validConfig());

    await createRuntimeCat(projectRoot, {
      catId: 'shadow-seed',
      breedId: 'shadow-seed',
      name: '影子临时猫',
      displayName: '影子临时猫',
      avatar: '/avatars/shadow.png',
      color: { primary: '#334155', secondary: '#cbd5f5' },
      mentionPatterns: ['@shadow-seed'],
      roleDescription: '用于路径边界验证',
      clientId: 'openai',
      defaultModel: 'gpt-5.4',
      mcpSupport: false,
      cli: { command: 'codex', outputFormat: 'json' },
    });

    const previousTemplatePath = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = siblingTemplatePath;
    try {
      await deleteRuntimeCat(projectRoot, 'shadow-seed');
    } finally {
      if (previousTemplatePath === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = previousTemplatePath;
    }

    const catalog = readRuntimeCatCatalog(projectRoot);
    assert.equal(
      catalog.breeds.some((breed) => breed.catId === 'shadow-seed'),
      false,
      'runtime cat matching a sibling seed id should still be deletable',
    );
  });

  // clowder-ai#340: removed api_key bootstrap model fallback test — filterBootstrapCatalog + bootstrapBindings deleted

  it('drops legacy variants whose catId is a standalone breed in the template', () => {
    // Real-world repro: template has been updated to a new shape (opus-47 promoted to
    // its own top-level breed), but the runtime catalog is still on the *old* shape
    // (opus-47 nested under ragdoll.variants). Without consulting template breed.ids,
    // migration would not detect the legacy variant — toAllCatConfigs() then throws
    // Duplicate catId once template+catalog are deep-merged.
    const projectRoot = mkdtempSync(join(tmpdir(), 'cat-catalog-store-template-driven-'));
    const templatePath = join(projectRoot, 'cat-template.json');

    // Template = new shape with opus-47 as a standalone breed
    const templateConfig = validConfig();
    templateConfig.breeds.push({
      id: 'opus-47',
      catId: 'opus-47',
      name: '布偶猫 Opus 4.7',
      displayName: '布偶猫',
      avatar: '/avatars/opus-47.png',
      color: { primary: '#7B1FA2', secondary: '#E1BEE7' },
      mentionPatterns: ['@opus-47'],
      roleDescription: 'Opus 4.7',
      defaultVariantId: 'opus-47-default',
      variants: [
        {
          id: 'opus-47-default',
          catId: 'opus-47',
          clientId: 'anthropic',
          defaultModel: 'claude-opus-4-7',
          mcpSupport: true,
          cli: { command: 'claude', outputFormat: 'stream-json' },
        },
      ],
    });
    writeFileSync(templatePath, JSON.stringify(templateConfig, null, 2));

    // Runtime catalog = legacy shape — opus-47 still nested under ragdoll, NO standalone breed
    const runtimeConfig = validConfig();
    runtimeConfig.breeds[0].variants.push({
      id: 'legacy-opus-47',
      catId: 'opus-47',
      variantLabel: 'Opus 4.7 (legacy)',
      displayName: '布偶猫',
      mentionPatterns: ['@opus-47'],
      provider: 'anthropic',
      defaultModel: 'claude-opus-4-7',
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'stream-json' },
    });
    mkdirSync(join(projectRoot, '.cat-cafe'), { recursive: true });
    writeFileSync(join(projectRoot, '.cat-cafe', 'cat-catalog.json'), JSON.stringify(runtimeConfig, null, 2));

    bootstrapCatCatalog(projectRoot, templatePath);
    const hydrated = JSON.parse(readFileSync(resolveCatCatalogPath(projectRoot), 'utf-8'));

    const ragdoll = hydrated.breeds.find((b) => b.id === 'ragdoll');
    assert.equal(
      ragdoll.variants.find((v) => v.catId === 'opus-47'),
      undefined,
      'legacy ragdoll/variants[opus-47] should be removed because template promoted opus-47 to its own breed',
    );
    // Default variant whose catId matches its own breed must NOT be dropped
    assert.ok(
      ragdoll.variants.find((v) => v.id === 'opus-default'),
      'opus-default (catId matches own breed) should be preserved',
    );
    // Catalog itself does NOT need to grow the standalone breed — deep merge with
    // template will surface it. Migration is purely about removing the legacy duplicate.
    assert.equal(
      hydrated.breeds.find((b) => b.id === 'opus-47'),
      undefined,
      'catalog should not grow the standalone breed by itself; deep merge handles that',
    );
  });
});
