import type { JsonRecord } from '../../../../../utils/json-record.js';

/** The port declares the native operation it needs without importing its runtime implementation. */
export interface BoundedWatcherNativeClient {
  request(method: string, params: JsonRecord): Promise<unknown>;
}

/** Host checkpoint operations run at exact idle boundaries, while the native owner is still held. */
export interface BoundedWatcherRunPort {
  configureProvider(input: {
    config: JsonRecord;
    account: JsonRecord | null;
    transportEnv: Readonly<Record<string, string>>;
  }): Promise<JsonRecord>;
  readonly instructions: string;
  readonly config: JsonRecord;
  readonly outputSchema: JsonRecord;
  readonly tools: readonly { name: string; description?: string; inputSchema: unknown }[];
  callTool(input: JsonRecord): Promise<JsonRecord>;
  /** Bind a first native ID durably, or verify the same saved ID, before admitting a turn. */
  bindNative?(threadId: string): Promise<void>;
  beforeTurn(input: { threadId: string; client: BoundedWatcherNativeClient }): Promise<boolean>;
  accepted(input: { threadId: string; turnId: string }): Promise<void>;
  completed(input: {
    threadId: string;
    turnId: string;
    client: BoundedWatcherNativeClient;
    usage?: unknown;
  }): Promise<void>;
}
