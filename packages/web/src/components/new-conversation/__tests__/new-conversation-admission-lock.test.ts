import { describe, expect, it } from 'vitest';
import { definitivePreCreateRejection, optionsLockedForPhase } from '../useNewConversationAdmission';

describe('new-conversation admission lock', () => {
  it.each([400, 403, 409, 422])('treats %i as a definitive pre-create rejection', (status) => {
    expect(definitivePreCreateRejection(status)).toBe(true);
  });

  it.each([401, 408, 429, 500, 503])('keeps %i retryable because the request may be ambiguous', (status) => {
    expect(definitivePreCreateRejection(status)).toBe(false);
  });

  it('locks project and cat choices only while a request is actually in flight', () => {
    expect(optionsLockedForPhase('creating')).toBe(true);
    expect(optionsLockedForPhase('sending')).toBe(true);
    expect(optionsLockedForPhase('idle')).toBe(false);
    expect(optionsLockedForPhase('create_rejected')).toBe(false);
    expect(optionsLockedForPhase('create_failed')).toBe(false);
    expect(optionsLockedForPhase('send_failed')).toBe(false);
  });
});
