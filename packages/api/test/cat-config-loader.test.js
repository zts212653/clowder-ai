import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const {
  loadCatConfig,
  getDefaultVariant,
  toFlatConfigs,
  toAllCatConfigs,
  findBreedByMention,
  isSessionChainEnabled,
  getMissionHubSelfClaimScope,
  getDefaultCatId,
  buildCatIdToBreedIndex,
  getCatEffort,
  resolveCatCarrier,
  getAcpConfig,
  getCatFamily,
  bootstrapDefaultCatCatalog,
  _resetCachedConfig,
} = await import('../dist/config/cat-config-loader.js');
const { getProjectResolvedCats } = await import('../dist/config/resolved-cats.js');

/** Create a temp JSON file with given content, return path */
function writeTempConfig(data) {
  const dir = mkdtempSync(join(tmpdir(), 'cat-template-'));
  const path = join(dir, 'cat-template.json');
  writeFileSync(path, JSON.stringify(data));
  return path;
}

/** Minimal valid config for testing */
function validConfig() {
  return {
    version: 1,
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
            clientId: 'anthropic',
            defaultModel: 'claude-sonnet-4-5-20250929',
            mcpSupport: true,
            cli: { command: 'claude', outputFormat: 'stream-json' },
            personality: '温柔',
          },
        ],
      },
    ],
  };
}

describe('cat-config-loader', () => {
  describe('loadCatConfig', () => {
    it('loads valid JSON successfully', () => {
      const path = writeTempConfig(validConfig());
      const config = loadCatConfig(path);
      assert.equal(config.version, 1);
      assert.equal(config.breeds.length, 1);
      assert.equal(config.breeds[0].id, 'ragdoll');
    });

    it('tolerates obsolete CLI window fields as inert catalog input', () => {
      for (const cli of [
        { command: 'codex', outputFormat: 'json', autoCompactTokenLimit: 90000 },
        { command: 'codex', outputFormat: 'json', contextWindow: -1, autoCompactTokenLimit: 100001 },
        { command: 'codex', outputFormat: 'json', contextWindow: 100000, autoCompactTokenLimit: 100001 },
      ]) {
        const config = validConfig();
        config.breeds[0].variants[0].clientId = 'openai';
        config.breeds[0].variants[0].defaultModel = 'gpt-5.6-sol';
        config.breeds[0].variants[0].cli = cli;

        const loadedCli = loadCatConfig(writeTempConfig(config)).breeds[0].variants[0].cli;
        assert.equal(loadedCli.autoCompactTokenLimit, undefined, 'obsolete compact limit must be stripped');
        assert.equal(
          loadedCli.contextWindow,
          cli.contextWindow === 100000 ? 100000 : undefined,
          'only a valid legacy contextWindow remains available for top-level migration',
        );
      }
    });

    it('resolves the canonical member carrier at the config boundary only', () => {
      assert.equal(resolveCatCarrier({ carrier: 'sdk', transport: 'acp' }), 'sdk');
      assert.equal(resolveCatCarrier({ transport: 'acp' }), 'acp');
      assert.equal(resolveCatCarrier({ cli: { carrier: 'app_server' } }), 'cli');
      assert.equal(resolveCatCarrier({ acp: { command: 'opencode', startupArgs: ['acp'] } }), 'cli');
      assert.equal(resolveCatCarrier({}), 'cli');

      const config = validConfig();
      config.breeds[0].variants[0].carrier = 'sdk';
      config.breeds[0].variants[0].transport = 'acp';
      const loaded = loadCatConfig(writeTempConfig(config));
      const resolved = toAllCatConfigs(loaded).opus;
      assert.equal(resolved.carrier, 'sdk');
      assert.equal(resolved.cli.carrier, undefined, 'provider CLI config must not retain carrier selection');
    });

    it('rejects the retired OpenCode server carrier instead of migrating it', () => {
      const config = validConfig();
      config.breeds[0].variants[0].clientId = 'opencode';
      config.breeds[0].variants[0].defaultModel = 'anthropic/claude-test';
      config.breeds[0].variants[0].carrier = 'server';

      assert.throws(() => loadCatConfig(writeTempConfig(config)), /Invalid cat config/);
    });

    it('identifies the invalid carrier path in a version 2 startup config', () => {
      const config = validConfig();
      config.version = 2;
      config.roster = {
        opus: {
          family: 'ragdoll',
          roles: ['assistant'],
          lead: true,
          available: true,
          evaluation: 'test member',
        },
      };
      config.reviewPolicy = {
        requireDifferentFamily: true,
        preferActiveInThread: true,
        preferLead: true,
        excludeUnavailable: true,
      };
      config.breeds[0].variants[0].clientId = 'opencode';
      config.breeds[0].variants[0].defaultModel = 'anthropic/claude-test';
      config.breeds[0].variants[0].carrier = 'server';

      assert.throws(
        () => loadCatConfig(writeTempConfig(config)),
        /breeds\.0\.variants\.0\.carrier: .*received 'server'/,
      );
    });

    it('loads resolved project config when no explicit file path is provided', () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'cat-default-project-'));
      const templatePath = join(projectDir, 'cat-template.json');
      writeFileSync(templatePath, JSON.stringify(validConfig()));
      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = templatePath;
      try {
        const config = loadCatConfig();
        // F032: version can be 1 or 2 now
        assert.ok(config.version === 1 || config.version === 2);
        // F171: first-run empty bootstrap allows the default runtime catalog to start with zero members.
        assert.ok(Array.isArray(config.breeds));
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
      }
    });

    it('prefers .cat-cafe/cat-catalog.json over cat-template.json for default loads', () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'cat-template-project-'));
      const templatePath = join(projectDir, 'cat-template.json');
      writeFileSync(templatePath, JSON.stringify(validConfig()));
      const runtimeDir = join(projectDir, '.cat-cafe');
      mkdirSync(runtimeDir, { recursive: true });
      const runtimeConfig = validConfig();
      runtimeConfig.breeds[0].displayName = '运行时布偶猫';
      writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(runtimeConfig));

      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = templatePath;
      try {
        const config = loadCatConfig();
        assert.equal(config.breeds[0].displayName, '运行时布偶猫');
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
      }
    });

    it('deep-merges catalog overlay onto config base (preserves base-only fields)', () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'cat-merge-project-'));
      const templatePath = join(projectDir, 'cat-template.json');

      // Base config: breed has teamStrengths and caution (fields catalog might not have)
      const base = validConfig();
      base.breeds[0].teamStrengths = 'base-only-strength';
      base.breeds[0].caution = 'base-only-caution';
      writeFileSync(templatePath, JSON.stringify(base));

      // Catalog: same breed with different displayName, but missing teamStrengths/caution
      const runtimeDir = join(projectDir, '.cat-cafe');
      mkdirSync(runtimeDir, { recursive: true });
      const catalog = validConfig();
      catalog.breeds[0].displayName = '运行时布偶猫';
      delete catalog.breeds[0].teamStrengths;
      delete catalog.breeds[0].caution;
      writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(catalog));

      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = templatePath;
      try {
        const config = loadCatConfig();
        // Catalog override: displayName comes from catalog
        assert.equal(config.breeds[0].displayName, '运行时布偶猫', 'catalog displayName overrides base');
        // Base preservation: fields absent from catalog are preserved from base
        assert.equal(
          config.breeds[0].teamStrengths,
          'base-only-strength',
          'base breed field preserved when catalog lacks it',
        );
        assert.equal(config.breeds[0].caution, 'base-only-caution', 'base caution preserved when catalog lacks it');
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
      }
    });

    it('replaces cli object when catalog switches provider so stale effort/defaultArgs do not leak from base', () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'cat-cli-merge-project-'));
      const templatePath = join(projectDir, 'cat-template.json');

      const base = validConfig();
      base.breeds[0].variants[0].cli = {
        command: 'claude',
        outputFormat: 'stream-json',
        defaultArgs: ['--output-format', 'stream-json'],
        effort: 'max',
      };
      writeFileSync(templatePath, JSON.stringify(base));

      const runtimeDir = join(projectDir, '.cat-cafe');
      mkdirSync(runtimeDir, { recursive: true });
      const catalog = validConfig();
      catalog.breeds[0].variants[0].provider = 'openai';
      catalog.breeds[0].variants[0].defaultModel = 'gpt-5.4';
      catalog.breeds[0].variants[0].cli = {
        command: 'codex',
        outputFormat: 'json',
      };
      writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(catalog));

      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = templatePath;
      try {
        const config = loadCatConfig();
        const variant = config.breeds[0].variants[0];
        assert.equal(variant.provider, 'openai');
        assert.deepEqual(variant.cli, {
          command: 'codex',
          outputFormat: 'json',
        });
        assert.equal('effort' in variant.cli, false, 'base cli.effort must not leak across provider switch');
        assert.equal('defaultArgs' in variant.cli, false, 'base cli.defaultArgs must not leak across provider switch');
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
      }
    });

    it('replaces cli object when catalog switches provider from openai back to anthropic', () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'cat-cli-reverse-merge-project-'));
      const templatePath = join(projectDir, 'cat-template.json');

      const base = validConfig();
      base.breeds[0].variants[0].provider = 'openai';
      base.breeds[0].variants[0].defaultModel = 'gpt-5.4';
      base.breeds[0].variants[0].cli = {
        command: 'codex',
        outputFormat: 'json',
        defaultArgs: ['exec', '--json'],
        effort: 'xhigh',
      };
      writeFileSync(templatePath, JSON.stringify(base));

      const runtimeDir = join(projectDir, '.cat-cafe');
      mkdirSync(runtimeDir, { recursive: true });
      const catalog = validConfig();
      catalog.breeds[0].variants[0].provider = 'anthropic';
      catalog.breeds[0].variants[0].defaultModel = 'claude-opus-4-1';
      catalog.breeds[0].variants[0].cli = {
        command: 'claude',
        outputFormat: 'stream-json',
      };
      writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(catalog));

      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = templatePath;
      try {
        const config = loadCatConfig();
        const variant = config.breeds[0].variants[0];
        // clowder-ai#340: catalog's provider='anthropic' is kept (matches clientId, but retained to
        // prevent template's stale provider='openai' from leaking through the merge).
        assert.equal(variant.clientId, 'anthropic');
        assert.equal(variant.provider, 'anthropic', 'catalog provider must override template provider');
        assert.deepEqual(variant.cli, {
          command: 'claude',
          outputFormat: 'stream-json',
        });
        assert.equal('effort' in variant.cli, false, 'base cli.effort must not leak back to anthropic');
        assert.equal('defaultArgs' in variant.cli, false, 'base cli.defaultArgs must not leak back to anthropic');
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
      }
    });

    it('projects agyProfile and replaces it atomically during catalog overlay', () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'cat-agy-profile-merge-project-'));
      const templatePath = join(projectDir, 'cat-template.json');

      const base = validConfig();
      base.breeds[0].variants[0].clientId = 'google';
      base.breeds[0].variants[0].defaultModel = 'Gemini 3.1 Pro (High)';
      base.breeds[0].variants[0].agyProfile = {
        enabled: true,
        homeRoot: '/base/agy-profiles',
        model: 'Gemini 3.1 Pro (High)',
        autoApprove: true,
        trustedWorkspaces: ['/base/worktree'],
      };
      writeFileSync(templatePath, JSON.stringify(base));

      const runtimeDir = join(projectDir, '.cat-cafe');
      mkdirSync(runtimeDir, { recursive: true });
      const catalog = validConfig();
      catalog.breeds[0].variants[0].clientId = 'google';
      catalog.breeds[0].variants[0].defaultModel = 'Gemini 3.5 Flash (High)';
      const nativeCodingGrant = {
        threadId: 'thread_pilot',
        taskId: 'task-pilot',
        workUnitRef: 'file:docs/plans/2026-09-29-f325-three-pr-execution.md#p2-first-coding',
        acceptedRevision: 'a'.repeat(40),
        workspaceRoot: '/runtime/pilot-worktree',
        writableFiles: ['src/task.ts', 'src/task.test.mjs'],
        testFile: 'src/task.test.mjs',
      };
      catalog.breeds[0].variants[0].agyProfile = {
        enabled: true,
        homeRoot: '/runtime/agy-profiles',
        nativeCodingGrant,
      };
      writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(catalog));

      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = templatePath;
      try {
        const config = loadCatConfig();
        const variant = config.breeds[0].variants[0];
        assert.deepEqual(variant.agyProfile, {
          enabled: true,
          homeRoot: '/runtime/agy-profiles',
        });
        assert.equal('model' in variant.agyProfile, false, 'base agyProfile.model must not leak through');
        assert.equal('trustedWorkspaces' in variant.agyProfile, false, 'base trustedWorkspaces must not leak through');

        const cats = toAllCatConfigs(config);
        assert.deepEqual(cats.opus.agyProfile, {
          enabled: true,
          homeRoot: '/runtime/agy-profiles',
        });
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
      }
    });

    it('rejects invalid JSON (missing required field)', () => {
      const bad = validConfig();
      delete bad.breeds[0].roleDescription;
      const path = writeTempConfig(bad);
      assert.throws(() => loadCatConfig(path), /Invalid cat config/);
    });

    it('rejects incomplete version 2 config', () => {
      const bad = { ...validConfig(), version: 2 };
      const path = writeTempConfig(bad);
      assert.throws(() => loadCatConfig(path), /Invalid cat config/);
    });

    it('rejects missing and unsupported versions at the discriminator path', () => {
      const missing = validConfig();
      delete missing.version;
      assert.throws(() => loadCatConfig(writeTempConfig(missing)), /version: Invalid input/);
      assert.throws(() => loadCatConfig(writeTempConfig({ ...validConfig(), version: 3 })), /version: Invalid input/);
    });

    it('throws clear error when file not found', () => {
      assert.throws(() => loadCatConfig('/nonexistent/cat-template.json'), /Failed to read cat config/);
    });

    it('rejects empty variants array', () => {
      const bad = validConfig();
      bad.breeds[0].variants = [];
      const path = writeTempConfig(bad);
      assert.throws(() => loadCatConfig(path), /Invalid cat config/);
    });

    it('rejects invalid defaultVariantId reference', () => {
      const bad = validConfig();
      bad.breeds[0].defaultVariantId = 'nonexistent-variant';
      const path = writeTempConfig(bad);
      assert.throws(() => loadCatConfig(path), /defaultVariantId.*not found/);
    });

    it('accepts unknown provider without crashing (#252)', () => {
      const config = validConfig();
      config.breeds[0].variants[0].clientId = 'relayclaw';
      const path = writeTempConfig(config);
      const result = loadCatConfig(path);
      assert.ok(result, 'config with unknown clientId should load successfully');
    });

    it('accepts arbitrary catId (F32-a: any non-empty string is valid)', () => {
      // F32-a: catId is no longer restricted to opus/codex/gemini
      const custom = validConfig();
      custom.breeds[0].catId = 'foobar';
      custom.breeds[0].mentionPatterns = ['@foobar', '@布偶猫'];
      const path = writeTempConfig(custom);
      const config = loadCatConfig(path);
      assert.equal(config.breeds[0].catId, 'foobar');
    });
  });

  describe('getDefaultVariant', () => {
    it('returns the default variant', () => {
      const path = writeTempConfig(validConfig());
      const config = loadCatConfig(path);
      const variant = getDefaultVariant(config.breeds[0]);
      assert.equal(variant.id, 'opus-default');
      assert.equal(variant.clientId, 'anthropic');
    });
  });

  describe('toFlatConfigs', () => {
    it('produces Record matching CatConfig shape', () => {
      const path = writeTempConfig(validConfig());
      const config = loadCatConfig(path);
      const flat = toFlatConfigs(config);

      assert.ok(flat.opus);
      assert.equal(flat.opus.displayName, '布偶猫');
      assert.equal(flat.opus.clientId, 'anthropic');
      assert.equal(flat.opus.mcpSupport, true);
      assert.deepEqual(flat.opus.mentionPatterns, ['@opus', '@布偶猫']);
      assert.equal(flat.opus.personality, '温柔');
    });

    it('handles multiple breeds', () => {
      const cfg = validConfig();
      cfg.breeds.push({
        id: 'maine-coon',
        catId: 'codex',
        name: '缅因猫',
        displayName: '缅因猫',
        avatar: '/avatars/codex.png',
        color: { primary: '#5B8C5A', secondary: '#D4E6D3' },
        mentionPatterns: ['@codex', '@缅因猫'],
        roleDescription: '代码审查专家',
        defaultVariantId: 'codex-default',
        variants: [
          {
            id: 'codex-default',
            clientId: 'openai',
            defaultModel: 'codex',
            mcpSupport: false,
            cli: { command: 'codex', outputFormat: 'json' },
            personality: '严谨认真',
          },
        ],
      });
      const path = writeTempConfig(cfg);
      const config = loadCatConfig(path);
      const flat = toFlatConfigs(config);

      assert.ok(flat.opus);
      assert.ok(flat.codex);
      assert.equal(flat.codex.clientId, 'openai');
    });
  });

  describe('findBreedByMention', () => {
    it('finds breed by mention pattern', () => {
      const path = writeTempConfig(validConfig());
      const config = loadCatConfig(path);
      const result = findBreedByMention(config, '你好 @布偶猫 帮我看看');
      assert.ok(result);
      assert.equal(result.breed.id, 'ragdoll');
    });

    it('is case-insensitive', () => {
      const path = writeTempConfig(validConfig());
      const config = loadCatConfig(path);
      const result = findBreedByMention(config, 'Hello @OPUS');
      assert.ok(result);
      assert.equal(result.breed.id, 'ragdoll');
    });

    it('returns undefined when no match', () => {
      const path = writeTempConfig(validConfig());
      const config = loadCatConfig(path);
      const result = findBreedByMention(config, '你好世界');
      assert.equal(result, undefined);
    });

    it('longest-match-first: variant pattern wins over breed prefix (R28 regression)', () => {
      // @布偶45 must match opus-45 variant, not breed-level @布偶
      const cfg = multiVariantConfig();
      cfg.breeds[0].variants[1].mentionPatterns = ['@opus-45', '@布偶45'];
      cfg.breeds[0].mentionPatterns = ['@opus', '@布偶猫', '@布偶'];
      const config2 = loadCatConfig(writeTempConfig(cfg));
      const result = findBreedByMention(config2, '@布偶45 帮忙');
      assert.ok(result);
      assert.equal(String(result.catId), 'opus-45');
    });

    it('longest-match-first: project config @布偶sonnet resolves to sonnet', () => {
      const config = loadCatConfig();
      const result = findBreedByMention(config, '@布偶sonnet 帮忙');
      assert.ok(result);
      assert.equal(String(result.catId), 'sonnet');
    });

    it('breed-level short pattern still works when no prefix collision', () => {
      const config = loadCatConfig();
      const result = findBreedByMention(config, '@布偶 帮忙');
      assert.ok(result);
      assert.equal(String(result.catId), 'opus');
    });
  });

  describe('isSessionChainEnabled', () => {
    it('returns true by default (no features field)', () => {
      const config = loadCatConfig(writeTempConfig(validConfig()));
      assert.equal(isSessionChainEnabled('opus', config), true);
    });

    it('returns true when features.sessionChain is true', () => {
      const cfg = validConfig();
      cfg.breeds[0].features = { sessionChain: true };
      const config = loadCatConfig(writeTempConfig(cfg));
      assert.equal(isSessionChainEnabled('opus', config), true);
    });

    it('returns false when features.sessionChain is explicitly false', () => {
      const cfg = validConfig();
      cfg.breeds[0].features = { sessionChain: false };
      const config = loadCatConfig(writeTempConfig(cfg));
      assert.equal(isSessionChainEnabled('opus', config), false);
    });

    it('returns true for unknown catId (not in config)', () => {
      const config = loadCatConfig(writeTempConfig(validConfig()));
      assert.equal(isSessionChainEnabled('unknown-cat', config), true);
    });

    it('opencode breed has sessionChain enabled in real cat-template.json (clowder#915)', () => {
      // clowder#915 root cause 1: opencode breed had `features.sessionChain: false`,
      // so the entire chain → seal → continuation → handoff infrastructure never spun
      // up. Even though strategy fallback to GLOBAL_DEFAULT (handoff @ 0.75/0.85) was
      // "correct", with sessionChain disabled the strategy could not execute and
      // opencode hung when context filled.
      // Guard the actual repo cat-template.json against re-introduction of this.
      const repoTemplate = resolve(import.meta.dirname, '../../../cat-template.json');
      const config = loadCatConfig(repoTemplate);
      assert.equal(
        isSessionChainEnabled('opencode', config),
        true,
        'opencode breed must have sessionChain enabled or context-fill handoff never fires (clowder#915)',
      );
    });

    it('prefers variant.sessionChain override over breed-level setting', () => {
      const cfg = validConfig();
      cfg.breeds[0].features = { sessionChain: true };
      cfg.breeds[0].variants.push({
        id: 'opus-sonnet',
        catId: 'opus-sonnet',
        clientId: 'anthropic',
        defaultModel: 'claude-sonnet-4-5-20250929',
        mcpSupport: true,
        cli: { command: 'claude', outputFormat: 'stream-json' },
        sessionChain: false,
      });
      const config = loadCatConfig(writeTempConfig(cfg));
      assert.equal(isSessionChainEnabled('opus', config), true);
      assert.equal(isSessionChainEnabled('opus-sonnet', config), false);
    });

    it('F053: loads project config for gemini (sessionChain: true after parity fix)', () => {
      // Uses the actual project cat-template.json
      const config = loadCatConfig();
      assert.equal(isSessionChainEnabled('gemini', config), true);
      assert.equal(isSessionChainEnabled('opus', config), true);
      assert.equal(isSessionChainEnabled('codex', config), true);
    });

    it('project config keeps antigravity session chain enabled for both variants', () => {
      const templatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
      const config = loadCatConfig(templatePath);
      assert.equal(isSessionChainEnabled('antigravity', config), true);
      assert.equal(isSessionChainEnabled('antig-opus', config), true);
    });

    it('accepts features with empty object (all defaults)', () => {
      const cfg = validConfig();
      cfg.breeds[0].features = {};
      const config = loadCatConfig(writeTempConfig(cfg));
      assert.equal(isSessionChainEnabled('opus', config), true);
    });

    it('Cloud P1: gracefully returns true when config file is missing (no throw)', () => {
      const saved = process.env.CAT_TEMPLATE_PATH;
      process.env.CAT_TEMPLATE_PATH = '/tmp/nonexistent-cat-template-12345.json';
      _resetCachedConfig();
      try {
        // Should NOT throw — should fallback to default (true)
        const result = isSessionChainEnabled('codex');
        assert.equal(result, true, 'should return true (default) when config is unreadable');
      } finally {
        if (saved === undefined) {
          delete process.env.CAT_TEMPLATE_PATH;
        } else {
          process.env.CAT_TEMPLATE_PATH = saved;
        }
        _resetCachedConfig();
      }
    });
  });

  describe('getMissionHubSelfClaimScope', () => {
    it('returns disabled by default when missionHub feature is not configured', () => {
      const config = loadCatConfig(writeTempConfig(validConfig()));
      assert.equal(getMissionHubSelfClaimScope('opus', config), 'disabled');
    });

    it('reads configured missionHub self-claim scope from breed features', () => {
      const cfg = validConfig();
      cfg.breeds[0].features = {
        missionHub: {
          selfClaimScope: 'global',
        },
      };
      const config = loadCatConfig(writeTempConfig(cfg));
      assert.equal(getMissionHubSelfClaimScope('opus', config), 'global');
    });
  });
});

// ── F32-b Multi-Variant Tests ──────────────────────────────────────────

/** Config with multiple variants per breed */
function multiVariantConfig() {
  return {
    version: 1,
    breeds: [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: '布偶猫',
        displayName: '布偶猫',
        avatar: '/avatars/opus.png',
        color: { primary: '#9B7EBD', secondary: '#E8DFF5' },
        mentionPatterns: ['@opus', '@布偶猫', '@布偶'],
        roleDescription: '主架构师',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            clientId: 'anthropic',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            cli: { command: 'claude', outputFormat: 'stream-json' },
            personality: '温柔',
          },
          {
            id: 'opus-45',
            catId: 'opus-45',
            displayName: '布偶猫 4.5',
            mentionPatterns: ['@opus-45', '@布偶猫4.5'],
            clientId: 'anthropic',
            defaultModel: 'claude-sonnet-4-5-20250929',
            mcpSupport: true,
            cli: { command: 'claude', outputFormat: 'stream-json' },
            personality: '快速高效',
          },
        ],
      },
      {
        id: 'siamese',
        catId: 'gemini',
        name: '暹罗猫',
        displayName: '暹罗猫',
        avatar: '/avatars/gemini.png',
        color: { primary: '#D4A574', secondary: '#F5E6D3' },
        mentionPatterns: ['@gemini', '@暹罗猫'],
        roleDescription: '视觉设计',
        defaultVariantId: 'gemini-default',
        features: { sessionChain: false },
        variants: [
          {
            id: 'gemini-default',
            clientId: 'google',
            defaultModel: 'gemini-2.5-pro',
            mcpSupport: false,
            cli: { command: 'gemini', outputFormat: 'stream-json' },
            personality: '创意',
          },
        ],
      },
    ],
  };
}

describe('F32-b: toAllCatConfigs (multi-variant)', () => {
  it('expands all variants as independent cats', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.ok(all.opus, 'default variant registered as opus');
    assert.ok(all['opus-45'], 'non-default variant registered as opus-45');
    assert.ok(all.gemini, 'second breed registered');
    assert.equal(Object.keys(all).length, 3);
  });

  it('default variant inherits breed mentionPatterns', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.deepEqual(all.opus.mentionPatterns, ['@opus', '@布偶猫', '@布偶']);
  });

  it('non-default variant uses its own mentionPatterns (not breed)', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.deepEqual(all['opus-45'].mentionPatterns, ['@opus-45', '@布偶猫4.5']);
  });

  it('non-default variant with no mentionPatterns gets @catId fallback pattern', () => {
    const cfg = multiVariantConfig();
    // Add a variant without mentionPatterns and without catId override
    cfg.breeds[0].variants.push({
      id: 'opus-haiku',
      catId: 'opus-haiku',
      clientId: 'anthropic',
      defaultModel: 'claude-haiku-4-5-20251001',
      mcpSupport: false,
      cli: { command: 'claude', outputFormat: 'stream-json' },
      personality: '简洁',
    });
    const config = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(config);
    assert.deepEqual(all['opus-haiku'].mentionPatterns, ['@opus-haiku']);
  });

  it('non-default variant with explicit empty mentionPatterns still gets @catId fallback', () => {
    const cfg = multiVariantConfig();
    cfg.breeds[0].variants.push({
      id: 'opus-haiku-empty',
      catId: 'opus-haiku-empty',
      mentionPatterns: [],
      clientId: 'anthropic',
      defaultModel: 'claude-haiku-4-5-20251001',
      mcpSupport: false,
      cli: { command: 'claude', outputFormat: 'stream-json' },
      personality: '简洁',
    });
    const config = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(config);
    assert.deepEqual(all['opus-haiku-empty'].mentionPatterns, ['@opus-haiku-empty']);
  });

  it('variant overrides displayName', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.equal(all.opus.displayName, '布偶猫');
    assert.equal(all['opus-45'].displayName, '布偶猫 4.5');
  });

  it('variants without avatar/color inherit breed-level values', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    // opus-45 has no avatar/color override → inherits breed
    assert.equal(all.opus.avatar, all['opus-45'].avatar);
    assert.deepEqual(all.opus.color, all['opus-45'].color);
  });

  it('sets breedId on all variants', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.equal(all.opus.breedId, 'ragdoll');
    assert.equal(all['opus-45'].breedId, 'ragdoll');
    assert.equal(all.gemini.breedId, 'siamese');
  });

  it('projects an explicit relationship key independently of breed grouping', () => {
    const cfg = multiVariantConfig();
    cfg.breeds[0].id = 'opus-47';
    cfg.breeds[0].relationshipKey = 'ragdoll';
    cfg.breeds[0].catId = 'opus-47';
    cfg.breeds[0].defaultVariantId = 'opus-47-default';
    cfg.breeds[0].variants = [
      {
        ...cfg.breeds[0].variants[0],
        id: 'opus-47-default',
        catId: 'opus-47',
        defaultModel: 'claude-opus-4-7',
      },
    ];

    const all = toAllCatConfigs(loadCatConfig(writeTempConfig(cfg)));
    assert.equal(all['opus-47'].breedId, 'opus-47');
    assert.equal(all['opus-47'].relationshipKey, 'ragdoll');
  });

  it('defaults relationship key to breed id for standalone personas', () => {
    const all = toAllCatConfigs(loadCatConfig(writeTempConfig(multiVariantConfig())));
    assert.equal(all.opus.relationshipKey, 'ragdoll');
    assert.equal(all.gemini.relationshipKey, 'siamese');
  });

  it('keeps known standalone version cats on their relationship families in the project template', () => {
    const repoTemplate = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
    const all = toAllCatConfigs(loadCatConfig(repoTemplate));
    assert.equal(all['opus-47'].breedId, 'opus-47');
    assert.equal(all['opus-47'].relationshipKey, 'ragdoll');
    assert.equal(all.gemini35.breedId, 'gemini35');
    assert.equal(all.gemini35.relationshipKey, 'siamese');
    assert.equal(all['gpt-pro'].breedId, 'gpt-pro');
    assert.equal(all['gpt-pro'].relationshipKey, 'maine-coon');
  });

  it('throws on duplicate catId', () => {
    const cfg = multiVariantConfig();
    // Make second variant use same catId as default (no catId override → inherits breed)
    delete cfg.breeds[0].variants[1].catId;
    cfg.breeds[0].variants[1].mentionPatterns = ['@opus', '@布偶猫4.5'];
    assert.throws(() => toAllCatConfigs(loadCatConfig(writeTempConfig(cfg))), /Duplicate catId "opus"/);
  });

  it('preserves variant cli config in flattened output', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.deepEqual(all.opus.cli, { command: 'claude', outputFormat: 'stream-json' });
    assert.deepEqual(all['opus-45'].cli, { command: 'claude', outputFormat: 'stream-json' });
    assert.deepEqual(all.gemini.cli, { command: 'gemini', outputFormat: 'stream-json' });
  });

  it('toFlatConfigs is an alias for toAllCatConfigs', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    const flat = toFlatConfigs(config);
    assert.deepEqual(all, flat);
  });
});

describe('F32-b: buildCatIdToBreedIndex', () => {
  it('maps variant catIds to parent breed', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const index = buildCatIdToBreedIndex(config);
    assert.equal(index.get('opus').id, 'ragdoll');
    assert.equal(index.get('opus-45').id, 'ragdoll');
    assert.equal(index.get('gemini').id, 'siamese');
  });
});

describe('F32-b: isSessionChainEnabled (variant resolution)', () => {
  it('variant catId resolves to parent breed features', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    // opus-45 belongs to ragdoll → no features.sessionChain → true
    assert.equal(isSessionChainEnabled('opus-45', config), true);
    // gemini belongs to siamese → sessionChain: false
    assert.equal(isSessionChainEnabled('gemini', config), false);
  });
});

describe('F32-b: getDefaultCatId', () => {
  it('returns first breed default variant catId', () => {
    const saved = process.env.CAT_TEMPLATE_PATH;
    const path = writeTempConfig(multiVariantConfig());
    process.env.CAT_TEMPLATE_PATH = path;
    _resetCachedConfig();
    try {
      const id = getDefaultCatId();
      assert.equal(id, 'opus');
    } finally {
      if (saved === undefined) {
        delete process.env.CAT_TEMPLATE_PATH;
      } else {
        process.env.CAT_TEMPLATE_PATH = saved;
      }
      _resetCachedConfig();
    }
  });

  it('returns variant catId when default variant has catId override', () => {
    const cfg = multiVariantConfig();
    // Make opus-45 the default and give it a custom catId
    cfg.breeds[0].defaultVariantId = 'opus-45';
    const saved = process.env.CAT_TEMPLATE_PATH;
    const path = writeTempConfig(cfg);
    process.env.CAT_TEMPLATE_PATH = path;
    _resetCachedConfig();
    try {
      const id = getDefaultCatId();
      assert.equal(id, 'opus-45');
    } finally {
      if (saved === undefined) {
        delete process.env.CAT_TEMPLATE_PATH;
      } else {
        process.env.CAT_TEMPLATE_PATH = saved;
      }
      _resetCachedConfig();
    }
  });
});

describe('F32-b: mentionPattern validation', () => {
  it('rejects breed mentionPatterns without @ prefix', () => {
    const cfg = multiVariantConfig();
    cfg.breeds[0].mentionPatterns = ['opus', '@布偶猫'];
    const path = writeTempConfig(cfg);
    assert.throws(() => loadCatConfig(path), /Invalid cat config/);
  });

  it('rejects variant mentionPatterns without @ prefix', () => {
    const cfg = multiVariantConfig();
    cfg.breeds[0].variants[1].mentionPatterns = ['opus-45'];
    const path = writeTempConfig(cfg);
    assert.throws(() => loadCatConfig(path), /Invalid cat config/);
  });

  it('accepts breed mentionPatterns without canonical @catId (custom aliases allowed)', () => {
    const cfg = multiVariantConfig();
    cfg.breeds[0].mentionPatterns = ['@布偶猫', '@布偶'];
    const path = writeTempConfig(cfg);
    const config = loadCatConfig(path);
    const allConfigs = toAllCatConfigs(config);
    assert.deepEqual(allConfigs.opus.mentionPatterns, ['@布偶猫', '@布偶']);
  });

  it('accepts variant mentionPatterns without canonical @catId (custom aliases allowed)', () => {
    const cfg = multiVariantConfig();
    cfg.breeds[0].variants[1].mentionPatterns = ['@布偶猫4.5'];
    const path = writeTempConfig(cfg);
    const config = loadCatConfig(path);
    const allConfigs = toAllCatConfigs(config);
    assert.deepEqual(allConfigs['opus-45'].mentionPatterns, ['@布偶猫4.5']);
  });
});

// ── F32-b P4c: Per-Variant Avatar/Color Override + Personality Fallback ──

describe('F32-b P4c: variant-level avatar/color override', () => {
  /** Config with variant that overrides avatar and color */
  function variantOverrideConfig() {
    const cfg = multiVariantConfig();
    cfg.breeds[0].variants[1].avatar = '/avatars/opus-45.png';
    cfg.breeds[0].variants[1].color = { primary: '#B39DDB', secondary: '#EDE7F6' };
    return cfg;
  }

  it('variant with avatar/color override uses its own values', () => {
    const config = loadCatConfig(writeTempConfig(variantOverrideConfig()));
    const all = toAllCatConfigs(config);
    assert.equal(all['opus-45'].avatar, '/avatars/opus-45.png');
    assert.deepEqual(all['opus-45'].color, { primary: '#B39DDB', secondary: '#EDE7F6' });
  });

  it('default variant still uses breed-level avatar/color', () => {
    const config = loadCatConfig(writeTempConfig(variantOverrideConfig()));
    const all = toAllCatConfigs(config);
    assert.equal(all.opus.avatar, '/avatars/opus.png');
    assert.deepEqual(all.opus.color, { primary: '#9B7EBD', secondary: '#E8DFF5' });
  });

  it('variant without override inherits breed values (unchanged behavior)', () => {
    const cfg = multiVariantConfig();
    // opus-45 has no avatar/color in base multiVariantConfig
    const config = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(config);
    assert.equal(all['opus-45'].avatar, '/avatars/opus.png');
    assert.deepEqual(all['opus-45'].color, { primary: '#9B7EBD', secondary: '#E8DFF5' });
  });
});

describe('F32-b P4c: personality fallback to default variant', () => {
  it('non-default variant without personality inherits default variant personality', () => {
    const cfg = multiVariantConfig();
    // Remove personality from opus-45 to test fallback
    delete cfg.breeds[0].variants[1].personality;
    const config = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(config);
    // Should fall back to default variant personality '温柔'
    assert.equal(all['opus-45'].personality, '温柔');
  });

  it('non-default variant with explicit personality keeps its own', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.equal(all['opus-45'].personality, '快速高效');
  });

  it('default variant personality is used as-is', () => {
    const config = loadCatConfig(writeTempConfig(multiVariantConfig()));
    const all = toAllCatConfigs(config);
    assert.equal(all.opus.personality, '温柔');
  });
});

describe('getCatEffort', () => {
  // Note: Stale cross-provider effort values are now cleaned at write time
  // (when switching providers via PATCH /api/cats/:id), so runtime
  // normalization is no longer needed here.
  it('returns effort from cli config if set', () => {
    const cfg = validConfig();
    cfg.breeds[0].variants[0].cli = {
      command: 'claude',
      outputFormat: 'stream-json',
      effort: 'low',
    };
    const config = loadCatConfig(writeTempConfig(cfg));

    assert.equal(getCatEffort('opus', config), 'low');
  });

  it('returns provider-aware default when not configured', () => {
    const cfg = validConfig();
    cfg.breeds[0].variants[0].clientId = 'openai';
    cfg.breeds[0].variants[0].cli = {
      command: 'codex',
      outputFormat: 'json',
    };
    const config = loadCatConfig(writeTempConfig(cfg));

    assert.equal(getCatEffort('opus', config), 'xhigh');
  });

  it('returns kimi provider default high when not configured', () => {
    const cfg = validConfig();
    cfg.breeds[0].variants[0].clientId = 'kimi';
    cfg.breeds[0].variants[0].cli = {
      command: 'kimi',
      outputFormat: 'stream-json',
    };
    const config = loadCatConfig(writeTempConfig(cfg));

    assert.equal(getCatEffort('opus', config), 'high');
  });

  it('returns kimi effort from cli config if set', () => {
    const cfg = validConfig();
    cfg.breeds[0].variants[0].clientId = 'kimi';
    cfg.breeds[0].variants[0].cli = {
      command: 'kimi',
      outputFormat: 'stream-json',
      effort: 'max',
    };
    const config = loadCatConfig(writeTempConfig(cfg));

    assert.equal(getCatEffort('opus', config), 'max');
  });

  it('returns GPT-5.6 max and ultra efforts from persisted Codex config', () => {
    for (const effort of ['max', 'ultra']) {
      const cfg = validConfig();
      cfg.breeds[0].variants[0].clientId = 'openai';
      cfg.breeds[0].variants[0].defaultModel = 'gpt-5.6-sol';
      cfg.breeds[0].variants[0].cli = {
        command: 'codex',
        outputFormat: 'json',
        effort,
      };
      const config = loadCatConfig(writeTempConfig(cfg));

      assert.equal(getCatEffort('opus', config), effort);
    }
  });

  it('does not throw for variants without cli config (F061 bridge providers)', () => {
    const config = loadCatConfig();
    // antigravity has no cli — should not throw, returns provider default
    const result = getCatEffort('antigravity', config);
    assert.equal(typeof result, 'string', 'should return a string effort level');
    assert.ok(result, 'should return a truthy default effort');
  });

  it('preserves provider-native effort values outside the maintained preset vocabulary', () => {
    const cfg = validConfig();
    cfg.breeds[0].variants[0].clientId = 'openai';
    cfg.breeds[0].variants[0].defaultModel = 'gpt-5.4';
    cfg.breeds[0].variants[0].cli = {
      command: 'codex',
      outputFormat: 'json',
      effort: 'turbo-native',
    };
    const config = loadCatConfig(writeTempConfig(cfg));

    assert.equal(getCatEffort('opus', config), 'turbo-native');
  });
});
describe('F32-b P4c: Sonnet variant in project config', () => {
  function writeAgyOpusProjectWithStaleCatalog() {
    const projectDir = mkdtempSync(join(tmpdir(), 'cat-agy-opus-overlay-'));
    const templatePath = join(projectDir, 'cat-template.json');
    const repoTemplatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
    const template = JSON.parse(readFileSync(repoTemplatePath, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(template));

    const runtimeDir = join(projectDir, '.cat-cafe');
    mkdirSync(runtimeDir, { recursive: true });
    const existingCatalog = JSON.parse(JSON.stringify(template));
    delete existingCatalog.roster['agy-opus'];
    const bengal = existingCatalog.breeds.find((breed) => breed.id === 'bengal');
    bengal.variants = bengal.variants.filter((variant) => variant.id !== 'agy-opus');
    writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(existingCatalog));

    return { projectDir, templatePath };
  }

  function writeGlm52ProjectWithDareCatalog() {
    const projectDir = mkdtempSync(join(tmpdir(), 'cat-glm52-overlay-'));
    const templatePath = join(projectDir, 'cat-template.json');
    const repoTemplatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
    const template = JSON.parse(readFileSync(repoTemplatePath, 'utf-8'));
    writeFileSync(templatePath, JSON.stringify(template));

    const runtimeDir = join(projectDir, '.cat-cafe');
    mkdirSync(runtimeDir, { recursive: true });
    const existingCatalog = JSON.parse(JSON.stringify(template));
    delete existingCatalog.roster.glm52;
    existingCatalog.roster.dare = {
      family: 'dragon-li',
      roles: ['deterministic', 'reasoning'],
      lead: true,
      available: true,
      evaluation: '确定性执行框架猫',
    };

    const dragonLi = existingCatalog.breeds.find((breed) => breed.id === 'dragon-li');
    Object.assign(dragonLi, {
      catId: 'dare',
      name: '狸花猫',
      displayName: '狸花猫',
      nickname: 'DARE',
      avatar: '/avatars/dare.png',
      mentionPatterns: ['@dare', '@狸花dare'],
      roleDescription: '确定性执行框架猫',
      defaultVariantId: 'dare-default',
    });
    dragonLi.variants = [
      {
        id: 'dare-default',
        clientId: 'zhipu',
        provider: 'zhipu',
        defaultModel: 'zhipu/glm-4.7',
        mcpSupport: true,
        cli: { command: 'dare', outputFormat: 'json' },
        personality: '确定性执行',
      },
    ];
    writeFileSync(join(runtimeDir, 'cat-catalog.json'), JSON.stringify(existingCatalog));

    return { projectDir, templatePath };
  }

  it('project cat-template.json loads with Sonnet variant', () => {
    const config = loadCatConfig();
    const ragdoll = config.breeds.find((b) => b.id === 'ragdoll');
    assert.ok(ragdoll, 'ragdoll breed exists');
    const sonnetVariant = ragdoll.variants.find((v) => v.id === 'opus-sonnet');
    assert.ok(sonnetVariant, 'opus-sonnet variant exists');
    assert.equal(sonnetVariant.catId, 'sonnet');
    assert.equal(sonnetVariant.variantLabel, 'Sonnet');
    assert.equal(sonnetVariant.clientId, 'anthropic');
    assert.equal(sonnetVariant.defaultModel, 'claude-sonnet-4-6');
  });

  it('Sonnet expands to independent cat with correct overrides', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    const sonnet = all.sonnet;
    assert.ok(sonnet, 'sonnet cat config exists');
    assert.equal(sonnet.breedId, 'ragdoll');
    assert.equal(sonnet.displayName, '布偶猫');
    assert.equal(sonnet.variantLabel, 'Sonnet');
    assert.equal(sonnet.isDefaultVariant, false);
    assert.deepEqual(sonnet.color, { primary: '#B39DDB', secondary: '#EDE7F6' });
    assert.deepEqual(sonnet.mentionPatterns, ['@sonnet', '@布偶sonnet']);
  });

  it('Sonnet does not share avatar/color with default opus', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    // Sonnet has its own color
    assert.notDeepEqual(all.sonnet.color, all.opus.color);
  });

  it('Fable 5 expands as a Ragdoll variant with its own model, avatar, and mentions', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    const fable = all['fable-5'];
    assert.ok(fable, 'fable-5 cat config exists');
    assert.equal(fable.breedId, 'ragdoll');
    assert.equal(fable.defaultModel, 'claude-fable-5');
    assert.equal(fable.avatar, '/avatars/claude-fable-5.png');
    assert.deepEqual(fable.mentionPatterns, ['@fable5', '@fable-5', '@claude-fable-5', '@宪宪5', '@布偶猫5']);
  });

  it('total cat count is 37 (fork 26-cat union roster + upstream gemini38 variant + 5 Trae variants + 5 CodeBuddy variants)', () => {
    // Use template directly to avoid catalog overlay pollution from earlier tests
    const templatePath =
      process.env.CAT_TEMPLATE_PATH ??
      resolve(dirname(fileURLToPath(import.meta.url)), '../../..', 'cat-template.json');
    const config = loadCatConfig(templatePath);
    const all = toAllCatConfigs(config);
    // Upstream-integration merge: this roster is the UNION of both sides —
    // fork's 26-cat roster (previous union + main-only cats) plus upstream's
    // gemini38 variant under gemini35, plus the 5 Trae CLI ACP variants and
    // the 5 CodeBuddy CLI ACP variants. Neither side's cats may be dropped.
    assert.equal(Object.keys(all).length, 37);
    assert.ok(all.gemini38, 'upstream gemini38 variant is present');
    assert.ok(all.opus);
    assert.ok(all.sonnet);
    assert.ok(all['opus-45']);
    assert.ok(all['opus-47']);
    assert.ok(all['fable-5']);
    assert.ok(all.codex);
    assert.ok(all.gpt52);
    assert.ok(all.spark); // F032 Phase E: new cat added
    assert.ok(all['codex-sol']); // F203 Case C: Sol (gpt-5.6-sol) registered per F278 exact-source owner
    assert.ok(all['gpt-pro']); // F247: cloud pro cat added
    assert.ok(all.gemini);
    assert.ok(all.gemini25);
    assert.ok(all.gemini35); // disabled Gemini 3.6 Flash identity
    assert.ok(all.gemini38); // current Gemini 3.8 Flash identity
    assert.ok(all.glm52); // GLM 5.2 cat (Dragon Li)
    assert.ok(all.kimi); // Kimi CLI cat (moonshot)
    assert.ok(all.antigravity); // F061: Bengal cat (Antigravity CDP bridge)
    assert.ok(all['antig-opus']); // F061: Bengal cat Claude variant
    assert.ok(all['agy-opus']); // F210: Bengal cat AGY CLI Claude Opus variant
    assert.ok(all.opencode); // F105: OpenCode external agent
    assert.ok(all.glm); // from main: GLM breed
    assert.ok(all.deepseek); // from main: DeepSeek breed
    assert.ok(all.minimax); // from main: MiniMax breed
    assert.ok(all['grok-build']); // Grok Build harness ACP member
    assert.ok(all.dsh); // DeepSeek Harness ACP member (not OpenCode 渊渊)
    assert.ok(all.zcode); // ZCode ADE harness ACP member (not OpenCode 橘猫)
    assert.ok(all.qoder); // F317 Slice 3: Qoder CN member (俄罗斯蓝猫 银线, ordinary member surface)
    assert.equal(all.deepseek.clientId, 'opencode', '渊渊 stays on OpenCode');
    assert.equal(all.dsh.clientId, 'acp', 'DeepSeek Harness is a separate ACP member');
    assert.equal(all.glm.clientId, 'opencode', '橘猫 stays on OpenCode');
    assert.equal(all.zcode.clientId, 'acp', 'ZCode is a separate ACP member');
    assert.equal(all.zcode.mcpSupport, true, 'ZCode now receives the same family MCP surface as every member');
    assert.deepEqual(all.zcode.mentionPatterns, ['@zcode']);
    assert.equal(all.qoder.clientId, 'qoder', 'Qoder is its own client family (not OpenCode/ACP)');
    assert.equal(all.qoder.defaultModel, 'Qwen3.8-Max');
    assert.equal(all.qoder.mcpSupport, true, 'Qoder carries the ordinary family MCP surface');
    assert.equal(all.qoder.cli?.command, 'qodercn', 'Qoder spawns the qodercn CLI');
    assert.deepEqual(all.qoder.mentionPatterns, ['@qoder', '@银线']);
    assert.equal(all.trae.clientId, 'acp', 'Trae is a generic ACP member');
    assert.equal(all.trae.carrier, 'acp');
    assert.equal(all.trae.configurationSource, 'native_tool');
    assert.equal(all.trae.defaultModel, 'Coze-2.2-Turbo');
    assert.deepEqual(all.trae.mentionPatterns, ['@trae', '@trae-coze', '@coze']);
    assert.equal(all['trae-deepseek'].defaultModel, 'DeepSeek-V4.1-Flash');
    assert.equal(all['trae-deepseek'].variantLabel, 'DeepSeek 4.1 Flash (Trae)');
    assert.equal(all['trae-minimax-m4'].defaultModel, 'MiniMax-M4');
    assert.equal(all['trae-minimax-m31-flash'].defaultModel, 'MiniMax-M3.1-Flash');
    assert.equal(all['trae-glm-53-flash'].defaultModel, 'GLM-5.3-Flash');
    assert.equal(all['trae-glm-53-flash'].variantLabel, 'GLM 5.3 Flash (Trae)');
    for (const id of ['trae', 'trae-deepseek', 'trae-minimax-m4', 'trae-minimax-m31-flash', 'trae-glm-53-flash']) {
      assert.equal(all[id].mcpSupport, true, `${id} carries the ordinary family MCP surface`);
      assert.equal(config.roster?.[id]?.available, true, `${id} roster entry is available`);
    }
    assert.equal(all.codebuddy.clientId, 'acp', 'CodeBuddy is a generic ACP member');
    assert.equal(all.codebuddy.carrier, 'acp');
    assert.equal(all.codebuddy.configurationSource, 'native_tool');
    assert.equal(all.codebuddy.defaultModel, 'hy4std');
    assert.deepEqual(all.codebuddy.mentionPatterns, ['@codebuddy', '@codebuddy-hy4', '@cbc']);
    assert.equal(all['codebuddy-deepseek'].defaultModel, 'deepseek-v4.1-flash');
    assert.equal(all['codebuddy-deepseek'].variantLabel, 'DeepSeek 4.1 Flash (CodeBuddy)');
    assert.equal(all['codebuddy-glm'].defaultModel, 'glm-5.4');
    assert.equal(all['codebuddy-kimi'].defaultModel, 'kimi-k3.1-pro');
    assert.equal(all['codebuddy-minimax'].defaultModel, 'minimax-m4');
    assert.equal(all['codebuddy-minimax'].variantLabel, 'MiniMax M4 (CodeBuddy)');
    for (const id of ['codebuddy', 'codebuddy-deepseek', 'codebuddy-glm', 'codebuddy-kimi', 'codebuddy-minimax']) {
      assert.equal(all[id].mcpSupport, true, `${id} carries the ordinary family MCP surface`);
      assert.equal(config.roster?.[id]?.available, true, `${id} roster entry is available`);
    }
  });

  it('keeps Gemini 3.6 disabled and registers Gemini 3.8 as a separate current cat', () => {
    const templatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
    const config = loadCatConfig(templatePath);
    const all = toAllCatConfigs(config);
    const gemini35 = all.gemini35;
    const gemini38 = all.gemini38;

    assert.ok(gemini35, 'gemini35 cat config exists');
    assert.equal(gemini35.name, '暹罗猫 Gemini 3.6 Flash');
    assert.equal(gemini35.variantLabel, 'Gemini 3.6 Flash');
    assert.equal(gemini35.defaultModel, 'Gemini 3.6 Flash (High)');
    assert.equal(config.roster?.gemini35?.available, false);

    assert.ok(gemini38, 'gemini38 cat config exists');
    assert.equal(gemini38.name, '暹罗猫 Gemini 3.8 Flash');
    assert.equal(gemini38.variantLabel, 'Gemini 3.8 Flash');
    assert.equal(gemini38.defaultModel, 'Gemini 3.8 Flash (High)');
    assert.equal(config.roster?.gemini38?.available, true);

    for (const alias of ['@gemini35', '@gemini-35', '@gemini3.5', '@gemini36', '@gemini-36', '@gemini3.6']) {
      assert.ok(gemini35.mentionPatterns.includes(alias), `gemini35 mentionPatterns include ${alias}`);
    }
    for (const alias of ['@gemini38', '@gemini-38', '@gemini3.8', '@暹罗gemini38', '@flash']) {
      assert.ok(gemini38.mentionPatterns.includes(alias), `gemini38 mentionPatterns include ${alias}`);
      assert.equal(findBreedByMention(config, `${alias} ping`)?.catId, 'gemini38', `${alias} routes to gemini38`);
    }
  });

  it('registers GLM 5.2 as a Dragon Li cat in project config', () => {
    const templatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
    const config = loadCatConfig(templatePath);
    const all = toAllCatConfigs(config);
    const glm52 = all.glm52;

    assert.ok(glm52, 'glm52 cat config exists');
    assert.equal(glm52.breedId, 'dragon-li');
    assert.equal(glm52.displayName, '狸花猫');
    assert.equal(glm52.variantLabel, 'GLM-5.2');
    assert.equal(glm52.clientId, 'opencode');
    assert.equal(glm52.defaultModel, 'zhipu/glm-5.2');
    assert.equal(glm52.avatar, '/avatars/glm52.png');
    assert.ok(
      existsSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/web/public/avatars/glm52.png')),
      'glm52 avatar asset exists',
    );
    for (const alias of ['@glm52', '@glm5.2', '@glm-5.2', '@狸花glm52', '@小狸花']) {
      assert.ok(glm52.mentionPatterns.includes(alias), `glm52 mentionPatterns include ${alias}`);
    }
  });

  it('surfaces GLM 5.2 when an existing runtime catalog already has DARE as Dragon Li', () => {
    const { templatePath } = writeGlm52ProjectWithDareCatalog();

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    try {
      const all = toAllCatConfigs(loadCatConfig());

      assert.ok(all.dare, 'existing DARE Dragon Li cat survives catalog overlay');
      assert.ok(all.glm52, 'template GLM 5.2 Dragon Li cat backfills into existing catalog overlay');
      assert.equal(all.glm52.breedId, 'dragon-li');
      assert.equal(all.glm52.defaultModel, 'zhipu/glm-5.2');
      assert.equal(all.glm52.nickname, '小狸花');
      assert.equal(all.glm52.avatar, '/avatars/glm52.png');
      assert.deepEqual(all.glm52.color, { primary: '#D4A76A', secondary: '#F5EBD7' });
      assert.equal(all.glm52.roleDescription, 'GLM-5.2 新猫；中文实证');
      assert.deepEqual(all.glm52.mentionPatterns, ['@glm52', '@glm5.2', '@glm-5.2', '@狸花glm52', '@小狸花']);
    } finally {
      if (saved === undefined) {
        delete process.env.CAT_TEMPLATE_PATH;
      } else {
        process.env.CAT_TEMPLATE_PATH = saved;
      }
    }
  });

  it('keeps AGY CLI Opus under Bengal while preserving Antigravity IDE Opus', () => {
    const templatePath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cat-template.json');
    const config = loadCatConfig(templatePath);
    const all = toAllCatConfigs(config);

    assert.equal(all['agy-opus'].breedId, 'bengal');
    assert.equal(all['agy-opus'].clientId, 'google');
    assert.equal(all['agy-opus'].accountRef, 'gemini');
    assert.equal(all['agy-opus'].defaultModel, 'Claude Opus 4.6 (Thinking)');
    assert.deepEqual(all['agy-opus'].cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
    assert.deepEqual(all['agy-opus'].mentionPatterns, ['@agy-opus', '@agy-opus46', '@孟加拉agyopus']);

    assert.equal(all['antig-opus'].clientId, 'antigravity');
    assert.equal(all['antig-opus'].defaultModel, 'claude-opus-4-6');
    assert.equal(all['antig-opus'].cli, undefined);
  });

  it('surfaces AGY CLI Opus when an existing runtime catalog lacks the new built-in variant', () => {
    const { templatePath } = writeAgyOpusProjectWithStaleCatalog();

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    try {
      const all = toAllCatConfigs(loadCatConfig());
      assert.equal(all['agy-opus'].breedId, 'bengal');
      assert.equal(all['agy-opus'].defaultModel, 'Claude Opus 4.6 (Thinking)');
      assert.deepEqual(all['agy-opus'].cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
    } finally {
      if (saved === undefined) {
        delete process.env.CAT_TEMPLATE_PATH;
      } else {
        process.env.CAT_TEMPLATE_PATH = saved;
      }
    }
  });

  it('bootstraps AGY CLI Opus into an existing runtime catalog during API startup', () => {
    const { templatePath } = writeAgyOpusProjectWithStaleCatalog();

    const all = toAllCatConfigs(bootstrapDefaultCatCatalog(templatePath));

    assert.equal(all['agy-opus'].breedId, 'bengal');
    assert.equal(all['agy-opus'].defaultModel, 'Claude Opus 4.6 (Thinking)');
    assert.deepEqual(all['agy-opus'].cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
  });

  it('resolves AGY CLI Opus for project cats when runtime catalog predates the variant', () => {
    const { projectDir } = writeAgyOpusProjectWithStaleCatalog();

    const all = getProjectResolvedCats(projectDir);

    assert.equal(all['agy-opus'].breedId, 'bengal');
    assert.equal(all['agy-opus'].defaultModel, 'Claude Opus 4.6 (Thinking)');
    assert.deepEqual(all['agy-opus'].cli, { command: 'agy', outputFormat: 'plainText', defaultArgs: [] });
  });

  it('antigravity variants have no cli config (F061 Bridge replaces CDP)', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    // F061 Phase 2: CLI/CDP removed, Bridge handles communication
    assert.equal(all.antigravity.cli, undefined);
    assert.equal(all['antig-opus'].cli, undefined);
  });

  it('antigravity variants advertise MCP support through managed Antigravity config', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    assert.equal(all.antigravity.mcpSupport, true);
    assert.equal(all['antig-opus'].mcpSupport, true);
  });
});

// --- F-Ground-3 R1 fix: caution null semantics ---

describe('F-Ground-3: caution null semantics', () => {
  it('accepts caution: null at breed level (spec says string | null)', () => {
    const cfg = validConfig();
    cfg.breeds[0].caution = null;
    const path = writeTempConfig(cfg);
    // Should NOT throw — null means "explicitly no caution"
    const loaded = loadCatConfig(path);
    assert.equal(loaded.breeds[0].caution, null);
  });

  it('accepts caution: null at variant level', () => {
    const cfg = validConfig();
    cfg.breeds[0].caution = 'breed warning';
    cfg.breeds[0].variants[0].caution = null;
    const path = writeTempConfig(cfg);
    const loaded = loadCatConfig(path);
    assert.equal(loaded.breeds[0].variants[0].caution, null);
  });

  it('variant caution: null overrides breed caution (does not inherit)', () => {
    const cfg = validConfig();
    cfg.breeds[0].caution = 'breed warning';
    cfg.breeds[0].variants[0].caution = null;
    const path = writeTempConfig(cfg);
    const loaded = loadCatConfig(path);
    const all = toAllCatConfigs(loaded);
    // null means "explicitly no caution" — should NOT fallback to breed's caution
    assert.equal(all.opus.caution, null, 'variant null should override breed caution');
  });

  it('variant caution: undefined inherits breed caution', () => {
    const cfg = validConfig();
    cfg.breeds[0].caution = 'breed warning';
    // variant.caution not set → undefined → should inherit
    const path = writeTempConfig(cfg);
    const loaded = loadCatConfig(path);
    const all = toAllCatConfigs(loaded);
    assert.equal(all.opus.caution, 'breed warning');
  });
});

describe('GPT-5.2 variant mention aliases in project config', () => {
  it('includes @gpt5.2 and @gpt-5.2 for gpt52 variant', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    const gpt52 = all.gpt52;
    assert.ok(gpt52, 'gpt52 cat config exists');
    assert.ok(gpt52.mentionPatterns.includes('@gpt5.2'));
    assert.ok(gpt52.mentionPatterns.includes('@gpt-5.2'));
  });

  it('includes stable @gpt alias for gpt52 variant', () => {
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    const gpt52 = all.gpt52;
    assert.ok(gpt52, 'gpt52 cat config exists');
    assert.ok(gpt52.mentionPatterns.includes('@gpt'));
  });
});

/**
 * F167 Phase E (KD-20): data-driven hard restrictions replace L3 role-gate.
 * Each cat MAY declare `restrictions: string[]` — natural-language bans
 * surfaced both to teammates (via buildTeammateRoster) and to the cat itself
 * (via buildStaticIdentity). No harness-side matching.
 */
describe('F167 Phase E: cat-config restrictions', () => {
  it('variant-level restrictions are preserved in CatConfig', () => {
    const cfg = validConfig();
    cfg.breeds[0].variants[0].restrictions = ['禁止写代码'];
    const loaded = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(loaded);
    assert.deepStrictEqual(all.opus.restrictions, ['禁止写代码']);
  });

  it('breed-level restrictions flow to variant when variant omits them', () => {
    const cfg = validConfig();
    cfg.breeds[0].restrictions = ['禁止生成图片'];
    // variant does not override
    const loaded = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(loaded);
    assert.deepStrictEqual(all.opus.restrictions, ['禁止生成图片']);
  });

  it('variant restrictions override breed restrictions (no merge)', () => {
    const cfg = validConfig();
    cfg.breeds[0].restrictions = ['breed-ban'];
    cfg.breeds[0].variants[0].restrictions = ['variant-ban'];
    const loaded = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(loaded);
    assert.deepStrictEqual(all.opus.restrictions, ['variant-ban']);
  });

  it('no restrictions declared → field absent (undefined), not empty array', () => {
    const cfg = validConfig();
    // neither breed nor variant set restrictions
    const loaded = loadCatConfig(writeTempConfig(cfg));
    const all = toAllCatConfigs(loaded);
    assert.equal(all.opus.restrictions, undefined);
  });

  it('live project config: gemini has "禁止写代码" restriction', () => {
    // Real project config: validates KD-20 data-driven migration for the
    // primary flagged case (gemini was being harness-blocked by L3).
    const config = loadCatConfig();
    const all = toAllCatConfigs(config);
    assert.ok(all.gemini?.restrictions?.includes('禁止写代码'), 'live gemini.restrictions must include 禁止写代码');
  });
});

describe('#772: template breeds must not leak into runtime', () => {
  function makeBreed(id, catId, mentionPatterns) {
    return {
      id,
      catId,
      name: id,
      displayName: id,
      avatar: '/avatars/default.png',
      color: { primary: '#000', secondary: '#fff' },
      mentionPatterns,
      roleDescription: `${id} role`,
      defaultVariantId: `${catId}-default`,
      variants: [
        {
          id: `${catId}-default`,
          clientId: 'anthropic',
          defaultModel: 'claude-sonnet-4-6',
          mcpSupport: true,
          personality: `${id} personality`,
        },
      ],
    };
  }

  function setupProjectDir(templateBreeds, catalogBreeds, templateRoster = {}, catalogRoster = {}) {
    const projectDir = mkdtempSync(join(tmpdir(), 'cat-772-'));
    const templatePath = join(projectDir, 'cat-template.json');
    writeFileSync(
      templatePath,
      JSON.stringify({
        version: 2,
        breeds: templateBreeds,
        roster: templateRoster,
        reviewPolicy: {
          requireDifferentFamily: true,
          preferActiveInThread: true,
          preferLead: true,
          excludeUnavailable: true,
        },
      }),
    );
    const runtimeDir = join(projectDir, '.cat-cafe');
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      join(runtimeDir, 'cat-catalog.json'),
      JSON.stringify({
        version: 2,
        breeds: catalogBreeds,
        roster: catalogRoster,
        reviewPolicy: {
          requireDifferentFamily: true,
          preferActiveInThread: true,
          preferLead: true,
          excludeUnavailable: true,
        },
      }),
    );
    return { projectDir, templatePath };
  }

  it('no duplicate catId when runtime catalog has same catId as template breed', () => {
    const templateBreeds = [makeBreed('ragdoll', 'opus', ['@opus']), makeBreed('moonshot', 'kimi', ['@moonshot-kimi'])];
    const catalogBreeds = [makeBreed('user-kimi', 'kimi', ['@kimi'])];
    const { templatePath } = setupProjectDir(templateBreeds, catalogBreeds);

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      const all = toAllCatConfigs(config);
      assert.ok(all.kimi, 'kimi should exist in resolved cats');
      assert.equal(all.kimi.breedId, 'user-kimi', 'kimi should come from catalog breed, not template');
      const kimiCount = Object.values(all).filter((cat) => cat.id === 'kimi').length;
      assert.equal(kimiCount, 1, 'exactly one kimi entry');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('keeps catalog roster entry when template-only breed reuses the same catId', () => {
    const templateBreeds = [makeBreed('moonshot', 'kimi', ['@moonshot-kimi'])];
    const catalogBreeds = [makeBreed('user-kimi', 'kimi', ['@kimi'])];
    const { templatePath } = setupProjectDir(
      templateBreeds,
      catalogBreeds,
      {
        kimi: { family: 'moonshot', roles: ['writer'], lead: false, available: true, evaluation: 'template' },
      },
      {
        kimi: { family: 'user-family', roles: ['peer-reviewer'], lead: false, available: true, evaluation: 'catalog' },
      },
    );

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      assert.deepEqual(config.roster.kimi?.roles, ['peer-reviewer'], 'catalog kimi roster entry must survive prune');
      assert.equal(getCatFamily('kimi', config), 'user-family', 'family should resolve from the catalog roster entry');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('keeps catalog-owned variant roster entry when a template-only breed reuses that variant catId', () => {
    const templateBreeds = [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: 'Ragdoll',
        displayName: 'Ragdoll',
        avatar: '/avatars/opus.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@opus'],
        roleDescription: 'lead',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            clientId: 'anthropic',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            personality: 'default personality',
          },
          {
            id: 'opus-sonnet',
            catId: 'sonnet',
            clientId: 'anthropic',
            defaultModel: 'claude-sonnet-4-6',
            mcpSupport: true,
            personality: 'sonnet personality',
          },
        ],
      },
      makeBreed('shadow', 'sonnet', ['@shadow-sonnet']),
    ];
    const catalogBreeds = [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: 'Ragdoll',
        displayName: 'Ragdoll',
        avatar: '/avatars/opus.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@opus'],
        roleDescription: 'lead',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            clientId: 'anthropic',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            personality: 'default personality',
          },
        ],
      },
    ];
    const { templatePath } = setupProjectDir(
      templateBreeds,
      catalogBreeds,
      {
        opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'template-opus' },
        sonnet: { family: 'shadow', roles: ['writer'], lead: false, available: true, evaluation: 'template-shadow' },
      },
      {
        opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'catalog-opus' },
        sonnet: {
          family: 'ragdoll',
          roles: ['peer-reviewer'],
          lead: false,
          available: true,
          evaluation: 'catalog-sonnet',
        },
      },
    );

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      const all = toAllCatConfigs(config);
      assert.ok(all.sonnet, 'catalog-owned sonnet variant should still exist as a runtime cat');
      assert.deepEqual(
        config.roster.sonnet?.roles,
        ['peer-reviewer'],
        'catalog-owned variant roster entry must survive prune',
      );
      assert.equal(
        getCatFamily('sonnet', config),
        'ragdoll',
        'family should resolve from the catalog-owned variant roster entry',
      );
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('skips allowlisted template variant backfill when its catId is already used by another runtime breed', () => {
    const templateBreeds = [
      {
        id: 'bengal',
        catId: 'antigravity',
        name: 'Bengal',
        displayName: 'Bengal',
        avatar: '/avatars/bengal.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@antigravity'],
        roleDescription: 'bengal lead',
        defaultVariantId: 'antigravity-default',
        variants: [
          {
            id: 'antigravity-default',
            clientId: 'google',
            defaultModel: 'gemini-3.1-pro',
            mcpSupport: true,
            personality: 'default bengal',
          },
          {
            id: 'agy-opus',
            catId: 'agy-opus',
            clientId: 'antigravity',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            personality: 'template agy opus',
          },
        ],
      },
      makeBreed('custom-agy-opus', 'agy-opus', ['@custom-agy-opus']),
    ];
    const catalogBreeds = [
      {
        id: 'bengal',
        catId: 'antigravity',
        name: 'Bengal',
        displayName: 'Bengal',
        avatar: '/avatars/bengal.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@antigravity'],
        roleDescription: 'bengal lead',
        defaultVariantId: 'antigravity-default',
        variants: [
          {
            id: 'antigravity-default',
            clientId: 'google',
            defaultModel: 'gemini-3.1-pro',
            mcpSupport: true,
            personality: 'default bengal',
          },
        ],
      },
      makeBreed('custom-agy-opus', 'agy-opus', ['@custom-agy-opus']),
    ];
    const { templatePath } = setupProjectDir(
      templateBreeds,
      catalogBreeds,
      {
        antigravity: {
          family: 'bengal',
          roles: ['operator'],
          lead: true,
          available: true,
          evaluation: 'template-bengal',
        },
        'agy-opus': {
          family: 'bengal',
          roles: ['operator'],
          lead: false,
          available: true,
          evaluation: 'template-agy-opus',
        },
      },
      {
        antigravity: {
          family: 'bengal',
          roles: ['operator'],
          lead: true,
          available: true,
          evaluation: 'catalog-bengal',
        },
        'agy-opus': {
          family: 'custom-agy-opus',
          roles: ['assistant'],
          lead: false,
          available: true,
          evaluation: 'catalog-custom',
        },
      },
    );

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      const all = toAllCatConfigs(config);
      assert.equal(all['agy-opus']?.breedId, 'custom-agy-opus');
      assert.deepEqual(
        config.roster['agy-opus']?.roles,
        ['assistant'],
        'runtime-owned roster must survive when a pruned template variant uses the same catId',
      );
      const bengal = config.breeds.find((breed) => breed.id === 'bengal');
      assert.equal(
        bengal?.variants.some((variant) => variant.id === 'agy-opus'),
        false,
        'resolved reads must not keep template agy-opus when catId is occupied',
      );
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('skips allowlisted template variant backfill when its mention alias is already used by runtime catalog', () => {
    const templateBreeds = [
      {
        id: 'bengal',
        catId: 'antigravity',
        name: 'Bengal',
        displayName: 'Bengal',
        avatar: '/avatars/bengal.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@antigravity'],
        roleDescription: 'bengal lead',
        defaultVariantId: 'antigravity-default',
        variants: [
          {
            id: 'antigravity-default',
            clientId: 'google',
            defaultModel: 'gemini-3.1-pro',
            mcpSupport: true,
            personality: 'default bengal',
          },
          {
            id: 'agy-opus',
            catId: 'agy-opus',
            mentionPatterns: ['@agy-opus'],
            clientId: 'antigravity',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            personality: 'template agy opus',
          },
        ],
      },
      makeBreed('custom-alias-owner', 'custom-alias-owner', ['@agy-opus']),
    ];
    const catalogBreeds = [
      {
        id: 'bengal',
        catId: 'antigravity',
        name: 'Bengal',
        displayName: 'Bengal',
        avatar: '/avatars/bengal.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@antigravity'],
        roleDescription: 'bengal lead',
        defaultVariantId: 'antigravity-default',
        variants: [
          {
            id: 'antigravity-default',
            clientId: 'google',
            defaultModel: 'gemini-3.1-pro',
            mcpSupport: true,
            personality: 'default bengal',
          },
        ],
      },
      makeBreed('custom-alias-owner', 'custom-alias-owner', ['@agy-opus']),
    ];
    const { templatePath } = setupProjectDir(
      templateBreeds,
      catalogBreeds,
      {
        antigravity: {
          family: 'bengal',
          roles: ['operator'],
          lead: true,
          available: true,
          evaluation: 'template-bengal',
        },
        'agy-opus': {
          family: 'bengal',
          roles: ['operator'],
          lead: false,
          available: true,
          evaluation: 'template-agy-opus',
        },
      },
      {
        antigravity: {
          family: 'bengal',
          roles: ['operator'],
          lead: true,
          available: true,
          evaluation: 'catalog-bengal',
        },
        'custom-alias-owner': {
          family: 'custom-alias-owner',
          roles: ['assistant'],
          lead: false,
          available: true,
          evaluation: 'catalog-custom-alias-owner',
        },
      },
    );

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      const all = toAllCatConfigs(config);
      assert.equal(all['custom-alias-owner']?.breedId, 'custom-alias-owner');
      assert.equal(all['agy-opus'], undefined, 'template agy-opus must not backfill over an occupied alias');
      const bengal = config.breeds.find((breed) => breed.id === 'bengal');
      assert.equal(
        bengal?.variants.some((variant) => variant.id === 'agy-opus'),
        false,
        'resolved reads must not keep template agy-opus when its alias is occupied',
      );
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('prunes template-only variant roster entries when their catIds are not owned by the runtime catalog', () => {
    const templateBreeds = [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: 'Ragdoll',
        displayName: 'Ragdoll',
        avatar: '/avatars/opus.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@opus'],
        roleDescription: 'lead',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            clientId: 'anthropic',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            personality: 'default personality',
          },
        ],
      },
      {
        id: 'shadow',
        catId: 'shadow',
        name: 'Shadow',
        displayName: 'Shadow',
        avatar: '/avatars/shadow.png',
        color: { primary: '#111', secondary: '#eee' },
        mentionPatterns: ['@shadow'],
        roleDescription: 'template-only',
        defaultVariantId: 'shadow-default',
        variants: [
          {
            id: 'shadow-default',
            clientId: 'anthropic',
            defaultModel: 'claude-sonnet-4-6',
            mcpSupport: true,
            personality: 'shadow default',
          },
          {
            id: 'shadow-sidecar',
            catId: 'shadow-sonnet',
            clientId: 'anthropic',
            defaultModel: 'claude-sonnet-4-6',
            mcpSupport: true,
            personality: 'shadow variant',
          },
        ],
      },
    ];
    const catalogBreeds = [
      {
        id: 'ragdoll',
        catId: 'opus',
        name: 'Ragdoll',
        displayName: 'Ragdoll',
        avatar: '/avatars/opus.png',
        color: { primary: '#000', secondary: '#fff' },
        mentionPatterns: ['@opus'],
        roleDescription: 'lead',
        defaultVariantId: 'opus-default',
        variants: [
          {
            id: 'opus-default',
            clientId: 'anthropic',
            defaultModel: 'claude-opus-4-6',
            mcpSupport: true,
            personality: 'default personality',
          },
        ],
      },
    ];
    const { templatePath } = setupProjectDir(
      templateBreeds,
      catalogBreeds,
      {
        opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'template-opus' },
        shadow: { family: 'shadow', roles: ['writer'], lead: false, available: true, evaluation: 'template-shadow' },
        'shadow-sonnet': {
          family: 'shadow',
          roles: ['peer-reviewer'],
          lead: false,
          available: true,
          evaluation: 'template-shadow-variant',
        },
      },
      {
        opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'catalog-opus' },
      },
    );

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      assert.equal(config.roster.shadow, undefined, 'template-only breed roster entry must be pruned');
      assert.equal(config.roster['shadow-sonnet'], undefined, 'template-only variant roster entry must be pruned');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('template-only breeds are excluded when runtime catalog exists', () => {
    const templateBreeds = [makeBreed('ragdoll', 'opus', ['@opus']), makeBreed('moonshot', 'kimi', ['@moonshot-kimi'])];
    const catalogBreeds = [makeBreed('ragdoll', 'opus', ['@opus'])];
    const { templatePath } = setupProjectDir(templateBreeds, catalogBreeds);

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      const all = toAllCatConfigs(config);
      assert.ok(all.opus, 'opus should exist');
      assert.equal(all.kimi, undefined, 'template-only kimi must not appear as runtime cat');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('catalog breed inherits template values through merge', () => {
    const templateBreeds = [
      {
        ...makeBreed('ragdoll', 'opus', ['@opus']),
        teamStrengths: 'template-strength',
      },
    ];
    const catalogBreeds = [makeBreed('ragdoll', 'opus', ['@opus'])];
    const { templatePath } = setupProjectDir(templateBreeds, catalogBreeds);

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      const all = toAllCatConfigs(config);
      assert.equal(
        all.opus.teamStrengths,
        'template-strength',
        'catalog breed should inherit template fields via merge',
      );
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('bootstrapDefaultCatCatalog keeps template breeds out of a new runtime catalog', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'cat-glm52-bootstrap-'));
    const templatePath = join(projectDir, 'cat-template.json');
    writeFileSync(
      templatePath,
      JSON.stringify({
        version: 2,
        breeds: [makeBreed('ragdoll', 'opus', ['@opus']), makeBreed('dragon-li', 'glm52', ['@glm52', '@小狸花'])],
        roster: {
          opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'active' },
          glm52: { family: 'dragon-li', roles: ['chat'], lead: true, available: true, evaluation: 'GLM-5.2' },
        },
        reviewPolicy: {
          requireDifferentFamily: true,
          preferActiveInThread: true,
          preferLead: true,
          excludeUnavailable: true,
        },
      }),
    );

    _resetCachedConfig();
    try {
      const config = bootstrapDefaultCatCatalog(templatePath);
      const all = toAllCatConfigs(config);
      assert.deepEqual(all, {}, 'neither the first template breed nor allowlisted GLM is enrolled automatically');
      assert.equal(getCatFamily('glm52', config), undefined);
    } finally {
      _resetCachedConfig();
    }
  });

  it('empty catalog breeds: roster only keeps owner and catalog-added entries', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'cat-772-empty-'));
    const templatePath = join(projectDir, 'cat-template.json');
    writeFileSync(
      templatePath,
      JSON.stringify({
        version: 2,
        breeds: [makeBreed('ragdoll', 'opus', ['@opus']), makeBreed('moonshot', 'kimi', ['@kimi'])],
        roster: {
          opus: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: 'active' },
          kimi: { family: 'moonshot', roles: ['writer'], lead: false, available: true, evaluation: 'active' },
        },
        reviewPolicy: {
          requireDifferentFamily: true,
          preferActiveInThread: true,
          preferLead: true,
          excludeUnavailable: true,
        },
      }),
    );
    const runtimeDir = join(projectDir, '.cat-cafe');
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      join(runtimeDir, 'cat-catalog.json'),
      JSON.stringify({
        version: 2,
        breeds: [],
        roster: { owner: { family: 'human', roles: ['cvo'], lead: true, available: true, evaluation: 'active' } },
        reviewPolicy: {
          requireDifferentFamily: true,
          preferActiveInThread: true,
          preferLead: true,
          excludeUnavailable: true,
        },
      }),
    );

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const config = loadCatConfig();
      assert.deepEqual(config.breeds, [], 'empty catalog means no runtime breeds');
      const rosterKeys = Object.keys(config.roster);
      assert.ok(rosterKeys.includes('owner'), 'owner roster entry must survive');
      assert.ok(!rosterKeys.includes('opus'), 'template-only opus must be pruned from roster');
      assert.ok(!rosterKeys.includes('kimi'), 'template-only kimi must be pruned from roster');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });

  it('getAcpConfig does not return ACP from template-only breed', () => {
    const templateBreeds = [
      {
        ...makeBreed('siamese', 'gemini', ['@gemini']),
        variants: [
          {
            id: 'gemini-default',
            clientId: 'google',
            defaultModel: 'gemini-2.5-flash',
            mcpSupport: true,
            personality: 'siamese personality',
            acp: { mode: 'acp', maxLiveProcesses: 3, idleTtlMs: 60000 },
          },
        ],
      },
    ];
    const catalogBreeds = [makeBreed('ragdoll', 'opus', ['@opus'])];
    const { templatePath } = setupProjectDir(templateBreeds, catalogBreeds);

    const saved = process.env.CAT_TEMPLATE_PATH;
    process.env.CAT_TEMPLATE_PATH = templatePath;
    _resetCachedConfig();
    try {
      const acp = getAcpConfig('gemini');
      assert.equal(acp, undefined, 'template-only breed ACP must not leak into runtime');
    } finally {
      if (saved === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = saved;
      _resetCachedConfig();
    }
  });
});
