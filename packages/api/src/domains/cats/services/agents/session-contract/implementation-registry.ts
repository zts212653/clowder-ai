import { randomUUID } from 'node:crypto';
import type { CatId, ClientId } from '@cat-cafe/shared';
import type { AgentService } from '../../types.js';
import type { AgentSessionProvider } from './types.js';

/** Host-owned ports, separate from the portable session protocol. */
export interface HostSessionImplementation extends AgentSessionProvider {
  /** The verified adapter's isolated session carrier for an issued member capability. */
  readonly scopedAcpProvider?: AgentSessionProvider;
  readonly scopedMemberProvider?: AgentSessionProvider;
  readonly contextIdentity?: { readonly provider: ClientId; readonly carrier: string };
  readonly contextCapability?: AgentService['contextCapability'];
  readonly injectsL0Natively?: AgentService['injectsL0Natively'];
  readonly sessionLifetime?: 'turn';
  readonly windowsProviderHosts?: true;
  readonly windowsProviderHostForTurn?: AgentService['windowsProviderHostForTurn'];
  readonly codexWatcherModes?: AgentService['codexWatcherModes'];
  readonly watcherPanel?: true;
  readonly liveCompanion?: true;
  readonly memoryCuration?: true;
  readonly captureInvocationOptions?: AgentService['captureInvocationOptions'];
  readonly supportsToolExecutionPolicy?: AgentService['supportsToolExecutionPolicy'];
  readonly mcpSchemaDelivery?: AgentService['mcpSchemaDelivery'];
  readonly nativeControl?: Pick<
    AgentService,
    | 'requestNativeCompaction'
    | 'requestNativeGoal'
    | 'requestNativeReview'
    | 'requestNativeStatus'
    | 'requestNativeCapabilitySource'
    | 'requestNativeFork'
    | 'openNativeRealtimeCompanion'
  >;
  readonly listLocalSessions?: AgentService['listLocalSessions'];
  readonly inspectLocalSession?: AgentService['inspectLocalSession'];
  prepareHostService?(): Promise<AgentService>;
  hostService?(): AgentService | undefined;
  bindHostService?(service: AgentService): AgentSessionProvider | undefined;
  disposeHostService?(): Promise<void>;
}

export type SessionImplementationRef = { builtin: string } | { pluginId: string; contributionId: string };
export function sessionImplementationKey(ref: SessionImplementationRef): string {
  return 'builtin' in ref ? `builtin:${ref.builtin}` : `plugin:${ref.pluginId}/${ref.contributionId}`;
}
type Factory = (ctx: { catId: CatId }) => HostSessionImplementation;
export class SessionImplementationRegistry {
  private readonly factories = new Map<
    string,
    { factory: Factory; token: symbol; generation: string; compatibilityRevision: string }
  >();
  register(
    ref: SessionImplementationRef,
    factory: Factory,
    compatibilityRevision = sessionImplementationKey(ref),
  ): () => void {
    const key = sessionImplementationKey(ref);
    if (this.factories.has(key)) throw new Error(`Duplicate session implementation: ${key}`);
    const entry = { factory, token: Symbol(key), generation: randomUUID(), compatibilityRevision };
    this.factories.set(key, entry);
    return () => {
      if (this.factories.get(key) === entry) this.factories.delete(key);
    };
  }
  resolve(ref: SessionImplementationRef, ctx: { catId: CatId }): HostSessionImplementation | undefined {
    return this.factories.get(sessionImplementationKey(ref))?.factory(ctx);
  }
  has(ref: SessionImplementationRef): boolean {
    return this.factories.has(sessionImplementationKey(ref));
  }
  registrationToken(ref: SessionImplementationRef): symbol | undefined {
    return this.factories.get(sessionImplementationKey(ref))?.token;
  }
  registrationGeneration(ref: SessionImplementationRef): string | undefined {
    return this.factories.get(sessionImplementationKey(ref))?.generation;
  }
  compatibilityRevision(ref: SessionImplementationRef): string | undefined {
    return this.factories.get(sessionImplementationKey(ref))?.compatibilityRevision;
  }
}
