import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { agyFileTokenStorageEnv } from '../config/agy-account.js';
import {
  type AgyKeychainIdentityInspector,
  type AgyQuotaSampleTarget,
  resolveAgyQuotaExecutionOwner,
} from '../config/agy-quota-identity.js';
import { readAgyQuota, recordAgyQuota } from '../config/agy-quota-store.js';
import { prepareAgyNativeKeychain } from '../domains/cats/services/agents/providers/agy-native/agy-native-keychain.js';
import { isolatedOAuthEnv } from '../domains/cats/services/agents/providers/agy-native/launch/agy-native-launch-env.js';
import { resolveCliCommand } from '../utils/cli-resolve.js';
import { resolveUserId } from '../utils/request-identity.js';
import { resolveAccountProjectRoot } from './accounts-project-root.js';
import { parseAgyCliUsageOutput } from './agy-cli-usage-parser.js';
import type { CodexUsageItem } from './quota.js';

const execFileAsync = promisify(execFile);
const querySchema = z.object({ projectPath: z.string().optional() }).strict();

export type AgyAccountQuotaSampler = (
  target: AgyQuotaSampleTarget,
) => Promise<{ observedAt: number; items: CodexUsageItem[] }>;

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
    Object.assign(env, agyFileTokenStorageEnv());
  }
  return env;
}

/** --app_data_dir is resolved relative to --gemini_dir ($HOME/.gemini), matching agy-native-run-profile. */
export function buildAgyUsageCommandArgs(): string[] {
  return ['--app_data_dir=antigravity-cli', '--output-format', 'json', '-p', '/usage'];
}

/** Map CLI exec failures into safe diagnostic error codes without ever forwarding raw stderr or OAuth URLs. */
export function classifyAgyUsageExecError(error: unknown): string {
  const err = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    message?: unknown;
    stderr?: unknown;
    stdout?: unknown;
  } | null;
  if (err?.code === 'ENOENT') return 'agy_quota_cli_missing';
  const diagnosticText = [err?.message, err?.stderr, err?.stdout]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  if (
    err?.killed === true ||
    err?.code === 'ETIMEDOUT' ||
    err?.signal === 'SIGTERM' ||
    /timed?\s*out/i.test(diagnosticText)
  ) {
    return 'agy_quota_timeout';
  }
  if (
    /authentication required|not logged in|please visit the url to log in|invalid_grant|unauthorized|unauthenticated/i.test(
      diagnosticText,
    )
  ) {
    return 'agy_quota_auth_required';
  }
  if (
    /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|fetch failed|connection refused|network|tls|ssl|proxy/i.test(
      diagnosticText,
    )
  ) {
    return 'agy_quota_network_failed';
  }
  return 'agy_quota_cli_failed';
}

const defaultAgyAccountQuotaSampler: AgyAccountQuotaSampler = async (target) => {
  const agyCommand = resolveCliCommand('agy');
  if (!agyCommand) throw new Error('agy_quota_cli_missing');
  if (target.usesKeychain && process.platform === 'darwin') {
    await prepareAgyNativeKeychain({ profileHome: target.homePath });
  }
  const cwd = ensureSafeSpawnCwd(target.homePath);
  const env = buildAgyUsageProcessEnv(target);
  let stdout: string;
  try {
    const result = await execFileAsync(agyCommand, buildAgyUsageCommandArgs(), {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 512 * 1024,
    });
    stdout = result.stdout;
  } catch (error) {
    throw new Error(classifyAgyUsageExecError(error));
  }
  const observedAt = Date.now();
  const items = parseAgyCliUsageOutput(stdout);
  return { observedAt, items };
};

export async function queryAgyAccountQuota(
  root: string,
  ref: string,
  sample: AgyAccountQuotaSampler = defaultAgyAccountQuotaSampler,
  keychainIdentityInspector?: AgyKeychainIdentityInspector,
) {
  const owner = await resolveAgyQuotaExecutionOwner(root, ref, { keychainIdentityInspector });
  if (!owner) throw new Error('agy_quota_account_required');
  if (!owner.snapshot.credentialVersion) throw new Error('agy_quota_owner_unknown');
  const { observedAt, items } = await sample(owner.target);
  if (!items.length) throw new Error('agy_quota_empty_usage');
  const outcome = await recordAgyQuota({ root, account: owner.snapshot, items, observedAt, keychainIdentityInspector });
  if (outcome === 'credential_changed') {
    throw new Error('agy_quota_credential_changed');
  }
  if (outcome === 'invalid') {
    throw new Error('agy_quota_reading_unavailable');
  }
  const agyQuota = readAgyQuota(root, ref, owner.snapshot.credentialVersion);
  if (!agyQuota) throw new Error('agy_quota_reading_unavailable');
  return { accountRef: ref, agyQuota };
}

function mapAgyQuotaRouteError(error: unknown): { status: 409 | 503; code: string } {
  const raw = error instanceof Error ? error.message : '';
  const status = raw === 'agy_quota_credential_changed' ? 409 : 503;
  const code = raw.startsWith('agy_quota_') ? raw : 'agy_quota_reading_unavailable';
  return { status, code };
}

export function registerAgyQuotaRoutes(
  app: FastifyInstance,
  sample: AgyAccountQuotaSampler = defaultAgyAccountQuotaSampler,
  keychainIdentityInspector?: AgyKeychainIdentityInspector,
): void {
  app.post('/api/accounts/:profileId/agy/quota', async (request, reply) => {
    if (!resolveUserId(request)) return reply.code(401).send({ error: 'Identity required' });
    const parsed = querySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid query' });
    const root = await resolveAccountProjectRoot(parsed.data.projectPath);
    if (!root) return reply.code(400).send({ error: 'Invalid project path' });
    const { profileId } = request.params as { profileId: string };
    try {
      return await queryAgyAccountQuota(root, profileId, sample, keychainIdentityInspector);
    } catch (error) {
      const mapped = mapAgyQuotaRouteError(error);
      return reply.code(mapped.status).send({ error: mapped.code });
    }
  });
}
