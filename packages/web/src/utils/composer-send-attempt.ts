/** The request key and content signature of a draft that can still be retried. */
type ComposerSendAttempt = { key: string; signature: string };
const STORAGE_KEY = 'pdl-send-attempts';

function readAttempts(): Record<string, ComposerSendAttempt> {
  return JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '{}');
}

export function readComposerSendAttempt(threadId: string, owner?: string | null): ComposerSendAttempt | undefined {
  try {
    return readAttempts()[JSON.stringify([owner, threadId])];
  } catch {
    // History can be read even when browser draft storage is unavailable.
    return undefined;
  }
}

export function writeComposerSendAttempt(
  threadId: string,
  owner: string | null | undefined,
  attempt: ComposerSendAttempt | null,
): void {
  const scope = JSON.stringify([owner, threadId]);
  const attempts = readAttempts();
  if (attempt) attempts[scope] = attempt;
  else delete attempts[scope];
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(attempts));
}
