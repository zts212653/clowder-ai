import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Each account gets its own Worker environment. No other command, account or Host grant is inherited.
export function clientProfiles(pkg) {
  const profiles = pkg.adapters.length ? JSON.parse(process.env.SPIKE_PROFILES_JSON ?? '{}') : {};
  return pkg.adapters.flatMap(adapter => {
    const plans = adapter.launchPlan;
    const command = plans.find(p => p.action === 'startTurn' && p.executable.nativeInput?.command)
      ?.executable.nativeInput.command ?? adapter.legacyAcp?.launchers[0].executable;
    const entries = Object.hasOwn(profiles, command) ? Object.entries(profiles[command]) : [['native', {}]];
    return entries.map(([accountId, config]) => {
      const { label, model, effort, carrier = adapter.carriers.includes('acp') ? 'acp' : 'cli' } = config;
      const info = { id: adapter.id, name: pkg.name, carrier, accountId, label: label || accountId,
        pluginId: pkg.id, version: pkg.version, sha256: pkg.sha256, mcp: !!adapter.capabilities?.mcp,
        carriers: adapter.carriers, model, effort, models: [], efforts: [], available: false };
      return { info, adapter, config, command };
    });
  });
}

export function workerEnv(home, { adapter, config = {}, command, info } = {}) {
  const inherited = ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'LANG',
    'XDG_CACHE_HOME', 'NODE_COMPILE_CACHE', 'NO_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];
  const env = Object.fromEntries(inherited.flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  const base = dirname(resolve(env.TEMP));
  const inside = path => {
    const suffix = relative(base, path);
    return suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
  };
  function location(value) {
    if (!isAbsolute(value) || !inside(value)) throw Error('Profile must be in the isolated workspace');
    mkdirSync(value, { recursive: true });
    if (!inside(realpathSync(value))) throw Error('Linked client profile');
    return resolve(value);
  }
  if (config.home) home = location(config.home);
  else if (info && info.accountId !== 'native') {
    const id = createHash('sha256').update(JSON.stringify([adapter.id, info.accountId])).digest('hex');
    home = location(join(home, id));
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home });
  if (!adapter) return env;
  if (!adapter.carriers.includes(info.carrier) || !['cli', 'acp', 'app_server'].includes(info.carrier))
    throw Error('Unsupported client carrier');
  const slots = new Set(adapter.launchPlan.flatMap(plan => plan.credentialEnv ?? []));
  for (const key of config.credentialEnv ?? []) {
    if (!slots.has(key) || !/^[A-Z0-9_]+$/.test(key) || !/(?:KEY|TOKEN|ORGANI[ZS]ATION|PROJECT|HOST|URL|ENDPOINT)$/.test(key))
      throw Error('Unsupported credential slot');
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (!/^(?:[A-Z_0-9]+_(?:HOME|DIR|ROOT)|APPDATA|LOCALAPPDATA)$/.test(key)) throw Error('Unsupported profile variable');
    env[key] = location(value);
  }
  for (const input of adapter.catalogConfigInputs ?? []) {
    const { directory, overrideEnv } = input.home ?? {};
    if (!directory || !overrideEnv || env[overrideEnv]) continue;
    if (!/^[A-Z0-9_]+_(?:HOME|DIR)$/.test(overrideEnv) || !/^[.][\w-]+$/.test(directory)) throw Error('Invalid declared profile');
    env[overrideEnv] = location(join(home, directory));
  }
  const commands = JSON.parse(process.env.SPIKE_EXEC_JSON ?? '{}')[command];
  const executable = Array.isArray(commands) ? commands :
    commands && Object.hasOwn(commands, info.accountId) ? commands[info.accountId] : undefined;
  if (Array.isArray(executable)) env.SPIKE_EXEC_JSON = JSON.stringify({ [command]: executable });
  return env;
}
