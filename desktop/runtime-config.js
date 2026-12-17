const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

let windowsUserSid;
const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';
const validatedInstallRoots = new Set();
const externalRootAccess = new Map();

class DesktopDataRootError extends Error {
  constructor(cause) {
    super(cause.message, { cause });
  }
}

function currentWindowsUserSid() {
  windowsUserSid ??= execFileSync(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true },
  ).match(/,"(S-1-\d+(?:-\d+)+)"/)?.[1];
  if (!windowsUserSid) throw new Error('Cannot identify the Windows user for desktop storage');
  return windowsUserSid;
}

function resolveInstallDataRoot(installRoot) {
  const base = path.join(fs.realpathSync.native(installRoot), 'user-state');
  if (fs.realpathSync.native(base).toLowerCase() !== base.toLowerCase() || !fs.statSync(base).isDirectory()) {
    throw new Error('The installation data directory is missing or redirected');
  }
  const sid = currentWindowsUserSid();
  const dataRoot = path.join(base, sid);
  if (validatedInstallRoots.has(dataRoot)) return dataRoot;
  // A sibling account can create a directory named after this SID before the
  // first launch. Verify the physical leaf and its ACL before resolving its
  // path through a restrictive DACL or writing any Electron/API data there.
  assertPrivateInstallProfile(dataRoot, sid);
  assertDesktopDataBoundary(dataRoot, installRoot);
  validatedInstallRoots.add(dataRoot);
  return dataRoot;
}

function assertPrivateInstallProfile(dataRoot, sid) {
  const created = !fs.existsSync(dataRoot);
  if (created) fs.mkdirSync(dataRoot);
  if (!fs.lstatSync(dataRoot).isDirectory()) {
    throw new Error('Install data directory must be a directory without reparse points');
  }
  const acl = readInstallProfileAcl(dataRoot);
  const trusted = [sid, 'S-1-5-18', WINDOWS_ADMINISTRATORS_SID];
  if (!trusted.includes(acl.owner)) throw new Error('Install data directory is owned by another account');
  if (!created && isPrivateInstallProfileAcl(acl, sid, trusted)) return;
  setPrivateProfileAcl(dataRoot, sid);
  if (!isPrivateInstallProfileAcl(readInstallProfileAcl(dataRoot), sid, trusted)) {
    throw new Error('Install data directory ACL verification failed');
  }
}

function isPrivateInstallProfileAcl(acl, sid, trusted) {
  return (
    acl.protected &&
    trusted.includes(acl.owner) &&
    acl.rules.every((rule) => rule.allow === true && trusted.includes(rule.sid)) &&
    acl.rules.some((rule) => rule.sid === sid && rule.fullProfileAccess === true)
  );
}

function windowsPowerShell(script, extraEnv = {}) {
  return execFileSync(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...extraEnv,
        PSModulePath: path.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'Modules',
        ),
      },
      windowsHide: true,
    },
  );
}

function readInstallProfileAcl(dataRoot) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$item = Get-Item -LiteralPath $env:SG_ACL_PATH -Force',
    'if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Install data directory is a reparse point" }',
    '$acl = Get-Acl -LiteralPath $item.FullName',
    '$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    '$full = [System.Security.AccessControl.FileSystemRights]::FullControl',
    '$attributes = [System.Security.AccessControl.FileSystemRights]::ReadAttributes',
    '$synchronize = [System.Security.AccessControl.FileSystemRights]::Synchronize',
    '$children = [System.Security.AccessControl.InheritanceFlags]"ContainerInherit,ObjectInherit"',
    '$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {',
    '  $allow = $_.AccessControlType -eq "Allow"',
    '  $fullProfileAccess = $allow -and ($_.FileSystemRights -band $full) -eq $full -and $_.InheritanceFlags -eq $children -and $_.PropagationFlags -eq "None"',
    '  $attributesOnly = $allow -and ($_.FileSystemRights -band (-bnot $synchronize)) -eq $attributes -and $_.InheritanceFlags -eq "None"',
    '  [pscustomobject]@{sid=$_.IdentityReference.Value; allow=$allow; fullProfileAccess=$fullProfileAccess; attributesOnly=$attributesOnly}',
    '})',
    '[pscustomobject]@{owner=$owner; protected=$acl.AreAccessRulesProtected; rules=$rules} | ConvertTo-Json -Depth 4 -Compress',
  ].join('\n');
  try {
    const parsed = JSON.parse(windowsPowerShell(script, { SG_ACL_PATH: dataRoot }));
    if (!Array.isArray(parsed.rules)) throw new Error('Missing ACL rules');
    return parsed;
  } catch {
    throw new Error('Install data directory owner cannot be verified');
  }
}

function setPrivateProfileAcl(dataRoot, sid) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$path = $env:SG_ACL_PATH',
    '$owner = New-Object System.Security.Principal.SecurityIdentifier($env:SG_ACL_SID)',
    '$acl = New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetOwner($owner)',
    '$acl.SetAccessRuleProtection($true, $false)',
    'foreach ($trusted in @($env:SG_ACL_SID, "S-1-5-18", "S-1-5-32-544")) {',
    '  $identity = New-Object System.Security.Principal.SecurityIdentifier($trusted)',
    '  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")',
    '  $acl.AddAccessRule($rule)',
    '}',
    'Set-Acl -LiteralPath $path -AclObject $acl',
  ].join('\n');
  windowsPowerShell(script, { SG_ACL_PATH: dataRoot, SG_ACL_SID: sid });
}

function canonicalWithMissingSuffix(value) {
  const suffix = [];
  let existing = path.resolve(value);
  while (true) {
    try {
      fs.lstatSync(existing);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw new Error('Cannot resolve desktop data boundary');
      suffix.unshift(path.basename(existing));
      existing = parent;
    }
  }
  // Windows junctions can be reported by lstat/readlink while
  // realpathSync.native fails with ENOENT (notably for the install-time
  // scripts\node_modules junction). Resolve the link target explicitly so
  // the installation/data boundary check remains fail-closed before the
  // Electron logger and services are initialized.
  const stat = fs.lstatSync(existing);
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(existing);
    const resolvedTarget = path.isAbsolute(target) ? target : path.resolve(path.dirname(existing), target);
    return path.join(canonicalWithMissingSuffix(resolvedTarget), ...suffix);
  }
  return path.join(fs.realpathSync.native(existing), ...suffix);
}

function assertDesktopDataBoundary(instanceRoot, installRoot) {
  const candidate = canonicalWithMissingSuffix(instanceRoot);
  for (const directory of ['desktop-dist', 'packages', 'node', 'node_modules', path.join('scripts', 'node_modules')]) {
    const payload = canonicalWithMissingSuffix(path.join(installRoot, directory));
    const relative = path.relative(payload, candidate);
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)))
      throw new Error(`Desktop instance root is inside the installation replacement boundary: ${directory}`);
  }
}

function canonicalExternalDataRoot(installRoot, dataRoot) {
  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync.native(dataRoot);
    if (!fs.statSync(canonicalRoot).isDirectory()) throw new Error('Desktop data root must be an existing directory');
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    return undefined;
  }
  const relative = path.relative(fs.realpathSync.native(installRoot), canonicalRoot);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('Desktop data root must be outside the installation');
  }
  return canonicalRoot;
}

function readExternalDataRootAccess(dataRoot) {
  if (externalRootAccess.has(dataRoot)) return externalRootAccess.get(dataRoot);
  try {
    const owner = windowsPowerShell(
      '$ErrorActionPreference = "Stop"; ([IO.DirectoryInfo]$env:CLOWDER_EXTERNAL_ROOT).GetAccessControl("Owner").GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
      { CLOWDER_EXTERNAL_ROOT: dataRoot },
    ).trim();
    const access = {
      owner,
      acl: owner === WINDOWS_ADMINISTRATORS_SID ? readInstallProfileAcl(dataRoot) : undefined,
    };
    externalRootAccess.set(dataRoot, access);
    return access;
  } catch {
    return undefined;
  }
}

function resolveExternalDataRoot(installRoot, dataRoot, ownerSid) {
  if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) {
    throw new Error('Desktop data root must be absolute');
  }
  if (
    ownerSid !== undefined &&
    (typeof ownerSid !== 'string' || !/^S-1-\d+(?:-\d+)+$/.test(ownerSid) || ownerSid.startsWith('S-1-5-32-'))
  ) {
    throw new Error('Invalid external desktop data owner');
  }
  // An unattached account keeps its original profile and must not reuse a
  // Redis server left on the shared desktop port by the attached account.
  if (ownerSid !== undefined && ownerSid !== currentWindowsUserSid()) return { rejectExistingRedis: true };

  const canonicalRoot = canonicalExternalDataRoot(installRoot, dataRoot);
  if (!canonicalRoot)
    throw new Error('Desktop data root must be an existing directory readable by the attached account');
  const sid = currentWindowsUserSid();
  const access = readExternalDataRootAccess(canonicalRoot);
  if (!access?.owner) throw new Error('Desktop data root owner could not be verified');
  if (access.owner === WINDOWS_ADMINISTRATORS_SID) {
    const trusted = [sid, 'S-1-5-18', WINDOWS_ADMINISTRATORS_SID];
    const { rules } = access.acl;
    // A root-only attribute probe does not authorize reading or writing profile data.
    if (
      !rules.every((rule) => rule.allow && (trusted.includes(rule.sid) || rule.attributesOnly)) ||
      !rules.some((rule) => rule.sid === sid && rule.fullProfileAccess)
    ) {
      throw new Error('Administrators-owned desktop data root must grant private access to the attached account');
    }
  } else if (access.owner !== sid) {
    throw new Error('Desktop data root is owned by another account');
  }
  return { dataRoot: canonicalRoot };
}

function readPackagedDesktopDataRoot(installRoot, hasIsolatedIdentity) {
  const marker = path.join(installRoot, 'desktop-data-root.json');
  try {
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })) return undefined;
    if (hasIsolatedIdentity) throw new Error('Choose either isolated instance or persistent data root');
    const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new Error('Invalid desktop data root marker');
    }
    const { dataRoot, mode, ownerSid } = saved;
    if (mode === 'install') {
      if (dataRoot !== undefined || ownerSid !== undefined) throw new Error('Conflicting desktop data root marker');
      return { dataRoot: resolveInstallDataRoot(installRoot), useInstallDataRoot: true };
    }
    if (mode !== undefined && mode !== 'external') throw new Error('Invalid desktop data root mode');
    return resolveExternalDataRoot(installRoot, dataRoot, ownerSid);
  } catch (error) {
    throw new DesktopDataRootError(error);
  }
}

/** Resolve the install-owned profile, explicit data root, or isolated desktop identity. */
function resolveDesktopRuntime(env = process.env, executable = process.execPath) {
  // Persisted installer identity survives upgrades launched without the original shell.
  const directory = path.dirname(executable);
  const packaged = path.basename(directory).toLowerCase() === 'desktop-dist';
  const installRoot = packaged ? path.dirname(directory) : directory;
  const legacy = path.join(directory, 'desktop-instance.json');
  const persistent = path.join(installRoot, 'desktop-instance.json');
  const marker = packaged && fs.existsSync(persistent) ? persistent : legacy;
  const hasInstanceMarker = fs.existsSync(marker);
  const ordinary = { frontendPort: 3003, apiPort: 3004, redisPort: 6399, instanceRoot: null };
  if (packaged) {
    const saved = readPackagedDesktopDataRoot(
      installRoot,
      hasInstanceMarker || env.CAT_CAFE_DESKTOP_INSTANCE_ROOT !== undefined,
    );
    if (saved) return { ...ordinary, ...saved };
  }
  if (env.CAT_CAFE_DESKTOP_INSTANCE_ROOT === undefined && hasInstanceMarker) {
    const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (typeof saved.CAT_CAFE_DESKTOP_INSTANCE_ROOT !== 'string' || !saved.CAT_CAFE_DESKTOP_INSTANCE_ROOT)
      throw new Error('Installed desktop instance marker must identify its root');
    env = { ...env, ...saved };
  }
  const instanceRoot = env.CAT_CAFE_DESKTOP_INSTANCE_ROOT;
  if (instanceRoot === undefined) return ordinary;
  if (!instanceRoot || !path.isAbsolute(instanceRoot)) throw new Error('Desktop instance root must be absolute');
  assertDesktopDataBoundary(instanceRoot, installRoot);
  const port = (key) => {
    const raw = env[key];
    const value = /^\d+$/.test(raw || '') ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < 1024 || value > 65535 || [3001, 3002, 3003, 3004, 6399].includes(value))
      throw new Error(`Invalid isolated desktop port: ${key}`);
    return value;
  };
  const config = {
    instanceRoot: path.resolve(instanceRoot),
    frontendPort: port('FRONTEND_PORT'),
    apiPort: port('API_SERVER_PORT'),
    redisPort: port('REDIS_PORT'),
  };
  if (new Set([config.frontendPort, config.apiPort, config.redisPort]).size !== 3)
    throw new Error('Isolated desktop ports must be distinct');
  return config;
}
function rewriteDesktopLoopbackUrl(raw, config) {
  if (!config.instanceRoot && !config.redirected) return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) return undefined;
  const port = Number(url.port);
  if (!desktopRedirectPorts(config).includes(port)) return undefined;
  url.port = String(port === 3003 ? config.frontendPort : config.apiPort);
  return url.href;
}
function desktopRedirectPorts(config) {
  return [...new Set([3003, 3004, config.packagedApiPort])].filter(
    (port) => port !== undefined && port !== config.frontendPort && port !== config.apiPort,
  );
}
function readPackagedApiPort(root) {
  const { rewrites } = JSON.parse(fs.readFileSync(path.join(root, 'packages/web/.next/routes-manifest.json'), 'utf8'));
  const rules = Array.isArray(rewrites) ? rewrites : Object.values(rewrites).flat();
  const url = new URL(rules.find((rule) => rule.source === '/api/:path*')?.destination);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || !url.port)
    throw new Error('Packaged API rewrite must be a loopback origin for an isolated desktop');
  return Number(url.port);
}
function prepareDesktopInstance(app, config) {
  const root = config.instanceRoot ?? config.dataRoot;
  if (!root) return;
  const userData = path.join(root, 'electron');
  fs.mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
}
function prepareDesktopStorage(app, dialog, env, executable) {
  let config;
  try {
    config = resolveDesktopRuntime(env, executable);
    prepareDesktopInstance(app, config);
    return config;
  } catch (error) {
    if (!(error instanceof DesktopDataRootError) && !config?.dataRoot) throw error;
    dialog.showErrorBox(
      'Clowder AI 无法打开已配置的数据目录',
      [
        error.message,
        '请重新连接原数据盘，确认原 Windows 账号可以访问原目录，然后重新启动。若权限或配置需要修复，请保留 desktop-data-root.json 和原数据，参照 SETUP.zh-CN.md 的外置数据根恢复步骤。',
        'Reconnect the original drive and relaunch from the original Windows account. If the binding needs repair, keep desktop-data-root.json and the data directory, and follow SETUP.md.',
      ].join('\n\n'),
    );
    process.exit(1);
  }
}
function prepareDesktopLaunch(app, dialog, env, executable) {
  const { withRecoveryPorts } = require('./startup-port-recovery');
  const runtime = withRecoveryPorts(prepareDesktopStorage(app, dialog, env, executable), process.argv);
  // Preserve the localhost cookie origin while using the address actually probed at startup.
  app.commandLine.appendSwitch('host-resolver-rules', `MAP localhost:${runtime.apiPort} 127.0.0.1`);
  return {
    runtime,
    appOrigin: `http://localhost:${runtime.frontendPort}`,
    apiOrigin: `http://localhost:${runtime.apiPort}`,
  };
}
function initializeDesktopInstance(session, config, projectRoot) {
  if (!config.instanceRoot && !config.redirected) return;
  config.packagedApiPort = readPackagedApiPort(projectRoot);
  if (!desktopRedirectPorts(config).length) return;
  session.defaultSession.webRequest.onBeforeRequest(
    {
      urls: desktopRedirectPorts(config).flatMap((port) => [
        `http://localhost:${port}/*`,
        `http://127.0.0.1:${port}/*`,
      ]),
    },
    (details, callback) => callback({ redirectURL: rewriteDesktopLoopbackUrl(details.url, config) }),
  );
}
function createDesktopLogger(userDataRoot) {
  const directory = path.join(userDataRoot, 'data', 'logs');
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch {}
  const filename = path.join(directory, 'main.log');
  return (message) => {
    try {
      fs.appendFileSync(filename, `[main ${new Date().toISOString()}] ${message}\n`);
    } catch {}
  };
}
module.exports = {
  canonicalWithMissingSuffix,
  resolveDesktopRuntime,
  rewriteDesktopLoopbackUrl,
  readPackagedApiPort,
  desktopRedirectPorts,
  prepareDesktopInstance,
  prepareDesktopLaunch,
  prepareDesktopStorage,
  initializeDesktopInstance,
  createDesktopLogger,
};
