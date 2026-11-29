import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { readProcessCwds } from './alpha-coordinates.mjs';
import { recoveryFile, recoveryPathExists } from './preview-alpha-recovery-evidence.mjs';
import {
  isNonRestartingPreviewPlist,
  recoveryGroupRunning,
  recoveryListeners,
} from './preview-alpha-recovery-observation.mjs';
import { readBoundPreviewCommand } from './preview-command-identity.mjs';
import { recordedAlphaCheckoutRoots } from './preview-recorded-alpha-configuration.mjs';
import { captureProcessIdentity, PROCESS_START_TIME_FORMAT } from './process-identity.mjs';
import { isProcessRunning } from './process-tree.mjs';

function isQuiescentLaunchdPredecessor(config, otherId, other, read = execFileSync) {
  if (other.origin === undefined || other.origin === 'detached') return true;
  if (other.origin !== 'launchd' || process.platform !== 'darwin') return false;
  const label = `com.catcafe.preview.${otherId}`;
  const plistPath = join(config.stateDir, `${otherId}.plist`);
  if (other.id !== otherId || other.launchdLabel !== label || other.plistPath !== plistPath) return false;
  let out;
  try {
    out = read('launchctl', ['print', `gui/${process.getuid()}/${label}`], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return err?.status === 113 && /Could not find service/.test(String(err.stderr));
  }
  if (/^\s*pid =/m.test(out) || !/^\s*state = not running\s*$/m.test(out)) return false;
  try {
    if (realpathSync(plistPath) !== plistPath) return false;
    const plist = JSON.parse(
      read('plutil', ['-convert', 'json', '-o', '-', plistPath], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    return isNonRestartingPreviewPlist(plist, label);
  } catch {
    return false;
  }
}

function quiescentOwnerIdentity(path, checkPid, checkGroup) {
  if (!recoveryPathExists(path)) return true;
  const v = recoveryFile(path).value;
  return (
    Number.isSafeInteger(v?.pid) &&
    v.pid > 1 &&
    Number.isSafeInteger(v?.processGroupId) &&
    v.processGroupId > 1 &&
    checkPid(v.pid) === false &&
    checkGroup(v.processGroupId) === false
  );
}

function quiescentCommandIdentity(other, checkPid, checkGroup) {
  try {
    const completion = recoveryPathExists(other.completionPath) ? recoveryFile(other.completionPath).value : {};
    const snapshot = readBoundPreviewCommand(other, completion);
    if (!snapshot || snapshot.value.identityStatus === 'unknown') return 'unobserved';
    const value = snapshot.value;
    return checkPid(value.pid) === false && checkGroup(value.processGroupId) === false ? 'observed' : false;
  } catch {
    return false;
  }
}

// Standard retirement leaves shared 6397 alive. A directory alone never proves this role.
function isProvedSharedStandardAlphaRedis(
  { pid, cwd },
  root,
  { readSharedRedisListeners = recoveryListeners, captureSharedRedisIdentity = captureProcessIdentity },
) {
  if (basename(root) !== 'cat-cafe-alpha' || cwd !== join(root, '.cat-cafe/redis')) return false;
  const listeners = readSharedRedisListeners(6397);
  if (!Array.isArray(listeners) || listeners.length !== 1 || listeners[0] !== pid) return false;
  const before = captureSharedRedisIdentity(pid);
  const after = captureSharedRedisIdentity(pid);
  const reobserved = readSharedRedisListeners(6397);
  return (
    Array.isArray(reobserved) &&
    reobserved.length === 1 &&
    reobserved[0] === pid &&
    [before, after].every(
      (value) =>
        value?.argvAvailable === true &&
        value.ucomm === 'redis-server' &&
        value.cwd === cwd &&
        value.startedAtFormat === PROCESS_START_TIME_FORMAT &&
        typeof value.startedAt === 'string' &&
        Number.isSafeInteger(value.startedAtEpochMs) &&
        Date.parse(`${value.startedAt} UTC`) === value.startedAtEpochMs &&
        typeof value.command === 'string' &&
        /^(?:\/\S*\/)?redis-server 127\.0\.0\.1:6397$/.test(value.command),
    ) &&
    before.startedAtEpochMs === after.startedAtEpochMs &&
    before.command === after.command
  );
}

function unobservedChildCheckoutIsQuiet(other, currentMainRoot, deps) {
  try {
    const roots = recordedAlphaCheckoutRoots(other.command, other.cwd, currentMainRoot).map((root) =>
      existsSync(root) ? realpathSync(root) : root,
    );
    const processes = (deps.readCwds ?? readProcessCwds)();
    if (
      !Array.isArray(processes) ||
      processes.some(
        ({ pid, cwd }) => !Number.isSafeInteger(pid) || pid < 1 || typeof cwd !== 'string' || !isAbsolute(cwd),
      )
    )
      return false;
    return !processes.some((process) =>
      roots.some(
        (root) =>
          (process.cwd === root || process.cwd.startsWith(root.endsWith('/') ? root : `${root}/`)) &&
          !isProvedSharedStandardAlphaRedis(process, root, deps),
      ),
    );
  } catch {
    return false;
  }
}

export function isQuiescentHistoricalPredecessor(config, record, otherId, other, deps = {}) {
  const targetStartMs = Date.parse(record?.startedAt);
  const otherStartMs = Date.parse(other?.startedAt);
  const checkPid = deps.isRunning ?? isProcessRunning;
  const checkGroup = deps.groupRunning ?? recoveryGroupRunning;
  if (
    !Number.isFinite(targetStartMs) ||
    !Number.isFinite(otherStartMs) ||
    otherStartMs >= targetStartMs ||
    !Number.isSafeInteger(other.pid) ||
    other.pid <= 1 ||
    checkPid(other.pid) !== false ||
    checkGroup(other.pid) !== false
  )
    return false;
  let commandIdentity = 'unobserved';
  if (other.completionPath !== undefined) {
    if (typeof other.completionPath !== 'string' || !other.completionPath) return false;
    if (!quiescentOwnerIdentity(`${other.completionPath}.owner.json`, checkPid, checkGroup)) return false;
    commandIdentity = quiescentCommandIdentity(other, checkPid, checkGroup);
    if (!commandIdentity) return false;
  }
  if (commandIdentity !== 'observed' && !unobservedChildCheckoutIsQuiet(other, config?.cwd ?? record?.cwd, deps))
    return false;
  return isQuiescentLaunchdPredecessor(config, otherId, other, deps.readJob);
}
