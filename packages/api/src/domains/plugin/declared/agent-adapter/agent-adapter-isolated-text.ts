import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import { isCliError, isCliTimeout, spawnCli } from '../../../../utils/cli-spawn.js';
import { clearWindowsJobOwner } from '../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
  windowsWorkingDirectory,
} from '../../../../utils/windows-provider-host.js';
import type { PluginRuntimeAdmission } from '../../carrier/runtime-carrier.js';
import { verifyPackageEntrypoint } from '../../external-runtime/package-entrypoint-authority.js';
import type { VerifiedPluginPackageLocator } from '../../external-runtime/types.js';
import type { resolveIsolatedTextAccount } from './isolated-text-account.js';

const log = createModuleLogger('plugin-isolated-text');
const stderrDiagnostic =
  /^isolated-text-diagnostic (?:(invalid_input|invalid_response|cancelled|timeout|request_failed)|http_error ([1-5][0-9]{2}))$/;
const output = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('completed'), text: z.string().min(1).max(16_384) }),
  z.strictObject({ status: z.literal('unavailable') }),
]);

// Same V2 module action ABI, in a fresh permission-restricted process with no Host ports.
const bootstrap = `
  import { pathToFileURL } from 'node:url';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { entrypoint, manifest, action, text, account } = JSON.parse(Buffer.concat(chunks));
  const { default: entry } = await import(pathToFileURL(entrypoint).href);
  const definition = await entry.create(manifest);
  const activation = await definition.start(Object.freeze({}));
  try {
    const { actions } = activation;
    if (!Object.hasOwn(actions, action) || typeof actions[action] !== 'function') {
      throw new Error('Missing isolated text action');
    }
    const answer = await actions[action](
      Object.freeze({ text, toolExecutionPolicy: 'none' }),
      Object.freeze({
        signal: new AbortController().signal,
        ...(account ? { account: Object.freeze(account) } : {}),
      }),
    );
    process.stdout.write(JSON.stringify(answer) + '\\n');
  } finally {
    await activation.stop?.({ reason: 'completed' });
  }
`;

export type IsolatedAgentAdapterLauncher = (
  packageRecord: PluginRuntimeAdmission['packageRecord'],
  action: string,
  text: string,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>,
  account?: ReturnType<typeof resolveIsolatedTextAccount>,
) => Promise<string | undefined>;

export function createIsolatedAgentAdapterLauncher(deps: {
  readonly packages: Pick<VerifiedPluginPackageLocator, 'resolveInstalledPackage'>;
  readonly dataDir: string;
}): IsolatedAgentAdapterLauncher {
  return async (packageRecord, action, text, signal, assertCurrent, account) => {
    await assertCurrent();
    const located = await deps.packages.resolveInstalledPackage(
      packageRecord.packageDigest,
      undefined,
      undefined,
      signal,
    );
    let cwd: string | undefined;
    let windowsHost: WindowsProviderHost | undefined;
    try {
      signal.throwIfAborted();
      const { rootDir, entrypoint } = await verifyPackageEntrypoint(packageRecord, located);
      const root = join(deps.dataDir, 'isolated-text');
      await mkdir(root, { recursive: true, mode: 0o700 });
      cwd = await mkdtemp(join(root, 'turn-'));
      if (process.platform === 'win32') {
        signal.throwIfAborted();
        windowsHost = await prepareWindowsProviderHost({ dataDir: deps.dataDir });
        await windowsHost.holdWorkingDirectory(windowsWorkingDirectory(cwd), signal);
      }
      await located.verifyIntegrity();
      const env = {
        HOME: cwd,
        USERPROFILE: cwd,
        TMPDIR: cwd,
        TEMP: cwd,
        TMP: cwd,
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
      };
      let textResult: string | undefined;
      let reportedDiagnostic = false;
      for await (const event of spawnCli(
        {
          command: process.execPath,
          args: [
            '--permission',
            `--allow-fs-read=${rootDir}`,
            `--allow-fs-read=${cwd}`,
            '--input-type=module',
            '--eval',
            bootstrap,
          ],
          cwd,
          signal,
          assertLaunchCurrent: assertCurrent,
          bindExecutionOwner: false,
          inheritParentEnv: false,
          stdinInput: JSON.stringify({ entrypoint, manifest: packageRecord.manifest, action, text, account }),
          retainStderrLine: () => false,
          onStderrLine(line) {
            if (reportedDiagnostic) return;
            const match = stderrDiagnostic.exec(line);
            if (!match) return;
            reportedDiagnostic = true;
            const [, type, status] = match;
            log.warn(
              status === undefined ? { type } : { type: 'http_error', httpStatus: Number(status) },
              'Isolated text adapter diagnostic',
            );
          },
        },
        {
          spawnFn: (command, args, options) =>
            windowsHost
              ? windowsHost.launch({ command, args, cwd, env, stdin: 'pipe' })
              : spawn(command, args, { cwd, env, stdio: options.stdio }),
        },
      )) {
        if (isCliError(event) || isCliTimeout(event)) return undefined;
        const result = output.safeParse(event);
        if (
          result.success &&
          result.data.status === 'completed' &&
          Buffer.byteLength(result.data.text, 'utf8') <= 16_384
        )
          textResult = result.data.text;
      }
      await assertCurrent();
      return textResult;
    } finally {
      try {
        if (windowsHost) {
          if ((await windowsHost.close()).verdict !== 'absent') throw new Error('isolated_text_process_not_reaped');
          if (windowsHost.job) clearWindowsJobOwner(windowsHost.job.path);
        }
        if (cwd) await rmdir(cwd);
      } finally {
        await located.release();
      }
    }
  };
}
