import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { mkdirSync } from 'node:fs';
import { aborted } from 'node:util';
import { Worker } from 'node:worker_threads';

function match(route, request) {
  const parts = request.path.split('/');
  const pattern = route.path.split('/');
  return route.methods.includes(request.method) && pattern.length === parts.length &&
    pattern.every((part, i) => part.startsWith(':') ? !!parts[i] : part === parts[i]);
}

// A builtin's fatal exception, process.exit or broken stop hook does not own the Host.
export async function activate(pkg, { root, receipt, snapshot, probeTimeoutMs, failed }) {
  const callbacks = new Map();
  const dataPath = join(root, 'data', pkg.id);
  const home = join(dataPath, 'home');
  mkdirSync(home, { recursive: true });
  const inherited = ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'LANG',
    'XDG_CACHE_HOME', 'NODE_COMPILE_CACHE', 'NO_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'SPIKE_EXEC_JSON'];
  const env = Object.fromEntries(inherited.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0', KIMI_DISABLE_TELEMETRY: '1', KIMI_CODE_TRUST_WORKSPACE: '1' });
  const accountKeys = pkg.adapters.flatMap(a => a.catalogConfigInputs?.flatMap(c => c.home?.overrideEnv ?? []) ?? []);
  const credentials = pkg.adapters.flatMap(a => a.launchPlan.flatMap(p => p.credentialEnv ?? []));
  for (const key of [...accountKeys, 'CODEX_SQLITE_HOME', 'DSH_HOME']) {
    const path = process.env[key];
    if (path && resolve(path).startsWith(dirname(resolve(env.TEMP)) + sep)) env[key] = path;
  }
  for (const key of credentials) {
    if (/^(?:OPENAI_|ANTHROPIC_|KIMI_|DSH_|DEEPSEEK_|CLAUDE_CODE_)/.test(key) && process.env[key]) env[key] = process.env[key];
  }
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { pkg, dataPath }, env, execArgv: [] });
  let exited;
  let closing = false;
  function lost(error) {
    if (exited) return;
    exited = error;
    callbacks.forEach(job => job.reject(error));
    callbacks.clear();
    if (!closing) failed(error);
  }
  worker.on('error', lost);
  worker.on('exit', code => lost(new Error('Plugin worker exited (' + code + ')')));
  worker.on('message', ({ id, data, error, delta, event, check, status }) => {
    if (event) return receipt(event.kind, { ...event, pluginId: pkg.id, sha256: pkg.sha256 });
    const job = callbacks.get(id);
    if (!job) return;
    if (check) {
      Promise.resolve().then(job.assertCurrent).then(
        () => worker.postMessage({ check }),
        error => worker.postMessage({ check, error: error.message, status: error.status ?? 403 }),
      );
      return;
    }
    if (delta !== undefined) return job.onDelta?.(delta);
    if (error) job.reject(Object.assign(Error(error), { status }));
    else job.resolve(data);
  });

  function request(op, payload, options = {}) {
    if (exited) return Promise.reject(exited);
    const id = randomUUID();
    const { signal, onDelta, timeoutMs = 15_000 } = options;
    const job = Promise.withResolvers();
    const abort = () => {
      worker.postMessage({ op: 'abort', id });
      job.reject(signal.reason);
    };
    callbacks.set(id, { ...job, onDelta, assertCurrent: options.assertCurrent });
    if (signal?.aborted) abort();
    else {
      signal?.addEventListener('abort', abort, { once: true });
      worker.postMessage({ op, id, payload });
    }
    const timer = timeoutMs && setTimeout(() => {
      worker.postMessage({ op: 'abort', id });
      job.reject(new Error(op + ' timeout'));
    }, timeoutMs);
    return job.promise.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      callbacks.delete(id);
    });
  }

  const probeController = new AbortController();
  async function close() {
    closing = true;
    probeController.abort();
    if (!exited) await request('stop', {}, { timeoutMs: 2000 }).catch(() => {});
    await worker.terminate();
  }

  await request('start', {}).catch(async error => { await close(); throw error; });
  if (exited) throw exited;
  const providers = pkg.adapters.map(adapter => {
    const carrier = adapter.carriers.includes('acp') ? 'acp' : 'cli';
    return { id: adapter.id, name: pkg.name, carrier, mcp: !!adapter.capabilities?.mcp, probing: true, available: false };
  });
  const probes = providers.map(async (info, index) => {
    const state = await request('detect', info, { timeoutMs: probeTimeoutMs, signal: probeController.signal })
      .catch(error => ({ status: 'unavailable', reason: error.message }));
    if (closing || exited) return;
    const available = state.status === 'ready' && !state.requiresSetup;
    const reason = available ? undefined : state.reason ?? state.setupHint ?? state.status;
    providers[index] = { ...info, probing: false, available, reason };
    receipt('probe', providers[index]);
  });

  async function webhook(userId, request) {
    const route = pkg.routes.find(r => match(r, request));
    if (!pkg.panels.length || !route) throw Object.assign(Error('Unknown plugin route'), { status: 404 });
    if (request.sha256 !== undefined && request.sha256 !== pkg.sha256) throw Object.assign(Error('Stale panel'), { status: 409 });
    if (route.requestBodyLimitBytes && Buffer.byteLength(JSON.stringify(request.body ?? {})) > route.requestBodyLimitBytes) {
      throw Object.assign(Error('Plugin request too large'), { status: 413 });
    }
    const threadId = request.method === 'GET' ? request.query?.threadId : request.body?.threadId;
    if (!userId || !threadId) throw Object.assign(Error('Panel identity and thread required'), { status: 403 });
    const operation = request.method === 'GET' ? 'read' : 'write';
    return call(route, { request }, { userId, threadId, operation }, snapshot(userId, threadId, operation));
  }

  async function call(contribution, input, caller, team, signal) {
    const { userId, threadId, catId, operation } = caller;
    const message = team.messages.find(m => m.id === caller.originTriggerMessageId);
    const assertCurrent = () => {
      const current = snapshot(userId, threadId, operation ?? 'write');
      if (operation) return;
      const member = team.members.find(m => m.id === catId);
      if (message?.role !== 'user' || message.userId !== userId || !member ||
          !current.members.some(m => m.id === catId && m.provider === member.provider &&
            m.accountId === member.accountId && m.carrier === member.carrier)) {
        throw Object.assign(Error('Member or trigger revoked'), { status: 403 });
      }
    };
    assertCurrent();
    const result = await request('action', { method: contribution.action.method, input, caller,
      team: { id: threadId, name: team.name, members: team.members, message },
    }, { signal, assertCurrent });
    assertCurrent();
    return result;
  }

  async function invoke(input, extensions) {
    const { carrier, provider: providerId } = input.member;
    const index = providers.findIndex(p => p.id === providerId && (!carrier || carrier === 'auto' || p.carrier === carrier));
    if (providers[index]?.probing) {
      const { signal } = input;
      await (signal ? Promise.race([probes[index], aborted(signal, input)]) : probes[index]);
      signal?.throwIfAborted();
    }
    const provider = providers[index];
    if (!provider?.available) throw new Error(provider?.reason ?? 'Provider unavailable');
    const { invokeAgent } = await import('./invoke.mjs');
    return invokeAgent({ input, provider, extensions, request, snapshot, receipt, root });
  }
  return { providers, probesDone: Promise.allSettled(probes), webhook, invoke, call, close };
}
