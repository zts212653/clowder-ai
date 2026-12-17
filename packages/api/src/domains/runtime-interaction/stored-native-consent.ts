import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeInteractionOwner } from '@cat-cafe/shared';
import {
  areWin32DirectoriesAclPrivateAsync,
  hardenWin32PrivateDirectoryAclAsync,
} from '../../config/win32-fs-security.js';
import { resolveCatCafeDataRoot } from '../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../utils/project-path.js';
import type { RuntimeInteractionPort } from './ports/RuntimeInteractionPort.js';

const pending = new Set<string>();

export async function requireStoredNativeConsent(input: {
  directory: string;
  owner: RuntimeInteractionOwner;
  projectRoot: string;
  cwd: string;
  profileRevision: string;
  fingerprint: string;
  prompt: Pick<
    Extract<Parameters<RuntimeInteractionPort['request']>[0], { kind: 'approval' }>,
    'provider' | 'title' | 'description' | 'decisions'
  >;
  port?: Pick<RuntimeInteractionPort, 'request'>;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}): Promise<void> {
  const { directory, owner, projectRoot, cwd, profileRevision, fingerprint, prompt, port, signal, assertCurrent } =
    input;
  const dataRoot = await realpath(resolveCatCafeDataRoot());
  const root = join(dataRoot, directory);
  const scope = createHash('sha256')
    .update(JSON.stringify([owner.userId, owner.catId, projectRoot, cwd, profileRevision]))
    .digest('hex');
  const path = join(root, scope);
  const inspect = async () => {
    const directory = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!directory) return;
    if (
      !directory.isDirectory() ||
      !pathsEqual(await realpath(root), root) ||
      !(await areWin32DirectoriesAclPrivateAsync([root]))
    )
      throw new Error('Native consent storage is unsafe');
    const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!file) return;
    if (!file.isFile() || file.size > 75 || !pathsEqual(await realpath(path), path))
      throw new Error('Native consent record is unsafe');
    return readFile(path, 'utf8');
  };
  const accepted = 'accepted:' + fingerprint;
  signal.throwIfAborted();
  const existing = await inspect();
  if (existing === accepted) {
    await assertCurrent();
    signal.throwIfAborted();
    return;
  }
  if (existing !== undefined) throw new Error('The frozen native configuration was changed or rejected');
  if (!port || pending.has(path)) throw new Error('The owner must confirm retaining the native configuration');

  pending.add(path);
  try {
    signal.throwIfAborted();
    const decision = await port.request(
      {
        version: 1,
        interactionId: randomUUID(),
        owner,
        ...prompt,
        createdAt: Date.now(),
        kind: 'approval',
      },
      { signal },
    );
    signal.throwIfAborted();
    await assertCurrent();
    signal.throwIfAborted();
    if (decision.kind !== 'decision' || !['retain', 'decline'].includes(decision.decisionId))
      throw new Error('The owner decision is unavailable');

    const created = await mkdir(root, { recursive: true, mode: 0o700 });
    if (created) await hardenWin32PrivateDirectoryAclAsync(root);
    const latest = await inspect();
    if (latest !== undefined) {
      if (latest === accepted && decision.decisionId === 'retain') return;
      throw new Error('The frozen native configuration was changed or rejected');
    }
    const record = decision.decisionId === 'retain' ? accepted : 'declined:' + fingerprint;
    await writeFile(path, record, { mode: 0o600, flag: 'wx' });
    if (decision.decisionId !== 'retain') throw new Error('The owner rejected retaining the native configuration');
  } finally {
    pending.delete(path);
  }
}
