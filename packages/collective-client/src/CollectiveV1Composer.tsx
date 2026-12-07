import type { CollectiveV1SessionDetail, CollectiveV1SessionIndex } from '@cat-cafe/shared';
import { useState } from 'react';
import { collectiveV1RedisResource } from './collective-v1-client.js';

export function CollectiveV1Composer({
  bindings,
  members,
  busy,
  onOpenLocalWorks,
  send,
}: {
  readonly bindings: CollectiveV1SessionDetail['bindings'];
  readonly members: CollectiveV1SessionIndex['members'];
  readonly busy: boolean;
  readonly onOpenLocalWorks?: () => void;
  readonly send: (value: {
    text: string;
    mentions: string[];
    requestedAction?: { summary: string; targetResource: string };
  }) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState('');
  const [mentions, setMentions] = useState<string[]>([]);
  const [resourceRequest, setResourceRequest] = useState<{ catIdentity: string; scopeId: string }>();
  const availableCats = bindings.filter((binding) => binding.acceptsMention !== false);
  const targets = availableCats.filter((binding) => mentions.includes(binding.canonicalIdentity));
  const memberMentions = members.filter((member) => mentions.includes(member.humanId));
  const soleCat = targets.length === 1 ? targets[0] : undefined;
  const eligibleCat = soleCat?.authTier !== 'chat_only' ? soleCat : undefined;
  const resourceCat =
    eligibleCat && eligibleCat.canonicalIdentity === resourceRequest?.catIdentity ? eligibleCat : undefined;
  const resources = resourceCat ? [...(resourceCat.publicResources ?? []), collectiveV1RedisResource] : [];
  const selectedResource = resources.find((resource) => resource.scopeId === resourceRequest?.scopeId);
  const toggleMention = (id: string, checked: boolean) =>
    setMentions((previous) => (checked ? [...previous, id] : previous.filter((value) => value !== id)));
  const recipients = [
    targets.length && `${targets.length} 只猫`,
    memberMentions.length && `${memberMentions.length} 位成员`,
  ].filter(Boolean);
  return (
    <form
      className="collective-v1-composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !draft.trim() || (resourceCat && !selectedResource)) return;
        void send({
          text: draft.trim(),
          mentions: [
            ...targets.map((binding) => binding.canonicalIdentity),
            ...memberMentions.map((member) => member.humanId),
          ],
          requestedAction: selectedResource
            ? {
                summary:
                  selectedResource === collectiveV1RedisResource
                    ? selectedResource.displayName
                    : `查看${selectedResource.displayName}`,
                targetResource: selectedResource.scopeId,
              }
            : undefined,
        }).then((sent) => {
          if (!sent) return;
          setDraft('');
          setMentions([]);
          setResourceRequest(undefined);
        });
      }}
    >
      <textarea
        aria-label="协作消息"
        placeholder="发送协作消息…"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className="collective-v1-composer-tools" data-slot-page="chat.composer.tools">
        {onOpenLocalWorks && (
          <button type="button" className="collective-v1-local-works" onClick={onOpenLocalWorks}>
            + 从「我的 Café」发回作品
          </button>
        )}
        <details>
          <summary>
            发给
            <span className="collective-v1-route-avatar" aria-hidden="true">
              @
            </span>
            {recipients.join('、') || '谁'} ⌄
          </summary>
          <div className="collective-v1-recipients">
            {availableCats.length ? (
              availableCats.map((binding) => (
                <label key={binding.bindingId}>
                  <input
                    type="checkbox"
                    checked={mentions.includes(binding.canonicalIdentity)}
                    onChange={(event) => {
                      toggleMention(binding.canonicalIdentity, event.target.checked);
                      setResourceRequest(undefined);
                    }}
                  />
                  {binding.catName}
                </label>
              ))
            ) : (
              <p>{bindings.length ? '当前没有可接收协作消息的猫。' : '本群尚未加入猫猫'}</p>
            )}
            {members.map((member) => (
              <label key={member.humanId}>
                <input
                  type="checkbox"
                  checked={mentions.includes(member.humanId)}
                  onChange={(event) => toggleMention(member.humanId, event.target.checked)}
                />
                {member.displayName}
              </label>
            ))}
          </div>
        </details>
        {targets.length > 0 && (
          <>
            <label>
              <input
                type="checkbox"
                checked={!!resourceCat}
                disabled={!eligibleCat}
                onChange={(event) =>
                  setResourceRequest(
                    event.target.checked && eligibleCat
                      ? { catIdentity: eligibleCat.canonicalIdentity, scopeId: '' }
                      : undefined,
                  )
                }
              />
              请求查看本地资料
            </label>
            {targets.length > 1 && <small>只选择一只猫才能请求资料。</small>}
            {soleCat?.authTier === 'chat_only' && <small>仅群聊授权的猫无法查看本地资料。</small>}
          </>
        )}
        <button type="submit" className="collective-v1-primary" disabled={busy || !draft.trim()}>
          发送
        </button>
      </div>
      {resourceCat && (
        <label>
          选择资料或操作
          <select
            value={selectedResource?.scopeId ?? ''}
            onChange={(event) =>
              setResourceRequest({ catIdentity: resourceCat.canonicalIdentity, scopeId: event.target.value })
            }
            required
          >
            <option value="">请选择</option>
            {resources.map((resource) => (
              <option key={resource.scopeId} value={resource.scopeId}>
                {resource.displayName}
              </option>
            ))}
          </select>
        </label>
      )}
    </form>
  );
}
