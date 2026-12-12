import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

const semver = createRequire(import.meta.url)('semver') as {
  valid(version: string): string | null;
  gte(version: string, minimum: string): boolean;
};

const minimumDshDesktopVersion = '0.2.2-rc.5';

function isDirectFile(path: string) {
  return lstatSync(path).isFile() && realpathSync(path).toLowerCase() === resolve(path).toLowerCase();
}

/** Validate the co-located Desktop launch contract, independently of release version/formatting. */
export function resolveDshDesktopLaunch(command: string, args: readonly string[]) {
  if (!/^dsh\.cmd$/i.test(basename(command))) return null;
  try {
    if (!isDirectFile(command)) return null;
    const lines = readFileSync(command, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^(?:rem\s|::)/i.test(line));
    if (
      lines.length !== 5 ||
      !/^@echo\s+off$/i.test(lines[0]!) ||
      !/^setlocal\s+DisableDelayedExpansion$/i.test(lines[1]!) ||
      !/^set\s+"ELECTRON_RUN_AS_NODE=1"$/i.test(lines[2]!) ||
      !/^exit\s+\/b\s+%errorlevel%$/i.test(lines[4]!)
    )
      return null;
    const launch = /^"(%~dp0[^"\r\n]+)"\s+--expose-internals\s+"(%~dp0[^"\r\n]+)"\s+%\*$/i.exec(lines[3]!);
    if (!launch) return null;
    const root = resolve(dirname(command), '../../../..');
    const resources = join(root, 'resources');
    const executable = join(root, 'DeepSeek Harness.exe');
    const entry = join(resources, 'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
    if (
      resolve(dirname(command), launch[1]!.slice(5).replaceAll('\\', '/')).toLowerCase() !== executable.toLowerCase() ||
      resolve(dirname(command), launch[2]!.slice(5).replaceAll('\\', '/')).toLowerCase() !== entry.toLowerCase()
    )
      return null;
    if (!isDirectFile(executable) || !isDirectFile(join(resources, 'app.asar'))) return null;
    return {
      command: executable,
      args: ['--expose-internals', entry, ...args] satisfies [string, string, ...string[]],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  } catch {
    return null;
  }
}

/** Only report compatibility for the standard Windows DSH Desktop ACP launch. */
export function dshDesktopL0Compatibility(command: string, args: readonly string[]) {
  if (process.platform !== 'win32' || args[0] !== '--profile' || args[1] !== 'acp') return undefined;
  // Onboarding may save prior configuration overlays. Keep them in order and
  // limit this path to the standard ACP profile and its explicit patch files.
  const patches = args.slice(2);
  if (
    patches.length % 2 !== 0 ||
    !patches.every((arg, index) => (index % 2 === 0 ? arg === '--patch' : isAbsolute(arg)))
  )
    return undefined;
  const plan = resolveDshDesktopLaunch(command, args);
  if (!plan) return undefined;
  try {
    const manifest = join(dirname(plan.command), 'resources/runtime/primary-runtime/runtime.json');
    if (!isDirectFile(manifest)) return { supported: false };
    const metadata = z.object({ desktopVersion: z.string() }).parse(JSON.parse(readFileSync(manifest, 'utf8')));
    const { desktopVersion } = metadata;
    return {
      desktopVersion,
      supported: semver.valid(desktopVersion) !== null && semver.gte(desktopVersion, minimumDshDesktopVersion),
    };
  } catch {
    return { supported: false };
  }
}

const desktopRegistryValue = /^\s+(DisplayName|InstallLocation)\s+(REG_SZ|REG_EXPAND_SZ)\s+(.*)$/i;

function registrySections(stdout: string) {
  const sections: { key: string; values: Map<string, string> }[] = [];
  let current: { key: string; values: Map<string, string> } | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const key = /^(HKEY_[^\r\n]*)$/i.exec(line);
    if (key) {
      current = { key: key[1]!, values: new Map() };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    const value = desktopRegistryValue.exec(line);
    if (value) current.values.set(value[1]!.toLowerCase(), value[3]!.trim());
  }
  return sections;
}

/** Extract the uninstall subkeys whose DisplayName is exactly DeepSeek Harness. */
export function parseDshDesktopRegistryKeys(stdout: string) {
  return registrySections(stdout)
    .filter(({ values }) => values.get('displayname')?.toLowerCase() === 'deepseek harness')
    .map(({ key }) => key);
}

/** Extract one InstallLocation value, preserving internal spaces in the path. */
export function parseDshDesktopInstallLocation(stdout: string) {
  for (const { values } of registrySections(stdout)) {
    const location = values.get('installlocation');
    if (location) return location;
  }
}

const DESKTOP_COMMANDS_CACHE_TTL_MS = 30_000;
let desktopCommandsCache: { at: number; commands: string[] } | undefined;

/** @internal — drop the short registry discovery cache (tests and explicit Host refresh). */
export function clearDshDesktopDiscoveryCache(): void {
  desktopCommandsCache = undefined;
}

/** Decode InstallLocation from a UTF-16LE `reg.exe export` file (preserves Unicode paths). */
export function parseDshDesktopRegExport(content: string): string | undefined {
  const unfolded = content.replace(/^\uFEFF/, '').replace(/\\\r?\n[ \t]*/g, '');
  const szMatch = /^"InstallLocation"="((?:\\.|[^"\r\n])*)"\s*$/im.exec(unfolded);
  if (szMatch) {
    return szMatch[1]!.replace(/\\(.)/g, '$1').trim() || undefined;
  }
  const expandMatch = /^"InstallLocation"=hex\(2\):([0-9a-f,\s]+)$/im.exec(unfolded);
  if (!expandMatch) return undefined;
  const bytes = expandMatch[1]!
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((hex) => Number.parseInt(hex, 16));
  if (!bytes.length) return undefined;
  const decoded = Buffer.from(bytes).toString('utf16le').replace(/\0+$/u, '').trim();
  return decoded || undefined;
}

async function readRegistryInstallLocation(key: string): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-reg-'));
  const exportFile = join(dir, 'key.reg');
  try {
    await queryRegistry(['export', key, exportFile, '/y']);
    const content = await readFile(exportFile, 'utf16le');
    return parseDshDesktopRegExport(content);
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Read Desktop installation metadata; no Harness process or package manager is started.
 *
 * The no-roots path reads the three uninstall hives directly with `reg.exe`. A filtered native
 * query costs tens of milliseconds, while the previous cold PowerShell process cost ~2s and was
 * the dominant part of the cold `POST /detect` budget. A short cache keeps the hot path stable
 * while an explicit refresh still bypasses it.
 */
export async function findDshDesktopCommands(
  installRoots?: string[],
  options: { refresh?: boolean } = {},
): Promise<string[]> {
  if (installRoots) return readDshDesktopCommands(installRoots);
  if (!options.refresh) {
    const cached = desktopCommandsCache;
    if (cached && Date.now() - cached.at < DESKTOP_COMMANDS_CACHE_TTL_MS) return cached.commands;
  }
  const commands = await readDshDesktopCommands();
  desktopCommandsCache = { at: Date.now(), commands };
  return commands;
}

async function readDshDesktopCommands(installRoots?: string[]): Promise<string[]> {
  let roots = installRoots;
  if (!roots) {
    if (process.platform !== 'win32') return [];
    roots = await readDesktopUninstallRoots();
    if (roots.length === 0) return [];
  }
  const commands = [
    ...new Set(
      roots
        .map((root) => join(root, 'resources/runtime/cli/bin/dsh.cmd'))
        .filter((command) => resolveDshDesktopLaunch(command, []))
        .map((command) => realpathSync(command)),
    ),
  ];
  if (commands.length < 2 || installRoots) return commands;
  const { processes } = await readDesktopState().catch(() => ({ processes: [] }));
  const running = commands.filter(
    (command) => runningProfiles(resolveDshDesktopLaunch(command, [])!.command, processes).length,
  );
  return running.length === 1 ? running : commands;
}

const DESKTOP_UNINSTALL_KEYS = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
] as const;

/** Native registry read; `reg.exe` exits 1 when a filtered search finds nothing. */
function queryRegistry(args: readonly string[], timeout = 3_000) {
  return new Promise<string>((resolve) => {
    execFile(
      'reg.exe',
      [...args],
      { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 256 * 1024 },
      (_error, stdout) => resolve(typeof stdout === 'string' ? stdout : ''),
    );
  });
}

function exactDisplayNameKeys(stdout: string) {
  const keys = new Set<string>();
  let current: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (/^HKEY_[^\r\n]+$/i.test(line)) {
      current = line.trim();
      continue;
    }
    if (!current) continue;
    const match = /^\s+DisplayName\s+REG_\w+\s+(.+?)\s*$/i.exec(line);
    if (match?.[1] === 'DeepSeek Harness') keys.add(current);
  }
  return [...keys];
}

/**
 * Locate `DeepSeek Harness` install roots without starting PowerShell.
 *
 * A localised `reg.exe` message is irrelevant: only ASCII key/value names and the product's own
 * DisplayName are parsed. The filtered `/s /f ... /d` search visits the hive in ~30–90ms instead
 * of serialising every uninstall value through a cold Windows PowerShell process (~2s).
 */
async function readDesktopUninstallRoots(): Promise<string[]> {
  const searches = await Promise.all(
    DESKTOP_UNINSTALL_KEYS.map((key) => queryRegistry(['query', key, '/s', '/f', 'DeepSeek Harness', '/d'])),
  );
  const keys = [...new Set(searches.flatMap(exactDisplayNameKeys))];
  const roots = await Promise.all(keys.map((key) => readRegistryInstallLocation(key)));
  return [...new Set(roots.filter((root): root is string => typeof root === 'string' && root.trim() !== ''))];
}

function runDesktopQuery(script: string, timeout: number) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

async function readDesktopState(timeout = 5_000) {
  // Project at the CIM provider. Selecting fields after enumeration still retrieves every process property.
  const script = [
    `$processes = @(Get-CimInstance -Query "SELECT ExecutablePath,CommandLine FROM Win32_Process WHERE Name='DeepSeek Harness.exe'" -ErrorAction Stop | Select-Object ExecutablePath,CommandLine)`,
    `ConvertTo-Json -Depth 3 @{ userHome=[Environment]::GetEnvironmentVariable('DSH_HOME','User'); machineHome=[Environment]::GetEnvironmentVariable('DSH_HOME','Machine'); processes=$processes }`,
  ].join('\n');
  const stdout = await runDesktopQuery(script, timeout);
  return z
    .object({
      userHome: z.string().nullable(),
      machineHome: z.string().nullable(),
      processes: z.array(z.object({ ExecutablePath: z.string().nullable(), CommandLine: z.string().nullable() })),
    })
    .parse(JSON.parse(stdout));
}

function runningProfiles(executable: string, processes: Awaited<ReturnType<typeof readDesktopState>>['processes']) {
  const entry = join(
    dirname(executable),
    'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
  );
  return processes.flatMap((process) => {
    if (!process.ExecutablePath || resolve(process.ExecutablePath).toLowerCase() !== resolve(executable).toLowerCase())
      return [];
    const args = (process.CommandLine?.match(/"[^"]*"|\S+/g) ?? []).map((arg) => arg.replace(/^"|"$/g, ''));
    const index = args.findIndex((arg) => resolve(arg).toLowerCase() === entry.toLowerCase());
    const profile = args[index + 2];
    return index >= 0 && profile && isAbsolute(profile) && /[\\/]profiles[\\/]desktop$/i.test(profile) ? [profile] : [];
  });
}

/** Bind a running Desktop's profile, or the native HOME candidate when it is not running. */
export async function resolveDshDesktopHome(command: string) {
  const plan = resolveDshDesktopLaunch(command, []);
  if (!plan) throw Error('dsh_setup_custom_startup');
  // A cold Windows CIM provider can take longer than optional install discovery.
  // Preparing a member requires the live profile, so give that read its own budget.
  const value = await readDesktopState(15_000);
  const unique = [...new Set(runningProfiles(plan.command, value.processes).map((profile) => realpathSync(profile)))];
  if (unique.length > 1) throw Error('dsh_setup_desktop_ambiguous');
  if (unique[0]) return { nativeHome: dirname(dirname(unique[0])), nativeCwd: unique[0] };
  const configured = [value.userHome, value.machineHome, process.env.DSH_HOME].find((value) => value?.trim());
  const candidate = configured?.replace(/^~(?=$|[\\/])/, homedir()) ?? join(homedir(), '.dsh');
  if (!isAbsolute(candidate)) throw Error('dsh_setup_profile_required');
  const nativeHome = realpathSync(candidate);
  return { nativeHome, nativeCwd: join(nativeHome, 'profiles/desktop') };
}

interface DshAdapterDesktop {
  readonly command?: string;
  readonly startupArgs?: string[];
  readonly state:
    | { readonly status: 'ready'; readonly version: string }
    | { readonly status: 'unavailable'; readonly reason: string }
    | { readonly status: 'not-installed' };
}

/**
 * Project the cached Desktop command discovery into the adapter contract. Detection calls this for
 * every `detect` request, so it must not start a new PowerShell query each time; an explicit
 * refresh reaches the registry again.
 */
export async function findDshAdapterDesktop(options: { refresh?: boolean } = {}): Promise<DshAdapterDesktop> {
  if (process.platform !== 'win32') return { state: { status: 'unavailable', reason: 'dsh_windows_only' } };
  const commands = await findDshDesktopCommands(undefined, { refresh: options.refresh });
  const [command] = commands;
  if (!command) return { state: { status: 'not-installed' } };
  if (commands.length > 1) return { state: { status: 'unavailable', reason: 'dsh_setup_desktop_ambiguous' } };
  const startupArgs = ['--profile', 'acp'];
  const compatibility = dshDesktopL0Compatibility(command, startupArgs);
  if (!compatibility?.supported || !compatibility.desktopVersion)
    return { state: { status: 'unavailable', reason: 'dsh_desktop_version_unsupported' } };
  return { command, startupArgs, state: { status: 'ready', version: compatibility.desktopVersion } };
}
