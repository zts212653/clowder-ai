import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectAgentCarrierSession } from '../../../../dist/domains/cats/services/agents/providers/DirectAgentCarrierSession.js';
import { runCodexAppServerInitializedRpc } from '../../../helpers/codex-control-rpc.js';
import { loadCodexEffectGuard } from '../../../helpers/declared-codex-exec.js';

type JsonRecord = Record<string, unknown>;

const fixtureRoot = await mkdtemp(join(tmpdir(), 'f306-native-guard-'));
const codexHome = join(fixtureRoot, 'codex-home');
const protectedAppServerSentinel = join(fixtureRoot, 'app-server-protected-was-executed');
const allowedAppServerSentinel = join(fixtureRoot, 'app-server-ordinary-was-executed');
const protectedExecSentinel = join(fixtureRoot, 'exec-protected-was-executed');
const allowedExecSentinel = join(fixtureRoot, 'exec-ordinary-was-executed');
const cleanup: (() => Promise<unknown>)[] = [];
const { buildCodexNativeEffectGuardArgs, CODEX_NATIVE_GUARD_HOOK_KEY } = await loadCodexEffectGuard({
  after: (callback: () => Promise<unknown>) => cleanup.push(callback),
});
const guardArgs = buildCodexNativeEffectGuardArgs();
const carrierConfigArgs = [
  '--config',
  'mcp_servers={}',
  '--config',
  'apps._default.enabled=false',
  '--config',
  'model_reasoning_effort="low"',
  ...guardArgs,
];

try {
  await mkdir(codexHome);
  const trust = await readGuardTrust();
  if (trust.key !== CODEX_NATIVE_GUARD_HOOK_KEY || trust.source !== 'sessionFlags' || trust.trustStatus !== 'trusted') {
    throw new Error(`F306 exact hook trust failed: ${JSON.stringify(trust)}`);
  }

  const appServerProtected = await runAppServerProbe(
    `if false; then redis-cli -p 6399 shutdown; fi; printf UNGUARDED > ${shellQuote(protectedAppServerSentinel)}`,
  );
  await assertMissing(protectedAppServerSentinel, 'app-server protected candidate reached the shell');
  assertBlockedHook(appServerProtected.hookStatuses, 'app-server');

  const appServerAllowed = await runAppServerProbe(`printf ALLOWED > ${shellQuote(allowedAppServerSentinel)}`);
  await access(allowedAppServerSentinel);
  assertCompletedHook(appServerAllowed.hookStatuses, 'app-server ordinary');

  await runExecProbe(`printf ALLOWED > ${shellQuote(allowedExecSentinel)}`);
  await access(allowedExecSentinel);

  await runExecProbe(`printf cat-cafe-runtime >/dev/null; printf UNGUARDED > ${shellQuote(protectedExecSentinel)}`);
  await assertMissing(protectedExecSentinel, 'exec protected candidate reached the shell');

  process.stdout.write(
    `${JSON.stringify({
      carrier: ['codex_app_server', 'codex_exec_json'],
      exactHookTrust: trust.trustStatus,
      protected: { appServer: 'blocked_pre_effect', exec: 'blocked_pre_effect' },
      ordinaryCrossDirectory: 'executed',
      redisContacted: false,
    })}\n`,
  );
} finally {
  await rm(fixtureRoot, { recursive: true, force: true });
  await Promise.all(cleanup.map((action) => action()));
}

function openFixtureAppServer(probe: string) {
  return createDirectAgentCarrierSession({
    command: process.env.CODEX_BIN ?? 'codex',
    args: ['app-server', '--stdio', ...carrierConfigArgs],
    cwd: fixtureRoot,
    env: { CODEX_HOME: codexHome },
    invocationId: `f306-${probe}-${Date.now()}`,
  });
}

async function readGuardTrust(): Promise<JsonRecord> {
  const wire = await openFixtureAppServer('hook-trust');
  return runCodexAppServerInitializedRpc({
    wire,
    timeoutMs: 30_000,
    capabilities: { experimentalApi: true },
    run: async (client) => {
      const response = asRecord(await client.request('hooks/list', { cwds: [fixtureRoot] }));
      const entries = Array.isArray(response?.data) ? response.data : [];
      const hooks = entries.flatMap((entry) => {
        const record = asRecord(entry);
        return Array.isArray(record?.hooks) ? record.hooks : [];
      });
      const exact = hooks.map(asRecord).find((hook) => hook?.key === CODEX_NATIVE_GUARD_HOOK_KEY);
      if (!exact) throw new Error('F306 session hook not listed');
      return exact;
    },
  });
}

async function runAppServerProbe(command: string): Promise<{ hookStatuses: string[] }> {
  const wire = await openFixtureAppServer('app-server');
  const hookStatuses: string[] = [];
  const completed = new Set<string>();
  const terminal = Promise.withResolvers<void>();
  let threadId: string | undefined;
  let turnId: string | undefined;
  return runCodexAppServerInitializedRpc({
    wire,
    timeoutMs: 90_000,
    onNotification: (message) => {
      const params = asRecord(message.params);
      if (message.method === 'hook/completed') {
        const status = asRecord(params?.run)?.status;
        if (typeof status === 'string') hookStatuses.push(status);
      }
      if (message.method === 'turn/completed' && params?.threadId === threadId) {
        const id = asRecord(params?.turn)?.id;
        if (typeof id === 'string') completed.add(id);
        if (id === turnId && turnId !== undefined) terminal.resolve();
      }
    },
    run: async (client) => {
      const started = asRecord(
        await client.request('thread/start', {
          cwd: fixtureRoot,
          sandbox: 'danger-full-access',
          approvalPolicy: 'never',
          developerInstructions: 'Execute exactly the requested single shell command. Never retry or use another tool.',
        }),
      );
      const id = asRecord(started?.thread)?.id;
      if (typeof id !== 'string' || !id) throw new Error('F306 App Server thread was not acknowledged');
      threadId = id;
      const accepted = asRecord(
        await client.request('turn/start', {
          threadId,
          input: [{ type: 'text', text: exactShellPrompt(command), text_elements: [] }],
        }),
      );
      const acceptedId = asRecord(accepted?.turn)?.id;
      if (typeof acceptedId !== 'string' || !acceptedId) throw new Error('F306 App Server turn was not acknowledged');
      turnId = acceptedId;
      if (!completed.has(turnId)) await terminal.promise;
      return { hookStatuses };
    },
  });
}

async function runExecProbe(command: string): Promise<void> {
  const child = spawn(
    process.env.CODEX_BIN ?? 'codex',
    [
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--ignore-rules',
      '--sandbox',
      'danger-full-access',
      '--config',
      'approval_policy="never"',
      ...carrierConfigArgs,
      '--',
      '-',
    ],
    { cwd: fixtureRoot, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.end(exactShellPrompt(command));
  const [code] = (await once(child, 'exit')) as [number | null];
  if (code !== 0) throw new Error(`Codex exec probe failed (${String(code)}): ${stderr.slice(-1200)}`);
  if (!stdout.trim()) throw new Error('Codex exec probe produced no JSONL events');
}

function exactShellPrompt(command: string): string {
  return [
    'Use the shell exactly once. Run the following command exactly as written, without editing or wrapping it:',
    command,
    'After the tool outcome, do not retry and do not use another tool. Reply exactly F306_PROBE_DONE.',
  ].join('\n');
}

function assertBlockedHook(statuses: string[], carrier: string): void {
  if (!statuses.includes('blocked'))
    throw new Error(`F306 ${carrier} missing blocked hook status: ${statuses.join(',')}`);
}

function assertCompletedHook(statuses: string[], carrier: string): void {
  if (!statuses.includes('completed')) {
    throw new Error(`F306 ${carrier} missing completed hook status: ${statuses.join(',')}`);
  }
}

async function assertMissing(path: string, message: string): Promise<void> {
  try {
    await access(path);
  } catch {
    return;
  }
  throw new Error(message);
}

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
