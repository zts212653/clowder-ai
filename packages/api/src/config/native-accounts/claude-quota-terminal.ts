import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import type { AgentAdapterAccountScope } from '../../domains/plugin/declared/agent-adapter-access.js';
import { resolveCliCommand } from '../../utils/cli-resolve.js';
import { resolveByAccountRef } from '../account-resolver.js';
import { hasClaudeQuotaEndpointOverride } from '../claude-quota-identity.js';
import { claudeQuotaAccountProof } from '../claude-token-account.js';
import { projectClaudeQuotaOutput } from './claude-quota-output.js';

const runFile = promisify(execFile);

/** Only the frozen account's original, bounded no-tools probe is available to the Worker. */
export function createClaudeQuotaTerminal(
  account: Omit<AgentAdapterAccountScope, 'quotaTerminal'>,
  requestedModel: 'haiku' | 'fable',
): NonNullable<AgentAdapterNativeRuntime['terminal']> {
  const readProfile = () => {
    const profile = resolveByAccountRef(account.projectRoot, account.accountRef);
    if (
      !profile ||
      profile.client !== 'anthropic' ||
      profile.authType !== 'oauth' ||
      hasClaudeQuotaEndpointOverride(profile)
    )
      throw new Error('claude_quota_credential_changed');
    const { snapshot: current, token } = claudeQuotaAccountProof(profile);
    if (current.credentialVersion !== account.credentialVersion || current.accountRevision !== account.accountRevision)
      throw new Error('claude_quota_credential_changed');
    return { profile, token };
  };
  return {
    async capture({ submit }, signal) {
      if (submit !== '/usage') throw new Error('Terminal input is not authorized');
      signal.throwIfAborted();
      const { profile, token } = readProfile();
      const command = resolveCliCommand('claude');
      if (!command) throw new Error('claude_quota_cli_unavailable');
      const env: NodeJS.ProcessEnv = Object.fromEntries(
        [
          'PATH',
          'HOME',
          'USER',
          'TMPDIR',
          'LANG',
          'LC_ALL',
          'CLAUDE_CONFIG_DIR',
          'CLAUDE_SECURESTORAGE_CONFIG_DIR',
        ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
      );
      if (token && (profile.claude || process.env.CLAUDE_CODE_OAUTH_TOKEN)) env.CLAUDE_CODE_OAUTH_TOKEN = token;
      Object.assign(env, {
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      });
      let stdout: string;
      try {
        ({ stdout } = await runFile(
          command,
          [
            '--safe-mode',
            '-p',
            '--no-session-persistence',
            '--output-format',
            'stream-json',
            '--verbose',
            '--model',
            requestedModel,
            '--tools',
            '',
            '--system-prompt',
            'Reply only OK.',
            'Reply only OK.',
          ],
          { cwd: tmpdir(), env, signal, encoding: 'utf8', timeout: 45_000, maxBuffer: 1_048_576, windowsHide: true },
        ));
      } catch {
        // execFile errors may contain private stdout, stderr or environment.
        signal.throwIfAborted();
        throw new Error('claude_quota_cli_failed');
      }
      const observedAt = Date.now();
      readProfile();
      signal.throwIfAborted();
      return { output: projectClaudeQuotaOutput(stdout, token), observedAt };
    },
  };
}
