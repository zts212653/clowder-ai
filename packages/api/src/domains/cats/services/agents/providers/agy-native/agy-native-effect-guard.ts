import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import {
  escapePowerShellSingleQuotedLiteral,
  windowsPowerShellPath,
} from '../../../../../../config/win32-fs-security.js';
import { validateAgyNativeConfigReceipt, writeAgyNativeConfigReceipt } from './agy-native-config-receipt.js';
import { agyNativeSteerHookSpec } from './run/agy-native-steer-mailbox.js';

function buildEffectGuardCommand(args: readonly string[]): string {
  if (process.platform === 'win32') {
    // AGY executes hook commands via cmd.exe on Windows. Wrap the invocation in
    // Windows PowerShell 5.1 `-EncodedCommand` (base64 UTF-16LE, strictly [A-Za-z0-9+/=])
    // using the explicit System32 binary path so PATH shadowing and cmd.exe (/c, /s /c,
    // /v:on delayed expansion) never interpret spaces, Unicode characters, &, %VAR%,
    // !VAR!, or quotes, while stdin/stdout/exit code pass through.
    const [executable, ...rest] = args;
    const script = `& ${escapePowerShellSingleQuotedLiteral(executable)} ${rest.map(escapePowerShellSingleQuotedLiteral).join(' ')}; exit $LASTEXITCODE`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const psExe = windowsPowerShellPath();
    const psInvocation = /\s/.test(psExe) ? `"${psExe.replaceAll('"', '""')}"` : psExe;
    return `${psInvocation} -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
  }
  const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
  return args.map(quote).join(' ');
}

/** Host-only config: an existing different hook is never overwritten or silently enabled. */
export function materializeAgyNativeEffectGuard(input: {
  profileHome: string;
  accountHome?: string;
  credentialHome?: string;
  runtimeRoot: string;
  readOnly: boolean;
  /** Host-admitted command directory; legacy hook callers can omit it. */
  workspaceRoot?: string;
  pluginServerName?: string;
  watcherTools?: Readonly<Record<string, readonly string[]>>;
  requireApproval?: boolean;
  allowWorkspaceWrites?: boolean;
  approvalBridgeFile?: string;
  /** Deliver mid-turn input before the next model call through the host mailbox hooks. */
  steerMailbox?: boolean;
}): string {
  const script = realpathSync(secretRuntimeScript('agy-native-effect-guard.mjs'));
  const resolvedWorkspace = input.workspaceRoot !== undefined ? realpathSync(input.workspaceRoot) : undefined;
  const preToolTimeout = input.approvalBridgeFile !== undefined ? 1800 : 5;
  const renderConfig = (mode: string): string => {
    // Carry the host state coordinate separately: isolated OAuth HOME is not the
    // home in which our daemon writes its self-host record.
    const command = buildEffectGuardCommand([
      process.execPath,
      script,
      homedir(),
      mode,
      input.accountHome ?? input.profileHome,
      ...(resolvedWorkspace !== undefined ? [resolvedWorkspace] : []),
      ...(input.pluginServerName !== undefined ? [input.pluginServerName] : []),
      ...(input.credentialHome !== undefined ? [`--credential-home=${input.credentialHome}`] : []),
      ...(input.watcherTools ? [`--watcher-tools=${JSON.stringify(input.watcherTools)}`] : []),
      ...(input.requireApproval ? ['--require-approval'] : []),
      ...(input.allowWorkspaceWrites ? ['--allow-workspace-writes'] : []),
      ...(input.approvalBridgeFile !== undefined ? [`--approval-bridge-file=${input.approvalBridgeFile}`] : []),
    ]);
    const config = {
      'cat-cafe-native-effect': {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: preToolTimeout }] }],
        PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command, timeout: 5 }] }],
      },
      ...(input.steerMailbox ? { 'cat-cafe-steer': agyNativeSteerHookSpec() } : {}),
    };
    return `${JSON.stringify(config, null, 2)}\n`;
  };
  const currentMode = input.watcherTools
    ? 'watcher'
    : input.pluginServerName !== undefined
      ? 'plugin-native'
      : input.readOnly
        ? 'read-only'
        : 'normal';
  const path = join(input.profileHome, '.gemini/config/hooks.json');
  const next = renderConfig(currentMode);
  if (existsSync(path)) {
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
      throw new Error('AGY native guard config is not a regular host file');
    const previous = readFileSync(path, 'utf8');
    // Mode changes only alter the host-generated command. Validate its full
    // shape before replacing; arbitrary profile programs remain inadmissible.
    const other =
      currentMode === 'read-only' || currentMode === 'normal'
        ? renderConfig(currentMode === 'read-only' ? 'normal' : 'read-only')
        : next;
    if (
      previous !== next &&
      previous !== other &&
      !validateAgyNativeConfigReceipt(input.profileHome, previous, input.runtimeRoot, undefined, 'guard')
    )
      throw new Error('AGY native guard config was altered after materialization');
  }
  writeFileSync(path, next, { encoding: 'utf8', mode: 0o600 });
  writeAgyNativeConfigReceipt(input.profileHome, next, input.runtimeRoot, undefined, 'guard');
  return path;
}
