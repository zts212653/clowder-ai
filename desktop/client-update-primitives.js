// Client update primitives (Host-owned, plugin-neutral execution boundary).
// Re-validates selected metadata, downloads with resume, verifies SHA256 + size,
// then applies. Nothing on disk authorizes execution: applyAndRestart() requires
// the in-memory receipt created by downloadAndStage().

'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { updatesDir, verifyFileIntegrity, checkDiskSpace } = require('./update-downloader');
const { downloadAsset, spawnInstaller: platformSpawnInstaller } = require('./update-installer');
const { safeErrorMessage, safeHost } = require('./update-network-diagnostics');
const { parseVersion, compareSemver } = require('./update-checker');

const RESULT_FILENAME = 'upgrade-result.json';
const LOG_FILENAME = 'upgrade.log';
const MAX_LOG_BYTES = 512 * 1024;
const LOG_TAIL_BYTES = 8 * 1024;
const FAST_RUNTIME_ENTRY = 'packages/api/dist/index.js';
const FAST_RUNTIME_EXTENSIONS = ['.tar.gz', '.tgz'];
const FULL_INSTALLER_EXTENSIONS = { win32: '.exe', darwin: '.dmg' };
const INSTALL_KINDS = new Set(['installed', 'portable', 'dev']);
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADER =
  /^(host|content-length|transfer-encoding|connection|upgrade|te|trailer|keep-alive|proxy-connection|proxy-authorization|cookie|range|if-range)$/i;
const { isPrivateUpdateHost } = require('./client-update-policy');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isHttp = (url) => url.protocol === 'https:' || url.protocol === 'http:';
const policyError = (message) => new Error(`Update policy denied: ${message}`);
const targetError = (message) => new Error(`Update target rejected: ${message}`);

// Built by client-update-policy.js; re-checked here because this module performs
// the actual I/O with these origins and headers.
function normalizePolicy(policy) {
  if (!Array.isArray(policy?.allowedOrigins) || policy.allowedOrigins.length === 0)
    throw policyError('allowedOrigins is empty');
  const allowed = new Set(policy.allowedOrigins.map((value) => new URL(value).origin));
  const insecure = new Set();
  for (const value of policy.allowInsecureOrigins ?? []) {
    const url = new URL(value);
    if (url.protocol === 'http:' && !isPrivateUpdateHost(url.hostname))
      throw policyError('insecure origins must be local or private');
    insecure.add(url.origin);
    if (!allowed.has(url.origin)) throw policyError('insecure origin is outside the allowlist');
  }
  for (const [name, value] of Object.entries(policy.headers ?? {})) {
    if (!HEADER_NAME.test(name) || FORBIDDEN_HEADER.test(name)) throw policyError('forbidden request header');
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw policyError('invalid request header value');
  }
  return { allowed, insecure, headers: { ...policy.headers } };
}

function assertUrlAllowed(rawUrl, policy, label = 'download URL') {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw policyError(`${label} is not a valid URL`);
  }
  if (!isHttp(url) || url.username || url.password)
    throw policyError(`${label} must be an unauthenticated http(s) URL`);
  if (!policy.allowed.has(url.origin)) throw policyError(`origin not allowed (${safeHost(rawUrl)})`);
  if (url.protocol === 'http:' && !(policy.insecure.has(url.origin) && isPrivateUpdateHost(url.hostname))) {
    throw policyError('plaintext HTTP is only allowed for trusted local origins');
  }
  return url;
}

function assertAssetName(name, kind, platform) {
  const extensions = kind === 'fast-runtime' ? FAST_RUNTIME_EXTENSIONS : [FULL_INSTALLER_EXTENSIONS[platform]];
  const unsafe =
    typeof name !== 'string' ||
    !name ||
    name.length > 255 ||
    name !== path.basename(name) ||
    /[/\\\x00-\x1f<>:"|?*]/.test(name);
  if (unsafe) throw targetError('assetName must be a safe basename');
  if (!extensions.some((extension) => extension && name.toLowerCase().endsWith(extension))) {
    throw targetError('asset extension does not match update kind');
  }
  return name;
}

// Capabilities and installKind come from the live client, not the caller. The
// target must be a real, compatible upgrade of the running runtime.
function normalizeTarget(target, info, policy, platform, arch) {
  if (!isObject(target)) throw targetError('target is required');
  const { kind, targetVersion, shellVersion } = target;
  if (kind !== 'fast-runtime' && kind !== 'full-installer') throw targetError('unsupported update kind');
  if (!INSTALL_KINDS.has(info.installKind) || info.installKind === 'dev')
    throw targetError('development builds cannot self-update');
  if (typeof targetVersion !== 'string' || targetVersion.startsWith('v') || !parseVersion(targetVersion)) {
    throw targetError('targetVersion must be semver without a v prefix');
  }
  if (typeof shellVersion !== 'string' || !parseVersion(shellVersion)) throw targetError('shellVersion is required');
  if (!parseVersion(info.shellVersion) || compareSemver(shellVersion, info.shellVersion) !== 0) {
    throw targetError('shellVersion does not match the current shell');
  }
  const runtimeVersion = info.runtimeVersion || info.appVersion;
  if (!parseVersion(runtimeVersion)) throw targetError('current runtime version is invalid');
  if (compareSemver(targetVersion, runtimeVersion) <= 0) throw targetError('target is not an upgrade');
  if (kind === 'fast-runtime') {
    if (info.installKind !== 'installed' || info.capabilities.fastRuntime !== true)
      throw targetError('fast runtime capability is unavailable');
  } else if (info.capabilities.fullInstaller !== true || (platform !== 'win32' && platform !== 'darwin')) {
    throw targetError('full installer capability is unavailable on this platform');
  }
  if (target.platform !== undefined && target.platform !== platform) throw targetError('platform mismatch');
  if (target.arch !== undefined && target.arch !== arch) throw targetError('architecture mismatch');
  if (typeof target.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(target.sha256))
    throw targetError('sha256 is required');
  if (!Number.isSafeInteger(target.size) || target.size <= 0) throw targetError('size is required');
  assertUrlAllowed(target.url, policy, 'target URL');

  const normalized = {
    targetVersion,
    kind,
    url: target.url,
    sha256: target.sha256.toLowerCase(),
    size: target.size,
    assetName: assertAssetName(target.assetName, kind, platform),
    shellVersion,
  };
  if (kind !== 'fast-runtime') return normalized;
  if (target.entry !== FAST_RUNTIME_ENTRY) throw targetError('unsupported runtime entry');
  const { minShellVersion: min, maxShellVersion: max } = target;
  if (!parseVersion(min) || !parseVersion(max) || compareSemver(max, min) < 0)
    throw targetError('invalid shell compatibility range');
  if (compareSemver(info.shellVersion, min) < 0 || compareSemver(info.shellVersion, max) > 0) {
    throw targetError('shell version is outside the compatible range');
  }
  if (info.failedVersions.some((bad) => compareSemver(bad, targetVersion) === 0)) {
    throw targetError('runtime version previously failed health checks');
  }
  return { ...normalized, minShellVersion: min, maxShellVersion: max, entry: FAST_RUNTIME_ENTRY };
}

function createClientUpdatePrimitives(deps = {}) {
  const {
    info,
    userDataRoot,
    net,
    netSession,
    platform,
    arch,
    stopServices,
    startServices,
    quitApp,
    relaunch,
    saveResume,
    clearResume,
    slots,
    onProgress,
    openPath,
    dbg,
    spawnInstaller: injectedSpawnInstaller,
  } = deps;
  if (typeof info !== 'function' || typeof userDataRoot !== 'string' || !userDataRoot) {
    throw new Error('createClientUpdatePrimitives requires info() and userDataRoot');
  }
  const root = updatesDir(userDataRoot);
  const resultPath = path.join(root, RESULT_FILENAME);
  const logPath = path.join(root, LOG_FILENAME);
  let staged = null;
  let downloadInFlight = false;
  let applying = false;

  function appendLog(message) {
    if (typeof dbg === 'function') dbg(message);
    try {
      fs.mkdirSync(root, { recursive: true });
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
        fs.writeFileSync(
          logPath,
          fs
            .readFileSync(logPath)
            .subarray(-MAX_LOG_BYTES / 2)
            .toString('utf8'),
        );
      }
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${safeErrorMessage(message)}\n`, 'utf8');
    } catch {
      // Logging is fallback diagnostics; never block or authorize an update.
    }
  }

  function logTail() {
    try {
      return fs.readFileSync(logPath).subarray(-LOG_TAIL_BYTES).toString('utf8');
    } catch {
      return '';
    }
  }

  function writeResult(record) {
    const temporary = resultPath + '.' + randomUUID();
    try {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', flush: true });
      fs.renameSync(temporary, resultPath);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      if (record.status === 'pending') throw new Error('Could not persist pending upgrade', { cause: error });
      appendLog(`Could not write upgrade result: ${safeErrorMessage(error)}`);
    }
  }

  function emit(phase, version, progress) {
    if (typeof onProgress !== 'function') return;
    try {
      const value = Number(progress);
      onProgress({ phase, version, progress: Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0 });
    } catch {
      // A renderer/plugin progress consumer must never break an update.
    }
  }

  function clientInfo() {
    const raw = info();
    const source = isObject(raw) ? raw : {};
    const installKind = INSTALL_KINDS.has(source.installKind) ? source.installKind : 'dev';
    const declared = isObject(source.capabilities) ? source.capabilities : {};
    const hasSlots = Boolean(
      slots && ['stage', 'verify', 'activate'].every((name) => typeof slots[name] === 'function'),
    );
    return {
      appVersion: String(source.appVersion || ''),
      shellVersion: String(source.shellVersion || source.appVersion || ''),
      runtimeVersion: String(source.runtimeVersion || ''),
      platform: source.platform || platform,
      arch: source.arch || arch,
      installKind,
      capabilities: {
        fastRuntime: declared.fastRuntime === true && hasSlots && installKind === 'installed',
        fullInstaller: declared.fullInstaller === true && installKind === 'installed',
      },
      failedVersions: Array.isArray(source.failedVersions)
        ? source.failedVersions.filter((v) => typeof v === 'string')
        : [],
    };
  }

  async function verifyStagedFile(target, filePath, label) {
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch {
      throw new Error(`${label}: staged file is missing`);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label}: staged file is not a regular file`);
    if (!(await verifyFileIntegrity(filePath, `sha256:${target.sha256}`, target.size))) {
      throw new Error(`${label}: SHA256/size verification failed`);
    }
  }

  async function downloadAndStage(target, policy) {
    if (downloadInFlight) throw new Error('Update download already in progress');
    if (applying) throw new Error('Update apply already in progress');
    downloadInFlight = true;
    staged = null;
    try {
      const normalizedPolicy = normalizePolicy(policy);
      const normalized = normalizeTarget(target, clientInfo(), normalizedPolicy, platform, arch);
      const filePath = path.join(
        root,
        `${normalized.targetVersion}-${normalized.sha256.slice(0, 12)}-${normalized.assetName}`,
      );
      fs.mkdirSync(root, { recursive: true });
      // Never resume into (or reuse) a symlink planted in the writable directory.
      for (const candidate of [filePath, `${filePath}.meta`]) {
        try {
          const stat = fs.lstatSync(candidate);
          if (!stat.isFile() || stat.isSymbolicLink()) fs.unlinkSync(candidate);
        } catch {}
      }
      emit('downloading', normalized.targetVersion, 0);
      if (await verifyFileIntegrity(filePath, `sha256:${normalized.sha256}`, normalized.size)) {
        appendLog(`Reusing verified download for v${normalized.targetVersion}`);
      } else {
        if (!checkDiskSpace(root, normalized.size)) throw new Error('Insufficient disk space for update download');
        await downloadAsset(
          net,
          { name: normalized.assetName, size: normalized.size, browser_download_url: normalized.url },
          filePath,
          clientInfo().appVersion || '0.0.0',
          (progress) => progress >= 0 && emit('downloading', normalized.targetVersion, progress),
          appendLog,
          {
            session: netSession,
            headers: normalizedPolicy.headers,
            authorizeRedirect: (url) => assertUrlAllowed(url, normalizedPolicy, 'redirect URL'),
          },
        );
        emit('verifying', normalized.targetVersion, 0);
        if (!(await verifyFileIntegrity(filePath, `sha256:${normalized.sha256}`, normalized.size))) {
          fs.rmSync(filePath, { force: true });
          fs.rmSync(`${filePath}.meta`, { force: true });
          throw new Error('Downloaded update failed SHA256/size verification');
        }
      }
      let receipt = null;
      if (normalized.kind === 'fast-runtime') {
        receipt = await slots.stage(filePath, normalized);
        if (!isObject(receipt)) throw new Error('Fast runtime staging returned no in-memory receipt');
      }
      staged = { target: normalized, policy: normalizedPolicy, filePath, receipt };
      appendLog(`Staged v${normalized.targetVersion} (${normalized.kind})`);
      emit('ready', normalized.targetVersion, 1);
      return { ok: true, kind: normalized.kind, version: normalized.targetVersion, path: filePath };
    } finally {
      downloadInFlight = false;
    }
  }

  async function applyAndRestart(snapshot) {
    if (applying) throw new Error('Update apply already in progress');
    if (downloadInFlight) throw new Error('Update download is still in progress');
    if (!staged) throw new Error('No in-memory staged update; refusing to re-authorize from disk state');
    // Lock before the first await so a double click cannot interleave two applies.
    applying = true;
    const current = staged;
    const version = current.target.targetVersion;
    const { kind } = current.target;
    let servicesStopped = false;
    let activated = false;
    let resumeSaved = false;
    try {
      normalizeTarget(current.target, clientInfo(), current.policy, platform, arch);
      await verifyStagedFile(current.target, current.filePath, 'Pre-apply');
      // Inventory check while services serve; activate() re-hashes key entries.
      if (kind === 'fast-runtime') await slots.verify(current.receipt);
      if (typeof saveResume === 'function') {
        // Pass the Host snapshot through untouched: restart-resume.js is the
        // single strict one-shot schema validator.
        if ((await saveResume(snapshot)) === false)
          throw new Error('Resume snapshot was rejected; refusing to stop services');
        resumeSaved = true;
      }
      writeResult({ status: 'pending', version, kind, startedAt: new Date().toISOString() });
      emit('applying', version, 0);
      if (typeof stopServices === 'function') {
        await stopServices();
        servicesStopped = true;
      }
      // Execution-adjacent TOCTOU check before the slot flip or installer launch.
      await verifyStagedFile(current.target, current.filePath, 'Execution-adjacent');
      if (kind === 'fast-runtime') {
        await slots.activate(current.receipt);
        activated = true;
        emit('applying', version, 0.5);
        staged = null;
        if (typeof relaunch === 'function') await relaunch();
      } else {
        const launch =
          typeof injectedSpawnInstaller === 'function'
            ? injectedSpawnInstaller
            : (installerPath, log) => platformSpawnInstaller(spawn, platform, appendLog, installerPath, log);
        await launch(current.filePath, platform === 'win32' ? path.join(root, 'install.log') : null, current.target);
        staged = null;
      }
      emit('applying', version, 1);
      await quitApp();
      appendLog(`Applied v${version} (${kind}); restart requested`);
      return { ok: true, kind, version };
    } catch (error) {
      const message = safeErrorMessage(error);
      appendLog(`Apply failed for v${version}: ${message}`);
      if (activated) {
        try {
          slots.rollback('restart_failed');
        } catch (rollbackError) {
          appendLog(`Could not restore the runtime pointer: ${safeErrorMessage(rollbackError)}`);
        }
      }
      // Only restart services we know we stopped; a failed stop may still own
      // the original listeners, so starting another set would duplicate them.
      if (servicesStopped && typeof startServices === 'function') {
        try {
          await startServices();
        } catch (restoreError) {
          appendLog(`Could not restore services: ${safeErrorMessage(restoreError)}`);
        }
      }
      if (resumeSaved && typeof clearResume === 'function') {
        try {
          await clearResume();
        } catch (clearError) {
          appendLog(`Could not clear resume snapshot: ${safeErrorMessage(clearError)}`);
        }
      }
      writeResult({ status: 'failed', version, kind, error: message, failedAt: new Date().toISOString() });
      const failure = new Error(`Update apply failed: ${message}`);
      failure.cause = error;
      throw failure;
    } finally {
      applying = false;
    }
  }

  function resolvePending(record) {
    try {
      const live = clientInfo();
      // A fast track advances the runtime pointer; a missing runtimeVersion is
      // not rollback proof for a different track.
      const currentVersion =
        record.kind === 'fast-runtime' ? live.runtimeVersion : live.shellVersion || live.appVersion;
      if (compareSemver(currentVersion, record.version) >= 0) {
        return { ...record, status: 'success', completedAt: new Date().toISOString() };
      }
    } catch {}
    return {
      ...record,
      status: 'failed',
      error: 'Update did not complete; the previous version is still active',
      failedAt: new Date().toISOString(),
    };
  }

  // Claim by rename before reading: exactly one caller observes a record, while
  // the log stays on disk for manual recovery.
  function getLastUpgradeResult() {
    if (applying) return null;
    const claim = `${resultPath}.${process.pid}.claim`;
    try {
      fs.renameSync(resultPath, claim);
    } catch {
      return null;
    }
    try {
      let record;
      try {
        record = JSON.parse(fs.readFileSync(claim, 'utf8'));
      } catch (error) {
        return {
          status: 'failed',
          error: `Upgrade result record is unreadable: ${safeErrorMessage(error)}`,
          logPath,
          logTail: logTail(),
        };
      }
      if (!isObject(record)) return null;
      const result = record.status === 'pending' ? resolvePending(record) : { ...record };
      return { ...result, logPath, logTail: logTail() };
    } finally {
      fs.rmSync(claim, { force: true });
    }
  }

  function openUpdatesFolder() {
    if (typeof openPath !== 'function') throw new Error('openPath is not configured');
    fs.mkdirSync(root, { recursive: true });
    return openPath(root);
  }

  return { clientInfo, downloadAndStage, applyAndRestart, getLastUpgradeResult, openUpdatesFolder };
}

module.exports = { createClientUpdatePrimitives };
