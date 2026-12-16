import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const { mapKindToSourceType } = await import('../../../../integrations/test/api/routes/evidence-helpers.mjs');

describe('mapKindToSourceType (F102 Issue 5)', () => {
  it('maps feature kind', () => {
    assert.equal(mapKindToSourceType('feature'), 'feature');
  });

  it('maps decision kind', () => {
    assert.equal(mapKindToSourceType('decision'), 'decision');
  });

  it('maps plan kind to phase', () => {
    assert.equal(mapKindToSourceType('plan'), 'phase');
  });

  it('maps lesson kind', () => {
    assert.equal(mapKindToSourceType('lesson'), 'lesson');
  });

  it('maps research kind', () => {
    assert.equal(mapKindToSourceType('research'), 'research');
  });

  it('maps architecture kind', () => {
    assert.equal(mapKindToSourceType('architecture'), 'architecture');
  });

  it('maps session kind to discussion', () => {
    assert.equal(mapKindToSourceType('session'), 'discussion');
  });

  it('maps thread kind to discussion', () => {
    assert.equal(mapKindToSourceType('thread'), 'discussion');
  });

  it('maps discussion kind', () => {
    assert.equal(mapKindToSourceType('discussion'), 'discussion');
  });

  it('maps pack-knowledge kind to knowledge', () => {
    assert.equal(mapKindToSourceType('pack-knowledge'), 'knowledge');
  });
});
