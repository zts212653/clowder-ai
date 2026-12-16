import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createWin32PrivateDirectoryAsync } from '../../../../config/win32-fs-security.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { readAgentResourceFile } from './agent-file-resources.js';
import { isPrivateDirectorySecureAsync } from './launch/agent-adapter-platform-process.js';

/** A durable native binding can include one opaque account owner, in the same record. */
export function createAgentSessionBindings(directory: string, matchesNativeId: (sessionId: string) => boolean) {
  async function binding(scope: string, sessionId: string, create: boolean) {
    if (!matchesNativeId(sessionId)) return;
    const root = join(await realpath(resolveCatCafeDataRoot()), directory);
    const entry = await lstat(root).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return;
      if (process.platform === 'win32') await createWin32PrivateDirectoryAsync(root);
      else await mkdir(root, { recursive: true, mode: 0o700 });
      return lstat(root);
    });
    if (!entry) return;
    if (
      !entry.isDirectory() ||
      !pathsEqual(await realpath(root), root) ||
      !(await isPrivateDirectorySecureAsync([root]))
    )
      throw new Error('Agent session binding directory is unsafe');
    const keyFor = (owner: string) =>
      createHash('sha256')
        .update(JSON.stringify([owner, sessionId]))
        .digest('hex');
    const read = (key: string) =>
      readAgentResourceFile(root, key, new AbortController().signal, (handle, bytes) =>
        bytes === 64 || bytes === 129 ? handle.readFile('utf8') : Promise.resolve(undefined),
      );
    return { root, key: keyFor(scope), keyFor, read };
  }

  async function inspect(scope: string, sessionId: string) {
    const store = await binding(scope, sessionId, false);
    if (!store) return;
    const { key, keyFor, read } = store;
    const data = await read(key);
    if (data === key) {
      return {
        // Previously an account owner was stored in a second marker. Old records remain readable in place.
        async matchesAccount(account: string) {
          const oldKey = keyFor(account);
          return (await read(oldKey)) === oldKey;
        },
      };
    }
    const owner = data?.slice(key.length + 1);
    if (data?.startsWith(`${key}:`) && owner && /^[a-f0-9]{64}$/.test(owner))
      return { matchesAccount: async (account: string) => owner === account };
  }

  async function record(scope: string, sessionId: string, account?: string): Promise<boolean> {
    const store = await binding(scope, sessionId, true);
    if (!store) return false;
    const { key, root, read } = store;
    const value = account ? `${key}:${account}` : key;
    await writeFile(join(root, key), value, { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    return (await read(key)) === value;
  }

  return {
    inspect,
    record,
    async open(
      scope: string,
      requestedId: string | undefined,
      options: { signal: AbortSignal; requireAccount: boolean; expectedAccount?: string },
    ) {
      const saved = requestedId ? await inspect(scope, requestedId) : undefined;
      if (requestedId && !saved) return;
      let account: string | undefined;
      let authorized = false;
      return {
        presentedAccount: () => account !== undefined,
        authorizedAccount: () => authorized,
        async authorizeAccount(identity: string, signal: AbortSignal) {
          const lifetime = AbortSignal.any([options.signal, signal]);
          lifetime.throwIfAborted();
          if (
            account ||
            !/^[a-f0-9]{64}$/u.test(identity) ||
            (options.expectedAccount && identity !== options.expectedAccount)
          )
            return false;
          account = createHash('sha256')
            .update(JSON.stringify([scope, identity]))
            .digest('hex');
          authorized = !saved || (await saved.matchesAccount(account));
          lifetime.throwIfAborted();
          return authorized;
        },
        async commit(nativeId: string) {
          options.signal.throwIfAborted();
          if (options.requireAccount && !authorized) return false;
          return Boolean(saved) || record(scope, nativeId, account);
        },
      };
    },
  };
}
