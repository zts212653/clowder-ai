import { lstat, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isCredentialSource, secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { isPathUnderRoots, pathsEqual } from '../../../../utils/project-path.js';

const internalFile = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** The tool can create one new text file after its physical target and exact contents are approved. */
export async function writeKimiWorkspaceFile(
  input: { path: string; content: string },
  scope: {
    workspace: string;
    signal: AbortSignal;
    approve(file: { target: string; content: string }): Promise<boolean>;
  },
): Promise<boolean> {
  scope.signal.throwIfAborted();
  const parts = input.path.split(/[\\/]/);
  if (
    !parts.length ||
    parts.some(
      (part) => !part || part.startsWith('.') || /[<>:"|?*\x00-\x1f]|[ .]$/.test(part) || internalFile.test(part),
    )
  )
    throw new Error('Expected an ordinary workspace-relative file path');
  const workspace = await realpath(scope.workspace);
  if (!pathsEqual(workspace, scope.workspace)) throw new Error('Kimi workspace changed');
  const target = resolve(workspace, ...parts);
  const parent = dirname(target);
  const physical = await realpath(parent);
  if (!pathsEqual(physical, parent) || !isPathUnderRoots(physical, [workspace]))
    throw new Error('Kimi file is outside the physical workspace');
  if (isCredentialSource(target, workspace)) throw new Error('Kimi file target is protected');

  const { decideNativeHookPayload } = (await import(
    pathToFileURL(secretRuntimeScript('native-effect-target-guard.mjs')).href
  )) as { decideNativeHookPayload(payload: unknown): { decision: string } };
  if (
    decideNativeHookPayload({
      cwd: workspace,
      tool_name: 'Write',
      tool_input: { file_path: target, content: input.content },
    }).decision !== 'allow'
  )
    throw new Error('Kimi file target is protected');

  const exists = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (exists) throw new Error('Kimi workspace writer only creates new files');
  if (JSON.stringify({ target, content: input.content }, null, 2).length > 8000)
    throw new Error('Kimi file must fit in one approval');
  if (!(await scope.approve({ target, content: input.content }))) return false;

  scope.signal.throwIfAborted();
  if (!pathsEqual(await realpath(parent), physical)) throw new Error('Kimi file target changed before the write');
  scope.signal.throwIfAborted();
  await writeFile(join(physical, basename(target)), input.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return true;
}
