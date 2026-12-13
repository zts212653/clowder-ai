import { isAbsoluteFilesystemPath } from '@cat-cafe/shared/utils';

/** Absolute paths reported by a successful native file tool, never model arguments or session cwd. */
export interface NativeFileResultEvidence {
  readonly kind: 'claude-post-tool-result';
  readonly absolutePath: string;
}

export function readNativeFileResultEvidence(value: unknown): NativeFileResultEvidence | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const evidence = value as Record<string, unknown>;
  const path = evidence.absolutePath;
  if (
    evidence.kind !== 'claude-post-tool-result' ||
    typeof path !== 'string' ||
    // A real Windows drive/UNC path is absolute evidence too; the Host runs on both families.
    !isAbsoluteFilesystemPath(path) ||
    path.length > 4096 ||
    path.includes('\0')
  )
    return undefined;
  return { kind: 'claude-post-tool-result', absolutePath: path };
}
