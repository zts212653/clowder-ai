import { assertSecretFree } from '@cat-cafe/mcp-server/dist/secret-runtime.js';

/** Where a credential-shaped value was seen: the request text itself, or inside a decoded image. */
export type SecretSource = 'request' | 'decoded_png';

/** Exact match against what the host holds for this call. No pattern guessing, so it applies to any encoding layer. */
export function assertCredentialsAbsent(content: string | Uint8Array, credentials: readonly string[]): void {
  const bytes = Buffer.from(content);
  if (credentials.some((key) => key && bytes.includes(Buffer.from(key))))
    throw Object.assign(new Error('Platform request contains a credential outside authentication'), {
      code: 'platform_credential_in_request',
    });
}

/**
 * Pattern-scan `content`. A finding is reported by rule and field, never by value: `field` may be computed from the
 * finding's byte offset so a caller can name the part of the request that matched.
 */
export function assertPatternFree(
  content: string | Uint8Array,
  field: string | ((offset: number) => string),
  source: SecretSource = 'request',
): void {
  try {
    assertSecretFree(content);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'secret_content_detected') throw error;
    const offset = (error as { finding?: { offset: number } }).finding?.offset ?? 0;
    throw Object.assign(error, {
      code: 'secret_content_detected',
      field: typeof field === 'string' ? field : field(offset),
      source,
    });
  }
}
