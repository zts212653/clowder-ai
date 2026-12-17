import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, lstat, open, opendir, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { type CatConfig, catRegistry, type SessionRecord } from '@cat-cafe/shared';
import type { AgentAdapterEntry } from '@clowder-ai/agent-contract';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { freezeExecutionAccountBinding } from '../../../../cats/services/agents/invocation/execution-account-binding.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../../../cats/services/agents/invocation/import-execution-boundary.js';
import type { LocalSessionMetadata, LocalSessionReadInput } from '../../../../cats/services/types.js';
import { ensureAgentProfileDirectory } from '../agent-file-resources.js';
import { agentProfileKey, openAgentNativeProfile } from '../launch/agent-launch-gatekeeper.js';

const copyScript = [
  "$ErrorActionPreference = 'Stop'",
  '$coordinator = $null; $writer = $null; $source = $null',
  'try {',
  '  if ($env:AGENT_HISTORY_COORDINATOR) {',
  '    $coordinator = [IO.File]::Open($env:AGENT_HISTORY_COORDINATOR, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
  '    $coordinator.Lock(0, 1)',
  '    try {',
  '      $writer = [IO.File]::Open($env:AGENT_HISTORY_WRITER, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
  '    } catch {',
  '      if ($_.Exception.GetBaseException() -isnot [IO.FileNotFoundException]) { throw }',
  '    }',
  '    if ($writer) { $writer.Lock(0, 1) }',
  '  }',
  '  $source = [IO.File]::Open($env:AGENT_HISTORY_IMPORT_SOURCE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
  '  if ($env:AGENT_HISTORY_IMPORT_STAGING) {',
  '    $target = [IO.File]::Open($env:AGENT_HISTORY_IMPORT_STAGING, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)',
  '    try { $source.CopyTo($target); $target.Flush($true) } finally { $target.Dispose() }',
  '  }',
  '} catch {',
  '  $cause = $_.Exception.GetBaseException()',
  '  if ($cause -is [IO.IOException] -and ($cause.HResult -band 0xffff) -in 32, 33) { exit 32 }',
  '  throw',
  '} finally {',
  '  if ($source) { $source.Dispose() }',
  '  if ($writer) { $writer.Dispose() }',
  '  if ($coordinator) { $coordinator.Dispose() }',
  '}',
].join('\n');
const execFileAsync = promisify(execFile);

function activeWriter(): never {
  throw Object.assign(new Error('The native session is still being written'), { code: 'SESSION_ACTIVE_WRITER' });
}

async function physicalHistoryFile(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || !pathsEqual(await realpath(path), path)) throw new Error('Transcript path is unsafe');
  return {
    identity: [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join('/'),
    lastActivityAt: Number(entry.mtimeMs),
  };
}

const sourceIdentity = async (path: string) => (await physicalHistoryFile(path)).identity;

type NativeHistoryLocks = { coordinator: string; writer: string };

export async function readAgentHistorySnapshot(source: string, staging?: string, locks?: NativeHistoryLocks) {
  if (process.platform !== 'win32') {
    if (!staging || locks) throw new Error('Native history writer locks are unavailable');
    return copyFile(source, staging).catch(() => {
      throw new Error('Could not snapshot the original native transcript');
    });
  }
  if (locks) {
    await sourceIdentity(locks.coordinator);
    await sourceIdentity(locks.writer).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', copyScript], {
    env: {
      SystemRoot: systemRoot,
      AGENT_HISTORY_IMPORT_SOURCE: source,
      ...(staging && { AGENT_HISTORY_IMPORT_STAGING: staging }),
      ...(locks && { AGENT_HISTORY_COORDINATOR: locks.coordinator, AGENT_HISTORY_WRITER: locks.writer }),
    },
    timeout: staging ? 30_000 : 8_000,
    maxBuffer: 65_536,
    windowsHide: true,
  }).catch((error: NodeJS.ErrnoException) => {
    if (Number(error.code) === 32) activeWriter();
    throw new Error('Could not snapshot the original native transcript');
  });
}

async function verifyExistingSnapshot(staging: string, destination: string, allowAppendedTurns: boolean) {
  const identity = await sourceIdentity(destination);
  const length = (await lstat(staging)).size;
  const destinationSize = (await lstat(destination)).size;
  if (length === 0 || destinationSize < length || (!allowAppendedTurns && destinationSize !== length))
    throw new Error('Existing private session does not match the authorized snapshot');
  const digest = async (path: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { end: length - 1 })) hash.update(chunk);
    return hash.digest('hex');
  };
  const [source, target] = await Promise.all([digest(staging), digest(destination)]);
  if (source !== target || (await sourceIdentity(destination)) !== identity)
    throw new Error('Existing private session does not match the authorized snapshot');
}

/** Copy through a read handle that disallows writes and deletes, then publish without replacing a destination. */
export async function publishAgentHistorySnapshot(
  source: string,
  destination: string,
  assertCurrent: () => Promise<void>,
  existing?: 'exact' | 'appended',
  options?: { locks?: NativeHistoryLocks; validateSnapshot?: (staging: string) => Promise<void> },
) {
  const staging = join(dirname(destination), `.clowder-import-${randomUUID()}.tmp`);
  try {
    await readAgentHistorySnapshot(source, staging, options?.locks);
    await options?.validateSnapshot?.(staging);
    await assertCurrent();
    if (existing === 'appended') {
      await verifyExistingSnapshot(staging, destination, true);
      await assertCurrent();
      return;
    }
    // A link on the same filesystem creates the final name atomically and fails if it exists.
    await link(staging, destination).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST' || !existing) throw error;
      await verifyExistingSnapshot(staging, destination, false);
      await assertCurrent();
    });
  } finally {
    await unlink(staging).catch(() => {});
  }
}

type Entry = Extract<AgentAdapterEntry, { clientId: string }>;
type LegacyHistoryLayout = NonNullable<Entry['legacyHistoryLayout']>;

export type InspectHistorySnapshot = (input: {
  sessionId: string;
  cwd: string;
  historySnapshot: NonNullable<LocalSessionReadInput['historySnapshot']>;
  historySnapshotProfileHome?: string;
}) => Promise<LocalSessionMetadata>;

function legacyHistoryCoordinates(root: string, sessionId: string, layout: LegacyHistoryLayout) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId))
    throw new Error('Legacy UUIDv7 session cannot be inspected');
  const date = new Date(Number.parseInt(sessionId.slice(0, 8) + sessionId.slice(9, 13), 16));
  date.setUTCHours(0, 0, 0, 0);
  // A writer may use its local date even though the UUID timestamp is UTC.
  const days = [-1, 0, 1]
    .map((offset) => new Date(date.getTime() + offset * 86_400_000).toISOString().slice(0, 10))
    .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day))
    .map((day) => join(root, layout.directory, ...day.split('-')));
  const pattern = layout.fileName
    .replaceAll('.', '\\.')
    .replace('{timestamp}', '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}')
    .replace('{session}', sessionId);
  return {
    days,
    filename: new RegExp(`^${pattern}$`, 'i'),
    locks: {
      coordinator: join(root, layout.coordinator),
      writer: join(root, layout.writer.replace('{session}', sessionId)),
    },
  };
}

async function inspectSnapshot(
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
    throw new Error('Native transcript has a different session, provider or workspace');
  return { ...metadata, projectPath: cwd };
}

export const inspectedLegacyHistorySource = Symbol('inspectedLegacyHistorySource');

export async function inspectLegacyHistory(
  scope: { cwd: string; legacyHome: string },
  layout: LegacyHistoryLayout,
  sessionId: string,
  inspect: InspectHistorySnapshot,
) {
  const { cwd, legacyHome } = scope;
  const { days, filename, locks } = legacyHistoryCoordinates(legacyHome, sessionId, layout);
  const cap = AbortSignal.timeout(3_000);
  let source: string | undefined;
  let inspectedEntries = 0;
  for (const path of days) {
    const canonical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!canonical) continue;
    if (!pathsEqual(canonical, path)) throw new Error('Unsafe legacy session directory');
    for await (const entry of await opendir(canonical)) {
      cap.throwIfAborted();
      if (++inspectedEntries > 10_000) throw new Error('Native session lookup exceeded its budget');
      if (!filename.test(entry.name)) continue;
      if (source) throw new Error('The original native session path is ambiguous');
      source = join(path, entry.name);
    }
  }
  if (!source) throw new Error('The original native transcript was not found');
  const before = await physicalHistoryFile(source);
  await readAgentHistorySnapshot(source, undefined, locks);
  const metadata = await inspectSnapshot(source, sessionId, cwd, before.lastActivityAt, inspect);
  if ((await sourceIdentity(source)) !== before.identity) throw new Error('Original native transcript changed');
  return { ...metadata, [inspectedLegacyHistorySource]: { path: source, layout } };
}

export type LegacyHistorySource = { path: string; layout: LegacyHistoryLayout };

export async function prepareLegacyHistoryImport(input: {
  sessionId: string;
  source: LegacyHistorySource;
  ready: boolean;
  readScope(): Promise<{
    cwd: string;
    legacyHome: string;
    identity: readonly string[];
    settings: Record<string, unknown>;
  }>;
  profile: NonNullable<Parameters<typeof openAgentNativeProfile>[1]>;
  assertOwner(): Promise<void>;
  inspect: InspectHistorySnapshot;
}) {
  const { sessionId, source, readScope } = input;
  const { cwd, legacyHome, identity, settings } = await readScope();
  const { days, filename, locks } = legacyHistoryCoordinates(legacyHome, sessionId, source.layout);
  const sourceDay = dirname(source.path);
  const name = source.path.slice(sourceDay.length + 1);
  if (!isAbsolute(source.path) || !days.some((day) => pathsEqual(day, sourceDay)) || !filename.test(name))
    throw new Error('Transcript is outside the selected legacy account state');
  const scopeKey = agentProfileKey(identity);
  const assertCurrent = async () => {
    await input.assertOwner();
    const current = await readScope();
    if (
      !pathsEqual(current.cwd, cwd) ||
      agentProfileKey(current.identity) !== scopeKey ||
      !pathsEqual(current.legacyHome, legacyHome)
    )
      throw new Error('Native history import account or workspace changed');
  };
  await assertCurrent();
  const original = await physicalHistoryFile(source.path);
  const home = await openAgentNativeProfile(identity, input.profile);
  const dayDirectory = await ensureAgentProfileDirectory(home, relative(legacyHome, sourceDay).split(sep).join('/'));
  const destination = join(dayDirectory, name);
  await publishAgentHistorySnapshot(source.path, destination, assertCurrent, input.ready ? 'appended' : 'exact', {
    locks,
    async validateSnapshot(staging) {
      await inspectSnapshot(staging, sessionId, cwd, original.lastActivityAt, input.inspect, { home, settings });
      if ((await sourceIdentity(source.path)) !== original.identity)
        throw new Error('Original native transcript changed');
    },
  });
  await assertCurrent();
  return destination;
}

type ImportBinding = Awaited<ReturnType<typeof captureImportedSessionBinding>>;
const nativeHistoryFile = Symbol('nativeHistoryFile');

type NativeHistoryFile = {
  implementationKey: string;
  roleId: string;
  source: string;
  relativeFile: string;
  identity: string;
  layout: NonNullable<NonNullable<Entry['legacyAccountProfiles']>['api_key']>;
  policy: NonNullable<Entry['nativeHistorySnapshot']>;
  assertActive(): Promise<void>;
};

export async function captureDeclaredHistoryFile(
  session: LocalSessionMetadata,
  relativeFile: string,
  entry: Entry,
  implementationKey: string,
  roleId: string,
  assertActive: () => Promise<void>,
): Promise<LocalSessionMetadata> {
  const policy = entry.nativeHistorySnapshot;
  const layout = policy && entry.legacyAccountProfiles?.[policy.accountType];
  if (!policy || !layout) throw new Error('Agent native history storage is unavailable');
  const path =
    (policy.home.overrideEnv && process.env[policy.home.overrideEnv]) || join(homedir(), policy.home.directory);
  if (!isAbsolute(path) || !pathsEqual(path, await realpath(path)))
    throw new Error('Agent native history root is unsafe');
  const source = join(path, relativeFile);
  const identity = await sourceIdentity(source);
  const located: LocalSessionMetadata & { [nativeHistoryFile]: NativeHistoryFile } = {
    ...session,
    [nativeHistoryFile]: { implementationKey, roleId, source, relativeFile, identity, layout, policy, assertActive },
  };
  return located;
}

export function nativeHistoryImportIssue(
  policy: NativeHistoryFile['policy'],
  role: Pick<CatConfig, 'configurationSource' | 'mcpSupport'>,
  authType: string | undefined,
) {
  if (
    role.configurationSource === 'managed_account' &&
    authType === policy.accountType &&
    (!policy.requiresMcpDisabled || role.mcpSupport === false)
  )
    return;
  const account = policy.accountType === 'api_key' ? 'API Key' : 'OAuth';
  return `Windows 上可查看该成员的历史。要接上会话，请选择使用托管 ${account}${policy.requiresMcpDisabled ? ' 且已关闭 MCP' : ''} 的成员。`;
}

export async function prepareDeclaredHistoryImport(
  binding: ImportBinding,
  metadata: LocalSessionMetadata,
  readCurrentImplementation: () => ImportBinding['implementation'],
): Promise<ImportedSessionPreparation> {
  const source = (metadata as LocalSessionMetadata & { [nativeHistoryFile]?: NativeHistoryFile })[nativeHistoryFile];
  const boundary = binding.hostExecutionBoundary;
  if (!source) return boundary;
  const { catConfig, executionAccount, executionPreferences, implementation, projectRoot, workspace } = binding;
  const { sessionId } = metadata;
  const cwd = workspace.workingDirectory;
  if (
    !catConfig ||
    catConfig.id !== source.roleId ||
    !implementation ||
    implementation.key !== source.implementationKey ||
    boundary.implementationKey !== implementation.key ||
    !executionAccount ||
    !executionPreferences?.model ||
    boundary.accountRef !== executionAccount.accountRef ||
    !cwd ||
    nativeHistoryImportIssue(source.policy, catConfig, executionAccount.authType)
  )
    throw new Error('Native history import has no admitted execution scope');
  const physicalCwd = await realpath(cwd);
  if (!pathsEqual(await realpath(metadata.projectPath), physicalCwd))
    throw new Error('Native history import workspace changed');

  return {
    boundary,
    async prepareNativeHistory(record: SessionRecord, assertOwner: () => Promise<void>) {
      if (record.catId !== source.roleId || record.cliSessionId !== sessionId)
        throw new Error('Native history import no longer owns the selected session');
      const assertCurrent = async () => {
        await assertOwner();
        await source.assertActive();
        const current = readCurrentImplementation();
        const role = catRegistry.tryGet(source.roleId)?.config;
        if (
          current?.key !== implementation?.key ||
          current?.generation !== implementation?.generation ||
          !isCatAvailable(source.roleId) ||
          !role ||
          role.accountRef !== executionAccount.accountRef ||
          role.configurationSource !== catConfig.configurationSource ||
          role.mcpSupport !== catConfig.mcpSupport ||
          !pathsEqual(await realpath(cwd), physicalCwd) ||
          (await sourceIdentity(source.source)) !== source.identity
        )
          throw new Error('Native history import source or member changed');
        const currentAccount = freezeExecutionAccountBinding({ catId: source.roleId, catConfig: role, workspace });
        if (
          !pathsEqual(currentAccount.projectRoot, projectRoot) ||
          currentAccount.executionAccount?.accountRevision !== executionAccount.accountRevision
        )
          throw new Error('Native history import account changed');
      };
      await assertCurrent();
      const coordinates = {
        role: source.roleId,
        durableSession: record.id,
        accountRevision: executionAccount.accountRevision,
        accountEndpoint: binding.resolvedAccount?.baseUrl ?? '',
        project: projectRoot,
        workspace: physicalCwd,
      };
      const home = await openAgentNativeProfile(
        source.layout.key.map((key) => coordinates[key]),
        source.layout,
      );
      const parts = source.relativeFile.split('/');
      const directory = await ensureAgentProfileDirectory(home, parts.slice(0, -1).join('/') || '.');
      const destination = join(directory, parts.at(-1)!);
      const imported = record.externalImport;
      const existing =
        imported?.cliSessionId === sessionId &&
        imported.clientId === metadata.clientId &&
        pathsEqual(imported.projectPath, physicalCwd);
      await publishAgentHistorySnapshot(source.source, destination, assertCurrent, existing ? 'appended' : 'exact');
    },
  };
}
