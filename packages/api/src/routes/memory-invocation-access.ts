import { admitOwnedInvocation, type InvocationReaders } from '../domains/cats/services/stores/invocation-ownership.js';

export async function memoryInvocationAccess(
  readers: InvocationReaders,
  userId: string,
  threadId: string,
  invocationId: string,
) {
  const admission = await admitOwnedInvocation(readers, userId, threadId, invocationId);
  return admission.status === 200 ? { status: 200 as const } : admission;
}
