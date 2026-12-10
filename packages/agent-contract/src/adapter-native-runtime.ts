import type { CatCarrier, ProviderSubexecutionSemanticEvent } from '@cat-cafe/shared';
import { z } from 'zod';
import type { AcpContentBlock, AcpInitializeResult, AcpSessionUpdate, AcpStopReason } from './acp.js';
import type { AgentAdapterDetection } from './adapter-declaration.js';
import type { AgentAdapterLocalSession, AgentAdapterLocalSessionList } from './adapter-local-session.js';
import type { AgentAdapterReviewSnapshot } from './adapter-native-review.js';
import type { agentAdapterCompactionSchema } from './adapter-session-events.js';
import type { DshTurnBridgeEvent, DshTurnInputState, DshTurnSteerResult } from './dsh-turn.js';

export const agentAdapterTurnBridgeFrameKind = 'dsh_turn';
export const agentAdapterPreparedInputSchema = z.strictObject({
  nativeInstructions: z
    .string()
    .max(256 * 1024)
    .optional(),
  promptSuffix: z
    .string()
    .max(64 * 1024)
    .optional(),
  nativeModel: z.string().min(1).max(512).optional(),
  nativeEffort: z.string().min(1).max(64).optional(),
  appendInstructions: z
    .string()
    .max(256 * 1024)
    .optional(),
  declaredServerNames: z.array(z.string().min(1).max(256)).max(256).optional(),
  readOnly: z.literal(true).optional(),
});

export type AgentAdapterOriginalPreferences =
  | { provenance: 'verified_native_defaults'; model: string }
  | {
      provenance: 'legacy_record';
      modelOverridden: boolean;
      effortOverridden: boolean;
      baseline?: { model: string; effort?: string; modelEfforts: readonly (readonly [string, string])[] };
    }
  | { provenance: 'unverified' };

interface AgentAdapterAcpConfiguration {
  nativeSessionId: string;
  preferenceScope: string;
  configOptions?: unknown;
  originalPreferences?: AgentAdapterOriginalPreferences;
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
    | { ok: true; nativeSessionId: string; inputAvailable?: boolean }
    | { ok: false; code: 'resume_unavailable' | 'failed'; reason?: string }
  >;
  prompt(
    input: { hostSessionId: string; prompt: string },
    signal: AbortSignal,
  ): Promise<
    AsyncIterable<
      | { kind: 'update'; update: AcpSessionUpdate }
      | { kind: typeof agentAdapterTurnBridgeFrameKind; event: DshTurnBridgeEvent }
      | {
          kind: 'terminal';
          stopReason: AcpStopReason;
          finalResponse: boolean;
          usage?: Readonly<Record<string, number>>;
          errorCode?: string;
          errorMessage?: string;
        }
    >
  >;
  input?(
    input: { hostSessionId: string; nativeTurnId: number; deliveryId: string; text: string },
    signal: AbortSignal,
  ): Promise<DshTurnSteerResult | undefined>;
  inspectInput?(
    input: { hostSessionId: string; deliveryId: string },
    signal: AbortSignal,
  ): Promise<DshTurnInputState | undefined>;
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
  /** Send the Host's fixed input once after the adapter has completed its native handshake. */
  writeFrozenInput?(): Promise<void>;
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
  prepare?(provider?: { config: Record<string, unknown>; account: Record<string, unknown> | null }): Promise<{
    /** An ordinary panel observer does not grant native history compaction. */
    mode?: 'panel';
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

type AgentAdapterLiveContextKind =
  | 'meeting_context'
  | 'recovery_context'
  | 'page_action_result'
  | 'owner_voice_context'
  | 'late_result_notice';

/** Scoped to the registered native session and retained by the adapter until the Live surface finishes. */
export interface AgentAdapterLiveRuntime {
  /** Authorize the first native turn after publishing its binding, immediately before dispatch. */
  authorizeStart(scope: { hostSessionId: string; nativeSessionId: string }): Promise<boolean>;
  attachAndHold(
    scope: { hostSessionId: string; nativeSessionId: string },
    peer: {
      request(method: string, params: Record<string, unknown>): Promise<unknown>;
      submitText(text: string, sourceMessageId: string): Promise<string | { outcome: 'rejected' }>;
      submitContextAtBoundary?(
        text: string,
        sourceRefs: readonly string[],
        contextKind: AgentAdapterLiveContextKind,
        signal: AbortSignal,
        authorize: () => Promise<boolean>,
        clientUserMessageId?: string,
      ): Promise<string>;
      wakeBoundary?(): void;
    },
  ): Promise<void>;
  prepareInput(
    input:
      | { kind: 'text'; text: string; sourceRef: string }
      | { kind: 'context'; text: string; sourceRefs: readonly string[]; contextKind: AgentAdapterLiveContextKind },
  ): Promise<{ requestId: string; message: string; applicationContext?: string }>;
  settleInput(receipt: {
    requestId: string;
    outcome: 'accepted' | 'rejected' | 'error' | 'cancelled';
    nativeTurnId?: string;
  }): Promise<void>;
  observe(event: Record<string, unknown>): Promise<void>;
  observeSubexecution(event: ProviderSubexecutionSemanticEvent): Promise<void>;
  atSafeBoundary(kind: 'idle' | 'tool_complete' | 'turn_complete', activeNativeTurn: boolean): Promise<void>;
}

export type AgentAdapterControlObserver = (
  event: unknown,
) => boolean | AgentAdapterReviewSnapshot | Promise<boolean | AgentAdapterReviewSnapshot>;

export interface AgentAdapterControlConnection {
  readonly initialized: unknown;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  publishReview?(update: AgentAdapterReviewSnapshot): Promise<void>;
}

export interface AgentAdapterControlProcess {
  readonly process: AgentAdapterProcess;
  readonly account: {
    mode: 'oauth' | 'api_key' | 'auto';
    cwd: string;
    stateDirectory: string;
    principalScopeId?: string;
    credentialSlot?: true;
  };
  /** Live non-secret identity from the owned credential store. */
  readCurrentPrincipal?(): Promise<{ email?: string }>;
  publishReview?: AgentAdapterControlConnection['publishReview'];
}

export const agentAdapterContinuationRequestSchema = z.strictObject({
  boundaryReason: z.literal('provider_capacity_recovery'),
  nativeInstruction: z
    .string()
    .min(1)
    .max(2_048)
    .refine((value) => value.trim().length > 0 && !value.includes('\0')),
});
export const agentAdapterActiveWorkContinuationSchema = z.strictObject({
  runtimeSessionId: z
    .string()
    .min(1)
    .max(512)
    .refine((id) => id === id.trim() && !id.includes('\0')),
  eventId: z
    .string()
    .min(1)
    .max(512)
    .refine((id) => id === id.trim() && !id.includes('\0')),
});
export const agentAdapterFileRequestSchema = z.strictObject({
  resourceId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  path: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i)
    .optional(),
});
export const agentAdapterProfileFileSchema = agentAdapterFileRequestSchema
  .pick({ resourceId: true })
  .extend({ text: z.string().max(1024 * 1024) });
export const agentAdapterGeneratedImageSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(2048)
    .refine((path) => !path.includes('\0')),
  nativeSessionId: z.string().regex(/^[\w-]{1,128}$/),
  turnId: z.string().min(1).max(512),
  itemId: z.string().regex(/^[\w-]{1,128}$/),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

export type AgentAdapterNativeFrame =
  | { kind: 'record'; value: unknown }
  | { kind: 'exit'; code: number | null }
  | {
      kind: 'session_file_append';
      nativeSessionId: string;
      header: string;
      appended: string;
      startedAt: number;
      completedAt: number;
    };

interface AgentAdapterNativeLaunch {
  env?: Readonly<Record<string, string>>;
  serviceTier?: 'standard' | 'fast';
}

/** Already bound to the admitted package, Host account, worktree and action. */
export interface AgentAdapterNativeRuntime {
  /** One replacement of the exact openSession launch, after Host confirms retirement. */
  replaceProcess?(signal: AbortSignal): Promise<AgentAdapterProcess>;
  launchPreferences?: {
    source: 'native_tool' | 'managed_account';
    serviceTier?: AgentAdapterNativeLaunch['serviceTier'];
  };
  acp?: AgentAdapterAcpRuntime;
  /** Execute the admitted control with its optional compaction decision or review update observer. */
  executeControl?(signal: AbortSignal, observe?: AgentAdapterControlObserver): Promise<unknown>;
  /** Run provider protocol on the current action's initialized, Host-owned connection. */
  publishCompaction?(event: z.infer<typeof agentAdapterCompactionSchema>, signal: AbortSignal): Promise<void>;
  publishGeneratedImage?(image: z.infer<typeof agentAdapterGeneratedImageSchema>, signal: AbortSignal): Promise<void>;
  withControlConnection?<Result>(
    signal: AbortSignal,
    run: (connection: AgentAdapterControlConnection) => Promise<Result>,
    onNotification?: (event: Record<string, unknown>) => void,
  ): Promise<Result>;
  /** Run a single declared process on the current action's admitted native account. */
  withControlProcess?<Result>(
    signal: AbortSignal,
    run: (control: AgentAdapterControlProcess) => Promise<Result>,
  ): Promise<Result>;
  /** Read-only operations bound to the admitted member's local account. */
  localSessions?: {
    list?(limit: number, signal: AbortSignal): Promise<AgentAdapterLocalSessionList>;
    inspect?(sessionId: string, signal: AbortSignal): Promise<AgentAdapterLocalSession>;
  };
  /** Read or enumerate only named files and directories scoped by the Host. */
  readNativeFile?(
    input: z.infer<typeof agentAdapterFileRequestSchema>,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  listNativeFiles?(input: { resourceId: string }, signal: AbortSignal): Promise<readonly string[]>;
  /** Stage one declared resource inside the Host-owned session profile. */
  stageProfileFile?(input: z.infer<typeof agentAdapterProfileFileSchema>, signal: AbortSignal): Promise<void>;
  watcher?: AgentAdapterWatcherRuntime;
  live?: AgentAdapterLiveRuntime;
  /** The abort signal cancels launch. Activation and session release own the opened process. */
  openProcess?(
    input: { hostSessionId: string; args: readonly string[]; planId?: string },
    signal: AbortSignal,
  ): Promise<AgentAdapterProcess>;
  /** Read the admitted native model directory without passing a command or launching a session. */
  readCatalog?(signal: AbortSignal): Promise<Readonly<Record<string, unknown>>>;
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
    readOnly?: boolean;
    carrier?: CatCarrier;
    cwd?: string;
    profileHome?: string;
    scopedMember?: true;
    workspaceRead?: true;
    existingProfile?: true;
    nativeAssets?: Readonly<Record<string, string>>;
    roleId?: string;
    model?: string;
    configurationScope?: string;
    originalPreferences?: AgentAdapterOriginalPreferences;
    turnBridge?: boolean;
  }>;
  /** Private native runtime port for the frozen Host turn. */
  authorizeTurn?(
    input: { hostSessionId: string; nativeSessionId: string; prompt: string },
    signal: AbortSignal,
  ): Promise<{ ok: true }>;
  /** Persist the bounded follow-up before emitting it on the already admitted process. */
  recordContinuation?(input: z.infer<typeof agentAdapterContinuationRequestSchema>, signal: AbortSignal): Promise<void>;
  recordPreparedInput?(input: z.infer<typeof agentAdapterPreparedInputSchema>, signal: AbortSignal): Promise<void>;
  /** Read the current action's captured append after physical retirement. */
  readSessionFileAppend?(
    signal: AbortSignal,
  ): Promise<Extract<AgentAdapterNativeFrame, { kind: 'session_file_append' }> | undefined>;
  prepareActiveWorkContinuation?(
    input: z.infer<typeof agentAdapterActiveWorkContinuationSchema>,
    signal: AbortSignal,
  ): Promise<{ message: string; applicationContext: string } | undefined>;
  recordSessionFingerprint?(
    input: { hostSessionId: string; nativeSessionId: string; fingerprint: string },
    signal: AbortSignal,
  ): Promise<void>;
  run?(
    input: { hostSessionId: string; args: readonly string[]; stdin?: string; nativeLaunch?: AgentAdapterNativeLaunch },
    signal: AbortSignal,
  ): Promise<AsyncIterable<AgentAdapterNativeFrame>>;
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
    ): Promise<void | readonly AcpContentBlock[]>;
    permission?(
      input: { requestId: string; params: Record<string, unknown> },
      signal: AbortSignal,
    ): Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>;
    finish?(): Promise<void>;
  };
  /** Send one admitted JSON request through the Host-owned remote endpoint. */
  requestJson?(
    input: { requestId: string; body: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<{ status: number; statusText: string; payload?: unknown }>;
  terminal?: {
    capture(input: { submit: string }, signal: AbortSignal): Promise<{ output: string; observedAt: number }>;
  };
}
