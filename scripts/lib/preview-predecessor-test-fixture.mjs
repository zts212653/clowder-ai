import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { recoveryHash } from './preview-alpha-recovery-evidence.mjs';
import { readBoundPreviewCommand } from './preview-command-identity.mjs';

export function predecessor(f, changes = {}) {
  f.recovery.readCwds ??= () => [];
  const id = changes.id ?? 'cccccccccccccccc';
  const path = join(f.config.stateDir, `${id}.json`);
  const completionPath = join(f.config.stateDir, `${id}.old.completion.json`);
  const record = {
    version: 1,
    id,
    cwd: join(f.directory, `removed-checkout-${id}`),
    port: f.config.port,
    command: ['node', 'server.js'],
    origin: 'detached',
    pid: 900000890,
    startedAt: new Date(Date.parse(f.record.startedAt) - 60_000).toISOString(),
    completionPath,
    ...changes,
  };
  f.write(path, record);
  f.write(`${completionPath}.owner.json`, { pid: 900000891, processGroupId: 900000892 });
  const p = {
    path,
    record,
    files: [path, completionPath, `${completionPath}.owner.json`, `${completionPath}.command.json`],
  };
  bindCommand(f, p);
  return p;
}

export const bytes = (paths) => paths.map((path) => readFileSync(path));

export function bindCommand(f, p, status = 'observed') {
  p.record.expiresAt ??= f.record.expiresAt;
  f.write(p.path, p.record);
  const path = `${p.record.completionPath}.command.json`;
  const pid = 900000893;
  const value = {
    v: 1,
    kind: 'preview-command-identity',
    completionPath: p.record.completionPath,
    supervisorPid: p.record.pid,
    expiresAt: p.record.expiresAt,
    command: p.record.command,
    launchCwd: p.record.cwd,
    pid,
    processGroupId: status === 'observed' ? pid : null,
    identityStatus: status,
    identity:
      status === 'observed' ? { parentPid: p.record.pid, processGroupId: pid, startedAt: p.record.startedAt } : null,
  };
  f.write(path, value);
  const completion = {
    pid: p.record.pid,
    expiresAt: p.record.expiresAt,
    commandIdentity: { path, sha256: recoveryHash(readFileSync(path)) },
    commandGroupStatus: status === 'observed' ? 'absent' : 'unknown',
  };
  f.write(p.record.completionPath, completion);
  readBoundPreviewCommand(p.record, completion);
  return { path, value, completion };
}

export function legacyCommand(f, p) {
  unlinkSync(`${p.record.completionPath}.command.json`);
  f.write(p.record.completionPath, { pid: p.record.pid, expiresAt: p.record.expiresAt });
}
