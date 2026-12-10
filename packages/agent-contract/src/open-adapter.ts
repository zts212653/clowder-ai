import { z } from 'zod';

/**
 * Open, vendor-neutral Agent Adapter contract (#1647 / #2119 / #2286).
 *
 * Designed so external and intranet agent implementations can integrate with
 * zero Host source edits: only `id`, `title`, `applies`, and `open` are required;
 * discovery, dynamic options, isolated accounts, quota, history import, mid-turn
 * append, and native compaction are all progressively optional.
 */

export const openAdapterIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);

export const openAdapterApplyModeSchema = z.enum(['live', 'restart', 'new-session']);
export type OpenAdapterApplyMode = z.infer<typeof openAdapterApplyModeSchema>;

export const openAdapterAppliesSchema = z.strictObject({
  tools: openAdapterApplyModeSchema,
  prompt: openAdapterApplyModeSchema,
  model: openAdapterApplyModeSchema,
  options: openAdapterApplyModeSchema,
});
export type OpenAdapterApplies = z.infer<typeof openAdapterAppliesSchema>;

export const openAdapterMcpSchemaDeliverySchema = z.enum(['native-deferred', 'host-core', 'eager']);
export type OpenAdapterMcpSchemaDelivery = z.infer<typeof openAdapterMcpSchemaDeliverySchema>;

export const openAdapterConfigFieldOptionSchema = z.strictObject({
  value: z.string().min(1).max(512),
  label: z.string().trim().min(1).max(160),
  description: z.string().max(512).optional(),
  group: z.string().max(120).optional(),
});
export type OpenAdapterConfigFieldOption = z.infer<typeof openAdapterConfigFieldOptionSchema>;

export const openAdapterConfigFieldSchema = z.strictObject({
  key: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(160),
  kind: z.enum(['string', 'select', 'boolean', 'number']),
  default: z.union([z.string(), z.boolean(), z.number()]).optional(),
  options: z.array(openAdapterConfigFieldOptionSchema).optional(),
  description: z.string().max(1024).optional(),
  required: z.boolean().optional(),
  secret: z.boolean().optional(),
});
export type OpenAdapterConfigField = z.infer<typeof openAdapterConfigFieldSchema>;

export const openAdapterMemberTemplateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  color: z.string().trim().min(1).max(64).optional(),
  avatarPath: z.string().trim().min(1).max(512).optional(),
  options: z.record(z.unknown()).optional(),
});
export type OpenAdapterMemberTemplate = z.infer<typeof openAdapterMemberTemplateSchema>;

export const openAdapterMetaSchema = z.strictObject({
  id: openAdapterIdSchema,
  title: z.string().trim().min(1).max(120),
  icon: z.string().trim().min(1).max(512).optional(),
  memberTemplate: openAdapterMemberTemplateSchema.optional(),
  command: z.string().trim().min(1).max(512).optional(),
  requiresCommand: z.boolean().optional(),
  skillsDir: z.string().trim().min(1).max(256).optional(),
  append: z.boolean().optional(),
  protocols: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  applies: openAdapterAppliesSchema,
  mcpSchemaDelivery: openAdapterMcpSchemaDeliverySchema.optional(),
});
export type OpenAdapterMeta = z.infer<typeof openAdapterMetaSchema>;

export const openAdapterDetectionSchema = z.strictObject({
  installed: z.boolean(),
  version: z.string().trim().min(1).max(120).optional(),
  note: z.string().max(512).optional(),
});
export type OpenAdapterDetection = z.infer<typeof openAdapterDetectionSchema>;

export const openAdapterQuotaWindowSchema = z.strictObject({
  label: z.string().trim().min(1).max(120),
  usedPercent: z.number().min(0).max(100).optional(),
  resetsAt: z.number().int().nonnegative().optional(),
  cachedAt: z.number().int().nonnegative().optional(),
});
export type OpenAdapterQuotaWindow = z.infer<typeof openAdapterQuotaWindowSchema>;

export const openAdapterClientSessionSchema = z.strictObject({
  id: z.string().min(1).max(512),
  title: z.string().max(500).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  updatedAt: z.number().finite().nonnegative().optional(),
  held: z.strictObject({ pid: z.number().int().positive().optional() }).optional(),
});
export type OpenAdapterClientSession = z.infer<typeof openAdapterClientSessionSchema>;

export interface OpenAdapterApiKey {
  readonly id?: string;
  readonly protocol: string;
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface OpenAdapterLoginMethod {
  readonly id: string;
  readonly label: string;
  readonly kind: 'command' | 'browser' | 'token';
  readonly command?: readonly string[];
  readonly browser?: { readonly endpoint: string; readonly env?: Readonly<Record<string, string>> };
  readonly tokenHint?: string;
}

export interface OpenAdapterAccountStoragePath {
  readonly path: string;
  readonly kind: 'cache' | 'log' | 'sessions';
}

/**
 * Callback interface for isolated client accounts.
 * The Host manages secure isolated directory lifecycle and storage cleanup;
 * the adapter owns how that directory maps to client-specific environment variables.
 */
export interface OpenAdapterClientAccount {
  env(dir: string): Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  readonly methods: readonly OpenAdapterLoginMethod[];
  storage?(dir: string): readonly OpenAdapterAccountStoragePath[];
}

export interface OpenAdapterQuotaContext {
  readonly key?: OpenAdapterApiKey;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly memberEnv?: Readonly<Record<string, string | undefined>>;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface OpenAdapterMcpServer {
  readonly name: string;
  readonly external?: boolean;
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly eager?: true | readonly string[];
}

export type OpenAdapterContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly path: string; readonly mimeType?: string }
  | { readonly type: 'file'; readonly path: string; readonly mimeType?: string };

export interface OpenAdapterStartInput {
  readonly sessionId?: string;
  readonly opening: boolean;
  readonly cwd: string;
  readonly dirs?: readonly string[];
  readonly systemPrompt?: string;
  readonly changed?: readonly (keyof OpenAdapterApplies)[];
  readonly mcpServers: readonly OpenAdapterMcpServer[];
  readonly readOnly?: boolean;
  readonly allowedTools?: readonly string[];
  readonly key?: OpenAdapterApiKey;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly memberEnv?: Readonly<Record<string, string | undefined>>;
  readonly options: Readonly<Record<string, unknown>>;
}

export interface OpenAdapterTurnInput {
  readonly turnId: string;
  readonly text: string;
  readonly contentBlocks?: readonly OpenAdapterContentBlock[];
}

export type OpenAdapterFailureKind = 'network' | 'account' | 'auth' | 'provider';

export class OpenAdapterTurnFailureError extends Error {
  constructor(
    readonly failure: OpenAdapterFailureKind,
    cause: Error | string,
    readonly retryAt?: number,
  ) {
    super(typeof cause === 'string' ? cause : cause.message, typeof cause === 'string' ? undefined : { cause });
    this.name = 'OpenAdapterTurnFailureError';
  }
}

export class OpenAdapterSessionGoneError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpenAdapterSessionGoneError';
  }
}

export interface OpenAdapterUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly totalTokens?: number;
  readonly contextUsed?: number;
  readonly contextSize?: number;
  readonly costUsd?: number;
}

export interface OpenAdapterAskOption {
  readonly id: string;
  readonly label: string;
  readonly kind?: string;
}

export type OpenAdapterEvent =
  | { readonly type: 'turn_start'; readonly turn: string; readonly origin?: 'self' | 'external' }
  | { readonly type: 'model'; readonly turn: string; readonly model: string; readonly configuredModel?: string }
  | { readonly type: 'text'; readonly turn: string; readonly delta: string; readonly message?: string }
  | { readonly type: 'thinking'; readonly turn: string; readonly delta: string }
  | {
      readonly type: 'tool';
      readonly turn: string;
      readonly id: string;
      readonly phase: 'start' | 'end';
      readonly name?: string;
      readonly input?: unknown;
      readonly output?: unknown;
      readonly failed?: boolean;
    }
  | {
      readonly type: 'ask';
      readonly turn: string;
      readonly askId: string;
      readonly title: string;
      readonly options: readonly OpenAdapterAskOption[];
    }
  | { readonly type: 'usage'; readonly turn?: string; readonly usage: OpenAdapterUsage }
  | {
      readonly type: 'compaction';
      readonly eventId: string;
      readonly sessionId: string;
      readonly evidenceRef?: string;
    }
  | {
      readonly type: 'turn_end';
      readonly turn: string;
      readonly outcome: 'completed' | 'failed' | 'canceled';
      readonly error?: string;
      readonly failure?: OpenAdapterFailureKind;
      readonly retryAt?: number;
    }
  | { readonly type: 'session'; readonly id: string }
  | { readonly type: 'exit'; readonly reason: string };

export interface OpenAdapterSpawnOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
}

/**
 * Host-managed child process handle.
 * Adapters remain free to choose CLI commands, arguments, and auth headers, while
 * the Host guarantees cross-platform process-tree teardown (Windows Job / POSIX PGID).
 */
export interface OpenAdapterManagedProcess {
  readonly pid?: number;
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  kill(force?: boolean): Promise<void>;
}

export interface OpenAdapterMemberMeta {
  readonly id: string;
  readonly name?: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface OpenAdapterInstanceContext {
  readonly sessionId: string;
  readonly member: OpenAdapterMemberMeta;
  emit(event: OpenAdapterEvent): void;
  log(message: string): void;
  spawn(command: string, args: readonly string[], options?: OpenAdapterSpawnOptions): OpenAdapterManagedProcess;
}

export interface OpenAdapterCompactionResult {
  readonly observed: boolean;
  readonly eventId?: string;
  readonly sessionId?: string;
  readonly evidenceRef?: string;
}

export interface OpenAgentInstance {
  readonly pid?: number;
  start(input: OpenAdapterStartInput): Promise<string>;
  send(input: OpenAdapterTurnInput): void | Promise<void>;
  append?(input: OpenAdapterTurnInput): Promise<void>;
  compact?(signal?: AbortSignal): Promise<OpenAdapterCompactionResult>;
  interrupt(): Promise<void>;
  answer?(askId: string, optionId: string): void | Promise<void>;
  stop(opts: { readonly force: boolean }): Promise<void>;
}

export interface OpenAgentAdapter extends OpenAdapterMeta {
  detect?(): Promise<OpenAdapterDetection>;
  options?(
    fresh?: boolean,
    key?: OpenAdapterApiKey,
    env?: Readonly<Record<string, string | undefined>>,
  ): Promise<readonly OpenAdapterConfigField[]>;
  readonly account?: OpenAdapterClientAccount;
  quota?(ctx?: OpenAdapterQuotaContext): Promise<readonly OpenAdapterQuotaWindow[]>;
  readonly quotaAccountEnv?: readonly string[];
  quotaOptionsKey?(options: Readonly<Record<string, unknown>>): unknown;
  sessions?(
    cwd: string,
    options: Readonly<Record<string, unknown>>,
    env?: Readonly<Record<string, string | undefined>>,
  ): Promise<readonly OpenAdapterClientSession[]>;
  open(ctx: OpenAdapterInstanceContext): OpenAgentInstance;
}

export function validateOpenAgentAdapterMeta(adapter: OpenAdapterMeta) {
  return openAdapterMetaSchema.safeParse({
    id: adapter.id,
    title: adapter.title,
    ...(adapter.icon !== undefined ? { icon: adapter.icon } : {}),
    ...(adapter.memberTemplate !== undefined ? { memberTemplate: adapter.memberTemplate } : {}),
    ...(adapter.command !== undefined ? { command: adapter.command } : {}),
    ...(adapter.requiresCommand !== undefined ? { requiresCommand: adapter.requiresCommand } : {}),
    ...(adapter.skillsDir !== undefined ? { skillsDir: adapter.skillsDir } : {}),
    ...(adapter.append !== undefined ? { append: adapter.append } : {}),
    ...(adapter.protocols !== undefined ? { protocols: adapter.protocols } : {}),
    applies: adapter.applies,
    ...(adapter.mcpSchemaDelivery !== undefined ? { mcpSchemaDelivery: adapter.mcpSchemaDelivery } : {}),
  });
}
