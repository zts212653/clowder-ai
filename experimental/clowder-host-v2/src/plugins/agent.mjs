import { randomUUID } from 'node:crypto';
import { createNativePort } from './native.mjs';

// Only an explicit refusal before startTurn can authorize a new delivery.
const unclaimedOpens=new WeakSet();
export const isUnclaimedOpen=error=>unclaimedOpens.has(error);

export async function runAgent({ op, payload, signal, pkg, actions, emit, delta, bindInput, onEvent = () => {} }) {
  const { id, carrier } = payload;
  const adapter = pkg.adapters.find(a => a.id === id);
  const action = name => actions[id + '.' + name];
  const event = entry => emit({ ...entry, deliveryId:entry.deliveryId??payload.deliveryId, provider: id, accountId: payload.accountId, carrier, turnId: payload.turnId, memberId: payload.memberId });
  let model;
  let modelSource;
  let usage;
  const observed = item => {
    if (item.type === 'model') { model = item.model; modelSource = item.result ?? 'session'; }
    if (item.type === 'usage') usage = { ...usage, ...item.usage };
    onEvent(item);
    event({ kind: 'agent.' + item.type, ...item });
  };
  const nativeRuntime = createNativePort({ pkg, adapter, payload, event, signal, observed });
  const context = { signal, nativeRuntime };
  if (op === 'detect') {
    const state = await action('detect')({ carrier }, context);
    if (state.status !== 'ready' || state.requiresSetup) return state;
    // A catalog() without a launch/profile declaration can run an ambient executable.
    // Such processes cannot be scoped or cancelled here. Learn those models from ACP instead.
    const registered = adapter.launchPlan.some(p => p.executable.nativeInput?.registeredAcp);
    const name = adapter.catalogProbe || (!action('options') && registered) ? 'catalog' : 'options';
    const options = await Promise.resolve().then(() => action(name)?.({ carrier, model: state.configuredModel }, context))
      .catch(() => undefined);
    const values = rows => (rows ?? []).map(r => r.value ?? r).filter(v => typeof v === 'string');
    return { ...state, configuredModel: state.configuredModel ?? options?.configuredModel ?? options?.defaultModel,
      configuredEffort: state.configuredEffort ?? options?.configuredEffort ?? options?.defaultEffort,
      models: values(options?.models), efforts: values(options?.effortOptions ?? options?.models?.flatMap(m => m.efforts ?? [])) };
  }

  const { instructions, workspace: cwd, text: prompt, sessionId: previous, turnId } = payload;
  const sessionId = randomUUID();
  const key = { sessionId, carrier, invocationId: randomUUID(),
    ...(payload.model && { model: payload.model }), ...(payload.effort && { effort: payload.effort }) };
  const policy = carrier === 'app_server' ? {
    nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' },
    mcpPolicy: payload.server ? [{ name: payload.server.name, toolNames: payload.toolNames }] : [],
  } : {};
  signal.throwIfAborted();
  const open = await action('openSession')({ ...key, ...policy, cwd, instructions,
    resume: previous ? { nativeSessionId: previous } : undefined }, context);
  if (!open.ok) {
    const failure=Error(open.reason || open.code || 'Session open failed');
    if (open.ok===false && open.delivery==='not_sent' && open.disposition==='retryable') {
      unclaimedOpens.add(failure);
      Object.assign(failure,{delivery:'not_sent',retryable:true});
    }
    throw failure;
  }
  const cancel = () => Promise.resolve(action('cancel')(key, context)).catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  let nativeId = open.binding?.nativeSessionId;
  let detail;
  let complete = false;
  let terminalError = false;
  let text = '';
  const output = new Map();
  const tools = new Map();
  let thinking = false;
  try {
    signal.throwIfAborted();
    let listening=false;
    const stream = await action('startTurn')({ ...key, prompt, initialDeliveryId: payload.deliveryId ?? turnId }, context);
    for await (const row of stream) {
      signal.throwIfAborted();
      if (row.type === 'native_bound') nativeId = row.nativeSessionId;
      // Publish a live lane only when the plugin accepts input for this transport
      // and has acknowledged this execution. A lost input receipt is never retried.
      if (!listening && carrier==='app_server' && action('input') &&
          ['native_bound','output','thinking','tool_call'].includes(row.type)) {
        listening=true;
        bindInput?.(async ({deliveryId,text})=>{
          signal.throwIfAborted();
          const result=await action('input')({...key,deliveryId,text},context);
          event({kind:'input.receipt',deliveryId,status:result?.status});
          return {status:result?.status};
        });
      }
      if (row.type==='input_read') {
        event({kind:'input.read',deliveryId:row.deliveryId});
        onEvent({type:'input.read',deliveryId:row.deliveryId});
      }
      if (row.type === 'output') {
        const prior = text;
        if (row.message?.nativeId) {
          const item = row.message.nativeId;
          const fragment = row.text.slice(row.message.displayPrefixLength ?? 0);
          output.set(item, row.message.textMode === 'replace' ? fragment : (output.get(item) ?? '') + fragment);
          text = [...output.values()].join('\n\n');
        } else text = row.textMode === 'replace' ? row.text : text + row.text;
        if (text!==prior) {
          if(text.startsWith(prior))delta(text.slice(prior.length));
          else delta(text,true);
        }
      }
      if (row.type === 'thinking' && !thinking) {
        thinking = true;
        observed({ type: 'thinking', result: 'started' });
      }
      if (row.type === 'tool_call') {
        tools.set(row.callId, { name: row.name, at: Date.now() });
        observed({ type: 'tool.start', name: row.name, toolId: row.callId });
      }
      if (row.type === 'tool_result') {
        const tool = tools.get(row.callId);
        observed({ type: 'tool.result', name: tool?.name, toolId: row.callId, result: row.status,
          elapsedMs: tool && Date.now() - tool.at });
      }
      const measured = row.messageUsage ?? row.usage;
      const served = measured?.servedModel ?? row.servedModel;
      const reported = served ?? row.model ??
        (row.type === 'status' && /^ACP session model: (.+)$/.exec(row.detail)?.[1]);
      if (typeof reported === 'string' && reported && (reported !== model || served && modelSource !== 'served' || ['requested','configured'].includes(modelSource))) {
        observed({ type: 'model', model: reported.slice(0, 160), result: served ? 'served' : 'session' });
      }
      if (measured) {
        const { inputTokens, outputTokens, costUsd: cost, contextUsedTokens: contextTokens, contextWindowSize: contextLimit } = measured;
        const totalTokens = measured.totalTokens ?? inputTokens + outputTokens;
        const reported = Object.fromEntries(Object.entries({ inputTokens, outputTokens, totalTokens, cost, contextTokens, contextLimit })
          .filter(([, n]) => Number.isFinite(n) && n >= 0));
        if (Object.keys(reported).length) observed({ type: 'usage', usage: { ...usage, ...reported } });
      }
      if (row.type === 'error' && row.disposition !== 'retryable') {
        terminalError = true;
        if (/^[\w.-]{1,80}$/.test(row.code)) event({ kind: 'agent.failure', code: row.code });
      }
      if (row.type === 'error' || row.type === 'status') detail = row.message ?? row.detail;
      if (row.type === 'done') {
        complete = row.outcome === 'completed';
        detail ??= row.errorCode;
        break;
      }
    }
    signal.throwIfAborted();
    if (!complete || terminalError || !text.trim()) throw new Error(nativeRuntime.failure || detail || '客户端未返回完整回复');
    if (!nativeId || (previous && previous !== nativeId) ||
        (adapter.sessionIdPattern && !new RegExp(adapter.sessionIdPattern).test(nativeId))) {
      throw new Error('Native session identity mismatch');
    }
    event({ kind: 'session.bound', nativeId, resumed: !!previous });
    if (!model && (payload.model || payload.defaults?.model))
      observed({ type: 'model', model: payload.model || payload.defaults.model, result: payload.model ? 'requested' : 'configured' });
    return { text, sessionId: nativeId, model, modelSource, usage };
  } catch (error) {
    if (!signal.aborted && /429|quota|rate.limit|usage.limit|insufficient.credit|额度|配额/i.test(error.message))
      observed({ type: 'quota', result: '额度不足或请求受限' });
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    await action('release')(key, context);
  }
}
