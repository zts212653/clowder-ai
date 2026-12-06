import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { resolveWindowsSpawnPlan } from '../../../../utils/cli-spawn-win.js';
import { OPENCODE_AUTO_APPROVE_FLAG } from '../../../cats/services/agents/providers/opencode-auto-approval.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { sourceSemver } from '../../manager/local-directory-semver.js';
import { probeCliVersion } from './agent-adapter-platform-process.js';

export const openCodeNativeId = /^ses_[a-zA-Z0-9]+$/;
export const readOnlyAgent = 'cat-cafe-read-only';
export const finalizerAgent = 'cat-cafe-no-tool-finalizer';
export const finalizerPrompt =
  'The previous OpenCode turn stopped after a tool call. Do not call any tools. Use the result already in this session to write the final answer. If the result is insufficient, state the limitation.';

export function isCompatibleOpenCodeVersion(version: string): boolean {
  return sourceSemver.satisfies(version, '>=2.4.3');
}

export function parseOpenCodeVersion(banner: string): string | undefined {
  const match = /^opencode v(\d+\.\d+\.\d+)\s*$/im.exec(banner);
  return match && isCompatibleOpenCodeVersion(match[1]) ? match[1] : undefined;
}

export async function resolveOpenCodeExecutable(command: string | null, signal: AbortSignal, probe = probeCliVersion) {
  signal.throwIfAborted();
  if (!command) return;
  const plan = process.platform === 'win32' ? resolveWindowsSpawnPlan(command, []) : { command, shell: false };
  if (plan.shell || !isAbsolute(plan.command))
    throw new HostProviderLaunchRejected('OpenCode Run JSON executable path is not verified');
  const path = await realpath(plan.command);
  if (
    (process.platform === 'win32' && basename(path).toLowerCase() !== 'opencode.exe') ||
    !(await lstat(path)).isFile()
  )
    throw new HostProviderLaunchRejected('OpenCode Run JSON executable path is not verified');
  await access(path, constants.X_OK);
  const version = await probe(path, signal, parseOpenCodeVersion, { isolatedEnv: true });
  if (!version) throw new HostProviderLaunchRejected('OpenCode Run JSON requires native OpenCode 2.4.3 or newer');
  return { path, version };
}

export function openCodeRunJsonArgs(native: string | undefined, body: string, model: string, agent?: string) {
  return [
    'run',
    '--standalone',
    ...(agent ? ['--agent', agent] : []),
    ...(native ? ['--session', native] : []),
    ...(model ? ['-m', model] : []),
    '--format',
    'json',
    ...(agent ? [] : [OPENCODE_AUTO_APPROVE_FLAG]),
    '--',
    body,
  ];
}

export async function readOpenCodeRunJsonInstructions(scope: { config: string; project: string }) {
  const main = join(dirname(scope.config), 'system-prompt-l0.md');
  const addendum = join(scope.project, 'OPENCODE.md');
  try {
    const config = JSON.parse(await readFile(scope.config, 'utf8')) as { instructions?: unknown };
    if (!isDeepStrictEqual(config.instructions, [main, addendum]))
      throw new HostProviderLaunchRejected('OpenCode Run JSON adapter: frozen role instructions differ');
    const body = await readFile(main, 'utf8');
    if (!body.trim())
      throw new HostProviderLaunchRejected('OpenCode Run JSON adapter: frozen role instructions are empty');
    const injectionDecision = 'runtime_config_instruction';
    const files = [{ body, injectionDecision }];
    if (existsSync(addendum)) files.push({ body: await readFile(addendum, 'utf8'), injectionDecision });
    return files;
  } catch (error) {
    if (error instanceof HostProviderLaunchRejected) throw error;
    throw new HostProviderLaunchRejected('OpenCode Run JSON adapter: frozen role instructions could not be read');
  }
}

export function restrictedOpenCodeConfig(configPath: string, agent: string) {
  const allows = agent === readOnlyAgent ? ['read', 'glob', 'grep'] : [];
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    ...allows.map((action) => ({ action, resource: '*', effect: 'allow' })),
  ];
  return {
    // Preserve the invocation's native data authority; suppress only ambient config and extensions.
    XDG_CONFIG_HOME: join(dirname(configPath), `restricted-${randomUUID()}`),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_CONFIG_DIR: null,
    OPENCODE_PERMISSION: null,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      default_agent: agent,
      permissions,
      agents: { [agent]: { mode: 'primary', permissions } },
      formatter: false,
      snapshots: false,
      policies: [
        { action: 'mcp.use', resource: '*', effect: 'deny' },
        { action: 'skill.use', resource: '*', effect: 'deny' },
        { action: 'plugin.use', resource: '*', effect: 'deny' },
        { action: 'plugin.use', resource: 'opencode.provider.*', effect: 'allow' },
        { action: 'tool.use', resource: '*', effect: 'deny' },
        ...allows.map((action) => ({ action: 'tool.use', resource: `${action}:*`, effect: 'allow' })),
      ],
    }),
  };
}

// Native stdout and the exited process, not a Worker claim, authorize the next exact session.
export function trackOpenCodeRecovery(process: AgentAdapterProcess, expected?: string) {
  let bound: string | undefined;
  let failed = false;
  let drained = false;
  let exited = false;
  let trailingTool = false;
  const observeLine = (line: string) => {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line) as { type?: string; sessionID?: string; part?: { type?: string; text?: string } };
      const id = event?.sessionID;
      if (
        event?.type === 'error' ||
        (id !== undefined && (!openCodeNativeId.test(id) || ((bound ?? expected) && id !== (bound ?? expected))))
      ) {
        failed = true;
        return;
      }
      if (id) bound = id;
      if (!bound) return;
      if (event.type === 'tool_use') trailingTool = true;
      if (event.type === 'text' && event.part?.type !== 'reasoning' && event.part?.text?.trim()) trailingTool = false;
    } catch {
      failed = true;
    }
  };
  const stdout = (async function* () {
    const decoder = new TextDecoder();
    let carry = '';
    for await (const chunk of process.stdout) {
      if (!failed) {
        const lines = (carry + decoder.decode(chunk, { stream: true })).split('\n');
        carry = lines.pop() ?? '';
        // Tool output may be large. Oversize records leave recovery unavailable.
        if (carry.length > 256 * 1024 || lines.some((line) => line.length > 256 * 1024)) failed = true;
        else lines.forEach(observeLine);
      }
      yield chunk;
    }
    if (!failed) observeLine(carry + decoder.decode());
    drained = true;
  })();
  const exit = (async function* () {
    for await (const status of process.exit) {
      exited = status.code === 0 && status.signal === null;
      yield status;
    }
  })();
  return {
    process: { ...process, stdout, exit },
    recoverySession: () => (drained && exited && !failed && trailingTool ? bound : undefined),
  };
}
