import { execFile } from 'node:child_process';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { ENV_VARS } from '../../config/env-registry.js';

const exec = promisify(execFile);
type WindowsFileAction = 'open' | 'open-with' | 'reveal';
type ShellError = 'default_application_unavailable' | 'not_found' | 'access_denied' | 'file_action_failed';

const shell = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ClowderFileShell {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ShellExecuteInfo {
    public int Size;
    public uint Mask;
    public IntPtr Window;
    public string Verb, File, Parameters, Directory;
    public int Show;
    public IntPtr Instance, ItemIdList;
    public string Class;
    public IntPtr ClassKey;
    public uint HotKey;
    public IntPtr IconOrMonitor, Process;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct OpenAsInfo {
    public string File, Class;
    public uint Flags;
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  static extern bool ShellExecuteExW(ref ShellExecuteInfo info);

  [DllImport("shell32.dll")]
  static extern int SHOpenWithDialog(IntPtr window, ref OpenAsInfo info);

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int SHParseDisplayName(string name, IntPtr context, out IntPtr pidl, uint mask, IntPtr attributes);

  [DllImport("shell32.dll")]
  static extern int SHOpenFolderAndSelectItems(IntPtr pidl, uint count, IntPtr children, uint flags);

  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int AssocQueryStringW(uint flags, uint kind, string association, string verb, StringBuilder value, ref uint size);

  public static int Run(string action, string path) {
    if (action == "open") {
      string extension = System.IO.Path.GetExtension(path);
      if (!String.IsNullOrEmpty(extension) && Application(extension) == "no-default") return 1155;
      var info = new ShellExecuteInfo {
        Size = Marshal.SizeOf(typeof(ShellExecuteInfo)),
        Mask = 0x400 | 0x100, // NO_UI | NOASYNC
        Verb = "open",
        File = path,
        Show = 1
      };
      return ShellExecuteExW(ref info) ? 0 : Marshal.GetLastWin32Error();
    }
    if (action == "open-with") {
      var info = new OpenAsInfo { File = path, Flags = 4 }; // OAIF_EXEC
      return SHOpenWithDialog(IntPtr.Zero, ref info);
    }
    IntPtr pidl;
    int result = SHParseDisplayName(path, IntPtr.Zero, out pidl, 0, IntPtr.Zero);
    if (result != 0) return result;
    try { return SHOpenFolderAndSelectItems(pidl, 0, IntPtr.Zero, 0); }
    finally { Marshal.FreeCoTaskMem(pidl); }
  }

  public static string Application(string extension) {
    // ASSOCSTR_FRIENDLYAPPNAME for the effective open verb.
    uint size = 1024;
    var name = new StringBuilder((int)size);
    int result = AssocQueryStringW(0x400, 4, extension, "open", name, ref size);
    if (result == unchecked((int)0x80070483)) return "no-default";
    return result == 0 && name.Length > 0 ? "name:" + name.ToString() : "";
  }
}
'@
$action = $env:CLOWDER_FILE_SHELL_ACTION
$target = $env:CLOWDER_FILE_SHELL_TARGET
# The action arguments are transport for this shell only; the application must not inherit them.
Remove-Item Env:CLOWDER_FILE_SHELL_ACTION, Env:CLOWDER_FILE_SHELL_TARGET -ErrorAction SilentlyContinue
if ($action -eq 'association') {
  [ClowderFileShell]::Application($target)
} else {
  [ClowderFileShell]::Run($action, $target)
}
`;
const encodedShell = Buffer.from(shell, 'utf16le').toString('base64');

/** Host configuration names: endpoints, stores, paths and feature flags the service reads for itself. */
const HOST_CONFIG_NAMES: ReadonlySet<string> = new Set(ENV_VARS.map((definition) => definition.name.toUpperCase()));

/** Host-owned namespaces, including values assigned at runtime without an env-registry entry. */
const HOST_NAME_PREFIXES = ['CAT_CAFE_', 'CAT_TEMPLATE_', 'CAT_CODEX_', 'CLOWDER_', 'DSH_'] as const;

/** Credential-shaped names stay inside the API process even if something is unregistered. */
const CREDENTIAL_ENV_NAME =
  /(?:^|_)(?:KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|SALT)(?:_|$)/i;

/** Runtime flags the desktop Host sets for its own process tree, not for the user's tools. */
const HOST_RUNTIME_NAMES: ReadonlySet<string> = new Set(['NODE_ENV', 'NODE_PATH', 'PROMPT_DEBUG']);

/**
 * Conventional variables a user also sets for their own tools. Clowder reads
 * them, but they describe the user's environment rather than Host configuration.
 */
const USER_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  'ALL_PROXY',
  'DEBUG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ANTHROPIC_BASE_URL',
  'GEMINI_BASE_URL',
  'KIMI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_BASE_URL',
  'OPENCODE_BASE_URL',
]);

function isHostOwnedEnvironmentName(name: string): boolean {
  const upper = name.toUpperCase();
  if (USER_ENVIRONMENT_NAMES.has(upper)) return false;
  if (HOST_RUNTIME_NAMES.has(upper) || HOST_CONFIG_NAMES.has(upper)) return true;
  if (HOST_NAME_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return CREDENTIAL_ENV_NAME.test(upper);
}

/**
 * A launched application inherits the user's own environment, so a cold start
 * (no running instance to copy PATH, ComSpec, ProgramFiles, HOMEDRIVE from) can
 * still find its tools. Only Host-owned configuration and credentials stay behind.
 */
function buildApplicationEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || isHostOwnedEnvironmentName(name)) continue;
    environment[name] = value;
  }
  return environment;
}

async function invoke(action: WindowsFileAction | 'association', target: string) {
  // Paths stay native. PowerShell receives them as data, including spaces and percent signs.
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const env = buildApplicationEnvironment();
  env.CLOWDER_FILE_SHELL_ACTION = action;
  env.CLOWDER_FILE_SHELL_TARGET = target;
  const { stdout } = await exec(
    powershell,
    ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodedShell],
    {
      windowsHide: true,
      timeout: action === 'open-with' ? 0 : 8000,
      env,
    },
  );
  return stdout.trim();
}

export const windowsFileActions: {
  application(path: string): Promise<{ name?: string; noDefault?: boolean }>;
  run(action: WindowsFileAction, path: string): Promise<ShellError | undefined>;
} = {
  async application(path) {
    const extension = win32.extname(path);
    if (!extension) return {};
    const value = await invoke('association', extension).catch(() => '');
    if (value === 'no-default') return { noDefault: true };
    return value.startsWith('name:') ? { name: value.slice(5) } : {};
  },
  async run(action, path) {
    const value = await invoke(action, path).catch(() => '');
    if (!/^-?\d+$/.test(value)) return 'file_action_failed';
    const status = Number(value) >>> 0;
    const code = status >>> 16 === 0x8007 ? status & 0xffff : status;
    if (code === 0 || (action === 'open-with' && code === 1223)) return undefined;
    if (action === 'open' && (code === 1155 || code === 31)) return 'default_application_unavailable';
    if (code === 2 || code === 3) return 'not_found';
    if (code === 5) return 'access_denied';
    return 'file_action_failed';
  },
};
