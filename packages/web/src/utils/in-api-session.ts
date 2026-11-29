import { type ApiSessionIdentity, apiSessionIdentity } from './api-session-identity';

/** Keep an asynchronous draft operation bound to the observed HttpOnly session, including session refresh waits. */
export async function inApiSession<T>(
  session: ApiSessionIdentity,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (!session.ownerUserId || apiSessionIdentity.getSnapshot() !== session) return undefined;
  const controller = new AbortController();
  const release = apiSessionIdentity.subscribe(() => {
    if (apiSessionIdentity.getSnapshot() !== session) controller.abort();
  });
  try {
    const result = await run(controller.signal);
    return apiSessionIdentity.getSnapshot() === session ? result : undefined;
  } finally {
    release();
  }
}
