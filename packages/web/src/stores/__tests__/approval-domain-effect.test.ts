import type { ApprovalHubItem } from '@cat-cafe/shared';
import { describe, expect, it } from 'vitest';
import { canonicalDomainEffect, readDomainWriteEffect } from '../approval-domain-effect';

/**
 * F221's producer emits its effect proof only after the vignette is durably written:
 * `taste-proposal:<proposalId>:vignette:<non-empty slug>`. The Hub row is proof only when its
 * inline copy and its materialization reference agree, and the response's `recovered` flag is
 * not itself proof that this approval wrote anything.
 */
const item = (overrides: Record<string, unknown> = {}) =>
  ({
    sourceFeatureId: 'F221',
    proposalId: 'p-1',
    ownerUserId: 'owner-1',
    detail: {},
    ...overrides,
  }) as unknown as ApprovalHubItem;

const approved = (extra: Record<string, unknown> = {}) => ({
  proposalId: 'p-1',
  status: 'approved',
  vignettePath: 'private/taste/clean-signal.md',
  ...extra,
});

function proofRow(proof: string, overrides: Record<string, unknown> = {}) {
  return {
    resolution: 'accepted',
    sourceFeatureId: 'F221',
    proposalId: 'p-1',
    materialization: { state: 'succeeded', effectProofRef: proof },
    detail: { canonicalEffectProofRef: proof },
    ...overrides,
  };
}

describe('canonicalDomainEffect for F221', () => {
  it('accepts the exact producer shape with a non-empty slug', () => {
    expect(canonicalDomainEffect(proofRow('taste-proposal:p-1:vignette:clean-signal'))).toBe('taste-written');
  });

  it.each([
    ['an empty slug', 'taste-proposal:p-1:vignette:'],
    ['a whitespace-only slug', 'taste-proposal:p-1:vignette:   '],
    ['another proposal id', 'taste-proposal:p-2:vignette:clean-signal'],
    ['another producer shape', 'dispatch-message:delivered-1'],
  ])('rejects %s', (_name, proof) => {
    expect(canonicalDomainEffect(proofRow(proof))).toBeUndefined();
  });

  it('rejects an inline proof that differs from the materialization proof', () => {
    expect(
      canonicalDomainEffect(
        proofRow('taste-proposal:p-1:vignette:clean-signal', {
          detail: { canonicalEffectProofRef: 'taste-proposal:p-1:vignette:other' },
        }),
      ),
    ).toBeUndefined();
  });

  it('never reports an effect for a rejected proposal', () => {
    expect(
      canonicalDomainEffect(proofRow('taste-proposal:p-1:vignette:clean-signal', { resolution: 'rejected' })),
    ).toBe(undefined);
  });

  it('does not treat a bare recovered flag as the effect proof', () => {
    expect(
      canonicalDomainEffect({
        resolution: 'accepted',
        sourceFeatureId: 'F221',
        proposalId: 'p-1',
        materialization: { state: 'succeeded', recovered: true },
        detail: { canonicalEffectProofRef: '', recovered: true },
      }),
    ).toBeUndefined();
  });
});

describe('readDomainWriteEffect for F221', () => {
  it('accepts an approval response whose vignette path is present', () => {
    expect(readDomainWriteEffect(item(), approved())).toBe('taste-written');
  });

  it('does not treat the recovered flag alone as a durable write', () => {
    expect(readDomainWriteEffect(item(), { proposalId: 'p-1', status: 'approved', recovered: true })).toBeUndefined();
  });

  it.each([
    ['a blank vignette path', approved({ vignettePath: '   ' })],
    ['a non-string vignette path', approved({ vignettePath: 7 })],
    ['another proposal id', approved({ proposalId: 'p-2' })],
    ['a non-approved status', approved({ status: 'rejected' })],
  ])('rejects %s', (_name, body) => {
    expect(readDomainWriteEffect(item(), body)).toBeUndefined();
  });
});
