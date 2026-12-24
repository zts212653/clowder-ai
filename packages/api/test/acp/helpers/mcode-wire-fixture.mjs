import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Scripted MiniMax Code ACP wire for admission regressions. It answers /compact the
// way MiniMax Code 0.8.8 does and appends every request it sees to --trace <file>,
// so a test can prove a stale member never reached the wire.
const argv = process.argv.slice(2);
const trace = argv.includes('--trace') ? argv[argv.indexOf('--trace') + 1] : undefined;
if (!argv.includes('acp') || !trace) throw new Error('usage: cli.js acp --trace <file>');

const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const reply = (id, result) => send({ id, result });
const note = (entry) => appendFileSync(trace, `${entry}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params = {} } = JSON.parse(line);
  const sessionId = params.sessionId;
  if (method === 'session/prompt') note(params.prompt.map((part) => part.text ?? '').join(''));
  else if (method === 'session/load') note('loadSession');
  else note(method);
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: true, close: true },
          promptCapabilities: {},
        },
        agentInfo: { name: 'mcode-wire-fixture', version: '0' },
      });
      break;
    case 'session/load':
    case 'session/new':
      reply(id, { sessionId: sessionId ?? 'fixture-session' });
      break;
    case 'session/prompt': {
      const text = params.prompt.map((part) => part.text ?? '').join('');
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: text === '/compact' ? 'Compaction completed.\nMessages: 10 → 2' : 'hello',
            },
          },
        },
      });
      reply(id, { stopReason: 'end_turn' });
      break;
    }
    case 'session/cancel':
    case 'session/close':
      if (id !== undefined) reply(id, {});
      break;
    default:
      if (id !== undefined) reply(id, {});
  }
}
