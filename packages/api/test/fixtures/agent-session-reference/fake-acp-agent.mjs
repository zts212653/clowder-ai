import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const history = new Map();
const scopes = new Map();
let cancellationCount = 0;
const pending = new Map();
let privateProbe = false;
const http = process.argv.indexOf('--http');
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const reply = (id, result) => send({ id, result });
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } });
async function request(message) {
  const { method, id, params = {} } = message;
  const sessionId = params.sessionId;
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: true, close: true },
          promptCapabilities: {},
        },
        agentInfo: { name: 'fixture', version: '1' },
      });
      break;
    case 'session/new': {
      const next = randomUUID();
      history.set(next, '');
      scopes.set(next, { cwd: params.cwd, tools: (params.mcpServers ?? []).map(({ name }) => name) });
      reply(id, { sessionId: next });
      break;
    }
    case 'session/load':
    case 'session/resume':
      if (!history.has(sessionId)) history.set(sessionId, '');
      scopes.set(sessionId, { cwd: params.cwd, tools: (params.mcpServers ?? []).map(({ name }) => name) });
      reply(id, { sessionId });
      break;
    case '_clowder/hello':
      privateProbe = true;
      reply(id, {});
      break;
    case 'session/prompt': {
      if (privateProbe) throw new Error('ordinary ACP must not probe private turn protocols');
      const text = params.prompt
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('');
      if (text.includes('#empty-resume') && history.get(sessionId)) {
        reply(id, { stopReason: 'end_turn' });
        break;
      }
      if (text.includes('#tool'))
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'read', status: 'pending' });
      const controller = new AbortController();
      const finish = async () => {
        let answer = `previous=${history.get(sessionId) ?? ''}; current=${text}`;
        if (text === '#release-peer') answer += `; cancellationCount=${cancellationCount}`;
        if (text.startsWith('#inspect-scope')) answer = JSON.stringify(scopes.get(sessionId));
        if (http >= 0)
          answer = (
            await (
              await fetch(process.argv[http + 1], {
                method: 'POST',
                signal: controller.signal,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId, text }),
              })
            ).json()
          ).text;
        if (controller.signal.aborted) return;
        history.set(sessionId, text);
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } });
        reply(id, { stopReason: 'end_turn' });
        pending.delete(sessionId);
      };
      pending.set(sessionId, { id, controller, finish, waiting: text.includes('#wait') });
      if (text.includes('#wait')) {
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting' } });
      } else {
        if (text === '#release-peer')
          await Promise.all([...pending.values()].filter((turn) => turn.waiting).map((turn) => turn.finish()));
        await finish();
      }
      break;
    }
    case 'session/cancel': {
      cancellationCount++;
      const turn = pending.get(sessionId);
      if (turn) {
        turn.controller.abort();
        reply(turn.id, { stopReason: 'cancelled' });
        pending.delete(sessionId);
      }
      if (id !== undefined) reply(id, {});
      break;
    }
    case 'session/close':
      reply(id, {});
      break;
    default:
      if (id !== undefined) reply(id, {});
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  void request(message).catch((error) => {
    if (error.name !== 'AbortError') send({ id: message.id, error: { code: -32603, message: error.message } });
  });
}
