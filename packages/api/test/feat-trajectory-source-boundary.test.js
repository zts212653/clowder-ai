import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

test('F233 source adapters live with offline tooling', () => {
  for (const adapter of ['RealGitRunner', 'RealThreadSearch', 'RealFeatIndexLookup']) {
    assert.equal(
      existsSync(new URL(`../src/domains/feat-trajectory/${adapter}.ts`, import.meta.url)),
      false,
      `${adapter} must stay outside the runtime domain`,
    );
    assert.ok(existsSync(new URL(`../src/scripts/feat-trajectory/${adapter}.ts`, import.meta.url)));
  }
});

test('F304 retirement keeps F233 offline sources and writers out of Host startup', () => {
  const bootstrap = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(
    bootstrap,
    /RealGitRunner|RealThreadSearch|RealFeatIndexLookup|GitRefSnapshotCollector|FeatTrajectoryBackfill|FeatTrajectoryProjector|CrossPostCollector|ThreadSplitCollector|scripts\/feat-trajectory\//,
  );
});
