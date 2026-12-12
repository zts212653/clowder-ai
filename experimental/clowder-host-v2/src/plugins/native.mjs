import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createAcp } from './acp.mjs';
import { localPath } from './path.mjs';

function launch(command, args, { cwd, env, signal, event, role }) {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, windowsHide: true, shell: false });
  const { pid } = child;
  event({ kind: 'native.spawn', pid, role });
  child.stdin.on('error', () => {});
  const terminate = () => {
    if (!pid || child.exitCode !== null || child.signalCode !== null) return;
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
      event({ kind: 'native.exit', pid, role, code, reason });
      resolve({ code });
    });
  });
  return { child, closed, terminate };
}

export function createNativePort({ pkg, adapter, payload, event, signal }) {
  const { carrier, workspace, instructions, text, sessionId, server } = payload;
  const plans = adapter.launchPlan;
  const plan = plans.find(p => p.carrier === carrier && p.executable.nativeInput?.command &&
    p.action === 'startTurn' && (!p.mode || p.mode === 'normal'));
  const commandName = plan?.executable.nativeInput.command ?? adapter.legacyAcp?.launchers[0].executable;
  const profile = adapter.catalogConfigInputs?.find(input => input.home?.overrideEnv)?.home.overrideEnv
    ?? plan?.executable.nativeInput.registeredAcp?.homeEnvironment;
  const env = process.env;
  const profileHome = env[profile] ?? env.HOME;
  const executable = JSON.parse(env.SPIKE_EXEC_JSON ?? '{}')[commandName];
  const options = { cwd: workspace ?? env.HOME, signal, event, env };
  function start(extra, role) {
    if (!Array.isArray(executable) || !isAbsolute(executable[0])) throw new Error('未配置本地客户端命令');
    return launch(executable[0], [...executable.slice(1), ...extra], { ...options, role });
  }
  const acp = carrier === 'acp' ? createAcp({ start, payload, event, signal }) : undefined;
  const port = {
    acp,
    async inspect() {
      if (profile && !env[profile]) return { status: 'unavailable', reason: '未配置隔离客户端目录' };
      if (acp) return acp.inspect();
      const args = plans.find(p => p.action === 'detect' && p.executable.source === 'path')?.args ?? ['--version'];
      const { child, closed } = start(args, 'probe');
      child.stdin.end();
      child.stdout.resume();
      child.stderr.resume();
      const { code, error } = await closed;
      signal.throwIfAborted();
      return code === 0 ? { status: 'ready' } : { status: 'unavailable', reason: error ?? '探测失败' };
    },
    prepare: async () => ({ carrier, nativeSessionId: sessionId, readOnly: false }),
    async openProcess({ planId }) {
      const selected = plans.find(p => p.id === planId && p.carrier === carrier);
      if (selected?.executable.source !== 'packageNode' || !['openSession', 'startTurn'].includes(selected.action)) {
        throw new Error('Undeclared native helper');
      }
      const helper = localPath(pkg.folder, selected.executable.command);
      const runHome = mkdtempSync(join(env.TEMP, 'native-'));
      const file = join(runHome, 'launch.json');
      const [command, ...args] = executable;
      const launchData = {
        command, args, workspace, runHome, hostHome: env.HOME, profileHome, nativeSessionId: sessionId,
        instructions, prompt: text, accountMode: 'native', accountDatabasePath: env.CODEX_SQLITE_HOME,
        nativeEnvironment: profile ? { [profile]: profileHome } : {},
        readOnly: false, nativePolicy: { sandboxMode: 'read-only', approvalPolicy: 'never' },
        mcpConfiguration: { mcpServers: server ? { [server.name]: server } : {} },
      };
      writeFileSync(file, JSON.stringify(launchData), { flag: 'wx', mode: 0o600 });
      const { child, closed, terminate } = launch(process.execPath, [helper, ...selected.args], {
        ...options, role: selected.id, env: { ...env, AGENT_ADAPTER_INPUT_FILE: file },
      });
      child.stderr.on('data', data => {
        const code = data.toString().match(/\b(?:401|403|429|50[0234])\b/)?.[0];
        if (code) port.failure = '上游返回 HTTP ' + code;
      });
      return {
        stdout: child.stdout, stderr: child.stderr,
        exit: (async function* () { yield await closed; })(),
        async writeFrozenInput() {
          const input = selected.frozenStdin;
          if (input?.input !== 'prompt') throw new Error('Missing frozen prompt');
          child.stdin.write(input.jsonLine.replace('{{input}}', () => JSON.stringify(text)) + '\n');
        },
        async endInput() { child.stdin.end(); },
        async terminate() { terminate(); await closed; },
      };
    },
    async recordPreparedInput({ nativeInstructions, declaredServerNames = [] }) {
      if (nativeInstructions !== instructions || server && !declaredServerNames.includes(server.name)) {
        throw new Error('Native prepared input mismatch');
      }
      event({ kind: 'native.prepared', declaredServerNames });
    },
  };
  return port;
}
