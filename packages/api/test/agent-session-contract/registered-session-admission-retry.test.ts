import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatId } from '@cat-cafe/shared';
import { InvocationServiceScope } from '../../src/domains/cats/services/agents/invocation/invocation-service-scope.js';
import {
  ExecutionAdmissionConflict,
  terminalExecutionBindingFailure,
} from '../../src/domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../src/domains/cats/services/agents/session-contract/registered-session-agent-service.js';

function activatingMember() {
  return new RegisteredSessionAgentService({
    catId: 'member-a' as CatId,
    ref: { pluginId: 'official.agent-test', contributionId: 'agent' },
    registry: new SessionImplementationRegistry(),
  });
}

test('a declared Agent plugin that is still activating is a retryable admission state, not a terminal rejection', () => {
  const error = (() => {
    try {
      activatingMember().implementationSnapshot();
    } catch (caught) {
      return caught;
    }
  })();
  assert.ok(error instanceof ExecutionAdmissionConflict);
  assert.equal(error.retryable, true);
  // The Queue must not publish a terminal "member binding cannot pass admission" failure for this state.
  assert.equal(terminalExecutionBindingFailure(error), undefined);
});

test('admission refreshes services and retries one retryable implementation race', async () => {
  const service = activatingMember();
  const scope = new InvocationServiceScope();
  let attempts = 0;
  let refreshes = 0;
  const admitted = await scope.admit(
    service,
    () => service,
    async () => {
      attempts++;
      if (attempts === 1) throw new ExecutionAdmissionConflict('session_implementation_unavailable', true);
      return Object.freeze({ workspace: { workingDirectory: '/workspace' } }) as never;
    },
    undefined,
    async () => {
      refreshes++;
    },
  );
  assert.equal(attempts, 2);
  assert.equal(refreshes, 1);
  assert.deepEqual(admitted.executionBinding, { workspace: { workingDirectory: '/workspace' } });
});
