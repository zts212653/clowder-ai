import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, unpack } from './package.mjs';

export async function createRuntime({ root, snapshot, authorize, isLinked, onReceipt = () => {}, probeTimeoutMs = 20_000 }) {
  mkdirSync(root, { recursive: true });
  const inventory = join(root, 'inventory.json');
  const records = new Map(existsSync(inventory) ? JSON.parse(readFileSync(inventory, 'utf8')) : []);
  const active = new Map();
  const failures = new Map();
  const pending = new Set();
  const receipt = (kind, data) => onReceipt({ ...data, kind, at: Date.now() });
  const current = record => record.versions[record.index];
  const list = () => [...records.values()].filter(r => !r.removed).map(record => {
    const item = current(record);
    const reason = failures.get(item.id);
    const state = !record.enabled ? 'disabled' : active.has(item.id) ? 'running' : reason ? 'failed' : 'waiting';
    return { ...item, state, reason };
  });
  const providers = () => [...active.values()].flatMap(p => p.providers);
  async function probe(id, carrier, accountId) {
    const match = p => (!id || p.id === id) && (!carrier || p.carrier === carrier) && (!accountId || p.accountId === accountId);
    const targets = [...active.values()].flatMap(pkg => pkg.providers.filter(match).map(p => pkg.probe(p)));
    if (!targets.length && id) throw Object.assign(Error('Unknown client profile'), { status: 404 });
    await Promise.all(targets);
    return providers().filter(match);
  }
  function visibleTeam(userId, threadId, access) {
    const team = snapshot(userId, threadId, access);
    const ready = providers().filter(p => p.available);
    return { ...team, members: team.members.map(m => {
      const provider = ready.find(p => p.id === m.provider &&
        (!m.accountId || m.accountId === p.accountId) && (!m.carrier || m.carrier === 'auto' || m.carrier === p.carrier));
      return { ...m, available: !!provider && m.active !== false, defaultModel: m.model || provider?.model || m.provider };
    }) };
  }
  const tools = () => [...active.values()].flatMap(p => p.tools.map(({ name, description, inputSchema }) =>
    ({ name, description, inputSchema, pluginId: p.id, ownerSha256: p.sha256 })));
  const skills = () => [...active.values()].flatMap(p => p.skills.map(({ source, ...s }) => ({ ...s, pluginId: p.id, ownerSha256: p.sha256 })));
  const panels = () => [...active.values()].flatMap(p => p.panels.map(panel => ({
    ...panel, id: p.id, name: p.name, version: p.version, sha256: p.sha256,
    description: p.manifest.description?.default, triggers: p.skills.flatMap(s => s.triggers),
    routes: p.routes.map(({ path, methods }) => ({ path, methods })),
  })));
  const persist = () => {
    writeFileSync(inventory + '.new', JSON.stringify([...records]));
    renameSync(inventory + '.new', inventory);
  };

  let closed = false;
  let changes = Promise.resolve();
  function change(operation) {
    const job = changes.then(async () => {
      if (closed) throw new Error('Plugin runtime closed');
      return operation();
    });
    changes = job.catch(() => {});
    // Registration is serialized. Only the installer waits for its client probes.
    return job.then(async item => {
      if (item?.state !== 'running') return item;
      await active.get(item.id)?.probesDone;
      return list().find(row => row.id === item.id);
    });
  }

  function affected(id) {
    const ids = new Set([id]);
    for (const pkg of active.values()) {
      if (pkg.requires.some(dep => ids.has(dep.id))) ids.add(pkg.id);
    }
    return [...ids].reverse();
  }

  async function revoke(ids) {
    const leaving = ids.map(id => active.get(id)).filter(Boolean);
    leaving.forEach(p => active.delete(p.id));
    for (const pkg of leaving) {
      await pkg.close();
      receipt('revoked', { id: pkg.id, version: pkg.version });
    }
  }

  async function reconcile() {
    const waiting = [...records.values()].filter(r => r.enabled && !active.has(current(r).id));
    const packages = waiting.flatMap(r => {
      const item = current(r);
      const archive = join(root, 'objects', item.sha256 + '.tgz');
      try {
        return [unpack(root, archive, item)];
      } catch (error) {
        failures.set(item.id, error.message);
        return [];
      }
    });
    while (packages.length) {
      const index = packages.findIndex(pkg => pkg.requires.every(d => active.has(d.id) &&
        (!d.version || d.version === active.get(d.id).version)));
      if (index < 0) break;
      const [pkg] = packages.splice(index, 1);
      const ids = new Set(providers().map(p => p.id));
      const names = new Set(tools().map(t => t.name));
      const installed = new Set(skills().map(s => s.id));
      try {
        if (pkg.adapters.some(a => ids.has(a.id)) || pkg.tools.some(t => names.has(t.name)) ||
            pkg.skills.some(s => installed.has(s.id))) throw new Error('Duplicate contribution');
        const { activate } = await import('./activate.mjs');
        const instance = await activate(pkg, { root, receipt, snapshot: visibleTeam, isLinked, probeTimeoutMs, failed(error) {
          if (active.get(pkg.id) !== pkg) return;
          failures.set(pkg.id, error.message);
          receipt('crash', { id: pkg.id, reason: error.message });
          void revoke(affected(pkg.id));
        } });
        Object.assign(pkg, instance);
        active.set(pkg.id, pkg);
        failures.delete(pkg.id);
        receipt('started', { id: pkg.id, version: pkg.version, sha256: pkg.sha256 });
      } catch (error) {
        failures.set(pkg.id, error.message);
        receipt('failed', { id: pkg.id, reason: error.message });
      }
    }
  }

  async function update(id, operation) {
    const ids = affected(id);
    if ([...pending].some(job => ids.some(key => job.has(key)))) throw Object.assign(Error('Plugin busy'), { status: 409 });
    await revoke(ids);
    failures.delete(id);
    operation();
    persist();
    await reconcile();
    return list().find(item => item.id === id);
  }

  function inspect(tgzPath, expected) {
    const { id, name, version, sha256, tree, contractVersion, requires, adapters, panels, skills, tools, routes, manifest } =
      unpack(root, tgzPath, expected);
    return { id, name, version, sha256, tree, contractVersion, requires, permissions: manifest.permissions ?? [],
      clients: adapters.map(({ id, carriers }) => ({ id, carriers })), panels: panels.map(p => p.insertId),
      tools: tools.map(t => t.name), skills: skills.map(s => s.id), routes: routes.map(({ path, methods }) => ({ path, methods })) };
  }

  const install = (tgzPath, expected) => change(() => {
    if (!expected?.id || !expected.version || !/^[a-f0-9]{64}$/.test(expected.sha256)) {
      throw Object.assign(Error('Complete package receipt required'), { status: 400 });
    }
    const item = inspect(tgzPath, expected);
    const { id, version, sha256 } = item;
    const record = records.get(id) ?? { versions: [] };
    const index = record.versions.findIndex(v => v.version === version);
    if (index >= 0 && record.versions[index].sha256 !== sha256) throw Object.assign(Error('Same version changed content'), { status: 409 });
    if (index === record.index && active.has(id)) return list().find(item => item.id === id);
    return update(id, () => {
      record.removed = false;
      record.index = index < 0 ? record.versions.push(item) - 1 : index;
      record.enabled = true;
      records.set(id, record);
    });
  });

  function lifecycle(id, operation) {
    return change(() => {
      const record = records.get(id);
      if (!record || record.removed) throw Object.assign(Error('Plugin not installed'), { status: 404 });
      if (operation === 'rollback' && record.index < 1) throw new Error('No previous plugin version');
      return update(id, () => {
        if (operation === 'rollback') record.index--;
        record.removed = operation === 'uninstall';
        record.enabled = !record.removed && operation !== 'disable';
      });
    });
  }

  async function lease(ids, operation) {
    if (closed || ids.some(id => !active.has(id))) throw Object.assign(Error('Plugin unavailable'), { status: 404 });
    const job = new Set(ids);
    pending.add(job);
    try {
      return await operation();
    } finally {
      pending.delete(job);
    }
  }

  async function invoke(input) {
    if (input.member.carrier === 'mcp') throw new Error('MCP is not an agent provider');
    const pkg = [...active.values()].find(p => p.adapters.some(a => a.id === input.member.provider));
    if (!pkg) throw new Error('Provider unavailable');
    const grant = input.privateTo ? undefined : await authorize?.(input);
    input.signal?.throwIfAborted();
    await grant?.assertCurrent?.();
    if (active.get(pkg.id) !== pkg) throw Object.assign(Error('Provider changed'), { status: 409 });
    const scoped = [...active.values(), ...(grant?.extensions ?? [])].flatMap(p => {
      const selectedTools = (p.tools ?? []).filter(t => grant?.toolNames?.includes(t.name))
        .map(t => ({ ...t, readOnly: grant.extensions?.includes(p) && t.readOnly === true }));
      const selectedSkills = (p.skills ?? []).filter(s => grant?.skillIds?.includes(s.id));
      return selectedTools.length || selectedSkills.length ?
        [{ id: p.id, sha256: p.sha256, call: p.call, tools: selectedTools, skills: selectedSkills }] : [];
    });
    const ids = scoped.map(p => p.id).filter(id => active.has(id));
    return lease([pkg.id, ...ids], () => pkg.invoke({ ...input, assertCurrent: grant?.assertCurrent }, scoped));
  }

  async function webhook(userId, id, request) {
    return lease([id], () => active.get(id).webhook(userId, request));
  }

  // Only a separately authorised local MCP caller can use this entry. It is not an AI provider.
  async function callTool(userId, { threadId, memberId, originTriggerMessageId, name, args = {} }) {
    const team = snapshot(userId, threadId, 'write');
    const members = team.members.map(m => ({ ...m, available: m.active !== false && m.provider === 'local-tool' && m.carrier === 'mcp' }));
    if (!members.some(m => m.id === memberId && m.available) ||
        !team.messages.some(m => m.id === originTriggerMessageId && m.role === 'user' && m.userId === userId)) {
      throw Object.assign(Error('Tool caller or trigger outside scope'), { status: 403 });
    }
    const plugin = [...active.values()].find(p => p.tools.some(t => t.name === name));
    if (!plugin) throw Object.assign(Error('Unknown tool'), { status: 404 });
    const tool = plugin.tools.find(t => t.name === name);
    const caller = { userId, threadId, catId: memberId, originTriggerMessageId };
    const result = await lease([plugin.id], () => plugin.call(tool, args, caller, { ...team, members }));
    receipt('tool.call', { name, owner: plugin.id, sha256: plugin.sha256, threadId, memberId,
      originTriggerMessageId, resultSha256: digest(JSON.stringify(result ?? null)) });
    return result;
  }

  await reconcile();
  return { list, providers: () => structuredClone(providers()), probe, tools, skills, panels, inspect, install, invoke, webhook, callTool,
    mountDeclaration: (path, expected) => unpack(root, path, expected, true),
    uninstall: id => lifecycle(id, 'uninstall'),
    disable: id => lifecycle(id, 'disable'),
    enable: id => lifecycle(id, 'enable'),
    rollback: id => lifecycle(id, 'rollback'),
    close: () => change(async () => {
      closed = true;
      await revoke([...active.keys()].reverse());
    }),
  };
}
