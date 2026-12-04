import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeInteractionOwner } from '@cat-cafe/shared';
import {
  areWin32DirectoriesAclPrivate,
  hardenWin32PrivateDirectoryAcl,
} from '../../../../../config/win32-fs-security.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type { RuntimeInteractionPort } from '../../../../runtime-interaction/ports/RuntimeInteractionPort.js';

const pending = new Set<string>();

export async function requireLegacyNodeReplConsent(input: {
  owner: RuntimeInteractionOwner;
  projectRoot: string;
  cwd: string;
  profileRevision: string;
  fingerprint: string;
  binaryDigest: string;
  port?: Pick<RuntimeInteractionPort, 'request'>;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}): Promise<void> {
  const { owner, projectRoot, cwd, profileRevision, fingerprint, binaryDigest, port, signal, assertCurrent } = input;
  const dataRoot = await realpath(resolveCatCafeDataRoot());
  const root = join(dataRoot, 'codex-v2-legacy-node-repl-consents');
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
    if (!directory.isDirectory() || !pathsEqual(await realpath(root), root) || !areWin32DirectoriesAclPrivate([root]))
      throw new Error('Codex V2 canary: legacy Node REPL consent storage is unsafe');
    const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!file) return;
    if (!file.isFile() || file.size > 75 || !pathsEqual(await realpath(path), path))
      throw new Error('Codex V2 canary: legacy Node REPL consent record is unsafe');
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
  if (existing !== undefined)
    throw new Error('Codex V2 canary: the frozen legacy Node REPL configuration was changed or rejected');
  if (!port || pending.has(scope))
    throw new Error('Codex V2 canary: the owner must confirm retaining the legacy Node REPL configuration');

  pending.add(scope);
  try {
    signal.throwIfAborted();
    const decision = await port.request(
      {
        version: 1,
        interactionId: randomUUID(),
        owner,
        provider: {
          providerId: 'openai',
          method: 'node_repl/migration',
          requestId: fingerprint,
          threadId: owner.threadId,
        },
        createdAt: Date.now(),
        title: '为此角色保留旧 Node REPL？',
        kind: 'approval',
        description: [
          '此角色以前使用了从 Codex 发现的旧 Node REPL 程序。仅为当前属主、角色、项目和此物理工作目录保留该配置。',
          '发布者：OpenAI OpCo, LLC。已验证工具：js、js_add_node_module_dir、js_reset、turn_ended。',
          'NODE_REPL_NODE_PATH 和受信路径决定可运行的程序与代码。CODEX_HOME 和本机管道设置决定可访问的本机账户与桌面能力。',
          '配置值保存在本机，修改任何冻结值都不适用此次批准。',
          '现有启动指纹 ' + fingerprint + '。程序 SHA-256 ' + binaryDigest + '。',
        ].join('\n'),
        decisions: [
          { id: 'retain', label: '保留这份配置', outcome: 'accept' },
          { id: 'decline', label: '拒绝保留', outcome: 'decline' },
        ],
      },
      { signal },
    );
    signal.throwIfAborted();
    await assertCurrent();
    signal.throwIfAborted();
    if (decision.kind !== 'decision' || !['retain', 'decline'].includes(decision.decisionId))
      throw new Error('Codex V2 canary: the owner decision is unavailable');

    const created = await mkdir(root, { recursive: true, mode: 0o700 });
    if (created) hardenWin32PrivateDirectoryAcl(root);
    const latest = await inspect();
    if (latest !== undefined) {
      if (latest === accepted && decision.decisionId === 'retain') return;
      throw new Error('Codex V2 canary: the frozen legacy Node REPL configuration was changed or rejected');
    }
    const record = decision.decisionId === 'retain' ? accepted : 'declined:' + fingerprint;
    await writeFile(path, record, { mode: 0o600, flag: 'wx' });
    if (decision.decisionId !== 'retain')
      throw new Error('Codex V2 canary: the owner rejected retaining the legacy Node REPL');
  } finally {
    pending.delete(scope);
  }
}
