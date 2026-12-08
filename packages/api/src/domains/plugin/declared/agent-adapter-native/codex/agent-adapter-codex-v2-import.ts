import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { catRegistry, isLocalSessionId } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { resolveCodexApiExecutionHome } from '../../../../../config/codex-account-launch.js';
import {
  codexGatewayLegacyProfile,
  codexGatewayProfileIdentity,
  codexGatewayProfileInput,
} from '../../../../../config/codex-execution-account.js';
import type { resolveCodexV2Gateway } from '../../../../../config/native-accounts/codex-gateway-session.js';
import { withScopedCodexControlProcess } from '../../../../../routes/local-session-readers.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type { LocalSessionMetadata, LocalSessionReadInput } from '../../../../cats/services/types.js';
import { ensureAgentProfileDirectory } from '../../agent-adapter/agent-file-resources.js';
import { agentProfileKey, openAgentNativeProfile } from '../../agent-adapter/agent-launch-gatekeeper.js';
import {
  publishAgentHistorySnapshot,
  readAgentHistorySnapshot,
} from '../../agent-adapter/declared-history-snapshot.js';

const rolloutId = (sessionId: string) =>
  new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${sessionId}\\.jsonl$`, 'i');

async function regularFile(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || !pathsEqual(await realpath(path), path)) throw new Error('Unsafe Codex rollout path');
  return {
    lastActivityAt: Number(entry.mtimeMs),
    identity: [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join('/'),
  };
}

export type InspectHistorySnapshot = (input: {
  sessionId: string;
  cwd: string;
  historySnapshot: NonNullable<LocalSessionReadInput['historySnapshot']>;
  historySnapshotProfileHome?: string;
}) => Promise<LocalSessionMetadata>;

async function inspectRollout(
  path: string,
  sessionId: string,
  cwd: string,
  lastActivityAt: number,
  inspect: InspectHistorySnapshot,
  profile?: { home: string; settings: Record<string, unknown> },
) {
  const buffer = Buffer.alloc(262_144);
  const handle = await open(path, 'r');
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0).finally(() => handle.close());
  const metadata = await inspect({
    sessionId,
    cwd,
    historySnapshot: { prefix: buffer.toString('utf8', 0, bytesRead), lastActivityAt, profile: profile?.settings },
    historySnapshotProfileHome: profile?.home,
  });
  if (!pathsEqual(await realpath(metadata.projectPath), cwd))
    throw new Error('Codex rollout has a different session, provider or workspace');
  return { ...metadata, projectPath: cwd };
}

type Gateway = ReturnType<typeof resolveCodexV2Gateway>;
type LegacyGateway = Pick<Gateway, 'workingDirectory' | 'legacyDescriptor' | 'baseUrl'>;

async function legacyCodexScope(gateway: LegacyGateway) {
  const cwd = await realpath(gateway.workingDirectory);
  const legacyHome = resolveCodexApiExecutionHome(gateway.legacyDescriptor, gateway.baseUrl, cwd, {});
  const data = await realpath(resolveCatCafeDataRoot());
  const scope = relative(join(data, 'codex-api-execution'), legacyHome).toLowerCase().split(sep);
  if (scope.length !== 2 || !/^[a-f0-9]{64}$/.test(scope[0]) || scope[1] !== '.codex')
    throw new Error('Codex rollout is outside the selected legacy account state');
  return { cwd, legacyHome };
}

function codexWriterLocks(legacyHome: string, sessionId: string) {
  const locks = join(legacyHome, 'thread-writer-locks');
  return { coordinator: join(locks, '.coordination.lock'), writer: join(locks, `${sessionId}.lock`) };
}
async function openLegacyDay(path: string) {
  const canonical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (canonical && !pathsEqual(canonical, path)) throw new Error('Unsafe legacy Codex session directory');
  if (canonical) return opendir(canonical);
}

async function locateUuidV7Rollout(legacyHome: string, sessionId: string) {
  const timestamp = Number.parseInt(sessionId.slice(0, 8) + sessionId.slice(9, 13), 16);
  const starts = new Date(timestamp);
  starts.setUTCHours(0, 0, 0, 0);
  const expectedName = rolloutId(sessionId);
  const cap = AbortSignal.timeout(3_000);
  let source: string | undefined;
  let inspectedEntries = 0;
  // The filename uses the writer's local date, while the UUID is anchored in UTC.
  for (const offset of [-1, 0, 1]) {
    const date = new Date(starts.getTime() + offset * 86_400_000).toISOString().slice(0, 10).split('-');
    const directory = join(legacyHome, 'sessions', ...date);
    const day = await openLegacyDay(directory);
    if (!day) continue;
    for await (const entry of day) {
      cap.throwIfAborted();
      if (++inspectedEntries > 10_000) throw new Error('The Codex session lookup exceeded its budget');
      if (!expectedName.test(entry.name)) continue;
      if (source) throw new Error('The original Codex session path is ambiguous');
      source = join(directory, entry.name);
    }
  }
  if (!source) throw new Error('The original Codex rollout was not found');
  return source;
}

export const codexV2InspectedLegacyRollout = Symbol('codexV2InspectedLegacyRollout');

/** An exact-ID preview for UUIDv7 custom turns. The source locator is Host-only. */
export async function inspectCodexV2LegacyLocalSession(
  gateway: LegacyGateway,
  sessionId: string,
  inspect: InspectHistorySnapshot,
) {
  if (!isLocalSessionId('openai', sessionId) || sessionId[14] !== '7')
    throw new Error('Codex legacy UUIDv7 session cannot be inspected');
  const { cwd, legacyHome } = await legacyCodexScope(gateway);
  const source = await locateUuidV7Rollout(legacyHome, sessionId);
  const before = await regularFile(source);
  await readAgentHistorySnapshot(source, undefined, codexWriterLocks(legacyHome, sessionId));
  const metadata = await inspectRollout(source, sessionId, cwd, before.lastActivityAt, inspect);
  if ((await regularFile(source)).identity !== before.identity) throw new Error('Original Codex rollout changed');
  return {
    ...metadata,
    [codexV2InspectedLegacyRollout]: source,
  } satisfies LocalSessionMetadata & { [codexV2InspectedLegacyRollout]: string };
}

/** The caller owns the F322 claim and supplies the locator from the same Host inspection. */
export async function prepareCodexV2CustomImport(input: {
  sessionId: string;
  source: string;
  ready: boolean;
  readGateway: () => Gateway;
  assertOwner: () => Promise<void>;
  inspect: InspectHistorySnapshot;
}) {
  const { sessionId, source } = input;
  if (!isLocalSessionId('openai', sessionId) || !isAbsolute(source))
    throw new Error('Codex legacy session cannot be imported');
  const gateway = input.readGateway();
  const { cwd, legacyHome } = await legacyCodexScope(gateway);
  const coordinates = relative(join(legacyHome, 'sessions'), source).split(sep);
  const [year, month, day, filename] = coordinates;
  if (
    coordinates.length !== 4 ||
    !/^\d{4}$/.test(year) ||
    !/^\d{2}$/.test(month) ||
    !/^\d{2}$/.test(day) ||
    !rolloutId(sessionId).test(filename)
  )
    throw new Error('Codex rollout is outside the selected legacy account state');
  const identity = codexGatewayProfileIdentity(cwd, gateway);
  const scopeKey = agentProfileKey(identity);
  const assertCurrent = async () => {
    await input.assertOwner();
    const current = input.readGateway();
    const physicalCwd = await realpath(current.workingDirectory);
    if (
      !pathsEqual(physicalCwd, cwd) ||
      agentProfileKey(codexGatewayProfileIdentity(physicalCwd, current)) !== scopeKey ||
      resolveCodexApiExecutionHome(current.legacyDescriptor, current.baseUrl, physicalCwd, {}) !== legacyHome
    )
      throw new Error('Codex import account or workspace changed');
  };
  await assertCurrent();
  const original = await regularFile(source);
  const home = await openAgentNativeProfile(identity, codexGatewayLegacyProfile);
  const dayDirectory = await ensureAgentProfileDirectory(home, `sessions/${year}/${month}/${day}`);
  const destination = join(dayDirectory, filename);
  await publishAgentHistorySnapshot(source, destination, assertCurrent, input.ready ? 'appended' : 'exact', {
    locks: codexWriterLocks(legacyHome, sessionId),
    async validateSnapshot(staging) {
      await inspectRollout(staging, sessionId, cwd, original.lastActivityAt, input.inspect, {
        home,
        settings: codexGatewayProfileInput(cwd, gateway, true),
      });
      if ((await regularFile(source)).identity !== original.identity) throw new Error('Original Codex rollout changed');
    },
  });
  await assertCurrent();
  return destination;
}

export function grantCodexLocalSessions(
  catId: string,
  scope: LocalSessionReadInput,
  declared: Parameters<typeof withScopedCodexControlProcess>[2],
): AgentAdapterNativeRuntime {
  const config = catRegistry.tryGet(catId)?.config;
  if (config?.clientId !== 'openai' || (config.carrier !== 'cli' && config.carrier !== 'app_server'))
    throw new Error('Codex local history is outside the selected member');
  return {
    withControlProcess: (signal, run) => withScopedCodexControlProcess(config, scope, declared, signal, run),
  };
}
