import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentAdapterSessionProvider } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';

const resume = { nativeSessionId: 'saved-native-id', onUnavailable: 'start_new' } as const;
const session = { sessionId: 'host-session', cwd: process.cwd(), instructions: 'Fixture identity', resume };

test('a declared stale-identity policy restores history only on ordinary resume', async () => {
  const lifetime = new AbortController();
  const provider = createAgentAdapterSessionProvider(
    {
      catId: 'claude-fixture',
      invoke: async (action) =>
        action === 'describe'
          ? { title: 'Fixture' }
          : {
              ok: false,
              code: 'resume_unavailable',
              reason: 'Fixture identity changed',
              identityStatus: 'stale',
            },
    },
    lifetime.signal,
    { restoreHistoryOnIdentityChange: true },
  );
  assert.equal(provider.restoresHistoryOnIdentityChange, true);
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  registry.register(ref, () => provider);
  const service = new RegisteredSessionAgentService({ catId: createCatId('claude-fixture'), ref, registry });
  assert.equal(service.forInvocation().restoresHistoryOnIdentityChange, true);
  const ordinary = await provider.openSession(session, lifetime.signal);
  assert.equal(ordinary.ok, false);
  assert.equal(ordinary.code, 'resume_requires_history');
  const ordinaryMessages = await Array.fromAsync(
    service.invoke('resume', {
      invocationId: 'ordinary',
      hostSessionId: 'ordinary-host',
      sessionId: resume.nativeSessionId,
    }),
  );
  const ordinaryError = ordinaryMessages.find((message) => message.type === 'error');
  assert.equal(ordinaryError?.errorCode, 'resume_requires_history');
  assert.equal(ordinaryError.resumeIdentityStatus, 'stale');
  const strict = await provider.openSession(
    { ...session, resume: { ...resume, onUnavailable: 'fail' } },
    lifetime.signal,
  );
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'resume_unavailable');
  const strictMessages = await Array.fromAsync(
    service.invoke('resume', {
      invocationId: 'strict',
      hostSessionId: 'strict-host',
      sessionId: resume.nativeSessionId,
      requireExactResume: true,
    }),
  );
  const strictError = strictMessages.find((message) => message.type === 'error');
  assert.equal(strictError?.errorCode, 'resume_unavailable');
  assert.equal(strictError.resumeIdentityStatus, undefined);
});
