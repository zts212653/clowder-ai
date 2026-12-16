import { readNativeFileResultEvidence } from './native-file-result-evidence.js';

export interface TranscriptFileTouch {
  path: string;
  ops: string[];
}

export function recordFilesTouched(
  filePaths: Map<string, Set<string>>,
  evt: Record<string, unknown>,
  evtName: string | undefined,
): void {
  if (typeof evtName !== 'string') return;
  const opName = toolNameToOp(evtName);
  if (evt.type === 'tool_use') {
    const input = (evt.toolInput ?? evt.input) as Record<string, unknown> | undefined;
    if (!input) return;
    const nativeResult = isNativeWriteTool(evtName)
      ? readNativeFileResultEvidence(evt.fileResultEvidence)
      : undefined;
    for (const path of nativeResult ? [nativeResult.absolutePath] : extractToolPaths(input, evtName)) {
      addFileTouch(filePaths, path, opName);
    }
    return;
  }
  // A completed native file result is authoritative about the file it actually wrote. The
  // Host projects that evidence as its own tool_result, so the observation is only admitted
  // once the result proves success; a failed, unknown, or status-less result never vouches
  // for a path.
  if (evt.type !== 'tool_result' || !isNativeWriteTool(evtName)) return;
  if (evt.toolResultStatus !== 'ok') return;
  const nativeResult = readNativeFileResultEvidence(evt.fileResultEvidence);
  if (nativeResult) addFileTouch(filePaths, nativeResult.absolutePath, opName);
}

function addFileTouch(filePaths: Map<string, Set<string>>, path: string, opName: string | null): void {
  const ops = filePaths.get(path) ?? new Set<string>();
  if (opName) ops.add(opName);
  filePaths.set(path, ops);
}

function isNativeWriteTool(name: string): boolean {
  return name === 'Write' || name === 'Edit';
}

export function materializeFilesTouched(filePaths: Map<string, Set<string>>): TranscriptFileTouch[] {
  return [...filePaths.entries()].map(([path, ops]) => ({ path, ops: [...ops] }));
}

function toolNameToOp(name: string): string | null {
  switch (name.toLowerCase()) {
    case 'write':
      return 'create';
    case 'edit':
    case 'file_change':
      return 'edit';
    case 'delete':
      return 'delete';
    case 'read':
    case 'grep':
    case 'glob':
      return 'read';
    default:
      return null;
  }
}

function extractToolPaths(input: Record<string, unknown>, toolName: string): string[] {
  const directPath = (input.file_path ?? input.path) as string | undefined;
  if (directPath && typeof directPath === 'string') return [directPath];
  if (toolName.toLowerCase() !== 'file_change' || !Array.isArray(input.changes)) return [];
  return input.changes
    .map((change) => {
      if (typeof change === 'string') return change;
      if (change && typeof change === 'object' && typeof (change as { path?: unknown }).path === 'string') {
        return (change as { path: string }).path;
      }
      return null;
    })
    .filter((path): path is string => typeof path === 'string' && path.length > 0);
}
