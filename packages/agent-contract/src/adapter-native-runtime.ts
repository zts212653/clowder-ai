import type { AcpInitializeResult, AcpSessionUpdate, AcpStopReason } from './acp.js';
import type { AgentAdapterDetection } from './adapter-declaration.js';

interface AgentAdapterAcpConfiguration {
  nativeSessionId: string;
  preferenceScope: string;
  configOptions?: unknown;
}

interface AgentAdapterAcpRuntime {
  open(
    input: {
      hostSessionId: string;
      resumeNativeSessionId?: string;
      startup?: { moduleUrl: string; config: Readonly<Record<string, string>> };
    },
    signal: AbortSignal,
  ): Promise<
    { ok: true; nativeSessionId: string } | { ok: false; code: 'resume_unavailable' | 'failed'; reason?: string }
  >;
  prompt(
    input: { hostSessionId: string; prompt: string },
    signal: AbortSignal,
  ): Promise<
    AsyncIterable<
      | { kind: 'update'; update: AcpSessionUpdate }
      | { kind: 'terminal'; stopReason: AcpStopReason; finalResponse: boolean }
    >
  >;
  readConfiguration?(hostSessionId: string, signal: AbortSignal): Promise<AgentAdapterAcpConfiguration>;
  setConfiguration?(
    input: { hostSessionId: string; configId: string; value: string },
    signal: AbortSignal,
  ): Promise<AgentAdapterAcpConfiguration>;
  cancel(hostSessionId: string): Promise<boolean>;
  release(hostSessionId: string): Promise<void>;
}

export interface AgentAdapterProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  write(chunk: Uint8Array): Promise<void>;
  endInput(): Promise<void>;
  /** The Host reports one result after the child has exited. */
  readonly exit: AsyncIterable<{ code: number | null; signal: string | null }>;
  /** Resolve after the Host has confirmed child exit. */
  terminate(): Promise<void>;
}

interface AgentAdapterWatcherHistory {
  read(): Promise<unknown>;
  revert(beforeTurnId: string): Promise<unknown>;
}

interface AgentAdapterWatcherRuntime {
  prepare?(): Promise<{
    instructions: string;
    tools: readonly { name: string; description?: string; inputSchema: unknown }[];
    outputSchema: Record<string, unknown>;
    config: Record<string, unknown>;
  }>;
  beforeTurn?(input: { threadId: string; history: AgentAdapterWatcherHistory }): Promise<boolean>;
  accepted?(input: { threadId: string; turnId: string }): Promise<void>;
  callTool?(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  completed?(input: {
    threadId: string;
    turnId: string;
    history: AgentAdapterWatcherHistory;
    usage?: unknown;
  }): Promise<void>;
}

/** Already bound to the admitted package, Host account, worktree and action. */
export interface AgentAdapterNativeRuntime {
  acp?: AgentAdapterAcpRuntime;
  watcher?: AgentAdapterWatcherRuntime;
  /** The abort signal cancels launch. Activation and session release own the opened process. */
  openProcess?(
    input: { hostSessionId: string; args: readonly string[] },
    signal: AbortSignal,
  ): Promise<AgentAdapterProcess>;
  inspect?(signal: AbortSignal): Promise<AgentAdapterDetection['candidates'][number]['state']>;
  /** Opaque non-secret account evidence from the authorized native process. */
  authorizeAccount?(proof: string, signal: AbortSignal): Promise<boolean>;
  /** An authorized current turn can ask the Host to present a provider question. */
  requestInteraction?(request: unknown, signal: AbortSignal): Promise<unknown>;
  prepare?(
    input: { hostSessionId: string; resumeNativeSessionId?: string; instructions: string },
    signal: AbortSignal,
  ): Promise<{
    agentFile?: string;
    nativeSessionId?: string;
    sessionFingerprint?: string;
    scopedMcpServer?: string;
    allowTools?: boolean;
    cwd?: string;
    configurationScope?: string;
  }>;
  /** Private native runtime port for the frozen Host turn. */
  authorizeTurn?(
    input: { hostSessionId: string; nativeSessionId: string; prompt: string },
    signal: AbortSignal,
  ): Promise<{ ok: true }>;
  recordSessionFingerprint?(
    input: { hostSessionId: string; nativeSessionId: string; fingerprint: string },
    signal: AbortSignal,
  ): Promise<void>;
  run?(
    input: { hostSessionId: string; args: readonly string[]; stdin?: string },
    signal: AbortSignal,
  ): Promise<AsyncIterable<{ kind: 'record'; value: unknown } | { kind: 'exit'; code: number | null }>>;
  /** Binds an ACP Worker to the active, verified Host session and tool authority. */
  acpStdio?: {
    plan(
      input: { hostSessionId: string; capabilities?: AcpInitializeResult['agentCapabilities'] },
      signal: AbortSignal,
    ): Promise<{ cwd: string; model: string; resume: boolean; meta: Readonly<Record<string, unknown>> }>;
    bind(input: { hostSessionId: string; nativeSessionId: string }, signal: AbortSignal): Promise<void>;
    authorize?(
      input: { hostSessionId: string; nativeSessionId: string; prompt: string },
      signal: AbortSignal,
    ): Promise<void>;
    permission?(
      input: { requestId: string; params: Record<string, unknown> },
      signal: AbortSignal,
    ): Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>;
    finish?(): Promise<void>;
  };
  terminal?: {
    capture(input: { submit: string }, signal: AbortSignal): Promise<{ output: string; observedAt: number }>;
  };
}
