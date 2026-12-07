import type {
  CollectiveV1SessionDetail,
  CollectiveV1SessionIndex,
  CollectiveV1SharedAttachment,
  CollectiveV1Stage,
} from '@cat-cafe/shared';
import { useEffect, useRef } from 'react';
import { CollectiveV1WorkLink } from './CollectiveV1Work.js';
import { collectiveV1RedisResource } from './collective-v1-client.js';
import { MessageMarkdown } from './MessageMarkdown.js';

const stages = {
  queued_offline: '对方离线 · 已排队',
  executing: '执行中',
  awaiting_owner_approval: '等待主人审批',
  done: '已完成',
  rejected: '已拒绝',
  unavailable: '有目标猫暂不可用',
} satisfies Record<CollectiveV1Stage, string>;

export function CollectiveV1Messages({
  detail,
  members,
  busy,
  openWork,
  decide,
}: {
  readonly detail: CollectiveV1SessionDetail;
  readonly members: CollectiveV1SessionIndex['members'];
  readonly busy: boolean;
  readonly openWork: (work: CollectiveV1SharedAttachment) => void;
  readonly decide: (id: string, decision: 'approved_once' | 'rejected') => void;
}) {
  const scroll = useRef<HTMLElement>(null);
  const count = detail.messages.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when this pane switches session or gains messages
  useEffect(() => {
    const pane = scroll.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
  }, [detail.session.sessionId, count]);
  return (
    <section className="collective-v1-messages" ref={scroll} aria-label="协作消息记录">
      {detail.messages.map((message) => {
        const approval = detail.approvals.find(
          (item) =>
            item.eventId === message.eventId && item.ownerHumanId === detail.humanId && item.decision === 'pending',
        );
        const memberMentions = members.filter((member) => message.mentions.includes(member.humanId));
        const resource = approval?.requestedAction.targetResource;
        const resourceLabel =
          resource === collectiveV1RedisResource.scopeId
            ? collectiveV1RedisResource.displayName
            : (detail.bindings
                .find((binding) => binding.canonicalIdentity === approval?.targetCatIdentity)
                ?.publicResources?.find((entry) => entry.scopeId === resource)?.displayName ?? resource);
        return (
          <article key={message.eventId} data-event-id={message.eventId} data-reply-to={message.replyToEventId}>
            <header>
              <b>{message.senderName}</b>{' '}
              <time dateTime={message.createdAt}>
                {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </time>
              {memberMentions.length > 0 && (
                <small>{` ${memberMentions.map((member) => `@${member.displayName}`).join(' ')}`}</small>
              )}
            </header>
            {message.text && <MessageMarkdown source={message.text} />}
            {message.publicStage && (
              <p className="collective-v1-stage" data-stage={message.publicStage}>
                {stages[message.publicStage]}
              </p>
            )}
            {message.workAttachment && <CollectiveV1WorkLink work={message.workAttachment} onOpen={openWork} />}
            {approval && (
              <section className="collective-v1-approval" aria-label="主人审批">
                <strong>{approval.requestedAction.summary}</strong>
                {approval.requestedAction.summary !== resourceLabel && <span>{resourceLabel}</span>}
                <button type="button" disabled={busy} onClick={() => decide(approval.approvalId, 'approved_once')}>
                  允许这一次
                </button>
                <button type="button" disabled={busy} onClick={() => decide(approval.approvalId, 'rejected')}>
                  拒绝
                </button>
              </section>
            )}
          </article>
        );
      })}
    </section>
  );
}
