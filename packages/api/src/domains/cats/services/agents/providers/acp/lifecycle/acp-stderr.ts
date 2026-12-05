import { createInterface } from 'node:readline';
import { configuredCredentialValues, inspectSecretValue } from '@cat-cafe/mcp-server/dist/secret-runtime.js';

const CAPACITY_RE = /MODEL_CAPACITY_EXHAUSTED|No capacity available|status 429.*Retrying/i;

export function observeAcpStderr(
  stderr: NodeJS.ReadableStream | null,
  env: NodeJS.ProcessEnv,
  onLine: (text: string, capacity: boolean) => void,
) {
  if (!stderr) return;
  const knownCredentials = configuredCredentialValues(env).flatMap((credential) =>
    credential.split(/\r?\n/).filter((line) => line.length > 0),
  );
  createInterface({ input: stderr, crlfDelay: Infinity }).on('line', (line) => {
    // Inspect complete lines so a credential split across pipe chunks stays private.
    const raw = line.trimEnd();
    let text = '[redacted]';
    try {
      const known = inspectSecretValue(raw, { knownCredentials }).value;
      const { value } = inspectSecretValue(known);
      if (typeof value === 'string') text = value;
    } catch {
      // Keep uninspectable diagnostics private while still reporting capacity.
    }
    onLine(text, CAPACITY_RE.test(raw));
  });
}
