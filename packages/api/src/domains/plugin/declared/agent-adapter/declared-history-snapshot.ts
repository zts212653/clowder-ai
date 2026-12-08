import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, lstat, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { catRegistry, type SessionRecord } from '@cat-cafe/shared';
import type { AgentAdapterEntry } from '@clowder-ai/agent-contract';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../../cats/services/agents/invocation/import-execution-boundary.js';
import { freezeExecutionAccountBinding } from '../../../cats/services/agents/invocation/execution-account-binding.js';
import type { LocalSessionMetadata } from '../../../cats/services/types.js';
import { ensureAgentProfileDirectory } from './agent-file-resources.js';
import { openAgentNativeProfile } from './agent-launch-gatekeeper.js';

const copyScript = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $source = [IO.File]::Open($env:AGENT_HISTORY_IMPORT_SOURCE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
  '} catch {',
  '  $cause = $_.Exception.GetBaseException()',
  '  if ($cause -is [IO.IOException] -and ($cause.HResult -band 0xffff) -eq 32) { exit 32 }',
  '  throw',
  '}',
  'try {',
  '  $target = [IO.File]::Open($env:AGENT_HISTORY_IMPORT_STAGING, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)',
  '  try { $source.CopyTo($target); $target.Flush($true) } finally { $target.Dispose() }',
  '} finally { $source.Dispose() }',
].join('\n');
const execFileAsync = promisify(execFile);

function activeWriter(): never {
  throw Object.assign(new Error('The native session is still being written'), { code: 'SESSION_ACTIVE_WRITER' });
}

async function sourceIdentity(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || !pathsEqual(await realpath(path), path)) throw new Error('Transcript path is unsafe');
  return [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join('/');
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
) {
  const staging = join(dirname(destination), `.clowder-import-${randomUUID()}.tmp`);
  try {
    if (process.platform === 'win32') {
      const powershell = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', copyScript], {
        env: { ...process.env, AGENT_HISTORY_IMPORT_SOURCE: source, AGENT_HISTORY_IMPORT_STAGING: staging },
        timeout: 30_000,
        maxBuffer: 65_536,
        windowsHide: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (Number(error.code) === 32) activeWriter();
        throw new Error('Could not snapshot the original native transcript');
      });
    } else {
      await copyFile(source, staging).catch(() => {
        throw new Error('Could not snapshot the original native transcript');
      });
    }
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
    executionAccount.authType !== source.policy.accountType ||
    catConfig.configurationSource !== 'managed_account' ||
    (source.policy.requiresMcpDisabled && catConfig.mcpSupport !== false)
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
