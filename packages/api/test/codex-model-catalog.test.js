/**
 * Codex custom-model catalog injection (`--config model_catalog_json=...`).
 *
 * The CLI logs "Model metadata for deepseek-flash not found. Defaulting to
 * fallback metadata" for routed custom models with no built-in catalog entry.
 * The injected catalog removes that fallback path. Because the flag REPLACES
 * the built-in catalog wholesale, it must stay gated per-model and reserved
 * against free-form cliConfigArgs.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';

const {
  CODEX_CUSTOM_MODEL_CATALOG_ENTRIES,
  buildCodexModelCatalogArgs,
  buildCodexModelCatalogFileContent,
  resolveCodexModelCatalogPath,
  withoutUpdatePlanInstructions,
} = await import('../dist/domains/cats/services/agents/providers/codex-model-catalog.js');

function findCatalogPath(args) {
  for (let i = 0; i + 1 < args.length; i++) {
    if (args[i] === '--config' && typeof args[i + 1] === 'string' && args[i + 1].startsWith('model_catalog_json=')) {
      return args[i + 1].slice('model_catalog_json='.length);
    }
  }
  return null;
}

describe('codex custom-model catalog injection', () => {
  test('module catalog entries carry the CLI-required schema fields', () => {
    const requiredFields = [
      'slug',
      'display_name',
      'supported_reasoning_levels',
      'shell_type',
      'visibility',
      'supported_in_api',
      'priority',
      'support_verbosity',
      'truncation_policy',
      'supports_parallel_tool_calls',
      'experimental_supported_tools',
      'model_messages',
    ];
    for (const [slug, entry] of Object.entries(CODEX_CUSTOM_MODEL_CATALOG_ENTRIES)) {
      assert.equal(entry.slug, slug, 'entry slug must match its map key');
      for (const field of requiredFields) {
        assert.ok(field in entry, `entry ${slug} is missing ${field}`);
      }
    }
    const parsed = JSON.parse(buildCodexModelCatalogFileContent({ nativeContextWindowTokens: 1_000_000 }));
    assert.deepEqual(
      parsed.models.map((item) => item.slug).sort(),
      Object.keys(CODEX_CUSTOM_MODEL_CATALOG_ENTRIES).sort(),
    );
    for (const item of parsed.models) {
      assert.equal(item.context_window, 1_000_000, `entry ${item.slug} must carry the invocation native window`);
      assert.equal(item.max_context_window, 1_000_000, `entry ${item.slug} must carry the matching ceiling`);
    }
  });

  // Codex pins both windows to 272_000 for models missing from its own catalog
  // and then applies `min(--config model_context_window, max_context_window)`,
  // so a configured 1M window was silently clamped to 272_000 (258_400 usable).
  // The entry must therefore declare the native window, and it must reach the
  // serialized file — a value readable only from the typed constant would not
  // change what the CLI sees.
  // Regression for a P1 caught in review: the line array was joined with
  // "'\n'" (quote + newline + quote) instead of "\n", so every line boundary
  // carried a stray pair of quotes into the system prompt. The catalog file is
  // what the CLI actually reads, so assert on the serialized artifact.
  //
  // The 16,979-char adapted text is exactly what codex-cli 0.163.0 sends when
  // it renders fallback metadata with update_plan disabled (measured through a
  // loopback Responses fixture). If this changes, re-measure against the CLI;
  // do not merely update the number.
  test('default catalog instructions match the CLI fallback text with update_plan disabled', () => {
    const parsed = JSON.parse(buildCodexModelCatalogFileContent());
    for (const item of parsed.models) {
      const template = item.model_messages.instructions_template;
      assert.equal(typeof template, 'string', `entry ${item.slug} must carry a template`);
      assert.ok(!template.includes("'\n'"), 'template must not contain a quote-wrapped join separator');
      assert.ok(!/(?:^|\n)'|'(?:\n|$)/.test(template), 'no line may start or end with a stray quote');
      assert.equal(template.includes('update_plan'), false, 'disabled update_plan guidance must be removed');
      assert.equal(template.length, 16_979, 'instructions must match the CLI-adapted fallback text');
      assert.equal(
        createHash('sha256').update(template, 'utf8').digest('hex'),
        '3b08633fa672906666659d764864dfda1d7af5b5111ea5817c8f46e5de4e1a8d',
        'instructions must stay byte-identical to the CLI-adapted fallback text',
      );
    }
  });

  // The snapshot is a pinned upstream asset, not a hand-maintained paraphrase:
  // openai/codex rust-v0.163.0 codex-rs/models-manager/prompt.md with its single
  // trailing LF removed. If this hash changes, update the source pin and the
  // sync script output together.
  test('raw fallback snapshot matches the pinned upstream source hash when update_plan is enabled', () => {
    const parsed = JSON.parse(buildCodexModelCatalogFileContent({ updatePlanEnabled: true }));
    const template = parsed.models[0].model_messages.instructions_template;
    assert.ok(template.includes('update_plan'), 'enabled update_plan tools need the full template');
    assert.equal(template.length, 20_750, 'raw template must stay byte-identical to the upstream prompt.md');
    assert.equal(
      createHash('sha256').update(template, 'utf8').digest('hex'),
      'ebfcbdce4a6c353e85d6cde37e508b89c77a902bd27771c91caba5fd494bdb83',
      'fallback instructions must stay byte-identical to the pinned upstream prompt.md',
    );
  });

  // Ports the upstream `update_plan_instructions_tests.rs` fixtures so a future
  // edit cannot quietly remove unrelated planning guidance.
  test('update_plan filtering matches the CLI semantics', () => {
    assert.equal(
      withoutUpdatePlanInstructions(
        'Before.\n\n## Planning\nYou have access to an `update_plan` tool which tracks steps.\n\n### Examples\nKeep steps current.\n\n## Work\nImplement.\n\n## `update_plan`\nUpdate the checklist.\n\n# Next\n## Planning\nDiscuss architecture and inspect update_plan before editing.\n',
      ),
      'Before.\n\n## Work\nImplement.\n\n# Next\n## Planning\nDiscuss architecture and inspect update_plan before editing.\n',
    );
    assert.equal(
      withoutUpdatePlanInstructions(
        '# Plan Mode\nKeep planning.\n\n## Plan Mode vs update_plan tool\nThe tools are separate.\n\n## Execution\nDo not edit.\n\n## Plan tool\nWhen using the planning tool:\n- Update steps.\n',
      ),
      '# Plan Mode\nKeep planning.\n\n## Execution\nDo not edit.\n\n',
    );
    assert.equal(
      withoutUpdatePlanInstructions(
        'Keep working.\n- Use the plan tool to explain the work\n    - Skip simple tasks.\n    - Keep steps current.\n- Explain discoveries.\n- If you create a checklist or task list, update its statuses.\n\nProgress visibility:\nIf update_plan is available, use it for complex work.\n\nCompletion:\nVerify the result.\n',
      ),
      'Keep working.\n- Explain discoveries.\n\nCompletion:\nVerify the result.\n',
    );
  });

  test('does not inject the catalog on the app_server carrier', () => {
    assert.deepEqual(
      buildCodexModelCatalogArgs('deepseek-flash', { carrier: 'app_server' }),
      [],
      'app_server does not receive the per-invocation window override, so it must not get the catalog',
    );
    assert.ok(
      buildCodexModelCatalogArgs('deepseek-flash', { carrier: 'exec_json' }).length > 0,
      'exec_json must still receive the catalog',
    );
  });

  test('custom entries declare the invocation native window that the CLI actually clamps against', () => {
    const parsed = JSON.parse(buildCodexModelCatalogFileContent({ nativeContextWindowTokens: 1_000_000 }));
    for (const item of parsed.models) {
      assert.equal(item.context_window, 1_000_000, `entry ${item.slug} must advertise the native 1M window`);
      assert.equal(
        item.max_context_window,
        1_000_000,
        `entry ${item.slug} must not lower the configurable ceiling (Codex clamps with min())`,
      );
      assert.equal(
        item.context_window,
        item.max_context_window,
        `entry ${item.slug} default window must equal its ceiling`,
      );
    }
  });

  test('catalog windows are bound to the invocation source, not a global model default', () => {
    const million = buildCodexModelCatalogFileContent({ nativeContextWindowTokens: 1_000_000 });
    const twoHundredThousand = buildCodexModelCatalogFileContent({ nativeContextWindowTokens: 200_000 });
    const unconfigured = buildCodexModelCatalogFileContent({ nativeContextWindowTokens: null });

    assert.equal(JSON.parse(twoHundredThousand).models[0].context_window, 200_000);
    assert.equal(JSON.parse(unconfigured).models[0].context_window, undefined);
    assert.notEqual(resolveCodexModelCatalogPath(million), resolveCodexModelCatalogPath(twoHundredThousand));
    assert.notEqual(resolveCodexModelCatalogPath(million), resolveCodexModelCatalogPath(unconfigured));
  });

  test('provider-prefixed spellings of the same slug keep each invocation window', () => {
    const providerAArgs = buildCodexModelCatalogArgs('provider-a/deepseek-flash', {
      nativeContextWindowTokens: 1_000_000,
    });
    const providerBArgs = buildCodexModelCatalogArgs('provider-b/deepseek-flash', {
      nativeContextWindowTokens: 200_000,
    });
    const providerUnconfiguredArgs = buildCodexModelCatalogArgs('provider-c/deepseek-flash', {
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
  });

  test('rebuilds a corrupted content-addressed cache file instead of trusting its name', () => {
    withIsolatedCatalogTmpdir((root) => {
      const options = { nativeContextWindowTokens: 200_000 };
      const expected = buildCodexModelCatalogFileContent(options);
      const path = resolveCodexModelCatalogPath(expected);
      assert.ok(path.startsWith(root), `test tmpdir was not honored: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{broken JSON');

      const args = buildCodexModelCatalogArgs('deepseek-flash', options);
      assert.ok(findCatalogPath(args), `corrupt cache must be rebuilt, got: ${JSON.stringify(args)}`);
      assert.equal(readFileSync(path, 'utf8'), expected, 'cache must be restored to the requested bytes');
      assert.doesNotThrow(() => JSON.parse(readFileSync(path, 'utf8')), 'restored cache must be valid JSON');
    });
  });

  test('rebuilds a valid but content-mismatched cache file', () => {
    withIsolatedCatalogTmpdir((root) => {
      const options = { nativeContextWindowTokens: 200_000 };
      const expected = buildCodexModelCatalogFileContent(options);
      const path = resolveCodexModelCatalogPath(expected);
      assert.ok(path.startsWith(root), `test tmpdir was not honored: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ models: [{ slug: 'deepseek-flash', context_window: 999 }] }));

      const args = buildCodexModelCatalogArgs('deepseek-flash', options);
      assert.ok(findCatalogPath(args), `mismatched cache must be rebuilt, got: ${JSON.stringify(args)}`);
      assert.equal(readFileSync(path, 'utf8'), expected, 'cache must be restored to the requested bytes');
    });
  });

  test(
    'replaces a planted symlink at the cache path instead of following it',
    { skip: process.platform === 'win32' },
    () => {
      withIsolatedCatalogTmpdir((root) => {
        const options = { nativeContextWindowTokens: 200_000 };
        const expected = buildCodexModelCatalogFileContent(options);
        const path = resolveCodexModelCatalogPath(expected);
        assert.ok(path.startsWith(root), `test tmpdir was not honored: ${path}`);
        mkdirSync(dirname(path), { recursive: true });
        const outside = join(root, 'outside.json');
        writeFileSync(outside, JSON.stringify({ models: [] }));
        symlinkSync(outside, path);

        const args = buildCodexModelCatalogArgs('deepseek-flash', options);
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

function withIsolatedCatalogTmpdir(run) {
  const root = mkdtempSync(join(tmpdir(), 'codex-catalog-integrity-'));
  const keys = ['TMPDIR', 'TMP', 'TEMP'];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = root;
  try {
    return run(root);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}
