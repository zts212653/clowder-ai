import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, opendir, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { catRegistry, humanSessionFirstLine, isLocalSessionId } from '@cat-cafe/shared';
import { z } from 'zod';
import { resolveCodexApiExecutionHome } from '../../../../../config/codex-account-launch.js';
import { readCodexLocalHistory } from '../../../../../routes/local-session-readers.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import {
  inspectCodexImportSession,
  listCodexImportSessions,
} from '../../../../cats/services/agents/providers/CodexLocalSessionSource.js';
import type { LocalSessionMetadata, LocalSessionReadInput } from '../../../../cats/services/types.js';
import type { resolveCodexV2Gateway } from './agent-adapter-codex-app-server-transport.js';
import { codexV2SessionScopeKey, createPrivateCodexV2Home } from './agent-adapter-codex-v2-process.js';

const copyTranscript = [
  "$ErrorActionPreference = 'Stop'",
  '$coordinator = $null; $writer = $null; $source = $null',
  'try {',
  '  $coordinator = [IO.File]::Open($env:CLOWDER_CODEX_IMPORT_COORDINATOR, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
  '  $coordinator.Lock(0, 1)',
  '  try {',
  '    $writer = [IO.File]::Open($env:CLOWDER_CODEX_IMPORT_WRITER, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
  '  } catch {',
  '    if ($_.Exception.GetBaseException() -isnot [IO.FileNotFoundException]) { throw }',
  '  }',
  '  if ($writer) { $writer.Lock(0, 1) }',
  '  $source = [IO.File]::Open($env:CLOWDER_CODEX_IMPORT_SOURCE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
  '  if ($env:CLOWDER_CODEX_IMPORT_STAGING) {',
  '    $target = [IO.File]::Open($env:CLOWDER_CODEX_IMPORT_STAGING, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)',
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
const rolloutHeader = z.object({
  type: z.literal('session_meta'),
  payload: z.object({ id: z.string(), cwd: z.string().refine(isAbsolute), model_provider: z.literal('custom') }),
});
const userMessage = z.object({
  type: z.literal('event_msg'),
  payload: z.discriminatedUnion('type', [
    z.object({ type: z.literal('user_message'), message: z.string() }),
    z.object({
      type: z.literal('item_completed'),
      item: z.object({
        type: z.literal('UserMessage'),
        content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
      }),
    }),
  ]),
});
const rolloutId = (sessionId: string) =>
  new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${sessionId}\\.jsonl$`, 'i');

async function regularFile(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || !pathsEqual(await realpath(path), path)) throw new Error('Unsafe Codex rollout path');
  return {
    size: entry.size,
    lastActivityAt: Number(entry.mtimeMs),
    identity: [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join('/'),
  };
}

async function readRolloutHeader(path: string, sessionId: string, cwd: string) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(262_144);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const lineEnd = buffer.indexOf(10);
    if (lineEnd < 0 || lineEnd >= bytesRead) throw new Error('Codex rollout metadata is incomplete');
    const metadata = rolloutHeader.safeParse(JSON.parse(buffer.toString('utf8', 0, lineEnd)));
    if (
      !metadata.success ||
      metadata.data.payload.id !== sessionId ||
      !pathsEqual(await realpath(metadata.data.payload.cwd), cwd)
    )
      throw new Error('Codex rollout has a different session, provider or workspace');
    const lastLine = buffer.subarray(0, bytesRead).lastIndexOf(10);
    for (const line of buffer.toString('utf8', lineEnd + 1, lastLine).split('\n')) {
      if (!line.includes('"user_message"') && !line.includes('"UserMessage"')) continue;
      const message = userMessage.safeParse(JSON.parse(line));
      if (!message.success) continue;
      const payload = message.data.payload;
      const text =
        payload.type === 'user_message'
          ? payload.message
          : payload.item.content.find((item) => item.type === 'text')?.text;
      if (text) return humanSessionFirstLine(text);
    }
    return '';
  } finally {
    await handle.close();
  }
}

async function verifyPublishedSnapshot(staging: string, target: string, allowAppend: boolean) {
  const { size } = await regularFile(staging);
  const existing = await regularFile(target);
  if (size === 0n || existing.size < size || (!allowAppend && existing.size !== size))
    throw new Error('Existing Codex rollout does not match the authorized snapshot');
  const digest = async (path: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { end: Number(size) - 1 })) hash.update(chunk);
    return hash.digest('hex');
  };
  const [sourceHash, targetHash] = await Promise.all([digest(staging), digest(target)]);
  if (sourceHash !== targetHash || (await regularFile(target)).identity !== existing.identity)
    throw new Error('Existing Codex rollout does not match the authorized snapshot');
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

/** Follow the pinned Codex writer lock order without creating or mutating any source files. */
async function withNativeWriterGuard(legacyHome: string, sessionId: string, source: string, staging?: string) {
  const locks = join(legacyHome, 'thread-writer-locks');
  const coordinator = join(locks, '.coordination.lock');
  const writer = join(locks, `${sessionId}.lock`);
  await regularFile(coordinator);
  await regularFile(writer).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  await execFileAsync(
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', copyTranscript],
    {
      env: {
        SystemRoot: systemRoot,
        CLOWDER_CODEX_IMPORT_COORDINATOR: coordinator,
        CLOWDER_CODEX_IMPORT_WRITER: writer,
        CLOWDER_CODEX_IMPORT_SOURCE: source,
        ...(staging ? { CLOWDER_CODEX_IMPORT_STAGING: staging } : {}),
      },
      timeout: staging ? 30_000 : 8_000,
      maxBuffer: 65_536,
      windowsHide: true,
    },
  ).catch((error: NodeJS.ErrnoException) => {
    if (Number(error.code) === 32)
      throw Object.assign(new Error('The original Codex rollout has an active writer'), {
        code: 'SESSION_ACTIVE_WRITER',
      });
    throw new Error('Could not verify the original Codex writer');
  });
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
export async function inspectCodexV2LegacyLocalSession(gateway: LegacyGateway, sessionId: string) {
  if (!isLocalSessionId('openai', sessionId) || sessionId[14] !== '7')
    throw new Error('Codex legacy UUIDv7 session cannot be inspected');
  const { cwd, legacyHome } = await legacyCodexScope(gateway);
  const source = await locateUuidV7Rollout(legacyHome, sessionId);
  const before = await regularFile(source);
  await withNativeWriterGuard(legacyHome, sessionId, source);
  const firstPrompt = await readRolloutHeader(source, sessionId, cwd);
  if ((await regularFile(source)).identity !== before.identity) throw new Error('Original Codex rollout changed');
  return {
    sessionId,
    clientId: 'openai',
    projectPath: cwd,
    firstPrompt,
    lastActivityAt: before.lastActivityAt,
    turnCount: null,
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
  const scopeKey = codexV2SessionScopeKey(cwd, gateway);
  const assertCurrent = async () => {
    await input.assertOwner();
    const current = input.readGateway();
    const physicalCwd = await realpath(current.workingDirectory);
    if (
      !pathsEqual(physicalCwd, cwd) ||
      codexV2SessionScopeKey(physicalCwd, current) !== scopeKey ||
      resolveCodexApiExecutionHome(current.legacyDescriptor, current.baseUrl, physicalCwd, {}) !== legacyHome
    )
      throw new Error('Codex import account or workspace changed');
  };
  await assertCurrent();
  const original = await regularFile(source);
  const home = await createPrivateCodexV2Home(cwd, gateway, 'custom');
  const destination = join(home, 'sessions', ...coordinates);
  for (const dir of [
    join(home, 'sessions'),
    join(home, 'sessions', year),
    join(home, 'sessions', year, month),
    dirname(destination),
  ]) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(dir)).isDirectory() || !pathsEqual(await realpath(dir), dir))
      throw new Error('Unsafe private Codex sessions directory');
  }
  const staging = join(dirname(destination), `.clowder-import-${randomUUID()}.tmp`);
  try {
    await withNativeWriterGuard(legacyHome, sessionId, source, staging);
    await readRolloutHeader(staging, sessionId, cwd);
    if ((await regularFile(source)).identity !== original.identity) throw new Error('Original Codex rollout changed');
    await assertCurrent();
    if (input.ready) {
      await verifyPublishedSnapshot(staging, destination, true);
    } else {
      await link(staging, destination).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        await verifyPublishedSnapshot(staging, destination, false);
      });
    }
    await assertCurrent();
    return destination;
  } finally {
    await unlink(staging).catch(() => {});
  }
}

export function grantCodexLocalSessions(catId: string, scope: LocalSessionReadInput) {
  const config = catRegistry.tryGet(catId)?.config;
  if (config?.clientId !== 'openai' || (config.carrier !== 'cli' && config.carrier !== 'app_server'))
    throw new Error('Codex local history is outside the selected member');
  return {
    async list(limit: number, signal: AbortSignal) {
      signal.throwIfAborted();
      const result = await readCodexLocalHistory(config, scope, (client) => listCodexImportSessions(client, limit));
      signal.throwIfAborted();
      return result;
    },
    async inspect(sessionId: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (!isLocalSessionId('openai', sessionId)) throw new Error('Invalid Codex session ID');
      const result = await readCodexLocalHistory(config, scope, (client) =>
        inspectCodexImportSession(client, sessionId),
      );
      signal.throwIfAborted();
      return result;
    },
  };
}
