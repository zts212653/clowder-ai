import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { clientProfiles, workerEnv } from './profiles.mjs';
import { invokeAgent } from './invoke.mjs';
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
async function startWorker(pkg, { root, receipt, failed }, profile) {
  const callbacks = new Map();
  const dataPath = join(root, 'data', pkg.id);
  const home = join(dataPath, 'home');
  mkdirSync(home, { recursive: true });
  let env;
  try { env = workerEnv(home, profile); }
  catch (error) {
    if (!profile) throw error;
    return { request: () => Promise.reject(error), close() {} };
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
  worker.on('message', ({ id, data, error, delta, replace, item, event, check, status, interactive, unclaimed }) => {
    if (event) {
      if (profile && event.kind === 'acp.selector') {
        const field = event.name === 'model' ? 'models' : 'efforts';
        profile.info[field] = [...new Set([...profile.info[field], ...event.choices.map(row => row.value)])];
      }
      return receipt(event.kind, { ...event, pluginId: pkg.id, sha256: pkg.sha256 });
    }
    const job = callbacks.get(id);
    if (!job) return;
    if (check) {
      Promise.resolve().then(job.assertCurrent).then(
        () => worker.postMessage({ check }),
        error => worker.postMessage({ check, error: error.message, status: error.status ?? 403 }),
      );
      return;
    }
    if (interactive) return job.onInput?.(({deliveryId,text})=>
      request('input',{jobId:id,deliveryId,text},{timeoutMs:12000}));
    if (item || delta !== undefined) {
      try { return item ? job.onEvent?.(item) : job.onDelta?.(delta,replace); }
      catch (error) { worker.postMessage({ op: 'abort', id }); return job.reject(error); }
    }
    if (error) job.reject(Object.assign(Error(error), { status, ...(unclaimed&&{delivery:'not_sent',retryable:true}) }));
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
    callbacks.set(id, { ...job, onDelta, onEvent: options.onEvent, onInput: options.onInput, assertCurrent: options.assertCurrent });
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

  async function close() {
    closing = true;
    if (!exited) await request('stop', {}, { timeoutMs: 2000 }).catch(() => {});
    await worker.terminate();
  }

  await request('start', {}).catch(async error => { await close(); throw error; });
  if (exited) throw exited;
  return { request, close };
}

export async function activate(pkg, options) {
  const { root, receipt, snapshot, probeTimeoutMs } = options;
  const profiles = clientProfiles(pkg);
  const providers = profiles.map(p => p.info);
  const controller = new AbortController();
  const started = await Promise.allSettled((profiles.length ? profiles : [undefined]).map(profile => startWorker(pkg, options, profile)));
  const failed = started.find(r => r.status === 'rejected');
  const workers = started.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  if (failed) {
    await Promise.allSettled(workers.map(worker => worker.close()));
    throw failed.reason;
  }
  const probes = new Map();
  function probe(info) {
    if (probes.has(info)) return probes.get(info);
    const index = providers.indexOf(info);
    const { id, carrier, accountId } = info;
    const { config } = profiles[index];
    if (config.requireSelection && !options.isLinked?.(info)) {
      Object.assign(info, { status:'setup', requiresSetup:true, probing:false, available:false,
        reason:'选择并保存本机账号与模型后才会启动客户端。' });
      receipt('probe', { ...info });
      return Promise.resolve();
    }
    Object.assign(info, { status: 'probing', probing: true, available: false, reason: undefined });
    const job = workers[index].request('detect', { id, carrier, accountId, accountMode: config.accountMode },
      { timeoutMs: probeTimeoutMs, signal: controller.signal })
      .catch(error => ({ status: 'unavailable', reason: error.message }))
      .then(state => {
        if (controller.signal.aborted) return;
        const available = state.status === 'ready' && !state.requiresSetup;
        const reason = available ? undefined : state.reason ?? state.setupHint ?? state.status;
        const model = config.model || config.nativeModel || state.configuredModel;
        const effort = config.effort || state.configuredEffort;
        Object.assign(info, { probing: false, available, status: state.status, requiresSetup: !!state.requiresSetup, reason,
          model, effort, configuredModel: state.configuredModel, configuredEffort: state.configuredEffort,
          configurationMode: state.configurationMode, nativeVersion: state.version,
          models: [...new Set([model, ...(state.models ?? [])].filter(Boolean))],
          efforts: [...new Set([effort, ...(state.efforts ?? [])].filter(Boolean))] });
        receipt('probe', { ...info });
      }).finally(() => probes.delete(info));
    probes.set(info, job);
    return job;
  }
  const probesDone = Promise.allSettled(providers.map(probe));
  async function close() {
    controller.abort();
    await Promise.allSettled(workers.map(worker => worker.close()));
  }

  async function webhook(userId, request) {
    const route = pkg.routes.find(r => match(r, request));
    if (!pkg.panels.length || !route) throw Object.assign(Error('Unknown plugin route'), { status: 404 });
    if (request.sha256 !== undefined && request.sha256 !== pkg.sha256) throw Object.assign(Error('Stale panel'), { status: 409 });
    if (route.requestBodyLimitBytes && Buffer.byteLength(JSON.stringify(request.body ?? {})) > route.requestBodyLimitBytes) {
      throw Object.assign(Error('Plugin request too large'), { status: 413 });
    }
    const embedded = request.method === 'GET' ? request.query?.threadId : request.body?.threadId;
    if (embedded && request.threadId && embedded !== request.threadId) throw Object.assign(Error('Panel thread mismatch'), { status: 403 });
    const threadId = request.threadId ?? embedded;
    if (!userId || !threadId) throw Object.assign(Error('Panel identity and thread required'), { status: 403 });
    const operation = request.method === 'GET' ? 'read' : 'write';
    return call(route, { request }, { userId, threadId, operation }, snapshot(userId, threadId, operation));
  }

  async function call(contribution, input, caller, team, signal, assertGranted) {
    const { userId, threadId, catId, operation } = caller;
    const message = team.messages.find(m => m.id === caller.originTriggerMessageId);
    const assertCurrent = async () => {
      await assertGranted?.();
      const current = snapshot(userId, threadId, operation ?? 'write');
      if (operation) return;
      const member = team.members.find(m => m.id === catId);
      if (message?.role !== 'user' || message.userId !== userId || !member ||
          !current.messages.some(m => m.id === message.id && m.userId === userId && m.role === 'user') ||
          !current.members.some(m => m.id === catId && m.active !== false && m.provider === member.provider &&
            m.accountId === member.accountId && m.carrier === member.carrier)) {
        throw Object.assign(Error('Member or trigger revoked'), { status: 403 });
      }
    };
    await assertCurrent();
    const members = team.members.map(({ id, name, model, defaultModel, available }) => ({ id, name, model, defaultModel, available }));
    const result = await workers[0].request('action', { method: contribution.action.method, input, caller,
      team: { id: threadId, name: team.name, members, message: message && {
        id: message.id, role: message.role, text: message.text, timestamp: message.timestamp,
      } },
    }, { signal, assertCurrent });
    await assertCurrent();
    return result;
  }

  async function invoke(input, extensions) {
    const { carrier, provider: providerId, accountId = 'native' } = input.member;
    const index = providers.findIndex(p => p.id === providerId && p.accountId === accountId &&
      (!carrier || carrier === 'auto' || p.carrier === carrier));
    const provider = providers[index];
    const pending = probes.get(provider);
    if (pending) {
      const { signal } = input;
      await (signal ? Promise.race([pending, aborted(signal, input)]) : pending);
      signal?.throwIfAborted();
    }
    if (!provider?.available) throw new Error(provider?.reason ?? 'Provider unavailable');
    const { config, adapter } = profiles[index];
    return invokeAgent({
      input, provider, config, contextCarrier:adapter.contextCarrier, extensions, request: workers[index].request, snapshot, receipt, root,
      observed: item => {
        if (input.privateTo) return;
        if (item.usage) provider.usage = item.usage;
        if (item.type === 'quota') provider.quota = { result: item.result, at: Date.now() };
        if (item.type === 'model') {
          provider.lastModel = item.model;
          provider.models = [...new Set([...provider.models, item.model])];
        }
      },
    });
  }
  return { providers, probe, probesDone, webhook, invoke, call, close };
}
