import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemberCreateConflict, memberCreationReceipt } from '../../dist/domains/cats/roles/member-create-receipt.js';

test('first-run role slot keys identify a retry within an operator and journey', () => {
  const key = 'onboarding:fixture:role:slot-one';
  const body = { defaultModel: '' };
  const receipt = memberCreationReceipt('owner', 'fixture', key, body);
  assert.deepEqual(memberCreationReceipt('owner', 'fixture', key, body), receipt);
  assert.notEqual(memberCreationReceipt('other', 'fixture', key, body)?.requestHash, receipt?.requestHash);
  assert.ok(memberCreationReceipt('owner', 'fixture', 'onboarding:fixture:cat:legacy-slot', body));
  assert.throws(() => memberCreationReceipt('owner', 'different', key, body), MemberCreateConflict);
});
