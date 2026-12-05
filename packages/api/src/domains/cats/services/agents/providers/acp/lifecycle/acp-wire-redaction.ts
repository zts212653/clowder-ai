import { configuredCredentialValues, inspectSecretValue } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import type { AcpClientConfig } from '../AcpClient.js';
import type { AcpError } from '../types.js';

/** Redact provider payloads after protocol routing has checked their coordinates. */
export function createAcpWireRedactor(config: Pick<AcpClientConfig, 'preparedEnv' | 'env'>) {
  const knownCredentials = configuredCredentialValues({ ...process.env, ...config.preparedEnv, ...config.env });
  const redact = <T>(value: T): T | undefined => {
    try {
      const scanned = inspectSecretValue(value).value;
      return inspectSecretValue(scanned, { knownCredentials }).value as T;
    } catch {
      return undefined;
    }
  };
  return {
    redact,
    text: (value: string) => redact(value) ?? '[redacted]',
    error: ({ code, ...payload }: AcpError): AcpError => ({
      code,
      ...(redact(payload) ?? { message: '[redacted]' }),
    }),
  };
}
