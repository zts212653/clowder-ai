import { isDeepStrictEqual } from 'node:util';
import type { AgentAdapterSessionScope } from '../agent-adapter/agent-adapter-v1-session-provider.js';

const legacyNativeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class SavedAgyResumeUnavailable extends Error {}

export async function readSavedAgyRecovery(scope: AgentAdapterSessionScope, catId: string, resume: string | undefined) {
  const options = scope.hostOptions;
  const context = options?.agyAcpRecovery;
  if (!context) return;
  const { hostSessionId, nativeSessionBinding: previous, auditContext: audit } = options;
  if (
    !resume ||
    !legacyNativeId.test(resume) ||
    scope.resumePolicy !== 'fail' ||
    resume !== scope.resumeNativeSessionId ||
    !hostSessionId ||
    !audit ||
    scope.sessionId !== audit.invocationId ||
    options.toolExecutionPolicy ||
    audit.catId !== catId ||
    !previous ||
    previous.carrier !== 'agy_acp' ||
    previous.agentName !== `cat-cafe-${catId}` ||
    previous.cliSessionId !== resume
  )
    throw new SavedAgyResumeUnavailable('Saved AGY ACP recovery scope changed');
  const current = await context.store.get(hostSessionId);
  if (
    current?.status !== 'active' ||
    current.userId !== audit.userId ||
    current.threadId !== audit.threadId ||
    current.catId !== catId ||
    current.cliSessionId !== resume ||
    !isDeepStrictEqual(current.nativeSessionBinding, previous)
  )
    throw new SavedAgyResumeUnavailable('Saved AGY ACP recovery does not match the current Host session');
  return { context, previous, audit, resume, hostSessionId };
}
