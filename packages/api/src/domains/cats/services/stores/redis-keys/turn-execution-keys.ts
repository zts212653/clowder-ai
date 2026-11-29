export const TurnExecutionKeys = {
  record: (invocationId: string) => `turnexec:record:${invocationId}`,
  parent: (parentInvocationId: string) => `turnexec:parent:${parentInvocationId}`,
  running: 'turnexec:running',
  /**
   * F117 KD-21: ended child turns whose response R is not yet confirmed terminal. The terminal
   * transition adds the child atomically; only a confirmed terminal R removes it.
   */
  responsePending: 'turnexec:response-pending',
  settledSequence: 'turnexec:settled:sequence',
  watcherDayPrefix: (userId: string) => `turnexec:watcher:day:${encodeURIComponent(userId)}:`,
  settledUser: (userId: string) => `turnexec:settled:user:${encodeURIComponent(userId)}`,
  settledThread: (userId: string, threadId: string) =>
    `turnexec:settled:thread:${encodeURIComponent(userId)}:${encodeURIComponent(threadId)}`,
  /** F337: non-watcher turns of one member in one thread, scored by startedAt (written at create). */
  /** Hash per thread: catId → `${endedAt}:${invocationId}` of that member's last-ended work turn. */
  memberLastEnded: (userId: string, threadId: string) =>
    `turnexec:member-last-ended:${encodeURIComponent(userId)}:${encodeURIComponent(threadId)}`,
  memberStartedPattern: 'turnexec:member-started:*',
  memberStarted: (userId: string, threadId: string, catId: string) =>
    `turnexec:member-started:${encodeURIComponent(userId)}:${encodeURIComponent(threadId)}:${encodeURIComponent(catId)}`,
  /**
   * F337: host_sleep / restart_shutdown turns whose continuation is still owed (written at terminal).
   * The physical name predates restart cuts and is kept: a release being stopped writes its sleep debts
   * here, and the release that starts next must find them.
   */
  continuationOwed: 'turnexec:sleep-continuation-owed',
} as const;

/**
 * A SCAN MATCH pattern for `keyPattern` under the client's keyPrefix. SCAN does not apply the prefix,
 * and the prefix is literal text: glob characters in it (e.g. `source-query:[*]:`) must not match.
 */
export function prefixedScanPattern(keyPrefix: string, keyPattern: string): string {
  return `${keyPrefix.replace(/[\\*?[\]]/g, '\\$&')}${keyPattern}`;
}
