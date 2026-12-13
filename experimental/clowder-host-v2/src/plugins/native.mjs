import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createCliPlan } from './cli.mjs';
import { createAcp } from './acp.mjs';
import { localPath } from './path.mjs';

// Per worker. The parent bounds shutdown time. Wait for process exit, never
// for inherited handles to close, before acknowledging worker shutdown.
const exits = new Set();
export const nativeExits = () => Promise.allSettled(exits);

function launch(command, args, { cwd, env, signal, event, role, capture }) {
  signal.throwIfAborted();
  // A noninteractive openSession helper has exactly one output, a completed transcript.
  // Pipe EOF may depend on an unrelated inherited Windows handle. Use a private
  // output file for these checks only. All streaming turns retain normal pipes.
  const fd = capture && openSync(capture, 'wx', 0o600);
  let child;
  try {
    child = spawn(command, args, { cwd, env, windowsHide: true, shell: false,
      stdio: capture ? ['ignore', fd, 'ignore'] : 'pipe' });
  } finally {
    if (capture) closeSync(fd);
  }
  const { pid } = child;
  event({ kind: 'native.spawn', pid, role });
  child.stdin?.on('error', () => {});
  const exited = new Promise(resolve => {
    child.once('error', error => resolve({ code: -1, error: error.code }));
    child.once('exit', (code, reason) => {
      signal.removeEventListener('abort', terminate);
      event({ kind: 'native.exit', pid, role, code, reason });
      resolve({ code, signal: reason });
    });
  });
  if (role === 'acp') {
    for (const stream of ['stdout', 'stderr']) child[stream].once('end', () => event({ kind: 'native.eof', pid, role, stream }));
  }
  exits.add(exited);
  exited.then(() => exits.delete(exited));
  let terminating = false;
  const terminate = () => {
    if (terminating || !pid || child.exitCode !== null || child.signalCode !== null) return;
    terminating = true;
    event({ kind: 'native.terminate', pid, role });
    if (process.platform === 'win32') {
      spawnSync(join(env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
    } else child.kill();
  };
  signal.addEventListener('abort', terminate, { once: true });
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ code: -1, error: error.code }));
    child.once('close', (code, reason) => {
      signal.removeEventListener('abort', terminate);
      if (role === 'acp') event({ kind: 'native.close', pid, role });
      resolve({ code, signal: reason });
    });
  });
  return { child, exited, closed, terminate };
}

function toml(value) {
  if (Array.isArray(value)) return '[' + value.map(toml).join(',') + ']';
  if (typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.entries(value).map(([key, v]) => JSON.stringify(key) + '=' + toml(v)).join(',') + '}';
}

export function createNativePort({ pkg, adapter, payload, event, signal, observed }) {
  const { carrier, workspace, instructions, text, sessionId, server, model, effort, images = [] } = payload;
  const plans = adapter.launchPlan;
  const normal = plans.filter(p => p.carrier === carrier && p.executable.nativeInput?.command &&
    p.action === 'startTurn' && (!p.mode || p.mode === 'normal'));
  const plan = normal.find(p => p.mode === 'normal') ?? normal[0];
  const input = plan?.executable.nativeInput;
  const launcher = adapter.legacyAcp?.launchers[0];
  const commandName = input?.command ?? plans.find(p => p.carrier === carrier)?.executable.nativeInput?.command ?? launcher?.executable;
  const profile = adapter.catalogConfigInputs?.find(input => input.home?.overrideEnv)?.home.overrideEnv ??
    input?.registeredAcp?.homeEnvironment;
  const { SPIKE_EXEC_JSON, ...env } = process.env;
  const executable = JSON.parse(SPIKE_EXEC_JSON ?? '{}')[commandName];
  const options = { cwd: workspace ?? env.HOME, signal, event, env };
  const execJson = adapter.contextCarrier === 'exec_json';
  const print = adapter.contextCarrier === 'print_sdk' && carrier === 'cli';
  const cli = carrier === 'cli' && !execJson && !print ? createCliPlan({ plans, payload, env }) : undefined;
  const acpArgs = launcher?.args?.filter(a => a.equals).map(a => a.equals) ?? [];
  function start(extra, role) {
    if (!Array.isArray(executable) || !isAbsolute(executable[0])) throw Error('未配置本地客户端命令');
    const [command, ...args] = executable;
    if (role === 'acp' && acpArgs.length && !args.includes(acpArgs[0])) args.push(...acpArgs);
    return launch(command, [...args, ...extra], { ...options, role });
  }
  const acp = carrier === 'acp' ? createAcp({ start, payload, event, signal, observed }) : undefined;
  let selectedModel;
  let selectedSource;
  async function* observedFrames(stream, diagnostics = false) {
    let tail = '';
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n');
      tail = lines.pop();
      for (const line of lines) {
        if (!line.trim() || line.length > 2_000_000) continue;
        const marker = 'agent-adapter:served-model:';
        const tagged = line.startsWith(marker);
        if (!tagged && diagnostics) {
          const code = line.match(/\b(?:401|403|429|50[0234])\b/)?.[0];
          if (code) port.failure = '上游返回 HTTP ' + code;
          continue;
        }
        if (!tagged && !print && carrier !== 'acp') continue;
        let frame;
        try { frame = JSON.parse(tagged ? line.slice(marker.length) : line); } catch { continue; }
        const value = frame?.kind === 'record' ? frame.value : undefined;
        const reported = tagged ? frame.servedModel : value?.message?.model ?? value?.event?.message?.model ??
          (value?.type === 'system' && value.subtype === 'init' ? value.model : undefined);
        const source = tagged || value?.type !== 'system' ? 'served' : 'session';
        if (typeof reported === 'string' && reported !== '<synthetic>' && reported.length <= 160 &&
          (reported !== selectedModel || selectedSource !== source)) {
          selectedModel = reported;
          selectedSource = source;
          observed({ type: 'model', model: reported, result: source });
        }
        if (frame?.event === 'acp_bound' && input?.accountModels) {
          const expected = model ?? payload.defaults?.model;
          const actual = frame.sessionModel;
          event({ kind: 'acp.selection', name: 'model', target: expected, confirmed: actual });
          if (expected && actual !== expected) throw Error('ACP 会话模型与账号设置不一致');
        }
        if (frame?.event === 'failure' && /^[a-z_]{1,96}$/i.test(frame.code))
          event({ kind: 'native.failure', code: frame.code, prepared: !!port.prepared });
      }
      yield chunk;
    }
  }
  const port = {
    acp,
    async inspect() {
      if (profile && !env[profile]) return { status: 'unavailable', reason: '未配置隔离客户端目录' };
      if (cli?.reason) return { status: 'unavailable', reason: cli.reason };
      if (acp) return acp.inspect();
      const args = plans.find(p => p.action === 'detect' && p.executable.source === 'path')?.args ?? ['--version'];
      const { child, closed } = start(args, 'probe');
      child.stdin.end();
      let version = '';
      child.stdout.on('data', data => { if (version.length < 120) version += data; });
      child.stderr.resume();
      const { code, error } = await closed;
      signal.throwIfAborted();
      return code === 0 ? { status: 'ready', version: /\b\d+\.\d+\.\d+\b/.exec(version)?.[0] }
        : { status: 'unavailable', reason: error ?? '探测失败' };
    },
    async readCatalog() {
      const probe = adapter.catalogProbe;
      if (!probe) throw Error('Catalog not declared');
      const { child, closed, terminate } = start(probe.args, 'catalog');
      child.stdin.end();
      child.stderr.resume();
      let data = '';
      child.stdout.on('data', chunk => { if (data.length < 4_000_000) data += chunk; });
      const timer = setTimeout(terminate, 3000);
      const { code } = await closed;
      clearTimeout(timer);
      if (code !== 0) throw Error('Catalog unavailable');
      if (probe.format === 'model-id-lines') return { models: data.trim().split(/\r?\n/).filter(Boolean).map(id => ({ id })) };
      return JSON.parse(data);
    },
    prepare: async () => ({ carrier, nativeSessionId: sessionId, readOnly: print || !!cli?.readOnly }),
    async openProcess({ planId, args: requestedArgs }) {
      const selected = plans.find(p => p.carrier === carrier &&
        (planId ? p.id === planId : carrier === 'app_server' && p.action === 'openSession'));
      if (selected?.executable.source !== 'packageNode' || !['openSession', 'startTurn'].includes(selected.action))
        throw new Error('Undeclared native helper');
      if (!Array.isArray(executable) || !isAbsolute(executable[0])) throw Error('未配置本地客户端命令');
      const helper = localPath(pkg.folder, selected.executable.command);
      const runHome = mkdtempSync(join(env.TEMP, 'native-'));
      const file = join(runHome, 'launch.json');
      const [command, ...args] = executable;
      const profileHome = env[profile] ?? env.HOME;
      const paths = Object.fromEntries((input?.nativePathEnvironment ?? []).filter(k => env[k]).map(k => [k, env[k]]));
      const servers = server ? { [server.name]: { command: server.command, args: server.args, env: server.env } } : {};
      const imagePaths = images.map(({ type, data }, index) => {
        const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[type];
        if (!extension || !input?.messageImages) throw Error('此客户端不支持该图片格式');
        const path = join(runHome, 'input-' + index + '.' + extension);
        writeFileSync(path, Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'), { flag: 'wx', mode: 0o600 });
        return path;
      });
      const launchData = {
        command, args, workspace, runHome, hostHome: env.HOME, profileHome, nativeSessionId: sessionId,
        instructions, prompt: text, model, accountMode: payload.accountMode ?? 'native', nativeEnvironment: paths,
        nativeReasoningEffort: effort, reasoningEffortOverride: effort, messageImagePaths: imagePaths,
        readOnly: print, nativePolicy: { sandboxMode: 'read-only', approvalPolicy: 'never' },
      };
      if (execJson) {
        // One CLI option per whole TOML table avoids per-key escaping. Only this turn's grant is visible.
        if (server) {
          const names = [...new Set(payload.toolNames)];
          if (!names.length || names.some(name => !/^[\w.:-]{1,128}$/.test(name))) throw Error('Invalid MCP grant');
          servers[server.name].enabled_tools = names;
          servers[server.name].tools = Object.fromEntries(names.map(name => [name, { approval_mode: 'approve' }]));
        }
        args.push('--config', 'mcp_servers=' + toml(servers), '--config', 'sandbox_mode="read-only"',
          '--config', 'approval_policy="never"', '--config', 'features.shell_tool=false',
          '--config', 'web_search="disabled"', '--disable', 'hooks', '--disable', 'apps');
        if (carrier === 'app_server') {
          const startup = requestedArgs ?? (selected.action === 'openSession' ? ['app-server'] : []);
          if (startup.length !== 1 || startup[0] !== 'app-server') throw Error('Undeclared stream transport');
          launchData.startup = { args: startup, env: {}, credentialNames: {} };
        }
      } else if (print) {
        if (payload.turnInstructions) launchData.systemPrompt = payload.turnInstructions;
        if (server) {
          const path = join(runHome, 'mcp.json');
          writeFileSync(path, JSON.stringify({ mcpServers: servers }), { mode: 0o600, flag: 'wx' });
          args.push('--mcp-config', path, '--allowedTools', payload.toolNames.map(n => 'mcp__' + server.name + '__' + n).join(','));
        }
      } else if (cli) {
        cli.configure(selected, launchData);
      } else if (carrier === 'acp') {
        // Native account defaults belong to the selected profile. Do not redefine an existing provider.
        if (input?.accountModels && launchData.accountMode === 'api_key') {
          const { apiKey, endpoint } = input.accountSlots ?? {};
          if (!model || !apiKey || !endpoint || !env[apiKey] || !env[endpoint])
            throw Error('受管账号缺少模型或声明的凭据槽位');
          launchData.accountModels = { authType: 'api_key', models: [model] };
        } else if (input?.accountModels && model === payload.defaults?.model) delete launchData.model;
        if (sessionId) launchData.systemPrompt = instructions;
        launchData.readOnly = true;
        launchData.acpMcpServers = server ? [{ ...server, env: Object.entries(server.env).map(([name, value]) => ({ name, value })) }] : [];
      } else throw Error('Unsupported native launch plan');
      writeFileSync(file, JSON.stringify(launchData), { flag: 'wx', mode: 0o600 });
      const capture = selected.action === 'openSession' && carrier !== 'app_server' && !selected.frozenStdin
        ? join(runHome, 'session-check.ndjson') : undefined;
      const { child, closed, terminate } = launch(process.execPath, [helper, ...selected.args], {
        capture,
        ...options, role: selected.id, env: { ...env, AGENT_ADAPTER_INPUT_FILE: file,
          ...(execJson ? { CLOWDER_AGENT_OBSERVE_SERVED_MODEL: '1' } : {}) },
      });
      const frames = capture && closed.then(() => {
        const bytes = readFileSync(capture);
        unlinkSync(capture);
        event({ kind: 'native.session-check', pid: child.pid, role: selected.id, bytes: bytes.length });
        return bytes;
      });
      closed.then(() => { for (const path of [file, ...imagePaths]) unlinkSync(path); });
      return {
        stdout: capture ? (async function* () { yield await frames; })() : observedFrames(child.stdout),
        stderr: capture ? [] : observedFrames(child.stderr, true),
        exit: (async function* () { yield await closed; })(),
        async write(bytes) {
          if (carrier !== 'app_server') throw Error('Undeclared transport');
          const call = JSON.parse(Buffer.from(bytes).toString('utf8'));
          await new Promise((resolve,reject) => child.stdin.write(bytes, error => error ? reject(error) : resolve()));
          if (call.method === 'turn/steer' && call.params?.clientUserMessageId) {
            event({kind:'native.input',pid:child.pid,deliveryId:call.params.clientUserMessageId});
          }
          if (call.method === 'turn/start') {
            const settings = call.params.collaborationMode?.settings;
            event({ kind: 'native.turn', pid: child.pid, model: call.params.model ?? settings?.model,
              effort: call.params.effort ?? settings?.reasoning_effort });
          }
        },
        async writeFrozenInput() {
          signal.throwIfAborted();
          const input = selected.frozenStdin;
          if (input?.input !== 'prompt') throw new Error('Missing frozen prompt');
          const frame = input.jsonLine.replace('{{input}}', () => JSON.stringify(text)) + '\n';
          await new Promise((resolve,reject) => child.stdin.write(frame, error => error ? reject(error) : resolve()));
          event({ kind: 'native.prompt-sent', pid: child.pid, role: selected.id });
        },
        async endInput() { child.stdin?.end(); },
        async terminate() { terminate(); await closed; },
      };
    },
    async recordPreparedInput({ nativeInstructions, appendInstructions, declaredServerNames = [], nativeModel, nativeEffort }) {
      const prepared = nativeInstructions || appendInstructions;
      const external = execJson || print;
      const valid = print ? nativeInstructions === instructions && appendInstructions === payload.turnInstructions
        : cli ? cli.verify(prepared) : prepared === instructions;
      if (!valid || (!external && server && !declaredServerNames.includes(server.name)) ||
        declaredServerNames.some(name => name !== server?.name)) throw new Error('Native prepared input mismatch');
      port.prepared = true;
      if (typeof nativeModel === 'string') observed({ type: 'model', model: nativeModel,
        result: model ? 'requested' : 'configured' });
      event({ kind: 'native.prepared', effort: nativeEffort, declaredServerNames, transport: external ? 'command-config' : 'helper' });
    },
  };
  return port;
}
