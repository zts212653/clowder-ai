import type { CollectiveV1SessionDetail } from '@cat-cafe/shared';
import { useState } from 'react';

export function CollectiveV1Composer({
  bindings,
  busy,
  send,
}: {
  readonly bindings: CollectiveV1SessionDetail['bindings'];
  readonly busy: boolean;
  readonly send: (value: {
    text: string;
    mentions: string[];
    requestedAction?: { summary: string; targetResource: string };
  }) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState('');
  const [mentions, setMentions] = useState<string[]>([]);
  const [resource, setResource] = useState('');
  const [requestLocal, setRequestLocal] = useState(false);
  const targets = mentions.filter((id) => bindings.some((binding) => binding.canonicalIdentity === id));
  return (
    <form
      className="collective-v1-composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!draft.trim()) return;
        void send({
          text: draft.trim(),
          mentions: targets,
          requestedAction:
            requestLocal && targets.length && resource.trim()
              ? { summary: '查看指定本地资料', targetResource: resource.trim() }
              : undefined,
        }).then((sent) => {
          if (!sent) return;
          setDraft('');
          setMentions([]);
          setRequestLocal(false);
          setResource('');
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
        <details>
          <summary>发给 {targets.length ? targets.length + ' 只猫' : '谁'} ⌄</summary>
          <div className="collective-v1-recipients">
            {bindings.length ? (
              bindings.map((binding) => (
                <label key={binding.bindingId}>
                  <input
                    type="checkbox"
                    checked={targets.includes(binding.canonicalIdentity)}
                    onChange={(event) =>
                      setMentions(
                        event.target.checked
                          ? [...targets, binding.canonicalIdentity]
                          : targets.filter((id) => id !== binding.canonicalIdentity),
                      )
                    }
                  />
                  {binding.catName}
                </label>
              ))
            ) : (
              <p>本群尚未加入猫猫</p>
            )}
          </div>
        </details>
        {targets.length > 0 && (
          <label>
            <input type="checkbox" checked={requestLocal} onChange={(event) => setRequestLocal(event.target.checked)} />
            请求查看本地资料
          </label>
        )}
        <button type="submit" className="collective-v1-primary" disabled={busy || !draft.trim()}>
          发送
        </button>
      </div>
      {requestLocal && targets.length > 0 && (
        <label>
          本地资料代号，仅目标猫主人可见
          <input value={resource} onChange={(event) => setResource(event.target.value)} required />
        </label>
      )}
    </form>
  );
}
