import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { prepareAgyNativeKeychain } from '../../domains/cats/services/agents/providers/agy-native/agy-native-keychain.js';
import { isolatedOAuthEnv } from '../../domains/cats/services/agents/providers/agy-native/launch/agy-native-launch-env.js';
import type { AgentAdapterAccountScope } from '../../domains/plugin/declared/agent-adapter-access.js';
import { resolveCliCommand } from '../../utils/cli-resolve.js';
import {
  type AgyKeychainIdentityInspector,
  type AgyQuotaSampleTarget,
  resolveAgyQuotaExecutionOwner,
} from '../agy-quota-identity.js';
import { projectAgyQuotaOutput } from './agy-quota-output.js';

const execFileAsync = promisify(execFile);

function ensureSafeSpawnCwd(homePath: string): string {
  const cwd = join(homePath, 'cwd');
  const st = lstatSync(cwd, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    throw new Error('agy_quota_cwd_unsafe');
  }
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return cwd;
}

export function buildAgyUsageProcessEnv(target: AgyQuotaSampleTarget): NodeJS.ProcessEnv {
  const raw = isolatedOAuthEnv(target.homePath);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') env[key] = value;
  }
  if (target.usesKeychain) {
    delete env.SSH_TTY;
    delete env.SSH_CLIENT;
    delete env.SSH_CONNECTION;
  } else if (target.kind === 'cli_file') {
    env.SSH_TTY = 'cat-cafe-file-auth';
  }
  return env;
}

export function createAgyQuotaTerminal(
  account: Omit<AgentAdapterAccountScope, 'quotaTerminal'>,
  keychainIdentityInspector?: AgyKeychainIdentityInspector,
): NonNullable<AgentAdapterNativeRuntime['terminal']> {
  const readTarget = async () => {
    const owner = await resolveAgyQuotaExecutionOwner(account.projectRoot, account.accountRef, {
      keychainIdentityInspector,
    });
    if (
      !owner ||
      owner.snapshot.credentialVersion !== account.credentialVersion ||
      owner.snapshot.accountRevision !== account.accountRevision
    ) {
      throw new Error('agy_quota_credential_changed');
    }
    return owner.target;
  };
  return {
    async capture({ submit }, signal) {
      if (submit !== '/usage') throw new Error('Terminal input is not authorized');
      signal.throwIfAborted();
      const target = await readTarget();
      signal.throwIfAborted();
      const command = resolveCliCommand('agy');
      if (!command) throw new Error('agy_quota_cli_missing');
      let output: string;
      try {
        if (target.usesKeychain && process.platform === 'darwin') {
          await prepareAgyNativeKeychain({ profileHome: target.homePath });
          signal.throwIfAborted();
        }
        const cwd = ensureSafeSpawnCwd(target.homePath);
        const env = buildAgyUsageProcessEnv(target);
        const result = await execFileAsync(
          command,
          ['--app_data_dir=.gemini/antigravity-cli', '--output-format', 'json', '-p', '/usage'],
          { cwd, env, signal, encoding: 'utf8', timeout: 20_000, maxBuffer: 512 * 1024, windowsHide: true },
        );
        output = result.stdout;
      } catch (error) {
        // Process errors can contain private paths, stdout, stderr and commands.
        signal.throwIfAborted();
        const code =
          error instanceof Error && error.message === 'agy_quota_cwd_unsafe'
            ? 'agy_quota_cwd_unsafe'
            : 'agy_quota_reading_unavailable';
        throw new Error(code);
      }
      const observedAt = Date.now();
      await readTarget();
      signal.throwIfAborted();
      return { output: projectAgyQuotaOutput(output), observedAt };
    },
  };
}
