import { describe, expect, it } from 'vitest';
import { storeItem, visibleApproval } from '@/components/shell/mailbox/__tests__/mailbox-fixtures';
import {
  APPROVAL_FEATURE_IDS,
  APPROVAL_FEATURES,
  isApprovalItemBatchDecidable,
  isApprovalItemBatchRejectable,
  matchesApprovalSnapshot,
} from '../approval-features';

it('keeps profile and unverifiable taste proposals rejectable but never inline approvable', () => {
  const taste = storeItem({ sourceFeatureId: 'F221', inlineApprovable: true });
  for (const item of [
    storeItem({ sourceFeatureId: 'F231', inlineApprovable: true }),
    taste,
    ...['', '  ', 1].map((decisionDigest) => ({ ...taste, detail: { decisionDigest } })),
  ]) {
    expect(isApprovalItemBatchDecidable(item)).toBe(false);
    expect(isApprovalItemBatchRejectable(item)).toBe(true);
  }
  expect(isApprovalItemBatchDecidable({ ...taste, detail: { decisionDigest: 'shown' } })).toBe(true);
});

it('compares the same frozen approval across JSON key ordering and refuses changed content', () => {
  const item = storeItem({ detail: { decisionDigest: 'shown', quote: 'Owner content' } });
  const projection = visibleApproval(item);
  const reordered = Object.fromEntries(Object.entries(projection).reverse());
  expect(matchesApprovalSnapshot(item, JSON.stringify(reordered))).toBe(true);
  expect(
    matchesApprovalSnapshot(
      { ...item, detail: { ...item.detail, quote: 'Changed content' } },
      JSON.stringify(projection),
    ),
  ).toBe(false);
});

describe('Approval Hub feature registry', () => {
  it('owns every currently admitted feature in one place', () => {
    expect(APPROVAL_FEATURE_IDS).toEqual([
      'F128',
      'F139',
      'F225',
      'F193',
      'F231',
      'F260',

      'F221',
      'F321',
      'F276',
      'F306',
    ]);
  });

  it('provides F139 labels and its feature-owned decision endpoint', () => {
    expect(APPROVAL_FEATURES.F139).toMatchObject({
      label: '定时',
      badgeLabel: 'Schedule',
      decisionEndpointBase: '/api/schedule-proposals',
      sourcePolicy: 'message-or-event',
    });
  });

  it('provides distinct human and badge labels for Taste', () => {
    expect(APPROVAL_FEATURES.F221).toMatchObject({
      label: '品味',
      badgeLabel: 'Taste',
      decisionEndpointBase: '/api/taste-proposals',
      sourcePolicy: 'message-or-event',
    });
  });

  it('routes Event correction decisions through the F321 owner lane', () => {
    expect(APPROVAL_FEATURES.F321).toMatchObject({
      label: '记忆更正',
      badgeLabel: 'Memory correction',
      decisionEndpointBase: '/api/event-memory-corrections',
      sourcePolicy: 'message-or-event',
    });
  });
});
