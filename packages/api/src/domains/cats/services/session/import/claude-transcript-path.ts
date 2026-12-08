import { homedir } from 'node:os';
import { join } from 'node:path';

export function claudeLocalConfigRoot(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
}

/** Claude Code 2.1.334 uses the same project key for writing and querying history. */
export function claudeSessionTranscriptPath(root: string, cwd: string, sessionId: string): string {
  let project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (project.length > 200) {
    let hash = 0;
    for (let index = 0; index < cwd.length; index++) hash = (31 * hash + cwd.charCodeAt(index)) | 0;
    project = `${project.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
  }
  return join(root, 'projects', project, `${sessionId}.jsonl`);
}
