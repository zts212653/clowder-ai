import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { RoutingMessageOutputProjection } from '../../src/domains/cats/services/agents/routing/message-output-projection.js';
import { createRoutingMessageTransform } from '../../src/domains/cats/services/agents/routing/route-helpers.js';
import { AgentSessionBridgeService } from '../../src/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAgentAdapterSessionProvider } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';

const CAT = createCatId('opus');
const PURPOSE = '这张车票用来预览 demo 主画面。';
const ANSWER = '候选图已经发上来了。';
test('declared SDK narration passes through the registered session bridge and public output projection', async (t) => {
  const provider = createAgentAdapterSessionProvider(
    {
      invoke: async (action) => {
        if (action === 'describe') return { title: 'Claude SDK fixture' };
        if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
        if (action === 'release') return { ok: true };
        assert.equal(action, 'startTurn');
        return (async function* () {
          yield { type: 'native_bound', nativeSessionId: 'native-session' };
          yield { type: 'tool_call', callId: 'public-skill', name: 'Skill' };
          yield { type: 'provider_summary', text: PURPOSE };
          yield { type: 'output', text: `\n\n${ANSWER}` };
          yield { type: 'done', outcome: 'completed' };
        })();
      },
      catId: CAT,
    },
    new AbortController().signal,
    { ...{ declaresProviderSummary: true } },
  );
  const service = new AgentSessionBridgeService({
    catId: CAT,
    provider,
    resolveHostSession: () => ({ sessionId: 'turn' }),
  });
  t.after(() => service.releaseAll('fixture ended'));
  const projection = new RoutingMessageOutputProjection({ threadId: 'thread', catId: CAT, turnInvocationId: 'turn' });
  const transform = createRoutingMessageTransform();
  const events = await Array.fromAsync(
    service.invoke('Explain the ticket, then use a tool.', { invocationId: 'turn' }),
  );
  for (const event of events) {
    for (const output of transform.transform(event)) {
      if (output.type === 'text') projection.text(output, transform.outputFactsFor(output));
    }
  }
  assert.equal(
    events.some((event) => event.type === 'error'),
    false,
  );
  assert.equal(events.at(-1)?.type, 'done');
  assert.equal(projection.snapshot().content, `${PURPOSE}\n\n${ANSWER}`);
});
