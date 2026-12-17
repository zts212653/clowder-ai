/**
 * F237 Phase 2-B: Resolver registry tests
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('ResolverRegistry', () => {
  /** @type {typeof import('../dist/domains/prompt-hooks/resolvers/index.js')} */
  let registry;

  it('load module', async () => {
    registry = await import('../dist/domains/prompt-hooks/resolvers/index.js');
  });

  it('has exactly 38 resolvers registered', () => {
    assert.equal(registry.RESOLVER_COUNT, 38);
  });

  it('covers all L-series (L1-L7)', () => {
    for (let i = 1; i <= 7; i++) {
      assert.ok(registry.getResolver(`L${i}`), `Missing resolver for L${i}`);
    }
  });

  it('covers the active S-series', () => {
    for (const i of [1, 2, 4, 5, 6, 8, 9, 13]) {
      assert.ok(registry.getResolver(`S${i}`), `Missing resolver for S${i}`);
    }
  });

  it('covers active D-series (D1-D11, D13-D17, D19 and D21)', () => {
    for (const i of [
      ...Array.from({ length: 19 }, (_, index) => index + 1).filter((id) => id !== 12 && id !== 18),
      21,
    ]) {
      assert.ok(registry.getResolver(`D${i}`), `Missing resolver for D${i}`);
    }
    assert.equal(registry.getResolver('D12'), undefined, 'Activity-summary resolver stays retired');
    assert.equal(registry.getResolver('D20'), undefined, 'Signal-article resolver stays retired');
  });

  it('covers B1, C1, R1, R2, N1', () => {
    for (const id of ['B1', 'C1', 'R1', 'R2', 'N1']) {
      assert.ok(registry.getResolver(id), `Missing resolver for ${id}`);
    }
  });

  it('returns undefined for unknown hook IDs', () => {
    assert.equal(registry.getResolver('Z99'), undefined);
    assert.equal(registry.getResolver('NONEXISTENT'), undefined);
  });

  it('all resolvers implement resolve()', () => {
    const ids = registry.getRegisteredResolverIds();
    assert.equal(ids.length, 38);
    for (const id of ids) {
      const resolver = registry.getResolver(id);
      assert.equal(typeof resolver.resolve, 'function', `${id} resolver missing resolve()`);
    }
  });
});
