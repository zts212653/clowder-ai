import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  acquireKimiOAuthRefreshLease,
  assertKimiManagedOAuthHome,
} from '../config/native-accounts/kimi-managed-oauth.js';
import { resolveWindowsSpawnPlan } from '../utils/cli-spawn-win.js';
import { resolveKimiCliRuntime } from '../utils/kimi-cli-runtime.js';

/** Only the official interactive CLI obtains credentials; use the same lease as quota and execution. */
export async function loginKimiAccount(home: string, command = resolveKimiCliRuntime()?.command): Promise<number> {
  assertKimiManagedOAuthHome(home);
  if (!command) throw new Error('Install the official Kimi Code CLI first');
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGHUP', interrupt);
  try {
    const release = await acquireKimiOAuthRefreshLease(home, controller.signal);
    try {
      if (controller.signal.aborted) return 130;
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:KIMI_|MOONSHOT_)/i.test(key)));
      env.KIMI_CODE_HOME = home;
      const launch =
        process.platform === 'win32' ? resolveWindowsSpawnPlan(command, ['login']) : { command, args: ['login'] };
      // CLI and launcher share the terminal. Wait for close before releasing the lease.
      const child = spawn(launch.command, launch.args, {
        cwd: home,
        env,
        stdio: 'inherit',
        ...('shell' in launch ? { shell: launch.shell } : {}),
      });
      const [code] = await once(child, 'close');
      return controller.signal.aborted ? 130 : typeof code === 'number' ? code : 1;
    } finally {
      await release();
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGHUP', interrupt);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { home: { type: 'string' } } });
  loginKimiAccount(values.home ?? '').then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message =
        error instanceof Error && error.message === 'kimi_managed_oauth_busy'
          ? 'This account is in use. Finish the other login or turn before retrying.'
          : 'Kimi login could not start. Check the official CLI and account directory.';
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    },
  );
}
