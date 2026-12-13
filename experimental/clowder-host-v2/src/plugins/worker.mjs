import { randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { nativeExits } from './native.mjs';
import { isUnclaimedOpen, runAgent } from './agent.mjs';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

const { pkg, dataPath } = workerData;
const contexts = new AsyncLocalStorage();
const jobs = new Map();
const checks = new Map();
const emit = event => parentPort.postMessage({ event });
let plugin;

function servicePort() {
  mkdirSync(dataPath, { recursive: true });
  const path = join(dataPath, 'storage.json');
  const values = new Map(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []);
  const context = () => {
    const { team, caller, signal } = contexts.getStore();
    signal.throwIfAborted();
    return { team, caller };
  };
  return {
    pluginInstanceId: pkg.id, dataPath,
    // No user-configured settings are supplied by this isolated profile.
    config: { async get() { return undefined; } },
    log(level, message) { emit({ kind: 'plugin-log', level, message }); },
    storage: {
      async get(key) { return structuredClone(values.get(key)); },
      async scan({ prefix }) {
        return { entries: structuredClone(Object.fromEntries([...values].filter(([k]) => k.startsWith(prefix)))), cursor: '0' };
      },
      async compareAndSet(key, revision, value) {
        const { caller } = context();
        if (caller.operation === 'read') throw Error('Read-only request');
        await contexts.getStore().assertCurrent();
        const previous = values.get(key);
        if ((previous?.revision ?? null) !== revision) return { applied: false };
        const next = { revision: (revision ?? 0) + 1, value: structuredClone(value) };
        writeFileSync(path + '.new', JSON.stringify([...new Map(values).set(key, next)]));
        renameSync(path + '.new', path);
        values.set(key, next);
        return { applied: true, revision: next.revision };
      },
    },
    threads: {
      async get(id) { return context().team?.id === id ? { id } : null; },
      async list({ threadIds, before } = {}) {
        const { team } = context();
        if (before || threadIds && !threadIds.includes(team.id)) return [];
        return [{ id: team.id, title: team.name }];
      },
      async getCats(id) {
        const { team } = context();
        if (team?.id !== id) throw new Error('Thread not found');
        return { routableNow: team.members.map(m => ({ catId: m.id, aliases: [m.name] })), routableNotJoined: [] };
      },
    },
    members: {
      async list() {
        return (context().team?.members ?? []).map(m => ({
          catId: m.id, displayName: m.name, available: m.available !== false, nickname: m.name,
          defaultModel: m.model || m.defaultModel || m.provider || '—',
        }));
      },
    },
    messaging: {
      async get(id) {
        const { caller: { userId }, team } = context();
        const message = team?.message;
        if (!message || message.id !== id || message.role !== 'user') return null;
        return { threadId: team.id, userId, content: message.text, timestamp: message.timestamp, from: { kind: 'user', userId } };
      },
    },
  };
}

async function handle({ op, id, payload }, signal) {
  if (op === 'start') {
    const { default: entry } = await import(pathToFileURL(pkg.entry));
    plugin = await entry.create(pkg.manifest).start(servicePort());
    const methods = [...pkg.tools, ...pkg.routes].map(item => item.action.method);
    const agentMethods = pkg.adapters.flatMap(a => ['detect', 'openSession', 'startTurn', 'cancel', 'release'].map(key => a.id + '.' + key));
    if ([...methods, ...agentMethods].some(key => typeof plugin.actions?.[key] !== 'function')) {
      throw new Error('Declared action unavailable');
    }
    return;
  }
  if (op === 'stop') {
    try { await plugin?.stop?.(); }
    finally { await nativeExits(); }
    return;
  }
  if (op === 'action') {
    const { method, input, caller, team } = payload;
    const assertCurrent = async () => {
      signal.throwIfAborted();
      const check = randomUUID();
      const pending = Promise.withResolvers();
      const abort = () => pending.reject(signal.reason);
      checks.set(check, pending);
      signal.addEventListener('abort', abort, { once: true });
      parentPort.postMessage({ id, check });
      return pending.promise.finally(() => {
        signal.removeEventListener('abort', abort);
        checks.delete(check);
      });
    };
    return contexts.run({ team, caller, signal, assertCurrent }, async () => {
      if (!caller.operation) return plugin.actions[method](input, { ...caller, assertCurrent });
      const owner = { ...caller, assertCurrent, signal, kind: 'owner-http-request',
        requestIdentity: { requestId: id }, pluginInstanceId: pkg.id };
      const response = await plugin.actions[method](input, undefined, owner);
      if (response?.body?.[Symbol.asyncIterator]) return { ...response, body: await text(response.body) };
      return response;
    });
  }

  const onEvent = item => parentPort.postMessage({ id, item });
  const delta = (text,replace) => parentPort.postMessage({ id, delta: text, replace });
  function bindInput(input) {
    const active=jobs.get(id);
    if (!active || signal.aborted) return;
    active.input=input;
    parentPort.postMessage({id,interactive:true});
  }
  return runAgent({ op, payload, signal, pkg, actions: plugin.actions, emit, delta, bindInput, onEvent });
}

parentPort.on('message', message => {
  const { id, op, check } = message;
  if (check) {
    const pending = checks.get(check);
    return message.error ? pending?.reject(Object.assign(Error(message.error), { status: message.status })) : pending?.resolve();
  }
  if (op === 'abort') return jobs.get(id)?.abort();
  if (op === 'input') {
    const job=jobs.get(message.payload.jobId);
    if(!job?.input || job.signal.aborted)return parentPort.postMessage({id,data:{status:'turn_ended'}});
    job.input(message.payload).then(data=>parentPort.postMessage({id,data}),
      ()=>parentPort.postMessage({id,data:{status:'unknown'}}));
    return;
  }
  const controller = new AbortController();
  jobs.set(id, controller);
  handle(message, controller.signal).then(
    data => parentPort.postMessage({ id, data }),
    error => parentPort.postMessage({ id, error: error.message || 'Plugin action failed', status: error.status,
      unclaimed: isUnclaimedOpen(error) }),
  ).finally(() => jobs.delete(id));
});
