/**
 * #1091 zero-event resume retry — review P1 regression tests.
 *
 * Covers the fresh-session retry path in the configured ACP carrier:
 *  - P1-1: retry must yield a second session_init so the invocation layer
 *    rebinds the session chain to the fresh sessionId
 *  - P1-2: retry must repoint the outer sessionId so the abort handler
 *    cancels the fresh session, not the dead resumed one
 */

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import { scriptedAcpMember } from '../helpers/configured-acp-member.js';

/**
 * Fake ACP client: resumed sessions stream `resumedEvents`, fresh sessions
 * stream `freshEvents`. Text-only events keep the transformer path simple.
 */
function makeClient({
  resumedEvents = [],
  freshEvents = [],
  onFreshPrompt,
  failNewSession = false,
  acknowledgeFresh = false,
} = {}) {
  const finalResponses = new Set();
  const client = {
    newSessionCalls: 0,
    newSessionMcpServers: [],
    loadSessionCalls: [],
    prompts: [],
    cancelledSessions: [],
    recentCapacitySignal: null,
    async newSession(_cwd, mcpServers) {
      client.newSessionCalls++;
      client.newSessionMcpServers.push((mcpServers ?? []).map((server) => server.name).sort());
      if (failNewSession) throw new Error('newSession boom');
      return { sessionId: `fresh-${client.newSessionCalls}` };
    },
    async loadSession(sessionId) {
      client.loadSessionCalls.push(sessionId);
      return { sessionId };
    },
    async setSessionConfigOption() {},
    cancelSession(sessionId) {
      client.cancelledSessions.push(sessionId);
    },
    hasPromptFinalResponse: (sessionId) => finalResponses.has(sessionId),
    async *promptStream(sessionId, text, options) {
      client.prompts.push({ sessionId, text });
      const isFresh = sessionId.startsWith('fresh-');
      if (isFresh) onFreshPrompt?.();
      const events = isFresh ? freshEvents : resumedEvents;
      for (const chunk of events) {
        yield {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
        };
      }
      finalResponses.add(sessionId);
      if (isFresh && acknowledgeFresh) {
        await options.onAccepted?.({ requestId: 'fixture-fresh', body: text });
        return 'end_turn';
      }
      return 'end_turn';
    },
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
  };
  return client;
}

function makeAdapter(t, client) {
  const service = scriptedAcpMember({
    config: { id: 'resume-fixture', clientId: 'acp', defaultModel: '', mcpSupport: false },
    client,
    projectRoot: tmpdir(),
  });
  t.after(() => service.stop());
  return service;
}

describe('Configured ACP zero-event resume retry (#1091 review P1)', () => {
  it('P1-1: retry yields a second session_init carrying the fresh sessionId', async (t) => {
    const client = makeClient({ resumedEvents: [], freshEvents: ['retry reply'] });
    const adapter = makeAdapter(t, client);

    const messages = [];
    for await (const msg of adapter.invoke('hello again', {
      sessionId: 'sess-dead',
      resumeFallbackSystemPrompt: 'FALLBACK-IDENTITY',
    })) {
      messages.push(msg);
    }
    const inits = messages.filter((m) => m.type === 'session_init');
    assert.equal(inits.length, 2, 'retry must announce the replacement session via a second session_init');
    assert.equal(inits[0].sessionId, 'sess-dead');
    assert.equal(inits[1].sessionId, 'fresh-1');
    assert.notEqual(inits[1].ephemeralSession, true, 'replacement init must keep resumable semantics');

    // Retry content flows after the second init, stream still terminates with done
    assert.ok(
      messages.some((m) => m.type === 'text' && m.content === 'retry reply'),
      'retry promptStream output must reach the consumer',
    );
    assert.equal(messages.at(-1).type, 'done');

    // Fresh session has no memory — identity must be re-injected into the retry prompt
    assert.equal(client.prompts.length, 2);
    assert.equal(client.prompts[0].sessionId, 'sess-dead');
    assert.equal(client.prompts[1].sessionId, 'fresh-1');
    assert.ok(
      client.prompts[1].text.startsWith('FALLBACK-IDENTITY'),
      'retry prompt must re-inject the fallback system prompt',
    );
  });

  it('telemetry uses the retry session own MCP servers', async (t) => {
    const client = makeClient({ resumedEvents: [], freshEvents: ['retry reply'] });
    const adapter = makeAdapter(t, client);
    const launches = [];
    for await (const _message of adapter.invoke('hello', {
      sessionId: 'sess-dead',
      beforeProviderLaunch: (prepared) => {
        launches.push(prepared);
      },
    })) {
      // drain
    }

    assert.equal(launches.length, 2, 'resume + fresh-session retry each announce a launch boundary');
    const freshNames = client.newSessionMcpServers.at(-1) ?? [];
    assert.deepEqual(
      launches[1].tools.declaredServerNames ?? [],
      freshNames,
      'retry telemetry must describe the session that actually starts',
    );
  });

  it('P1-2: abort during retry cancels only the fresh session', async (t) => {
    const controller = new AbortController();
    const client = makeClient({
      resumedEvents: [],
      freshEvents: ['late reply'],
      onFreshPrompt: () => controller.abort(),
    });
    const adapter = makeAdapter(t, client);

    const messages = [];
    for await (const msg of adapter.invoke('hello again', {
      sessionId: 'sess-dead',
      signal: controller.signal,
    })) {
      messages.push(msg);
    }

    assert.ok(
      client.cancelledSessions.includes('fresh-1'),
      `abort must cancel the fresh session (cancelled: ${JSON.stringify(client.cancelledSessions)})`,
    );
    assert.ok(
      !client.cancelledSessions.includes('sess-dead'),
      'abort must not target the dead resumed session after the switch',
    );
    assert.equal(messages.at(-1).type, 'done');
  });

  it('replacement creation failure surfaces a prompt failure and terminates', async (t) => {
    const client = makeClient({ resumedEvents: [], failNewSession: true });
    const adapter = makeAdapter(t, client);

    const messages = [];
    for await (const msg of adapter.invoke('hello again', { sessionId: 'sess-dead' })) {
      messages.push(msg);
    }

    const err = messages.find((m) => m.type === 'error');
    assert.ok(err, 'retry failure must surface an error event');
    assert.equal(err.errorCode, 'prompt_failure');
    assert.match(err.error, /newSession boom/);
    assert.equal(messages.at(-1).type, 'done');
  });

  it('a zero-event fresh session does not trigger retry', async (t) => {
    const client = makeClient({ freshEvents: [] });
    const adapter = makeAdapter(t, client);

    const messages = [];
    for await (const msg of adapter.invoke('hello', {})) {
      messages.push(msg);
    }

    assert.equal(client.newSessionCalls, 1, 'no retry session for a fresh zero-event stream');
    const inits = messages.filter((m) => m.type === 'session_init');
    assert.equal(inits.length, 1);
    assert.equal(messages.at(-1).type, 'done');
  });

  it('a resumed session with events does not trigger retry', async (t) => {
    const client = makeClient({ resumedEvents: ['normal reply'] });
    const adapter = makeAdapter(t, client);

    const messages = [];
    for await (const msg of adapter.invoke('hello again', { sessionId: 'sess-live' })) {
      messages.push(msg);
    }

    assert.equal(client.newSessionCalls, 0, 'healthy resume must not create a fresh session');
    const inits = messages.filter((m) => m.type === 'session_init');
    assert.equal(inits.length, 1);
    assert.equal(inits[0].sessionId, 'sess-live');
    assert.ok(messages.some((m) => m.type === 'text' && m.content === 'normal reply'));
  });

  for (const mismatch of ['missing', 'different ID']) {
    it(`a required native resume fails before sending for a ${mismatch} session`, async (t) => {
      const client = makeClient({ freshEvents: ['unexpected replacement'] });
      client.loadSession = async () => {
        if (mismatch === 'missing') throw new Error('private provider details');
        return { sessionId: 'unexpected-session' };
      };
      const messages = await Array.fromAsync(
        makeAdapter(t, client).invoke('continue', {
          sessionId: 'sess-original',
          requireExactResume: true,
        }),
      );

      assert.equal(client.newSessionCalls, 0);
      assert.deepEqual(client.prompts, []);
      assert.equal(
        messages.some((message) => message.type === 'session_init'),
        false,
      );
      const failure = messages.find((message) => message.type === 'error');
      assert.equal(failure?.errorCode, 'resume_unavailable');
      assert.doesNotMatch(failure.error, /private provider details/);
    });
  }

  it('a required native resume does not replay an empty turn into a fresh session', async (t) => {
    const client = makeClient({ freshEvents: ['unexpected replacement'] });
    const messages = await Array.fromAsync(
      makeAdapter(t, client).invoke('continue', {
        sessionId: 'sess-original',
        requireExactResume: true,
      }),
    );

    assert.equal(client.newSessionCalls, 0);
    assert.deepEqual(
      client.prompts.map(({ sessionId }) => sessionId),
      ['sess-original'],
    );
    assert.equal(messages.find((message) => message.type === 'error')?.errorCode, 'empty_response');
  });
});
