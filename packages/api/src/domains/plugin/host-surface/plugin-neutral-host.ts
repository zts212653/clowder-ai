import { createHash, randomUUID } from 'node:crypto';
import type { CollectiveMaterialSourcePort } from '@cat-cafe/shared';
import type {
  WorktreeRetentionFactory,
  WorktreeRetentionPort,
} from '../../../infrastructure/worktrees/plugin-worktree-retention.js';
import type { ThreadStorageLifecycle } from '../../cats/services/stores/thread-storage-lifecycle.js';
import type { CollectiveArtifactOwnerPort } from '../../collaborative-content/collective-artifact/owner-port.js';
import {
  currentPluginOwnerRequestContext,
  withoutPluginOwnerRequestContext,
} from '../carrier/plugin-owner-request-context.js';
import { ExternalPluginRuntimeError } from '../external-runtime/types.js';
import type { PluginInventoryStore } from '../host-inventory/ports.js';
import type { PluginInstanceRecord, PluginPackageRecord } from '../host-inventory/types.js';
import { type CollectiveArtifactOwnerHolder, createCollectiveArtifactOwnerProxy } from './collective-artifact-owner.js';
import {
  type CollectiveMaterialSourceHolder,
  createCollectiveMaterialSourceProxy,
} from './collective-material-source.js';
import type { PluginManagedThreadsHost } from './conversation/plugin-managed-threads.js';
import type { ConversationStorageSources } from './conversation-storage-sources.js';
import {
  createPluginIsolatedTextHost,
  type PluginIsolatedTextHost,
  type PluginIsolatedTextServices,
} from './neutral/isolated-text.js';
import type { PluginDocumentEncoderHost } from './neutral/plugin-document-encoder.js';
import { createPluginSchedules, type PluginSchedulesHost } from './neutral/plugin-schedules.js';
import { createPluginWorkspaceTextHost, type PluginWorkspaceTextHost } from './neutral/workspace-text.js';
import { createPluginMembersHost, type PluginMembersHost, type PluginMembersServices } from './plugin-members-host.js';
import type { PluginUsageHost } from './plugin-usage-host.js';

type StorageRead = { state: 'idle' | 'running' | 'error' } | { state: 'ready'; sources: ConversationStorageSources };

export type ConversationStorageReader = ((signal: AbortSignal) => Promise<ConversationStorageSources>) & {
  registration?: ConversationStorageSources['roots'];
};

export interface PluginRuntimeInfo {
  readonly version: string;
  readonly platform: string;
  readonly architecture: string;
  readonly nodeVersion: string;
  readonly projectRoot: string;
  readonly logDirectory: string;
}
export interface PluginNeutralHost {
  readonly usage?: PluginUsageHost;
  readonly worktreeRetention?: WorktreeRetentionPort;
  readonly conversationStorage?: {
    startRead(): Promise<ConversationStorageSources>;
    beginRead(): Promise<{ state: 'running' }>;
    getRead(): Promise<StorageRead>;
    cancelRead(): Promise<void>;
    beginJob(): Promise<string>;
    getJob(id: string): Promise<StorageRead>;
    registration(): Promise<ConversationStorageSources['roots']>;
    lifecycle?(raw: string): Promise<object>;
  };
  readonly ownerChat?: import('./plugin-owner-chat.js').PluginOwnerChatHost;
  readonly runtimeInfo?: { get(): Promise<PluginRuntimeInfo> };
  readonly memberSessions?: import('../member-sessions/host.js').PluginMemberSessionsHost;
  readonly memberRuns?: import('../member-sessions/detached/detached-runs.js').PluginMemberRunsHost;
  readonly managedThreads?: PluginManagedThreadsHost;
  readonly documentEncoder?: PluginDocumentEncoderHost;
  readonly schedules?: PluginSchedulesHost;
  readonly isolatedText?: PluginIsolatedTextHost;
  readonly workspaceRead?: PluginWorkspaceTextHost;
  readonly collectiveMaterialSource?: CollectiveMaterialSourcePort;
  readonly collectiveArtifactOwner?: CollectiveArtifactOwnerPort;
  readonly members: PluginMembersHost;
}
interface Deps {
  readonly usage?: (assertCurrent: () => Promise<void>) => PluginUsageHost;
  readonly worktreeRetention?: WorktreeRetentionFactory;
  readonly conversationStorage?: ConversationStorageReader;
  readonly conversationStorageOwnerUserId?: string;
  readonly threadStorageLifecycle?: ThreadStorageLifecycle;
  readonly ownerChat?: (assertCurrent: () => Promise<void>) => PluginNeutralHost['ownerChat'];
  readonly runtimeInfo?: () => PluginRuntimeInfo;
  readonly memberSessions?: (assertCurrent: () => Promise<void>) => PluginNeutralHost['memberSessions'];
  readonly memberRuns?: (
    pkg: PluginPackageRecord,
    assertCurrent: () => Promise<void>,
  ) => PluginNeutralHost['memberRuns'];
  readonly managedThreads?: (
    pkg: PluginPackageRecord,
    assertCurrent: () => Promise<void>,
  ) => PluginNeutralHost['managedThreads'];
  readonly documentEncoder?: (
    pkg: PluginPackageRecord,
    assertCurrent: () => Promise<void>,
  ) => PluginNeutralHost['documentEncoder'];
  readonly isolatedText?: PluginIsolatedTextServices;
  readonly workspaceOwnerUserId?: string;
  readonly triggerSchedule?: Parameters<typeof createPluginSchedules>[0]['trigger'];
  readonly collectiveMaterialSource?: CollectiveMaterialSourceHolder;
  readonly collectiveArtifactOwner?: CollectiveArtifactOwnerHolder;
  readonly activationSignal?: AbortSignal;
  readonly pluginInstanceId: string;
  readonly packageDigest: string;
  readonly assertActivation: () => void;
  readonly inventory: PluginInventoryStore;
  readonly members?: PluginMembersServices;
}
function refuse(message: string): never {
  throw new ExternalPluginRuntimeError('DELIVERY_REJECTED', message);
}

/** One activation's neutral ports. The plugin never receives these authority dependencies. */
export async function createPluginNeutralHost(deps: Deps): Promise<PluginNeutralHost> {
  const initial = await deps.inventory.readAuthority(deps.pluginInstanceId);
  const instance = initial?.instance;

  if (!instance || instance.packageDigest !== deps.packageDigest) refuse('Neutral installation unavailable');
  const pkg = initial?.packageRecord?.packageDigest === deps.packageDigest ? initial.packageRecord : undefined;
  if (!pkg) refuse('Neutral package unavailable');
  // Config saves advance the inventory revision without replacing this activation.
  // assertActivation owns stop/restart invalidation; package and lifecycle fences remain.
  function check(current: PluginInstanceRecord | undefined, pkg: PluginPackageRecord | undefined): void {
    deps.assertActivation();
    if (
      !current ||
      current.lifecycleState !== 'installed' ||
      current.activationState !== 'enabled' ||
      current.configReadiness !== 'ready' ||
      current.packageDigest !== deps.packageDigest ||
      pkg?.packageState !== 'installed'
    )
      refuse('Neutral installation or capability is no longer current');
  }
  async function current(): Promise<void> {
    deps.assertActivation();
    const authority = await deps.inventory.readAuthority(deps.pluginInstanceId);
    check(
      authority?.instance,
      authority?.packageRecord?.packageDigest === deps.packageDigest ? authority.packageRecord : undefined,
    );
  }
  const declares = (id: string) =>
    pkg.manifest?.features.some((feature) =>
      feature.resources?.some((resource) => resource.type === 'host-capability' && resource.id === id),
    );
  const collective = pkg.pluginId === 'official.collective-connector' && instance.pluginId === pkg.pluginId;
  const storage = pkg.pluginId === 'official.storage-governance' && instance.pluginId === pkg.pluginId;
  const conversationStorage = storage ? conversationStorageFor(deps, current) : undefined;
  return Object.freeze({
    ...(pkg.pluginId === 'official.usage-lens' && instance.pluginId === pkg.pluginId && deps.usage
      ? { usage: deps.usage(current) }
      : {}),
    ...(storage && deps.worktreeRetention
      ? { worktreeRetention: deps.worktreeRetention(deps.pluginInstanceId, current) }
      : {}),
    ...(conversationStorage ? { conversationStorage } : {}),
    ...(deps.ownerChat ? { ownerChat: deps.ownerChat(current) } : {}),
    ...(deps.runtimeInfo
      ? {
          runtimeInfo: {
            async get() {
              await current();
              const owner = currentPluginOwnerRequestContext(deps.pluginInstanceId);
              if (!owner?.requestIdentity) throw new Error('Runtime information requires an owner request');
              await owner.assertCurrent();
              const { version, platform, architecture, nodeVersion, projectRoot, logDirectory } = deps.runtimeInfo!();
              return { version, platform, architecture, nodeVersion, projectRoot, logDirectory };
            },
          },
        }
      : {}),
    ...(deps.memberSessions ? { memberSessions: deps.memberSessions(current) } : {}),
    ...(deps.memberRuns ? { memberRuns: deps.memberRuns(pkg, current) } : {}),
    ...(deps.managedThreads ? { managedThreads: deps.managedThreads(pkg, current) } : {}),
    ...(deps.documentEncoder ? { documentEncoder: deps.documentEncoder(pkg, current) } : {}),
    ...(deps.triggerSchedule &&
    deps.workspaceOwnerUserId &&
    pkg.manifest?.contributions?.some(({ type }) => type === 'schedule')
      ? {
          schedules: createPluginSchedules({
            pluginInstanceId: deps.pluginInstanceId,
            ownerUserId: deps.workspaceOwnerUserId,
            assertCurrent: current,
            trigger: deps.triggerSchedule,
          }),
        }
      : {}),
    ...(deps.isolatedText && declares('isolated-text')
      ? {
          isolatedText: createPluginIsolatedTextHost({
            services: deps.isolatedText,
            assertCurrent: current,
            activationSignal: deps.activationSignal,
          }),
        }
      : {}),
    ...(deps.workspaceOwnerUserId && declares('workspace-text')
      ? {
          workspaceRead: createPluginWorkspaceTextHost({
            pluginInstanceId: deps.pluginInstanceId,
            ownerUserId: deps.workspaceOwnerUserId,
            assertCurrent: current,
          }),
        }
      : {}),
    ...(collective && deps.collectiveMaterialSource
      ? {
          collectiveMaterialSource: createCollectiveMaterialSourceProxy({
            owner: () => deps.collectiveMaterialSource?.current,
            assertCurrent: () => current(),
            ...(deps.activationSignal ? { signal: deps.activationSignal } : {}),
          }),
        }
      : {}),
    members: createPluginMembersHost({ services: deps.members, assertCurrent: current }),
    ...(collective && deps.collectiveArtifactOwner
      ? {
          collectiveArtifactOwner: createCollectiveArtifactOwnerProxy({
            owner: () => deps.collectiveArtifactOwner?.current,
            retainedMedia: () => deps.collectiveArtifactOwner?.retainedMedia,
            pluginInstanceId: deps.pluginInstanceId,
            assertCurrent: () => current(),
            ...(deps.activationSignal ? { signal: deps.activationSignal } : {}),
          }),
        }
      : {}),
  });
}

function conversationStorageFor(deps: Deps, assertCurrent: () => Promise<void>) {
  const read = deps.conversationStorage;
  const ownerUserId = deps.conversationStorageOwnerUserId;
  const lifecycle = deps.threadStorageLifecycle;
  if (!read || !ownerUserId) return undefined;
  const lease = randomUUID();
  let scan: StorageRead = { state: 'idle' };
  let controller: AbortController | undefined;
  let jobId: string | undefined;
  async function authorize(method: 'GET' | 'POST', path = 'scan') {
    const owner = currentPluginOwnerRequestContext(deps.pluginInstanceId);
    if (
      !owner ||
      owner.userId !== ownerUserId ||
      owner.requestIdentity?.method !== method ||
      owner.requestIdentity.declaredPath !== path ||
      owner.requestIdentity.path !== path
    ) {
      refuse('Conversation storage requires an authenticated owner scan request');
    }
    await assertCurrent();
    await owner.assertCurrent();
    return owner;
  }
  const begin = async () => {
    await authorize('POST');
    if (scan.state === 'running' && jobId) return jobId;
    jobId = randomUUID();
    scan = { state: 'running' };
    controller = new AbortController();
    const signal = deps.activationSignal
      ? AbortSignal.any([deps.activationSignal, controller.signal])
      : controller.signal;
    void withoutPluginOwnerRequestContext(async () => {
      const sources = await read(signal);
      signal.throwIfAborted();
      await assertCurrent();
      return sources;
    }).then(
      (sources) => {
        if (!signal.aborted) scan = { state: 'ready', sources };
      },
      () => {
        if (!signal.aborted) scan = { state: 'error' };
      },
    );
    return jobId;
  };
  return Object.freeze({
    ...(lifecycle
      ? {
          async lifecycle(raw: string) {
            const owner = await authorize('POST', 'conversation-lifecycle');
            if (
              owner.requestIdentity?.contributionId !== 'storage-governance.conversation-lifecycle' ||
              typeof raw !== 'string' ||
              Buffer.byteLength(raw) > 4096 ||
              createHash('sha256').update(raw).digest('hex') !== owner.requestIdentity.bodyDigest
            ) {
              return { reason: 'invalid-request' };
            }
            return lifecycle(JSON.parse(raw), {
              owner: owner.userId,
              instanceId: deps.pluginInstanceId,
              lease,
              async assertCurrent() {
                await assertCurrent();
                await owner.assertCurrent();
              },
            });
          },
        }
      : {}),
    async startRead() {
      const owner = await authorize('POST');
      const sources = await read(owner.signal);
      await owner.assertCurrent();
      await assertCurrent();
      return sources;
    },
    async beginRead() {
      await begin();
      return { state: 'running' as const };
    },
    async getRead() {
      await authorize('GET');
      return scan;
    },
    async registration() {
      await authorize('GET', 'overview');
      return read.registration ?? [];
    },
    beginJob: begin,
    async getJob(id: string) {
      await assertCurrent();
      if (!id || id !== jobId) refuse('Conversation storage job no longer exists');
      return scan;
    },
    async cancelRead() {
      await authorize('POST');
      controller?.abort();
      controller = undefined;
      jobId = undefined;
      scan = { state: 'idle' };
    },
  });
}
