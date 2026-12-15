import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify } from 'yaml';
import { z } from 'zod';
import { resolveInvokeCapabilityRoot } from '../config/capabilities/invoke-capability-root.js';
import { createWin32PrivateDirectoryAsync } from '../config/win32-fs-security.js';
import { buildChildEnv } from '../utils/cli-spawn.js';
import { resolveDshDesktopLaunch } from '../utils/dsh-desktop-launch.js';
import { pathsEqual } from '../utils/project-path.js';
import { DSH_DESKTOP_RUNTIME } from './dsh-desktop-runtime.js';
import { assertDshCopyPolicy } from './dsh-setup-copy-policy.js';

export interface DshDesktopSource {
  command: string;
  cwd: string;
  nativeHome: string;
  nativeCwd: string;
}
const stateSchema = z.object({
  source: z.object({ nativeScope: z.string(), nativeHome: z.string(), nativeCwd: z.string() }),
  credentialPath: z.string(),
  officialConfig: z.record(z.unknown()).optional(),
  officialFields: z.array(z.string()),
  officialInject: z.array(z.string()),
  customInject: z.array(z.string()),
  llm: z.object({ providers: z.record(z.unknown()).optional() }),
  providers: z.array(
    z.object({
      id: z.string(),
      credential: z.enum(['configured', 'missing', 'native_auth']),
      models: z.array(z.object({ id: z.string(), label: z.string() })),
    }),
  ),
  revision: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
});
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function managedDesktopRoot(projectRoot: string) {
  return join(await resolveInvokeCapabilityRoot(projectRoot), '.cat-cafe', 'dsh-desktop');
}

export async function isManagedDshDesktopAcpStartup(
  projectRoot: string,
  startupArgs: readonly string[],
  home?: string,
): Promise<boolean> {
  const [flag, profile, patchFlag, patch] = startupArgs;
  if (flag !== '--profile' || profile !== 'acp') return false;
  if (startupArgs.length === 2) return true;
  return Boolean(
    startupArgs.length === 4 &&
      patchFlag === '--patch' &&
      patch &&
      isAbsolute(patch) &&
      home &&
      isAbsolute(home) &&
      /^member-[0-9a-f-]{36}\.patch\.yml$/i.test(basename(patch)) &&
      z.string().uuid().safeParse(basename(home)).success &&
      pathsEqual(dirname(resolve(patch)), resolve(home)) &&
      pathsEqual(dirname(resolve(home)), await managedDesktopRoot(projectRoot)),
  );
}

async function runtimeFile(source: DshDesktopSource) {
  const plan = resolveDshDesktopLaunch(source.command, []);
  if (!plan) throw Error('dsh_setup_custom_startup');
  const directory = await managedDesktopRoot(source.cwd);
  const parent = dirname(directory);
  const root = dirname(parent);
  if (!pathsEqual(root, realpathSync(root))) throw Error('dsh_setup_storage_invalid');
  for (const path of [parent, directory]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory() || !pathsEqual(path, realpathSync(path)))
      throw Error('dsh_setup_storage_invalid');
  }
  const script = join(directory, `credentials-${digest(DSH_DESKTOP_RUNTIME)}.mjs`);
  try {
    writeFileSync(script, DSH_DESKTOP_RUNTIME, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (readFileSync(script, 'utf8') !== DSH_DESKTOP_RUNTIME) throw Error('dsh_setup_changed');
  return { directory, script, executable: plan.command, nativeScope: dirname(dirname(dirname(plan.args[1]))) };
}

export const DSH_RUNTIME_ERROR_EVENT = 'dsh_runtime_error' as const;

export interface DshRuntimeDiagnosticEvent {
  event: typeof DSH_RUNTIME_ERROR_EVENT;
  code: string;
  /** Bounded first 4096 bytes of stderr; larger output is never retained or dumped. */
  stderr: string;
  stderrTruncated?: boolean;
}

/** Receives a bounded runtime failure record; the default sink writes one structured JSON line. */
export type DshRuntimeDiagnosticSink = (event: DshRuntimeDiagnosticEvent) => void;

export const DSH_INSPECTOR_TIMEOUT_MS = 20_000;
const DSH_INSPECTOR_OUTPUT_LIMIT = 4_000_000;
const DSH_INSPECTOR_STDERR_LIMIT = 4_096;

function defaultDshRuntimeDiagnostic(event: DshRuntimeDiagnosticEvent) {
  console.warn(JSON.stringify(event));
}

export interface ReadDshInspectorReplyOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onDiagnostic?: DshRuntimeDiagnosticSink;
}

/** Windows can delay the native process exit after the complete read-only reply has arrived. */
export function readDshInspectorReply(executable: string, args: string[], options: ReadDshInspectorReplyOptions) {
  return new Promise<string>((resolveReply, rejectReply) => {
    const timeoutMs = options.timeoutMs ?? DSH_INSPECTOR_TIMEOUT_MS;
    const onDiagnostic = options.onDiagnostic ?? defaultDshRuntimeDiagnostic;
    let child: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let stderrTruncated = false;

    const releaseListeners = () => {
      if (timer) clearTimeout(timer);
      child?.stdout?.off('data', receive);
      child?.stderr?.off('data', receiveStderr);
      child?.off('close', handleClose);
    };

    const fail = (code: string, kill = true) => {
      if (settled) return;
      settled = true;
      releaseListeners();
      if (kill) {
        try {
          child?.kill();
        } catch {
          // The process already exited.
        }
      }
      try {
        onDiagnostic({
          event: DSH_RUNTIME_ERROR_EVENT,
          code,
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
        });
      } catch {
        // A failing diagnostic sink must never replace the short failure code.
      }
      rejectReply(Error(code));
    };

    const receiveStderr = (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = DSH_INSPECTOR_STDERR_LIMIT - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      if (buffer.length > remaining) {
        stderrChunks.push(buffer.subarray(0, remaining));
        stderrBytes = DSH_INSPECTOR_STDERR_LIMIT;
        stderrTruncated = true;
        return;
      }
      stderrChunks.push(buffer);
      stderrBytes += buffer.length;
    };

    let data = '';
    const receive = (chunk: string) => {
      if (settled) return;
      data += chunk;
      if (Buffer.byteLength(data, 'utf8') > DSH_INSPECTOR_OUTPUT_LIMIT) {
        fail('dsh_setup_runtime_output_too_large');
        return;
      }
      const end = data.indexOf('\n');
      if (end < 0) return;
      settled = true;
      releaseListeners();
      resolveReply(data.slice(0, end));
    };

    // Keep the error listener attached after settling so a kill-triggered error can never escape.
    const handleError = () => {
      if (!settled) fail('dsh_setup_spawn_failed');
    };
    const handleClose = () => fail('dsh_setup_runtime_crashed');

    timer = setTimeout(() => fail('dsh_setup_timeout'), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      fail('dsh_setup_spawn_failed', false);
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', receive);
    child.stderr?.on('data', receiveStderr);
    child.on('error', handleError);
    child.once('close', handleClose);
  });
}

export type DshDesktopInspection = Awaited<ReturnType<typeof readDshDesktopSetup>>;

export async function readDshDesktopSetup(
  source: DshDesktopSource,
  options: { onDiagnostic?: DshRuntimeDiagnosticSink } = {},
) {
  const runtime = await runtimeFile(source);
  const stdout = await readDshInspectorReply(
    runtime.executable,
    [
      '--expose-internals',
      runtime.script,
      'inspect',
      JSON.stringify({ nativeScope: runtime.nativeScope, nativeHome: source.nativeHome, nativeCwd: source.nativeCwd }),
    ],
    {
      cwd: source.nativeCwd,
      env: buildChildEnv({ ELECTRON_RUN_AS_NODE: '1' }, { workingDirectory: source.nativeCwd }),
      ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
    },
  );
  const result: unknown = JSON.parse(stdout);
  const failure = z.object({ error: z.string().regex(/^dsh_[a-z_]+$/) }).safeParse(result);
  if (failure.success) throw Error(failure.data.error);
  const state = stateSchema.parse(result);
  return {
    source,
    state,
    runtime,
    view: {
      desktop: true,
      providers: state.providers,
      provider: state.provider,
      model: state.model,
      revision: state.revision,
    },
  };
}

export interface DshDesktopSetupOptions {
  onDiagnostic?: DshRuntimeDiagnosticSink;
  /** State from a recent inspection of the same source, so prepare does not spawn the inspector again. */
  inspected?: DshDesktopInspection;
}

export function sameDshDesktopSource(left: DshDesktopSource, right: DshDesktopSource) {
  return (
    pathsEqual(left.command, right.command) &&
    pathsEqual(left.cwd, right.cwd) &&
    pathsEqual(left.nativeHome, right.nativeHome) &&
    pathsEqual(left.nativeCwd, right.nativeCwd)
  );
}

function inspectedSourceMatches(inspected: DshDesktopInspection, source: DshDesktopSource) {
  return (
    inspected.source !== undefined &&
    sameDshDesktopSource(inspected.source, source) &&
    inspected.state.source.nativeHome === source.nativeHome &&
    inspected.state.source.nativeCwd === source.nativeCwd
  );
}

function inspectionRuntimeUnchanged(inspected: DshDesktopInspection) {
  try {
    return readFileSync(inspected.runtime.script, 'utf8') === DSH_DESKTOP_RUNTIME;
  } catch {
    return false;
  }
}

/** Persist only the selected route and source references; credentials remain owned by Desktop. */
export async function prepareDshDesktopSetup(
  source: DshDesktopSource,
  revision: string | undefined,
  provider?: string,
  model?: string,
  existingHome?: string,
  options: DshDesktopSetupOptions = {},
) {
  const inspected = options.inspected;
  let current: DshDesktopInspection;
  if (inspected && inspectedSourceMatches(inspected, source)) {
    // The caller's revision must describe the offered inspection; a mismatch means the draft is stale.
    if (revision !== undefined && inspected.state.revision !== revision) throw Error('dsh_setup_changed');
    // The managed bridge is content-addressed; a changed or missing script needs a fresh inspection.
    if (!inspectionRuntimeUnchanged(inspected)) throw Error('dsh_setup_changed');
    current = inspected;
  } else {
    current = await readDshDesktopSetup(source, { onDiagnostic: options.onDiagnostic });
  }
  if (revision !== undefined && current.state.revision !== revision) throw Error('dsh_setup_changed');
  provider ??= current.view.provider;
  model ??= current.view.model;
  if (!provider || !model) throw Error('dsh_setup_credential_missing');
  const route = current.state.providers.find((route) => route.id === provider);
  if (!route || !route.models.some((item) => item.id === model)) throw Error('dsh_selection_invalid');
  if (route.credential === 'missing') throw Error('dsh_setup_credential_missing');
  if (
    provider === 'deepseek-official' &&
    Object.keys(current.state.officialConfig ?? {}).some((key) => !current.state.officialFields.includes(key))
  )
    throw Error('dsh_config_manual');
  const llm = {
    providers: provider === 'deepseek-official' ? {} : { [provider]: current.state.llm.providers?.[provider] },
  };
  assertDshCopyPolicy(llm, { provider, model });
  if (provider === 'deepseek-official')
    assertDshCopyPolicy(
      { providers: { [provider]: { baseURL: current.state.officialConfig?.baseURL } } },
      { provider, model },
    );
  const id = randomUUID();
  const home = existingHome ?? join(current.runtime.directory, id);
  if (existingHome) {
    // Only reuse the saved member's direct managed directory, never a native HOME or a link.
    if (
      resolve(dirname(home)) !== resolve(current.runtime.directory) ||
      !z.string().uuid().safeParse(basename(home)).success ||
      !lstatSync(home).isDirectory() ||
      !pathsEqual(home, realpathSync(home))
    )
      throw Error('dsh_setup_storage_invalid');
  } else if (process.platform === 'win32') await createWin32PrivateDirectoryAsync(home);
  else mkdirSync(home, { mode: 0o700 });
  const path = join(home, `member-${id}.patch.yml`);
  const patch = stringify([
    { id: 'credentials', disabled: true },
    {
      insert: [
        {
          id: 'clowder-desktop-credentials',
          name: pathToFileURL(current.runtime.script).href,
          config: { ...current.state.source, credentialPath: current.state.credentialPath },
        },
      ],
    },
    {
      id: 'llm-deepseek',
      disabled: provider !== 'deepseek-official',
      inject: current.state.officialInject,
      ...(provider === 'deepseek-official' ? { config: current.state.officialConfig } : {}),
    },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'llm-pi-ai', disabled: provider === 'deepseek-official', inject: current.state.customInject, config: llm },
    { id: 'acp', inject: ['acpAppStartup', 'credentials'], config: { provider, model } },
  ]);
  writeFileSync(path, patch, { mode: 0o600, flag: 'wx' });
  return {
    id,
    path,
    patchHash: digest(patch),
    provider,
    model,
    desktop: source,
    launch: {
      command: source.command,
      args: ['--profile', 'acp', '--patch', path],
      cwd: source.cwd,
      profileIndex: 1,
      env: { DSH_HOME: home },
    },
  };
}
