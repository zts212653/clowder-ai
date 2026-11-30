/**
 * D22 — WorkTopic read-only context (F-number pending, v1).
 *
 * Injects the owning work topic's title, objective and bound-directory list as
 * background only. The execution boundary is stated explicitly: the single
 * working directory of this conversation stays authoritative.
 */

import type { AssemblerInput, HookResolver, ResolveResult } from '@cat-cafe/shared';
import { formatWorkTopicAgentContext } from '../../work-topics/work-topic-agent-context.js';

function skip(reasonCode: string, reason: string): ResolveResult {
  return { status: 'skipped', reasonCode, reason };
}

export class D22Resolver implements HookResolver {
  resolve(input: AssemblerInput): ResolveResult {
    if (!input.workTopicContext) {
      return skip('no_work_topic', 'Conversation does not belong to an active work topic');
    }
    return { status: 'fired', vars: { WORK_TOPIC_CONTEXT: formatWorkTopicAgentContext(input.workTopicContext) } };
  }
}
