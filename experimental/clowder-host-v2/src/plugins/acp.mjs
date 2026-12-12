import { createInterface } from 'node:readline';
import { EventEmitter, once } from 'node:events';

// ACP over stdio. The installed package owns session binding, update projection and terminal rules.
export function createAcp({ start, payload, event, signal }) {
  const { workspace: cwd, server, instructions, toolNames = [] } = payload;
  const requests = new Map();
  const wake = new EventEmitter();
  const queue = [];
  let processHandle;
  let sequence = 0;
  let nativeId;
  let prompting = false;
  let capabilities;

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
    if (method === 'session/update' && prompting && params.sessionId === nativeId) {
      queue.push({ kind: 'update', update: params });
      wake.emit('next');
      return;
    }
    if (id === undefined) return;
    if (method !== 'session/request_permission') {
      send({ id, error: { code: -32601, message: 'Unsupported client action' } });
      return;
    }
    const [title] = (params.toolCall?.title ?? '').split(/[\s(]/u);
    const known = toolNames.some(name => title === name || title === 'mcp__' + server?.name + '__' + name);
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
    const { child, closed, terminate } = processHandle;
    child.stdin.end();
    const timer = setTimeout(terminate, 1500);
    await closed;
    clearTimeout(timer);
    processHandle = undefined;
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
        const method = resumeNativeSessionId ? 'session/load' : 'session/new';
        const opened = await request(method, { cwd, mcpServers, sessionId: resumeNativeSessionId });
        nativeId = opened?.sessionId ?? (opened && resumeNativeSessionId);
        if (!nativeId || resumeNativeSessionId && resumeNativeSessionId !== nativeId) throw new Error('ACP 未能绑定原会话');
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
      void request('session/prompt', { sessionId: nativeId, prompt: [{ type: 'text', text }] }).then(
        value => { reply = value; }, error => { failure = error; },
      ).finally(() => { done = true; wake.emit('next'); });
      while (!done || queue.length) {
        if (queue.length) yield queue.shift();
        else await once(wake, 'next');
      }
      prompting = false;
      if (failure) throw failure;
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
