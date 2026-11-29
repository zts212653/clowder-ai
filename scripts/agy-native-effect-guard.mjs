#!/usr/bin/env node
// F325: only the AGY wire vocabulary lives here. Target decisions remain F306's.
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { commandTouchesAgyControl } from './agy-native-control-commands.mjs';
import {
  isPhysicalTargetWithinWorkspace,
  recordApprovedAgyCommand,
  recordPostToolUseAgyCommand,
  requestAgyNativeApproval,
  resolveBoundCommandTask,
} from './agy-native-task-ledger.mjs';
import { decideAgyMediaRead } from './lib/agy-media-read-budget.mjs';
import { readSelfHostFacet } from './lib/self-host-facet.mjs';
import { kernelPath } from './lib/shell-directory.mjs';
import { appendNativeDenial, guardReason } from './native-effect-audit.mjs';
import { decideNativeHookPayload } from './native-effect-target-guard.mjs';
import { nativeSecretDenial } from './native-secret-policy.mjs';

const vocabulary = JSON.parse(
  readFileSync(new URL('../assets/agy-native-tool-vocabulary.json', import.meta.url), 'utf8'),
);
const FILE_WRITERS = new Set(vocabulary.fileWriters);
const COMMANDS = new Set(vocabulary.commands);
const DELEGATED_TOOLS = new Set(vocabulary.delegatedTools);
const READERS = new Set(vocabulary.readOnlyComponents);
const CONTROL_ENTRIES = new Set(['hooks.json', 'mcp_config.json', 'agents', 'plugins', 'skills.json']);

function commandInDirectory(command, cwd) {
  if (process.platform === 'win32') {
    const path = cwd.replaceAll("'", "''");
    return `try { Set-Location -LiteralPath '${path}' -ErrorAction Stop } catch { exit 1 }\n${command}`;
  }
  const path = `'${cwd.replaceAll("'", `'"'"'`)}'`;
  return `cd -P -- ${path} || exit "$?"\n${command}`;
}

function commandDirectory(args, defaultCwd) {
  return typeof args.Cwd === 'string' ? args.Cwd : defaultCwd;
}

function commandOverwrite(name, args, command, cwd) {
  if (name === 'run_command') return { CommandLine: commandInDirectory(command, cwd) };
  if (args.Cwd !== cwd) return { Cwd: cwd };
  return undefined;
}

function profileControlPath(path, profileHome) {
  if (!profileHome) return false;
  const normalized = path.replaceAll('\\', '/');
  const roots = [resolve(profileHome), kernelPath(profileHome)]
    .filter(Boolean)
    .map((root) => root.toLowerCase().replaceAll('\\', '/'));
  if (roots.includes(normalized)) return true;
  const root = roots.find((root) => normalized.startsWith(`${root}/`));
  // The run's data alias is the account's native storage. Keep ordinary brain
  // artifacts writable there; configuration and the alias directory itself stay protected.
  let suffix = (root ? normalized.slice(root.length + 1) : '').replace(
    /^\.cat-cafe-native-runs\/run-[a-z0-9]+\/(?=\.gemini\/antigravity-cli\/)/,
    '',
  );
  const view = suffix.match(/^\.cat-cafe-account-views\/[a-f0-9]{64}(?:\/(.*))?$/);
  if (view) suffix = `.gemini/antigravity-cli${view[1] ? `/${view[1]}` : ''}`;
  return (
    suffix === '.cat-cafe-account-views' ||
    suffix === 'library' ||
    suffix === 'library/keychains' ||
    suffix.startsWith('library/keychains/') ||
    suffix === 'library/preferences' ||
    suffix === 'library/preferences/com.apple.security.plist' ||
    suffix === '.gemini/antigravity-cli/antigravity-oauth-token' ||
    suffix === '.gemini' ||
    suffix === '.gemini/antigravity-cli' ||
    suffix === '.gemini/antigravity-acp' ||
    /^\.gemini\/antigravity-acp\/(?:settings\.json|acp_token\.json|acp_business_token\.json|trusted_workspaces\.json)$/.test(
      suffix,
    ) ||
    suffix === '.gemini/config' ||
    suffix.startsWith('.gemini/config/') ||
    /^\.gemini\/antigravity-cli\/(?:settings\.json|skills(?:\/|$)|plugins(?:\/|$)|\.cat-cafe-skills[-.])/.test(
      suffix,
    ) ||
    suffix.startsWith('.cat-cafe-native-turn.sqlite') ||
    suffix === '.cat-cafe-native-runs' ||
    suffix.startsWith('.cat-cafe-native-runs/')
  );
}

function controlPath(path, cwd, profileHome) {
  if (typeof path !== 'string' || !path) return false;
  const absolute = isAbsolute(path) ? path : `${cwd}/${path}`;
  // Preserve ownership of the profile view even when its skill symlink points
  // into an ordinary workspace, where authoring the source is allowed.
  if (profileControlPath(resolve(absolute).toLowerCase(), profileHome)) return true;
  let parent = absolute;
  const suffix = [];
  while (!kernelPath(parent) && dirname(parent) !== parent) {
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
  const physical = join(kernelPath(parent) ?? parent, ...suffix)
    .toLowerCase()
    .replaceAll('\\', '/');
  const segments = physical.split('/');
  const agents = segments.lastIndexOf('.agents');
  if (agents >= 0 && (agents === segments.length - 1 || CONTROL_ENTRIES.has(segments[agents + 1]))) return true;
  return profileControlPath(physical, profileHome);
}

/** Never emit an empty allow: AGY treats a successful hook with empty stdout as permission. */
export function decideAgyNativeHookPayload(payload, options = {}) {
  const deny = (reason) => ({ decision: 'deny', reason: `Clowder AI native guard: ${reason}` });
  if (payload && typeof payload === 'object' && payload.hookEventName === 'PostToolUse') {
    recordPostToolUseAgyCommand(payload, options);
    return {};
  }
  if (!payload || typeof payload !== 'object' || !payload.toolCall || typeof payload.toolCall !== 'object')
    return deny('invalid AGY tool payload');
  const { name, args } = payload.toolCall;
  if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args))
    return deny('invalid AGY tool arguments');
  if (options.watcherTools !== undefined) {
    const allowed = options.watcherTools?.[args.ServerName];
    return name === 'call_mcp_tool' && Array.isArray(allowed) && allowed.includes(args.ToolName)
      ? { decision: 'allow' }
      : deny('watcher invocation permits only named MCP tools');
  }
  if (options.pluginServerName !== undefined) {
    return /^[A-Za-z0-9_.-]+$/.test(options.pluginServerName) &&
      name === 'call_mcp_tool' &&
      args.ServerName === options.pluginServerName &&
      typeof args.ToolName === 'string' &&
      args.ToolName.length > 0
      ? { decision: 'allow' }
      : deny('member invocation permits only its issued MCP server');
  }
  const isControl = (path, directory, profileHome) =>
    controlPath(path, directory, profileHome) ||
    (options.toolHome && controlPath(path, directory, options.toolHome)) ||
    (options.credentialHome && controlPath(path, directory, options.credentialHome));

  const isTaskInput =
    options.workspaceRoot !== undefined &&
    (name === 'send_command_input' || (name === 'manage_task' && args.Action === 'send_input'));
  if (isTaskInput) {
    if (options.readOnly) return deny('read-only invocation');
    if (typeof options.workspaceRoot !== 'string' || !isAbsolute(options.workspaceRoot))
      return deny('invalid host command workspace');
    const taskId = name === 'send_command_input' ? (args.CommandId ?? args.TaskId) : args.TaskId;
    const inputText = args.Input;
    if (typeof inputText !== 'string') return deny('missing terminal input');
    const bound = resolveBoundCommandTask(payload, taskId, options);
    if (!bound.ok) return deny(bound.reason);
    const boundCwd = bound.entry.cwd;
    const taskSecretDenial = nativeSecretDenial({ tool_name: name, tool_input: args, cwd: boundCwd });
    if (taskSecretDenial) return deny(taskSecretDenial);
    if (
      inputText &&
      commandTouchesAgyControl(
        inputText,
        boundCwd,
        options.profileHome,
        isControl,
        0,
        options.toolHome ?? options.profileHome,
      )
    ) {
      return deny('AGY executable control-plane command');
    }
    // A live interpreter retains partial lines, cwd, variables and aliases.
    // Per-chunk shell checks cannot certify its eventual execution, including
    // a newline that commits previously buffered code.
    if (!bound.entry.dataInputContract && inputText.length > 0) {
      return deny('terminal input has no unchanged approved data-input contract; start a new run_command instead');
    }
    if (options.requireApproval) {
      return options.approvalBridgeFile
        ? requestAgyNativeApproval(payload, { decision: 'allow' }, boundCwd, options, {
            taskId,
            command: bound.entry.command,
          })
        : deny('interactive approval is required for terminal input');
    }
    return { decision: 'allow' };
  }

  const pinDirectory = COMMANDS.has(name) && options.workspaceRoot !== undefined;
  if (pinDirectory && (typeof options.workspaceRoot !== 'string' || !isAbsolute(options.workspaceRoot)))
    return deny('invalid host command workspace');
  if (pinDirectory && args.Cwd !== undefined && typeof args.Cwd !== 'string')
    return deny('invalid tool command workspace');
  let cwd = commandDirectory(args, pinDirectory ? options.workspaceRoot : payload.workspacePaths?.[0]);
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return deny('missing tool workspace');
  if (pinDirectory) {
    // Preserve symlink/.. kernel traversal, then freeze that one directory for
    // both policy evaluation and shell/workflow execution. Never fall back.
    cwd = kernelPath(cwd);
    if (!cwd) return deny('command workspace is unavailable');
  }
  // Preserve raw content and delegated arguments before effect/target projection.
  const secretTool =
    name === 'call_mcp_tool' && args.ServerName === 'browser' ? `mcp__browser__${args.ToolName}` : name;
  const secretInput = secretTool === name ? args : args.Arguments;
  const secretDenial = nativeSecretDenial({ tool_name: secretTool, tool_input: secretInput, cwd });
  if (secretDenial) return deny(secretDenial);
  if (options.readOnly && !READERS.has(name)) return deny('read-only invocation');
  if (name === 'read_file' || name === 'view_file') {
    const media = decideAgyMediaRead({
      target: args.Path ?? args.AbsolutePath ?? args.TargetFile,
      cwd,
      conversationId: payload.conversationId,
      profileHome: options.profileHome,
    });
    if (media?.decision === 'deny') return deny(media.reason);
  }

  let toolName;
  let toolInput;
  let overwrite;
  let fileTarget;
  let commandText;
  if (FILE_WRITERS.has(name)) {
    // 1.5 file tools execute Path; a legacy field must never substitute a
    // different target for policy checks, even in a malformed mixed payload.
    fileTarget = name === 'write_file' || name === 'edit_file' ? args.Path : (args.TargetFile ?? args.NotebookPath);
    if (typeof fileTarget !== 'string' || !fileTarget) return deny('missing file target');
    if (isControl(fileTarget, cwd, options.profileHome)) return deny('AGY executable control-plane write');
    toolName = name === 'write_to_file' || name === 'write_file' ? 'Write' : 'Edit';
    toolInput = { file_path: fileTarget };
  } else if (COMMANDS.has(name)) {
    const quote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;
    commandText =
      name === 'run_workflow'
        ? typeof args.Script === 'string'
          ? `python3 -c ${quote(args.Script)}`
          : typeof args.ScriptPath === 'string'
            ? `python3 ${quote(args.ScriptPath)}`
            : undefined
        : (args.CommandLine ?? args.Input);
    if (typeof commandText !== 'string' || !commandText) return deny('missing command');
    // The CLI hot-loads these programs outside its terminal sandbox. Their
    // protection is carrier integrity, not another list of protected project files.
    if (
      commandTouchesAgyControl(
        commandText,
        cwd,
        options.profileHome,
        isControl,
        0,
        options.toolHome ?? options.profileHome,
      )
    ) {
      return deny('AGY executable control-plane command');
    }
    toolName = 'Bash';
    toolInput = { command: commandText };
    if (pinDirectory) {
      // CLI 1.4.10 ignores run_command.Cwd, but its documented hook argument
      // overwrite executes CommandLine verbatim. Workflows still honor Cwd.
      overwrite = commandOverwrite(name, args, commandText, cwd);
    }
  } else {
    // Browser, MCP and model-native interactions retain their canonical
    // provider/callback authority. They do not become shell or file commands.
    return DELEGATED_TOOLS.has(name) ? { decision: 'allow' } : deny(`unknown or unqualified native operation: ${name}`);
  }
  const projected = { tool_name: toolName, tool_input: toolInput, cwd };
  const verdict = decideNativeHookPayload(projected, options);
  options.onTargetDecision?.(projected, verdict);
  if (verdict.decision !== 'allow') return { decision: 'deny', reason: guardReason(verdict) };

  const allowedResult = { decision: 'allow', ...(overwrite ? { overwrite } : {}) };
  if (options.requireApproval) {
    if (
      FILE_WRITERS.has(name) &&
      options.allowWorkspaceWrites &&
      isPhysicalTargetWithinWorkspace(fileTarget, cwd, options.workspaceRoot)
    ) {
      return allowedResult;
    }
    if (!options.approvalBridgeFile) {
      return deny('request-review mode requires interactive approval or operator scope grant');
    }
    return requestAgyNativeApproval(payload, allowedResult, cwd, options).then((approved) => {
      if (approved.decision === 'allow' && name === 'run_command' && commandText) {
        recordApprovedAgyCommand(payload, cwd, commandText, options, overwrite?.CommandLine);
      }
      return approved;
    });
  }
  if (name === 'run_command' && commandText) {
    recordApprovedAgyCommand(payload, cwd, commandText, options, overwrite?.CommandLine);
  }
  return allowedResult;
}

async function main() {
  let raw = '';
  try {
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) throw new Error('oversized hook input');
    }
    const hostHome = process.argv[2];
    // The carrier account is frozen in the host-generated command. A command
    // shell may restore HOME for tools without changing this protection root.
    const profileHome = process.argv[4] || process.env.HOME;
    const toolHome = process.env.CAT_CAFE_NATIVE_TOOL_HOME || process.env.HOME;
    if (toolHome) process.env.HOME = toolHome;
    const extraFlags = process.argv.slice(5);
    const workspaceArg =
      process.argv[5] !== undefined && !process.argv[5].startsWith('--') ? process.argv[5] : undefined;
    const decision = await decideAgyNativeHookPayload(JSON.parse(raw), {
      profileHome,
      toolHome,
      credentialHome: extraFlags
        .find((arg) => arg.startsWith('--credential-home='))
        ?.slice('--credential-home='.length),
      requireApproval: extraFlags.includes('--require-approval'),
      allowWorkspaceWrites: extraFlags.includes('--allow-workspace-writes'),
      approvalBridgeFile: extraFlags
        .find((arg) => arg.startsWith('--approval-bridge-file='))
        ?.slice('--approval-bridge-file='.length),
      ...(workspaceArg !== undefined ? { workspaceRoot: workspaceArg } : {}),
      readOnly: process.argv[3] === 'read-only',
      ...(process.argv[3] === 'watcher'
        ? {
            watcherTools: JSON.parse(
              extraFlags.find((arg) => arg.startsWith('--watcher-tools='))?.slice('--watcher-tools='.length) ?? 'null',
            ),
          }
        : {}),
      ...(process.argv[3] === 'plugin-native' ? { pluginServerName: process.argv[6] ?? '' } : {}),
      selfHost: () => readSelfHostFacet({ ...(hostHome ? { homeDir: hostHome } : {}) }),
      onTargetDecision: (payload, verdict) =>
        appendNativeDenial(
          payload,
          { ...verdict, source: { ...verdict.source, provider: 'agy' } },
          hostHome ? { homeDir: hostHome } : {},
        ),
    });
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  } catch {
    process.stdout.write(
      `${JSON.stringify({ decision: 'deny', reason: 'Clowder AI native guard could not validate this tool call' })}\n`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
