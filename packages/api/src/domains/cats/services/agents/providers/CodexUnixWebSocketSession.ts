import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import WebSocket from 'ws';
import { MCP_CALLBACK_ENV_KEYS } from '../../../../../config/capabilities/mcp-constants.js';
import { assertCodexManagedCarrierSupport } from '../../../../../config/codex-managed-support.js';
import { assertCodexSharedStateCarrier } from '../../../../../config/codex-shared-state.js';
import { buildChildEnv } from '../../../../../utils/cli-spawn.js';
import { buildUnixSupervisedSpawnPlan } from '../../../../../utils/cli-supervised-process.js';
import { DEFAULT_MAX_NDJSON_RECORD_BYTES, NdjsonRecordTooLargeError } from '../../../../../utils/ndjson-parser.js';
import { excerptSanitizedStderr, sanitizeCliStderr } from '../../../../../utils/sanitize-cli-stderr.js';
import { createStderrTail, type StderrTail } from '../../../../../utils/stderr-tail.js';
import type { AgentCarrierSession, AgentCarrierSessionOptions } from '../../types.js';
import { readCodexHostAuthIdentity } from './codex-host-auth-identity.js';
import { codexHostServedModels } from './codex-served-model.js';

/** Bounded stderr kept per host for socket-readiness diagnostics (pre-F319 value). */
const HOST_STDERR_TAIL_CHARS = 8_192;

// Native cold startup can index an existing rollout history before opening its socket.
// Keep one bounded startup budget rather than interrupting that initialization at ten seconds.
const SOCKET_READY_TIMEOUT_MS = 120_000;
const CLOSE_GRACE_MS = 1_500;
const MAX_TERMINAL_DIAGNOSTIC_LENGTH = 256;
const SESSION_SCOPED_ENV_KEYS = new Set<string>([...MCP_CALLBACK_ENV_KEYS, 'CAT_CAFE_CREDENTIAL_FILE']);

export interface CodexAppServerHostLaunch {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: Record<string, string | null>;
  inheritParentEnv?: boolean;
  socketDirectory: string;
  socketPath: string;
}

export interface CodexAppServerHostProcess {
  readonly isAlive: boolean;
  /** Root of the host's process tree (F325 egress: charged to whichever turn holds the lease). */
  readonly pid?: number;
  readonly socketPath: string;
  close(): Promise<void>;
}

export interface PreparedCodexHostLaunch {
  signature: string;
  authIdentity: string;
  launch: Omit<CodexAppServerHostLaunch, 'socketDirectory' | 'socketPath'>;
}

export async function prepareCodexHostLaunch(options: AgentCarrierSessionOptions): Promise<PreparedCodexHostLaunch> {
  assertCodexSharedStateCarrier(options.env);
  await assertCodexManagedCarrierSupport(options.env, options.command);
  const env = normalizeEnv(options.env, options.cwd ?? process.cwd(), options.inheritParentEnv);
  const args = withoutTransportArgs(options.args);
  const signaturePayload = {
    command: options.command,
    args,
    cwd: options.cwd ?? null,
    env: Object.entries(env).sort(([left], [right]) => left.localeCompare(right)),
  };
  return {
    signature: createHash('sha256').update(JSON.stringify(signaturePayload)).digest('hex'),
    authIdentity: await readCodexHostAuthIdentity(env, options.cwd),
    launch: {
      command: options.command,
      args,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env,
      inheritParentEnv: false,
    },
  };
}

function withoutTransportArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === '--stdio') continue;
    if (value === '--listen') {
      index++;
      continue;
    }
    result.push(value);
  }
  return result;
}

export function withUnixListener(args: readonly string[], socketPath: string): string[] {
  if (args[0] !== 'app-server') throw new Error('Codex host pooling requires app-server arguments');
  return ['app-server', '--listen', `unix://${socketPath}`, ...args.slice(1)];
}

class AsyncMessageQueue implements AsyncIterable<unknown> {
  private readonly values: unknown[] = [];
  private readonly waiters: Array<{
    resolve(value: IteratorResult<unknown>): void;
    reject(error: Error): void;
  }> = [];
  private ended = false;
  private failure: Error | null = null;

  push(value: unknown): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.values.push(value);
  }

  end(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error ?? null;
    for (const waiter of this.waiters.splice(0)) {
      if (this.failure) waiter.reject(this.failure);
      else waiter.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.failure) return Promise.reject(this.failure);
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
    };
  }
}

class CodexUnixWebSocketSession implements AgentCarrierSession {
  private readonly inbox = new AsyncMessageQueue();
  private closed = false;

  constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      try {
        this.inbox.push(JSON.parse(data.toString()));
      } catch (error) {
        this.inbox.end(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once('error', (error: Error & { code?: string }) =>
      this.inbox.end(
        error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
          ? new NdjsonRecordTooLargeError(undefined, DEFAULT_MAX_NDJSON_RECORD_BYTES)
          : error,
      ),
    );
    socket.once('close', (_code, reason) => {
      const diagnostic = sanitizeCliStderr(reason.toString('utf8').trim()).slice(0, MAX_TERMINAL_DIAGNOSTIC_LENGTH);
      this.inbox.end(diagnostic ? new Error(diagnostic) : undefined);
    });
  }

  read(): AsyncIterable<unknown> {
    return this.inbox;
  }

  async write(message: Record<string, unknown>): Promise<void> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Codex app-server websocket is closed');
    }
    await new Promise<void>((resolve, reject) => {
      this.socket.send(JSON.stringify(message), (error) => (error ? reject(error) : resolve()));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const closed = waitForWebSocketClose(this.socket, CLOSE_GRACE_MS);
    this.socket.close();
    if (!(await closed)) this.socket.terminate();
  }

  async terminate(): Promise<void> {
    this.closed = true;
    this.socket.terminate();
  }
}

class SpawnedCodexAppServerHost implements CodexAppServerHostProcess {
  constructor(
    private readonly child: ChildProcess,
    readonly socketPath: string,
    private readonly stderr: StderrTail,
  ) {}

  get isAlive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  async close(): Promise<void> {
    if (!this.isAlive) return;
    const exited = waitForChildExit(this.child, CLOSE_GRACE_MS);
    this.child.kill('SIGTERM');
    const didExit = await exited;
    if (!didExit && this.isAlive) {
      const killed = once(this.child, 'exit');
      this.child.kill('SIGKILL');
      await killed;
    }
  }

  diagnostic(): string {
    return excerptSanitizedStderr(this.stderr.value, { edge: 'tail', maxLength: 1_000 });
  }
}

function normalizeEnv(
  input: Record<string, string | null> | undefined,
  workingDirectory: string,
  inheritParentEnv?: boolean,
) {
  const env = buildChildEnv(input, { workingDirectory, inheritParentEnv });
  for (const key of SESSION_SCOPED_ENV_KEYS) delete env[key];
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

export function createCodexSocketDirectory(): string {
  if (process.platform === 'win32') throw new Error('Codex unix-socket host pooling is unavailable on Windows');
  const realTmp = realpathSync('/tmp');
  return mkdtempSync(join(realTmp, 'cat-cafe-codex-host-'));
}

export async function removeCodexSocketDirectory(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

export async function spawnCodexAppServerHost(launch: CodexAppServerHostLaunch): Promise<CodexAppServerHostProcess> {
  // F319 Phase B: the host serves many threads; every stderr line is offered to
  // the served-model registry (trace lines only exist when observation is on),
  // while the retained diagnostic tail stays bounded as before.
  const stderr = createStderrTail({
    maxChars: HOST_STDERR_TAIL_CHARS,
    onLine: (line) => codexHostServedModels.ingestStderrLine(line),
  });
  const childCwd = launch.cwd ?? process.cwd();
  const supervised = buildUnixSupervisedSpawnPlan(launch.command, launch.args, {
    env: normalizeEnv(launch.env, childCwd, launch.inheritParentEnv),
    killGraceMs: Math.max(250, CLOSE_GRACE_MS - 500),
    socketDirectory: launch.socketDirectory,
  });
  const child = spawn(supervised.command, supervised.args, {
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
    env: supervised.env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => stderr.append(chunk));
  child.stderr?.once('end', () => stderr.flush());
  const spawnState: { error?: Error } = {};
  child.once('error', (error) => {
    spawnState.error = error;
  });
  const host = new SpawnedCodexAppServerHost(child, launch.socketPath, stderr);
  const deadline = Date.now() + SOCKET_READY_TIMEOUT_MS;
  while (!existsSync(launch.socketPath) && host.isAlive && !spawnState.error && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (existsSync(launch.socketPath) && host.isAlive) return host;
  await host.close().catch(() => {});
  const detail = spawnState.error ? sanitizeCliStderr(spawnState.error.message) : host.diagnostic();
  throw new Error(`Codex app-server unix socket did not become ready${detail ? `: ${detail}` : ''}`);
}

export async function connectCodexAppServerHost(host: CodexAppServerHostProcess): Promise<AgentCarrierSession> {
  const socket = new WebSocket('ws://localhost/', {
    maxPayload: DEFAULT_MAX_NDJSON_RECORD_BYTES,
    handshakeTimeout: 3_000,
    perMessageDeflate: false,
    createConnection: () => connect({ path: host.socketPath }),
  });
  // The peer can send its first frame in the same packet as the handshake.
  // Install read/error observers before yielding to the open event.
  const session = new CodexUnixWebSocketSession(socket);
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      socket.off('error', onError);
      resolve();
    };
    const onError = (error: Error) => {
      socket.off('open', onOpen);
      reject(error);
    };
    socket.once('open', onOpen);
    socket.once('error', onError);
  });
  return session;
}

function waitForWebSocketClose(socket: WebSocket, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      socket.off('close', onClose);
      resolve(false);
    }, timeoutMs);
    socket.once('close', onClose);
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}
