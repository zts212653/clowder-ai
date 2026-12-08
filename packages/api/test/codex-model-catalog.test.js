import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import {
  buildCodexModelCatalogArgs,
  resolveCodexModelCatalogPath,
} from '../dist/domains/cats/services/agents/providers/codex-model-catalog.js';

const source = { models: [{ slug: 'deepseek-flash', model_messages: { instructions_template: 'fixture' } }] };
const expectedCatalog = (window) => `${JSON.stringify({
  models: source.models.map((entry) => ({ ...entry, context_window: window, max_context_window: window })),
}, null, 2)}\n`;
const findCatalogPath = (args) => args[1]?.slice('model_catalog_json='.length);

describe('Codex signed CLI model catalog', () => {
  test('the bundled catalog is used verbatim for a declared model without an invocation window', async () => {
    await withIsolatedCatalogTmpdir(async (_root, packageRoot) => {
      const path = findCatalogPath(await buildCodexModelCatalogArgs('deepseek-flash', { packageRoot }));
      assert.equal(readFileSync(path, 'utf8'), JSON.stringify(source));
      assert.deepEqual(await buildCodexModelCatalogArgs('gpt-5', { packageRoot }), []);
      assert.deepEqual(await buildCodexModelCatalogArgs('deepseek-flash', {}), []);
    });
  });

  test('provider-prefixed spellings of the same slug keep each invocation window', async () => withIsolatedCatalogTmpdir(async (_root, packageRoot) => {
    const providerAArgs = await buildCodexModelCatalogArgs('provider-a/deepseek-flash', {
      packageRoot,
      nativeContextWindowTokens: 1_000_000,
    });
    const providerBArgs = await buildCodexModelCatalogArgs('provider-b/deepseek-flash', {
      packageRoot,
      nativeContextWindowTokens: 200_000,
    });
    const providerUnconfiguredArgs = await buildCodexModelCatalogArgs('provider-c/deepseek-flash', {
      packageRoot,
      nativeContextWindowTokens: null,
    });

    const providerAPath = findCatalogPath(providerAArgs);
    const providerBPath = findCatalogPath(providerBArgs);
    const providerUnconfiguredPath = findCatalogPath(providerUnconfiguredArgs);
    assert.ok(providerAPath && providerBPath && providerUnconfiguredPath, 'all provider routes must get a catalog');
    assert.notEqual(providerAPath, providerBPath, 'different native windows need different catalog files');
    assert.notEqual(providerAPath, providerUnconfiguredPath, 'unconfigured must not reuse a numeric window');

    const readEntry = (path) =>
      JSON.parse(readFileSync(path, 'utf8')).models.find((item) => item.slug === 'deepseek-flash');
    assert.equal(readEntry(providerAPath).context_window, 1_000_000);
    assert.equal(readEntry(providerBPath).context_window, 200_000);
    assert.equal(readEntry(providerUnconfiguredPath).context_window, undefined);
    assert.equal(readEntry(providerUnconfiguredPath).max_context_window, undefined);
  }));

  test('rebuilds a corrupted content-addressed cache file instead of trusting its name', async () => {
    await withIsolatedCatalogTmpdir(async (root, packageRoot) => {
      const options = { packageRoot, nativeContextWindowTokens: 200_000 };
      const expected = expectedCatalog(options.nativeContextWindowTokens);
      const path = resolveCodexModelCatalogPath(expected);
      assert.ok(path.startsWith(root), `test tmpdir was not honored: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{broken JSON');

      const args = await buildCodexModelCatalogArgs('deepseek-flash', options);
      assert.ok(findCatalogPath(args), `corrupt cache must be rebuilt, got: ${JSON.stringify(args)}`);
      assert.equal(readFileSync(path, 'utf8'), expected, 'cache must be restored to the requested bytes');
      assert.doesNotThrow(() => JSON.parse(readFileSync(path, 'utf8')), 'restored cache must be valid JSON');
    });
  });

  test('rebuilds a valid but content-mismatched cache file', async () => {
    await withIsolatedCatalogTmpdir(async (root, packageRoot) => {
      const options = { packageRoot, nativeContextWindowTokens: 200_000 };
      const expected = expectedCatalog(options.nativeContextWindowTokens);
      const path = resolveCodexModelCatalogPath(expected);
      assert.ok(path.startsWith(root), `test tmpdir was not honored: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ models: [{ slug: 'deepseek-flash', context_window: 999 }] }));

      const args = await buildCodexModelCatalogArgs('deepseek-flash', options);
      assert.ok(findCatalogPath(args), `mismatched cache must be rebuilt, got: ${JSON.stringify(args)}`);
      assert.equal(readFileSync(path, 'utf8'), expected, 'cache must be restored to the requested bytes');
    });
  });

  test(
    'replaces a planted symlink at the cache path instead of following it',
    { skip: process.platform === 'win32' },
    async () => {
      await withIsolatedCatalogTmpdir(async (root, packageRoot) => {
        const options = { packageRoot, nativeContextWindowTokens: 200_000 };
        const expected = expectedCatalog(options.nativeContextWindowTokens);
        const path = resolveCodexModelCatalogPath(expected);
        assert.ok(path.startsWith(root), `test tmpdir was not honored: ${path}`);
        mkdirSync(dirname(path), { recursive: true });
        const outside = join(root, 'outside.json');
        writeFileSync(outside, JSON.stringify({ models: [] }));
        symlinkSync(outside, path);

        const args = await buildCodexModelCatalogArgs('deepseek-flash', options);
        assert.ok(findCatalogPath(args), `symlink cache must not be trusted, got: ${JSON.stringify(args)}`);
        const stats = lstatSync(path);
        assert.equal(stats.isFile(), true, 'cache path must become a regular file');
        assert.equal(stats.isSymbolicLink(), false, 'cache path must not remain a symlink');
        assert.equal(readFileSync(path, 'utf8'), expected);
        assert.equal(
          readFileSync(outside, 'utf8'),
          JSON.stringify({ models: [] }),
          'outside target must stay untouched',
        );
      });
    },
  );
});

async function withIsolatedCatalogTmpdir(run) {
  const root = mkdtempSync(join(tmpdir(), 'codex-catalog-integrity-'));
  const packageRoot = join(root, 'signed-adapter');
  mkdirSync(join(packageRoot, 'assets'), { recursive: true });
  writeFileSync(join(packageRoot, 'assets', 'exec-model-catalog.json'), JSON.stringify(source));
  const keys = ['TMPDIR', 'TMP', 'TEMP'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = root;
  try {
    return await run(root, packageRoot);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}
