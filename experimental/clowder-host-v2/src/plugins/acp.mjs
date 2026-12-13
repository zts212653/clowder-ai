import { createInterface } from 'node:readline';
import { EventEmitter, once } from 'node:events';

// ACP over stdio. The installed package owns session binding, update projection and terminal rules.
export function createAcp({ start, payload, event, signal, observed = () => {} }) {
  const { workspace: cwd, server, instructions, toolNames = [], images = [] } = payload;
  const requests = new Map();
  const wake = new EventEmitter();
  const queue = [];
  let processHandle;
  let sequence = 0;
  let nativeId;
  let prompting = false;
  let capabilities;
  let selections;

  function send(body) {
    processHandle.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  }
  function request(method, params) {
    signal.throwIfAborted();
    const id = ++sequence;
    const job = Promise.withResolvers();
    requests.set(id, job);
    send({ id, method, params });
    return job.promise;
  }
  function handle(message) {
    const { method, id, params, error, result } = message;
    if (!method) {
      const job = requests.get(id);
      requests.delete(id);
      return error ? job?.reject(new Error(methodError(error))) : job?.resolve(result);
    }
    if (method === 'session/update' && params.sessionId === nativeId && params.update?.sessionUpdate === 'config_option_update') {
      selections = params.update.configOptions;
    }
    if (method === 'session/update' && prompting && params.sessionId === nativeId) {
      const update = params.update;
      if (update?.sessionUpdate === 'usage_update') {
        const usage = Object.fromEntries(Object.entries({ contextTokens: update.used, contextLimit: update.size,
          cost: update.cost?.currency === 'USD' ? update.cost.amount : undefined }).filter(([, n]) => Number.isFinite(n) && n >= 0));
        if (Object.keys(usage).length) observed({ type: 'usage', usage });
      }
      queue.push({ kind: 'update', update: params });
      wake.emit('next');
      return;
    }
    if (id === undefined) return;
    if (method !== 'session/request_permission') {
      send({ id, error: { code: -32601, message: 'Unsupported client action' } });
      return;
    }
    const call=params.toolCall;
    const [title] = (call?.title ?? '').split(/[\s(]/u);
    const raw=call?.rawInput;
    const known = !!server && toolNames.some(name => title === 'mcp__' + server.name + '__' + name ||
      title === server.name + '/' + name || (call?._meta?.serverName === server.name && title === name) ||
      (raw?.ServerName === server.name && raw.ToolName === name && call.title === 'MCP Tool ' + name));
    const option = prompting && params.sessionId === nativeId && known && params.options.find(o => o.kind === 'allow_once');
    const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
    event({ kind: 'acp.permission', outcome: outcome.outcome, known });
    send({ id, result: { outcome } });
  }

  async function connect() {
    processHandle = start([], 'acp');
    const { child, closed } = processHandle;
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    function fail(error) {
      requests.forEach(job => job.reject(error));
      requests.clear();
    }
    lines.on('line', line => {
      if (!line.trim()) return;
      try { handle(JSON.parse(line)); }
      catch { fail(new Error('Invalid ACP frame')); }
    });
    closed.then(({ code }) => fail(new Error('ACP 进程已退出 (' + code + ')')));
    const reply = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (!reply?.agentCapabilities || reply.protocolVersion !== undefined && reply.protocolVersion !== 1) {
      throw new Error('Unsupported ACP handshake');
    }
    capabilities = reply.agentCapabilities;
    event({ kind: 'acp.initialize', protocol: reply.protocolVersion, name: reply.agentInfo?.name });
  }

  async function release() {
    if (!processHandle) return;
    const { child, exited, closed, terminate } = processHandle;
    processHandle = undefined;
    child.stdin.end();
    const timer = setTimeout(terminate, 1500);
    // A helper can inherit stdout/stderr on Windows. After the protocol is finished
    // and its peer has exited, these handles no longer carry ACP responses.
    await (exited ?? closed);
    clearTimeout(timer);
    event({ kind: 'acp.release', pid: child.pid, pendingPipes: !child.stdout.readableEnded || !child.stderr.readableEnded });
    child.stdout.destroy();
    child.stderr.destroy();
  }

  return {
    async inspect() {
      try {
        await connect();
        return { status: 'ready' };
      } finally { await release(); }
    },
    async open({ resumeNativeSessionId }) {
      try {
        await connect();
        const mcpServers = server ? [{ name: server.name, command: server.command, args: server.args,
          env: Object.entries(server.env).map(([name, value]) => ({ name, value })) }] : [];
        if (images.length && !capabilities?.promptCapabilities?.image) throw Error('此 ACP 客户端未声明图片输入能力');
        const method = !resumeNativeSessionId ? 'session/new' :
          capabilities?.sessionCapabilities?.resume && !capabilities.loadSession ? 'session/resume' : 'session/load';
        const opened = await request(method, { cwd, mcpServers, sessionId: resumeNativeSessionId });
        nativeId = opened?.sessionId ?? (opened && resumeNativeSessionId);
        if (!nativeId || resumeNativeSessionId && resumeNativeSessionId !== nativeId) throw new Error('ACP 未能绑定原会话');
        let options = opened.configOptions ?? [];
        let model = opened.models?.currentModelId;
        const match = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
        const effortKeys = ['reasoning_effort', 'effort', 'thinking', 'thought_level', 'reasoning'];
        const optionFor = keys => options.find(o => keys.includes(o.category) || keys.includes(o.id));
        const family = value => value?.replace(/(?:[-_ ]|\s*\()(?:none|low|medium|high|xhigh|max)\)?$/i, '').trim();
        let combined = false;
        for (const [name, requested, keys] of [
          ['model', payload.model, ['model']],
          ['effort', payload.effort, effortKeys],
        ]) {
          const option = optionFor(keys);
          const current = option?.currentValue ?? (name === 'model' ? model : undefined);
          const entries = option?.options ?? (name === 'model' ? opened.models?.availableModels : undefined) ?? [];
          const choices = entries.flatMap(row => row.options ?? [row]).map(row =>
            ({ value: row.value ?? row.modelId, label: row.name ?? row.label })).filter(r => typeof r.value === 'string');
          const find = key => choices.find(c => match(c.value, key)) ?? choices.find(c => match(c.label, key));
          event({ kind: 'acp.selector', name, current, choices: choices.slice(0, 40) });
          const selected = find(requested ?? current);
          let target = selected?.value ?? requested;
          if (name === 'model') {
            model = current;
            if (payload.effort && !optionFor(effortKeys) && selected) {
              const variant = choices.find(c => match(family(c.value), family(selected.value)) &&
                (match(c.value, family(c.value) + '-' + payload.effort) ||
                  match(c.label, family(c.label) + ' (' + payload.effort + ')')));
              if (variant) { target = variant.value; combined = true; }
            }
          } else if (combined) continue;
          if (!target || match(current, target) || match(find(current)?.value, target)) continue;
          if (choices.length && !find(target)) throw Error('ACP 没有该选项 ' + name);
          if (option) {
            selections = undefined;
            const result = await request('session/set_config_option', { sessionId: nativeId, configId: option.id, value: target });
            options = result?.configOptions ?? selections ?? options;
            const confirmed = optionFor(keys)?.currentValue;
            event({ kind: 'acp.selection', name, target, confirmed });
            if (!match(confirmed, target) && !match(find(confirmed)?.value, target)) throw Error('ACP 未确认选项 ' + name);
          } else if (name === 'model' && selected) {
            await request('session/set_model', { sessionId: nativeId, modelId: target });
          } else if (current === undefined && requested === payload.defaults?.[name]) continue;
          else throw Error('ACP 未声明可选项 ' + name);
          if (name === 'model') model = target;
          event({ kind: 'acp.configured', name, selected: target });
        }
        if (model) observed({ type: 'model', model, result: 'session' });
        event({ kind: 'acp.open', method, nativeId, servers: mcpServers.map(s => s.name) });
        return { ok: true, nativeSessionId: nativeId };
      } catch (error) {
        await release();
        throw error;
      }
    },
    async *prompt({ prompt }) {
      prompting = true;
      const text = [instructions, prompt].filter(Boolean).join('\n\n');
      let done = false;
      let reply;
      let failure;
      void request('session/prompt', { sessionId: nativeId, prompt: [{ type: 'text', text },
        ...images.map(({ type, data }) => ({ type: 'image', mimeType: type, data: data.slice(data.indexOf(',') + 1) }))] }).then(
        value => { reply = value; }, error => { failure = error; },
      ).finally(() => { done = true; wake.emit('next'); });
      event({ kind: 'acp.prompt-sent', pid: processHandle.child.pid });
      while (!done || queue.length) {
        if (queue.length) yield queue.shift();
        else await once(wake, 'next');
      }
      prompting = false;
      if (failure) throw failure;
      if (reply.errorCode === 429 || reply.error?.code === 429)
        observed({ type: 'quota', result: '上游返回 HTTP 429' });
      event({ kind: 'acp.prompt', nativeId, stopReason: reply.stopReason });
      if (reply.stopReason === 'end_turn' && capabilities?.sessionCapabilities?.close) {
        await request('session/close', { sessionId: nativeId });
      }
      const errorCode = reply.errorCode ?? reply.error?.code;
      const errorMessage = reply.errorMessage ?? reply.error?.message;
      yield { kind: 'terminal', finalResponse: !reply.error && !errorCode && !errorMessage, stopReason: reply.stopReason,
        usage: reply.usage, errorCode, errorMessage, terminalLedger: reply.terminalLedger };
    },
    async cancel() {
      if (!prompting) return false;
      send({ method: 'session/cancel', params: { sessionId: nativeId } });
      return true;
    },
    release,
  };
}

function methodError(error) {
  return String(error.message || 'ACP request failed (' + error.code + ')').slice(0, 400);
}
