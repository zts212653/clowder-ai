import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { parse as parseYaml } from 'yaml';
import { validateHostPluginManifest } from '../desktop-window-runtime/presentation-manifest.js';
import {
  archiveIdentity,
  PLUGIN_ARCHIVE_BUDGET,
  preflightPluginArchive,
  type scanVerifiedConsoleArchive,
} from './archive-preflight.js';
import {
  archiveMembers,
  type PluginManifestValidator,
  sealArchive,
  validateArchiveMemberTypes,
  verifyArchiveDigest,
} from './package-staging.js';
import { ExternalPluginRuntimeError, type VerifiedPluginConsoleFiles, type VerifiedPluginStaticFile } from './types.js';

const exec = promisify(execFile);
const STATIC_FILE_BYTES = 1024 * 1024;

function invalid(message: string): never {
  throw new ExternalPluginRuntimeError('PACKAGE_AUTHORITY_MISMATCH', message);
}

function memberName(members: readonly string[], relativePath: string): string | undefined {
  if (
    !relativePath ||
    isAbsolute(relativePath) ||
    relativePath.includes('\\') ||
    relativePath.split('/').includes('..') ||
    [...relativePath].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    invalid('static package file must stay inside the package');
  const wanted = posix.normalize(`package/${relativePath}`);
  if (!wanted.startsWith('package/')) invalid('static package file escapes the package');
  const matches = members.filter((member) => posix.normalize(member.replace(/\/$/u, '')) === wanted);
  if (matches.length > 1) invalid('static package file has ambiguous duplicate members');
  const found = matches[0];
  if (found?.endsWith('/')) invalid('static package file is a directory');
  return found;
}

interface StaticArchiveInput {
  readonly artifactRoot: string;
  readonly packagesRoot: string;
  readonly packageDigest: string;
  readonly validateManifest?: PluginManifestValidator;
}

function readStaticManifest(input: StaticArchiveInput, name: string, bytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value: unknown = name.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  const validation = (input.validateManifest ?? validateHostPluginManifest)(value);
  if (!validation.valid) invalid('static package manifest fails the published contract');
  return { manifest: structuredClone(value) as typeof validation.manifest, validated: validation.manifest };
}

async function readSealedStaticArchive<T>(
  input: StaticArchiveInput,
  read: (archive: string, stage: string, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  await mkdir(input.packagesRoot, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(resolve(input.packagesRoot, '.static-assets-'));
  const archive = resolve(stage, 'package.tgz');
  const signal = AbortSignal.timeout(PLUGIN_ARCHIVE_BUDGET.deadlineMs);
  try {
    await sealArchive(resolve(input.artifactRoot, 'package.tgz'), archive, signal);
    await verifyArchiveDigest(archive, input.packageDigest);
    const identity = await archiveIdentity(archive);
    const result = await read(archive, stage, signal);
    await verifyArchiveDigest(archive, input.packageDigest);
    if ((await archiveIdentity(archive)) !== identity) invalid('sealed static archive changed during read');
    return result;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/** Read inert static bytes without extracting or granting authority to an executable tree. */
export async function readVerifiedPackageStaticFile(
  input: StaticArchiveInput & {
    readonly tarBin: string;
    readonly selectFile: (manifest: PluginManifest) => string;
  },
): Promise<VerifiedPluginStaticFile> {
  return readSealedStaticArchive(input, async (archive, stage, signal) => {
    await preflightPluginArchive(archive, signal);
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' };
    const options = { cwd: stage, env, signal, timeout: PLUGIN_ARCHIVE_BUDGET.deadlineMs, windowsHide: true };
    const listings = ['-tzf', '-tvzf'].map((flag) =>
      exec(input.tarBin, [flag, 'package.tgz'], {
        ...options,
        maxBuffer: 8 * 1024 * 1024,
      }),
    );
    const [list, verbose] = await Promise.all(listings).catch(async (error) => {
      await Promise.allSettled(listings);
      throw error;
    });
    const members = archiveMembers(list.stdout);
    validateArchiveMemberTypes(verbose.stdout, members.length);
    const extract = async (member: string) =>
      (
        await exec(input.tarBin, ['-xOzf', 'package.tgz', '--', member], {
          ...options,
          encoding: 'buffer',
          maxBuffer: STATIC_FILE_BYTES,
        })
      ).stdout;
    const manifestMember = memberName(members, 'plugin.yaml') ?? memberName(members, 'manifest.json');
    if (!manifestMember) invalid('package has no canonical manifest');
    const { manifest, validated } = readStaticManifest(input, manifestMember, await extract(manifestMember));
    const selected = memberName(members, input.selectFile(validated));
    const bytes = selected === undefined ? undefined : await extract(selected);
    return { manifest, bytes };
  });
}

export async function readVerifiedPackageConsoleFiles(input: StaticArchiveInput): Promise<VerifiedPluginConsoleFiles> {
  type Scan = Awaited<ReturnType<typeof scanVerifiedConsoleArchive>>;
  type Message = { ok: true; value: Scan } | { ok: false; error: { message: string } };
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const worker = new Worker(new URL(`../../../utils/module-worker.${extension}`, import.meta.url), {
    workerData: {
      moduleUrl: new URL(`./archive-preflight.${extension}`, import.meta.url).href,
      exportName: 'scanVerifiedConsoleArchive',
      input: { archive: resolve(input.artifactRoot, 'package.tgz'), packageDigest: input.packageDigest },
    },
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const scan = await new Promise<Scan>((ready, reject) => {
    timeout = setTimeout(
      () => reject(new Error('static package console read timed out')),
      PLUGIN_ARCHIVE_BUDGET.deadlineMs,
    );
    worker.once('message', (message: Message) => {
      if (message.ok) ready(message.value);
      else reject(new ExternalPluginRuntimeError('PACKAGE_AUTHORITY_MISMATCH', message.error.message));
    });
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`static package console worker exited without a result (${code})`)));
  }).finally(async () => {
    clearTimeout(timeout);
    await worker.terminate();
  });
  const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { members } = scan;
  const manifestPath = members.has('package/plugin.yaml') ? 'package/plugin.yaml' : 'package/manifest.json';
  const manifestBytes = members.get(manifestPath);
  if (!manifestBytes) invalid('package has no canonical manifest');
  const { manifest } = readStaticManifest(input, manifestPath, asBuffer(manifestBytes));
  const prefix = 'package/console/';
  return {
    archiveIdentity: scan.identity,
    directories: scan.directories,
    files: new Map(
      [...members]
        .filter(([path]) => path.startsWith(prefix))
        .map(([path, bytes]) => [path.slice(prefix.length), asBuffer(bytes)]),
    ),
    manifest,
  };
}
