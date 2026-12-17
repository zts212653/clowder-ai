import { lstatSync, realpathSync } from 'node:fs';

/**
 * The only parent-process values a trusted native helper may receive beyond the launch's own
 * system keys. Everything here is either public system identity or a credential-free route.
 * Secrets, Host configuration, callbacks and the parent environment never belong in this list.
 */
export const HOST_NATIVE_ENVIRONMENT_KEYS = [
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'ProgramData',
  'ALLUSERSPROFILE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
] as const;

const MAX_ENV_VALUE = 2_048;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

type HostEnvironmentSource = Readonly<Record<string, string | undefined>>;

export type HostLaunchEnvironmentOptions = {
  platform: NodeJS.Platform;
  /** The launch's private home. HOMEDRIVE/HOMEPATH are projected from it, never from the real profile. */
  home: string;
  /** True only for a catalog-admitted native-profile helper; every other launch gets an empty result. */
  authorized: boolean;
};

function cleanValue(value: string | undefined, limit = MAX_ENV_VALUE) {
  return value !== undefined && value.length > 0 && value.length <= limit && !CONTROL_CHARACTER.test(value)
    ? value
    : undefined;
}

/** A local absolute Windows path: drive-letter rooted, no UNC/device path, no traversal segments. */
function localWindowsPath(value: string | undefined) {
  const candidate = cleanValue(value);
  if (!candidate || !/^[A-Za-z]:[\\/]/.test(candidate) || /[<>"|?*]/.test(candidate)) return;
  const segments = candidate
    .slice(2)
    .split(/[\\/]+/)
    .filter(Boolean);
  if (!segments.length || segments.some((segment) => segment === '.' || segment === '..')) return;
  return candidate;
}

function windowsIdentity(value: string | undefined) {
  const candidate = cleanValue(value, 256);
  if (!candidate || /[\\/:*?"<>|\s]/.test(candidate)) return;
  return candidate;
}

/**
 * Windows synthesizes HOMEDRIVE/HOMEPATH from the user token when the child env omits them, so an
 * isolated launch must always project its own home here instead of letting the real profile leak.
 */
export function windowsHomeEnvironment(home: string): Record<string, string> {
  const candidate = localWindowsPath(home);
  if (!candidate) return {};
  const segments = candidate
    .slice(2)
    .split(/[\\/]+/)
    .filter(Boolean);
  return {
    HOMEDRIVE: candidate.slice(0, 2).toUpperCase(),
    HOMEPATH: `\\${segments.join('\\')}`,
  };
}

const PROXY_ENDPOINT =
  /^(https?):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?\/?$/i;

function proxyHost(host: string) {
  if (host.startsWith('[')) return /^\[[0-9A-Fa-f:.]+\]$/.test(host);
  const labels = host.split('.');
  if (!labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) return false;
  if (/^\d+(?:\.\d+){3}$/.test(host) && !labels.every((label) => Number(label) <= 255)) return false;
  return true;
}

/**
 * An HTTP(S) proxy endpoint without credentials, query/fragment, path or dot segments. Validation
 * runs on the raw value before URL normalization, so `user:pass@`, `%2e`, encoded separators and
 * normalization tricks cannot erase the evidence before it is checked.
 */
function proxyEndpoint(value: string | undefined) {
  const candidate = cleanValue(value);
  if (!candidate || /[@?#\\\s%]/.test(candidate)) return;
  const match = PROXY_ENDPOINT.exec(candidate);
  if (!match || !proxyHost(match[2])) return;
  const port = match[3];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535)) return;
  return candidate;
}

function noProxyEntry(entry: string) {
  if (entry === '*') return true;
  if (entry.startsWith('[')) return /^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/.test(entry);
  // Bare IPv6 literals (for example ::1) are common; bracketed forms are handled above.
  if ((entry.match(/:/g) ?? []).length > 1) return /^[0-9A-Fa-f:]+$/.test(entry);
  const [host, port, ...rest] = entry.split(':');
  if (rest.length || !host || (port !== undefined && !/^\d{1,5}$/.test(port))) return false;
  return /^(?:\*\.)?\.?[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(host);
}

function noProxyList(value: string | undefined) {
  const candidate = cleanValue(value, 4_096);
  if (!candidate || /[\\/@?#]/.test(candidate)) return;
  const entries = candidate
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.length || !entries.every(noProxyEntry)) return;
  return entries.join(',');
}

function samePath(left: string, right: string, platform: NodeJS.Platform) {
  if (platform !== 'win32') return left === right;
  return left.replaceAll('/', '\\').toLowerCase() === right.replaceAll('/', '\\').toLowerCase();
}

/** An existing local regular certificate file. Remote, relative, linked, wildcard and query forms are dropped. */
function certificateBundle(value: string | undefined, platform: NodeJS.Platform) {
  const candidate = cleanValue(value);
  if (!candidate || /[?#*%]/.test(candidate) || candidate.startsWith('\\\\') || candidate.startsWith('//')) return;
  if (platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(candidate) : !candidate.startsWith('/')) return;
  try {
    const stat = lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    // A regular file reached through a linked parent is still outside the admitted certificate path.
    if (!samePath(candidate, realpathSync(candidate), platform)) return;
  } catch {
    return;
  }
  return candidate;
}

/**
 * Project approved Host values for one launch. With `authorized: false` this is empty, so isolated
 * discovery probes keep only their neutral home and never see the member's profile or network policy.
 */
export function readHostNativeEnvironment(
  source: HostEnvironmentSource,
  { platform, home, authorized }: HostLaunchEnvironmentOptions,
): Record<string, string> {
  if (!authorized) return {};
  const environment: Record<string, string> = {};
  if (platform === 'win32') {
    Object.assign(environment, windowsHomeEnvironment(home));
    for (const key of ['USERNAME', 'USERDOMAIN'] as const) {
      const value = windowsIdentity(source[key]);
      if (value) environment[key] = value;
    }
    for (const key of ['ProgramData', 'ALLUSERSPROFILE'] as const) {
      const value = localWindowsPath(source[key]);
      if (value) environment[key] = value;
    }
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY'] as const) {
    const value = proxyEndpoint(source[key]);
    if (value) environment[key] = value;
  }
  const noProxy = noProxyList(source.NO_PROXY);
  if (noProxy) environment.NO_PROXY = noProxy;
  const certificate = certificateBundle(source.NODE_EXTRA_CA_CERTS, platform);
  if (certificate) environment.NODE_EXTRA_CA_CERTS = certificate;
  return environment;
}
