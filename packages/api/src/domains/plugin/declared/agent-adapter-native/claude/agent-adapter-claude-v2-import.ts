import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, lstat, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  catRegistry,
  humanSessionFirstLine,
  isLocalSessionId,
  LOCAL_SESSION_CANDIDATE_LIMIT,
  type SessionRecord,
} from '@cat-cafe/shared';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { resolveClaudeLocalHistoryRoot } from '../../../../../routes/local-session-readers.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { createWindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import type {
  captureImportedSessionBinding,
  ImportedSessionPreparation,
} from '../../../../cats/services/agents/invocation/import-execution-boundary.js';
import { readClaudeRecentSessionIndex } from '../../../../cats/services/session/import/ClaudeRecentSessionIndex.js';
import { readClaudeSdkSessionInfo } from '../../../../cats/services/session/import/ClaudeSdkHistory.js';
import { claudeSessionTranscriptPath } from '../../../../cats/services/session/import/claude-transcript-path.js';
import {
  type ClaudeInspectedLocalSession,
  claudeInspectedTranscript,
  hasClaudeRegisteredSessionWriter,
  hasClaudeSessionWriter,
} from '../../../../cats/services/session/import/LocalSessionInspection.js';
import type {
  AgentService,
  LocalSessionList,
  LocalSessionMetadata,
  LocalSessionReadInput,
  ProviderNativeControlScope,
} from '../../../../cats/services/types.js';
import { matchesRuntimeOfficialAgentProvider } from '../../agent-adapter-official-clients.js';
import { prepareClaudeNativeProfileLease } from './agent-adapter-claude-native-profile.js';
import {
  assertClaudeV2ImportRoleCurrent,
  claudeV2CanaryRoleRef,
  hasClaudeSdkBinding,
  prepareClaudeV2ImportDestination,
} from './agent-adapter-claude-v2-process.js';

const copyScript = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $source = [IO.File]::Open($env:CLOWDER_CLAUDE_IMPORT_SOURCE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
  '} catch {',
  '  $cause = $_.Exception.GetBaseException()',
  '  if ($cause -is [IO.IOException] -and ($cause.HResult -band 0xffff) -eq 32) { exit 32 }',
  '  throw',
  '}',
  'try {',
  '  $target = [IO.File]::Open($env:CLOWDER_CLAUDE_IMPORT_STAGING, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)',
  '  try { $source.CopyTo($target); $target.Flush($true) } finally { $target.Dispose() }',
  '} finally { $source.Dispose() }',
].join('\n');
const execFileAsync = promisify(execFile);

function activeWriter(): never {
  throw Object.assign(new Error('This session is running in Claude Code'), { code: 'SESSION_ACTIVE_WRITER' });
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
export async function publishClaudeV2Snapshot(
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
        env: { ...process.env, CLOWDER_CLAUDE_IMPORT_SOURCE: source, CLOWDER_CLAUDE_IMPORT_STAGING: staging },
        timeout: 30_000,
        maxBuffer: 65_536,
        windowsHide: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (Number(error.code) === 32) activeWriter();
        throw new Error('Could not snapshot the original Claude transcript');
      });
    } else {
      await copyFile(source, staging).catch(() => {
        throw new Error('Could not snapshot the original Claude transcript');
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

type ImportBinding = Awaited<ReturnType<typeof captureImportedSessionBinding>>;

/** Called only during the owner-authorized F322 bind request, never from normal resume. */
export async function prepareClaudeV2LocalImport(
  binding: ImportBinding,
  metadata: LocalSessionMetadata,
  readCurrentImplementation: () => ImportBinding['implementation'],
): Promise<ImportedSessionPreparation> {
  const { catConfig, executionAccount, executionPreferences, implementation, workspace, projectRoot } = binding;
  const boundary = binding.hostExecutionBoundary;
  if (metadata.clientId !== 'anthropic' || !catConfig || !hasClaudeSdkBinding(catConfig)) return boundary;
  const { sessionId } = metadata;
  const inspected = (metadata as Partial<ClaudeInspectedLocalSession>)[claudeInspectedTranscript];
  const cwd = workspace.workingDirectory;
  const model = executionPreferences?.model;
  if (
    !implementation ||
    !matchesRuntimeOfficialAgentProvider(implementation.key, claudeV2CanaryRoleRef) ||
    !matchesRuntimeOfficialAgentProvider(boundary.implementationKey, claudeV2CanaryRoleRef) ||
    !executionAccount ||
    boundary.accountRef !== executionAccount.accountRef ||
    !cwd ||
    !model ||
    !inspected ||
    !isLocalSessionId('anthropic', sessionId)
  )
    throw new Error('Claude import has no admitted execution scope');
  const physicalCwd = await realpath(cwd);
  if (
    !pathsEqual(await realpath(metadata.projectPath), physicalCwd) ||
    !pathsEqual(await realpath(inspected.cwd), physicalCwd)
  )
    throw new Error('Claude import workspace changed');
  const legacyRoot = await realpath(inspected.root);
  const source = claudeSessionTranscriptPath(legacyRoot, inspected.cwd, sessionId);
  const identity = await sourceIdentity(source);

  return {
    boundary,
    async prepareNativeHistory(record: SessionRecord, assertOwner: () => Promise<void>) {
      if (record.catId !== catConfig.id || record.cliSessionId !== sessionId)
        throw new Error('Claude import no longer owns the selected native session');
      const scope = {
        catId: catConfig.id,
        durableSessionId: record.id,
        invocationId: record.id,
        projectRoot,
        cwd,
        executionAccount,
        model,
        resumeNativeSessionId: sessionId,
        unsupportedFeatures: false,
      };
      const assertCurrent = async () => {
        await assertOwner();
        const current = readCurrentImplementation();
        if (current?.key !== implementation.key || current.generation !== implementation.generation)
          throw new Error('Claude import session adapter changed');
        assertClaudeV2ImportRoleCurrent(scope);
        if (!pathsEqual(await realpath(cwd), physicalCwd) || !pathsEqual(await realpath(inspected.cwd), physicalCwd))
          throw new Error('Claude import workspace changed');
      };
      await assertCurrent();
      if (await hasClaudeRegisteredSessionWriter(legacyRoot, sessionId)) activeWriter();
      if ((await sourceIdentity(source)) !== identity) throw new Error('Original transcript changed');
      const destination = await prepareClaudeV2ImportDestination(scope, physicalCwd, sessionId);
      const existing =
        record.externalImport?.cliSessionId === sessionId &&
        record.externalImport.clientId === 'anthropic' &&
        pathsEqual(record.externalImport.projectPath, physicalCwd);
      await publishClaudeV2Snapshot(
        source,
        destination,
        async () => {
          if ((await sourceIdentity(source)) !== identity) throw new Error('Original transcript changed');
          await assertCurrent();
        },
        existing ? 'appended' : 'exact',
      );
    },
  };
}

export function grantClaudeLocalSessions(catId: string, scope: LocalSessionReadInput) {
  const config = catRegistry.tryGet(catId)?.config;
  if (config?.clientId !== 'anthropic' || (config.carrier !== 'sdk' && config.carrier !== 'cli'))
    throw new Error('Claude local history is outside the selected member');
  const root = resolveClaudeLocalHistoryRoot({ ...config, carrier: 'cli' }, scope.account);
  return {
    async list(limit: number, signal: AbortSignal): Promise<LocalSessionList> {
      signal.throwIfAborted();
      if (!Number.isInteger(limit) || limit < 1 || limit > LOCAL_SESSION_CANDIDATE_LIMIT)
        throw new Error('Invalid recent-session limit');
      return root ? readClaudeRecentSessionIndex(limit, root) : { sessions: [], limited: false };
    },
    async inspect(sessionId: string, signal: AbortSignal): Promise<LocalSessionMetadata> {
      if (!root || !isLocalSessionId('anthropic', sessionId)) throw new Error('Claude local session is unavailable');
      const info = await readClaudeSdkSessionInfo(
        root,
        sessionId,
        AbortSignal.any([signal, AbortSignal.timeout(scope.timeoutMs)]),
      );
      if (info?.sessionId !== sessionId || !info.cwd || !isAbsolute(info.cwd))
        throw new Error('The original Claude Code session metadata is unavailable');
      const path = claudeSessionTranscriptPath(root, info.cwd, sessionId);
      if ((await hasClaudeRegisteredSessionWriter(root, sessionId)) || (await hasClaudeSessionWriter(path)))
        activeWriter();
      signal.throwIfAborted();
      return {
        sessionId,
        clientId: 'anthropic',
        projectPath: info.cwd,
        firstPrompt: humanSessionFirstLine(info.firstPrompt ?? ''),
        lastActivityAt: info.lastModified,
        turnCount: null,
      };
    },
  };
}

export function selectClaudeNativeControlSource(
  catId: string,
  owner: string,
  sessionId: string,
  scope?: ProviderNativeControlScope,
) {
  const role = catRegistry.tryGet(catId)?.config;
  const boundary = scope?.source.hostExecutionBoundary;
  const cwd = scope?.source.workingDirectory;
  if (
    !role ||
    !hasClaudeSdkBinding(role) ||
    !usesNativeToolConfiguration(role) ||
    !isCatAvailable(role.id) ||
    role.executionApproval === 'ask_user' ||
    scope?.userId !== owner ||
    boundary?.clientId !== 'anthropic' ||
    boundary.accountRef !== null ||
    !matchesRuntimeOfficialAgentProvider(boundary.implementationKey, claudeV2CanaryRoleRef) ||
    !cwd ||
    !isAbsolute(cwd) ||
    !pathsEqual(cwd, boundary.workspaceRoot) ||
    !isLocalSessionId('anthropic', sessionId)
  )
    return;
  const projectRoot = resolveActiveProjectRoot();
  const configRoot = resolveClaudeLocalHistoryRoot({ ...role, carrier: 'cli' }, undefined);
  const assertCurrent = () => {
    if (
      !pathsEqual(resolveActiveProjectRoot(), projectRoot) ||
      !isCatAvailable(role.id) ||
      !isDeepStrictEqual(catRegistry.tryGet(catId)?.config, role) ||
      configRoot !== resolveClaudeLocalHistoryRoot({ ...role, carrier: 'cli' }, undefined)
    )
      throw new Error('Claude native control member changed');
  };
  return { role, cwd, projectRoot, configRoot, assertCurrent };
}
export function claudeNativeForkFor(catId: string, owner: string): AgentService['requestNativeFork'] {
  if (process.platform !== 'win32') return;
  return async ({ sessionId, invocationId, timeoutMs, scope }) => {
    const selected = selectClaudeNativeControlSource(catId, owner, sessionId, scope);
    const targetCwd = scope?.target.workingDirectory;
    if (!scope || !selected || !targetCwd || !isAbsolute(targetCwd) || !pathsEqual(selected.cwd, targetCwd))
      throw new Error('Claude native fork is unavailable for the selected session');
    const { role, cwd, projectRoot, configRoot, assertCurrent } = selected;
    const signal = AbortSignal.timeout(timeoutMs);
    const job = await createWindowsProviderHostScope({
      execution: {
        executionId: invocationId,
        invocationId,
        catId,
        threadId: scope.source.threadId,
        userId: owner,
      },
    });
    let forkedRuntimeSessionId: string;
    let jobsRetired: boolean;
    try {
      const lease = await prepareClaudeNativeProfileLease(
        {
          invocationId,
          durableSessionId: scope.source.durableSessionId,
          owner,
          projectRoot,
          cwd,
          model: role.defaultModel,
          command: role.cli?.command,
          configRoot,
          permissionMode: 'bypassPermissions',
          mcpServerNames: [],
          resumeNativeSessionId: sessionId,
          assertCurrent,
        },
        job,
        signal,
      );
      if (!lease.ok) throw new Error('Claude native fork source ownership is unavailable');
      forkedRuntimeSessionId = await lease.forkNative(scope.target);
    } finally {
      jobsRetired = await job.close();
      if (jobsRetired) job.clearEvidence();
    }
    if (!jobsRetired) throw new Error('Claude native fork authentication jobs are still retiring');
    return {
      source: 'claude_sdk',
      sourceRuntimeSessionId: sessionId,
      forkedRuntimeSessionId,
      observedAt: Date.now(),
    };
  };
}
