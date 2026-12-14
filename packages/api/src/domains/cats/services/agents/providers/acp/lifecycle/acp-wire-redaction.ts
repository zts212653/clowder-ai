import { configuredCredentialValues, inspectSecretValue } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import type { AcpError } from '../types.js';

/** Redact provider payloads after protocol routing has checked their coordinates. */
export function createAcpWireRedactor(environment: NodeJS.ProcessEnv) {
  const knownCredentials = configuredCredentialValues(environment);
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
