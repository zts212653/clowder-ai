import { randomUUID } from 'node:crypto';
import { createNativePort } from './native.mjs';

export async function runAgent({ op, payload, signal, pkg, actions, emit, delta }) {
  const { id, carrier } = payload;
  const adapter = pkg.adapters.find(a => a.id === id);
  const action = name => actions[id + '.' + name];
  const event = entry => emit({ ...entry, provider: id, carrier, turnId: payload.turnId, memberId: payload.memberId });
  const nativeRuntime = createNativePort({ pkg, adapter, payload, event, signal });
  const context = { signal, nativeRuntime };
  if (op === 'detect') return action('detect')({ carrier }, context);

  const { instructions, workspace: cwd, text: prompt, sessionId: previous, turnId } = payload;
  const sessionId = randomUUID();
  const key = { sessionId, carrier, invocationId: randomUUID() };
  const open = await action('openSession')({ ...key, cwd, instructions,
    resume: previous ? { nativeSessionId: previous } : undefined }, context);
  if (!open.ok) throw new Error(open.reason || open.code || 'Session open failed');
  const cancel = () => Promise.resolve(action('cancel')(key, context)).catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  let nativeId = open.binding?.nativeSessionId;
  let detail;
  let complete = false;
  let terminalError = false;
  let text = '';
  const output = new Map();
  try {
    const stream = await action('startTurn')({ ...key, prompt, initialDeliveryId: turnId }, context);
    for await (const row of stream) {
      signal.throwIfAborted();
      if (row.type === 'native_bound') nativeId = row.nativeSessionId;
      if (row.type === 'output') {
        const prior = text;
        if (row.message?.nativeId) {
          const item = row.message.nativeId;
          const fragment = row.text.slice(row.message.displayPrefixLength ?? 0);
          output.set(item, row.message.textMode === 'replace' ? fragment : (output.get(item) ?? '') + fragment);
          text = [...output.values()].join('\n\n');
        } else text = row.textMode === 'replace' ? row.text : text + row.text;
        if (text.length > prior.length && text.startsWith(prior)) delta(text.slice(prior.length));
      }
      if (row.type === 'tool_call') event({ kind: 'agent.tool', name: row.name, callId: row.callId });
      if (row.type === 'tool_result') event({ kind: 'agent.result', status: row.status, callId: row.callId });
      if (row.type === 'error' && row.disposition !== 'retryable') terminalError = true;
      if (row.type === 'error' || row.type === 'status') detail = row.message ?? row.detail;
      if (row.type === 'done') {
        complete = row.outcome === 'completed';
        detail ??= row.errorCode;
        break;
      }
    }
    signal.throwIfAborted();
    if (!complete || terminalError || !text.trim()) throw new Error(detail || nativeRuntime.failure || '客户端未返回完整回复');
    if (!nativeId || (previous && previous !== nativeId) ||
        (adapter.sessionIdPattern && !new RegExp(adapter.sessionIdPattern).test(nativeId))) {
      throw new Error('Native session identity mismatch');
    }
    event({ kind: 'session.bound', nativeId, resumed: !!previous });
    return { text, sessionId: nativeId };
  } finally {
    signal.removeEventListener('abort', cancel);
    await action('release')(key, context);
  }
}
