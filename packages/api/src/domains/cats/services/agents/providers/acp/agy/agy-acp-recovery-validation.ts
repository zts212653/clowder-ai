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

function readMetadataFields(bytes: Uint8Array, wanted: readonly number[]): Map<number, Uint8Array> {
  let offset = 0;
  const fields = new Map<number, Uint8Array>();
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
      if (wire !== 2 || fields.has(field)) throw invalidMetadata();
      fields.set(field, bytes.subarray(offset, offset + size));
    }
    offset += size;
  }
  return fields;
}

function agreesWithWorkspace(uriBytes: Uint8Array, workspaceRoot: string): boolean {
  const uri = new URL(decoder.decode(uriBytes));
  return (
    uri.protocol === 'file:' &&
    !uri.search &&
    !uri.hash &&
    relative(workspaceRoot, realpathSync(fileURLToPath(uri))) === ''
  );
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

  // AGY 1.5.19 records the project in field 1.1, the cascade ID in 6, and the cwd in 7.
  const fields = readMetadataFields(bytes, [1, 6, 7]);
  const [project, id, cwd] = [fields.get(1), fields.get(6), fields.get(7)];
  if (!project || !id || !cwd) throw invalidMetadata();
  if (decoder.decode(id) !== sessionId) {
    throw new Error('AGY ACP recovery database identity does not match the saved session');
  }
  const workspace = readMetadataFields(project, [1]).get(1);
  if (!workspace || !agreesWithWorkspace(workspace, workspaceRoot) || !agreesWithWorkspace(cwd, workspaceRoot)) {
    throw new Error('AGY ACP recovery database workspace does not match the saved session');
  }
}
