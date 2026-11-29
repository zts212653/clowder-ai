/**
 * ACP compatibility surface for provider-neutral session credential files.
 *
 * Keep this module path stable for existing ACP callers and tests while the
 * shared implementation defaults to `acp`. Native AGY callers qualify this
 * namespace with their verified profile and pool scope.
 */

import {
  bindSessionCredentialFile as bindProviderSessionCredentialFile,
  getBoundSessionCredentialFile as getProviderBoundSessionCredentialFile,
  type PreparedCredentialEnv,
  prepareSessionCredentialFile as prepareProviderSessionCredentialFile,
  resolveSessionCredentialFile as resolveProviderSessionCredentialFile,
  writeSessionCredentialFile,
} from '../session-credential-file.js';

const ACP_CREDENTIAL_NAMESPACE = 'acp';

export type { PreparedCredentialEnv };
export { writeSessionCredentialFile };

export function getBoundSessionCredentialFile(
  sessionId: string,
  namespace = ACP_CREDENTIAL_NAMESPACE,
): string | undefined {
  return getProviderBoundSessionCredentialFile(namespace, sessionId);
}

export function resolveSessionCredentialFile(
  callbackEnv: Record<string, string> | undefined,
  resumeSessionId?: string,
  namespace = ACP_CREDENTIAL_NAMESPACE,
): PreparedCredentialEnv | null {
  return resolveProviderSessionCredentialFile(namespace, callbackEnv, resumeSessionId);
}

export function prepareSessionCredentialFile(
  callbackEnv: Record<string, string> | undefined,
  resumeSessionId?: string,
  namespace = ACP_CREDENTIAL_NAMESPACE,
): Promise<PreparedCredentialEnv | null> {
  return prepareProviderSessionCredentialFile(namespace, callbackEnv, resumeSessionId);
}

export function bindSessionCredentialFile(
  sessionId: string | undefined,
  path: string,
  namespace = ACP_CREDENTIAL_NAMESPACE,
): void {
  bindProviderSessionCredentialFile(namespace, sessionId, path);
}
