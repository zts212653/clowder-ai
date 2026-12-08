import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { pathsEqual } from '../utils/project-path.js';
import type { RuntimeProviderProfile } from './account-resolver.js';
import { type CodexAccountLaunchDescriptor, resolveCodexApiExecutionHomePath } from './codex-account-launch.js';
/** Freeze the accepted producer snapshot, never the later binding or a fresh config read. */
export function codexExecutionAccountSnapshot(
  account: RuntimeProviderProfile,
  launch: CodexAccountLaunchDescriptor,
): ExecutionAccountSnapshot {
  return Object.freeze({
    accountRef: account.id,
    displayName: account.displayName ?? account.id,
    authType: account.authType,
    accountRevision: launch.accountRevision,
    ...(launch.identity ? { identity: Object.freeze({ ...launch.identity }) } : {}),
  });
}

/** Host-local currentness check for the selected gateway and its credential. */
export function codexGatewayCredentialVersion(baseUrl: string, apiKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([baseUrl, apiKey]))
    .digest('hex');
}

export function codexGatewayProfileIdentity(
  cwd: string,
  {
    catId,
    durableSessionId,
    accountRevision,
    credentialVersion,
  }: {
    catId: string;
    durableSessionId: string;
    accountRevision: string;
    credentialVersion: string;
  },
) {
  return [catId, durableSessionId, accountRevision, credentialVersion, cwd];
}

export const codexGatewayLegacyProfile = { directory: 'codex-v2-canary', privateContainer: true } as const;

export function codexGatewayProfileInput(
  cwd: string,
  gateway: { baseUrl: string; loopback: boolean },
  imported: boolean,
) {
  return { workspace: cwd, endpoint: gateway.baseUrl, direct: gateway.loopback, imported };
}

export async function resolveCodexLegacyHistoryScope(
  gateway: Parameters<typeof codexGatewayProfileIdentity>[1] &
    Parameters<typeof codexGatewayProfileInput>[1] & {
      workingDirectory: string;
      legacyDescriptor: CodexAccountLaunchDescriptor;
    },
) {
  const cwd = await realpath(gateway.workingDirectory);
  const legacyHome = resolveCodexApiExecutionHomePath(gateway.legacyDescriptor, gateway.baseUrl, cwd, {});
  if (!pathsEqual(await realpath(legacyHome), legacyHome)) throw new Error('Legacy account history root is unsafe');
  return {
    cwd,
    legacyHome,
    identity: codexGatewayProfileIdentity(cwd, gateway),
    settings: codexGatewayProfileInput(cwd, gateway, true),
  };
}
