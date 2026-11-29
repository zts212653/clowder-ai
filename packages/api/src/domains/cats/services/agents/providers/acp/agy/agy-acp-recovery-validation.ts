import { realpathSync, statSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionRecord } from '@cat-cafe/shared';
import type Database from 'better-sqlite3';

const decoder = new TextDecoder('utf-8', { fatal: true });
const invalidMetadata = () => new Error('Invalid AGY ACP trajectory metadata');

function readVarint(bytes: Uint8Array, offset: number): [value: number, nextOffset: number] {
  let value = 0;
  for (let index = 0; index < 10 && offset < bytes.length; index++) {
    const byte = bytes[offset++];
    if (index === 9 && byte > 1) throw invalidMetadata();
    value += (byte & 0x7f) * 2 ** (7 * index);
    if (byte < 0x80) return [value, offset];
  }
  throw invalidMetadata();
}

function readMetadataFields(bytes: Uint8Array, wanted: readonly number[], repeated: readonly number[] = []) {
  let offset = 0;
  const fields = new Map<number, Uint8Array[]>();
  while (offset < bytes.length) {
    const [tag, start] = readVarint(bytes, offset);
    offset = start;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    let size = 0;
    switch (wire) {
      case 0:
        [, offset] = readVarint(bytes, offset);
        break;
      case 1:
        size = 8;
        break;
      case 2:
        [size, offset] = readVarint(bytes, offset);
        break;
      case 5:
        size = 4;
        break;
      default:
        throw invalidMetadata();
    }
    if (field === 0 || tag > 0xffffffff || size > bytes.length - offset) throw invalidMetadata();
    if (wanted.includes(field)) {
      const values = fields.get(field) ?? [];
      if (wire !== 2 || (values.length > 0 && !repeated.includes(field))) throw invalidMetadata();
      values.push(bytes.subarray(offset, offset + size));
      fields.set(field, values);
    }
    offset += size;
  }
  return fields;
}

function readWorkspacePath(uriBytes: Uint8Array, localOnly = false): string | undefined {
  try {
    const uri = new URL(decoder.decode(uriBytes));
    if (uri.protocol === 'file:' && !uri.search && !uri.hash && (!localOnly || !uri.hostname)) {
      const path = fileURLToPath(uri);
      if (!localOnly || ![...path].some((character) => character.charCodeAt(0) < 32)) return path;
    }
  } catch {
    return undefined;
  }
}

type RecoveryBinding = {
  session: Pick<SessionRecord, 'catId' | 'cliSessionId' | 'nativeSessionBinding'>;
  memberId: string;
  sessionId: string;
  workspaceRoot: string;
  profileHome: string;
};

export function validateAgyAcpRecoveryBinding(input: RecoveryBinding): string {
  const { session, memberId, sessionId } = input;
  const binding = session.nativeSessionBinding;
  const workspaceRoot = realpathSync(input.workspaceRoot);
  if (
    session.catId !== memberId ||
    session.cliSessionId !== sessionId ||
    binding?.v !== 1 ||
    binding.carrier !== 'agy_acp' ||
    binding.cliSessionId !== sessionId ||
    binding.agentName !== `cat-cafe-${memberId}` ||
    relative(realpathSync(binding.profileHome), realpathSync(input.profileHome)) !== '' ||
    relative(workspaceRoot, realpathSync(binding.workspaceRoot)) !== '' ||
    !statSync(workspaceRoot).isDirectory()
  ) {
    throw new Error('AGY ACP recovery does not match the saved Host binding');
  }
  return workspaceRoot;
}

/** Check a staged SQLite snapshot against the Host's stored session before publishing it into an ACP profile. */
export function validateAgyAcpRecoverySnapshot(input: RecoveryBinding & { database: Database.Database }): void {
  const { database, sessionId } = input;
  const workspaceRoot = validateAgyAcpRecoveryBinding(input);

  const identities = database
    .prepare<[], { cascade_id: unknown }>('SELECT DISTINCT cascade_id FROM trajectory_meta LIMIT 2')
    .all();
  if (identities.length !== 1 || identities[0].cascade_id !== sessionId) {
    throw new Error('AGY ACP recovery database identity does not match the saved session');
  }
  const metadata = database
    .prepare<[], { data: unknown }>("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 2")
    .all();
  const bytes = metadata[0]?.data;
  if (metadata.length !== 1 || !(bytes instanceof Uint8Array)) throw invalidMetadata();

  // Legacy AGY trajectories can repeat the project messages (1) and workspace URIs (7) in matching order.
  const fields = readMetadataFields(bytes, [1, 6, 7], [1, 7]);
  const [projects, id, workspaces] = [fields.get(1), fields.get(6)?.[0], fields.get(7)];
  if (!projects || !id || !workspaces || projects.length !== workspaces.length) throw invalidMetadata();
  if (decoder.decode(id) !== sessionId) {
    throw new Error('AGY ACP recovery database identity does not match the saved session');
  }
  const primaryProject = readMetadataFields(projects[0], [1]).get(1)?.[0];
  const multiWorkspace = projects.length > 1;
  const projectPath = primaryProject && readWorkspacePath(primaryProject, multiWorkspace);
  const cwdPath = readWorkspacePath(workspaces[0], multiWorkspace);
  if (
    !projectPath ||
    !cwdPath ||
    relative(workspaceRoot, realpathSync(projectPath)) !== '' ||
    relative(workspaceRoot, realpathSync(cwdPath)) !== ''
  ) {
    throw new Error('AGY ACP recovery database workspace does not match the saved session');
  }
  // Only the first pair can prove the Host binding. Check the other pairs without following their paths.
  for (let index = 1; index < projects.length; index++) {
    const project = readMetadataFields(projects[index], [1]).get(1)?.[0];
    const path = project && readWorkspacePath(project, true);
    if (!path || path !== readWorkspacePath(workspaces[index], true)) throw invalidMetadata();
  }
}
