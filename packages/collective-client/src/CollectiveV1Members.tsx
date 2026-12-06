import type { CollectiveV1SessionDetail, CollectiveV1SessionIndex, CollectiveV1Tier } from '@cat-cafe/shared';
import { useState } from 'react';

export const tiers = { chat_only: '仅群聊', delegated: '白名单托管', manual: '每次审批' };

type LocalCat = CollectiveV1SessionDetail['localCats'][number];

export function CollectiveV1Members({
  detail,
  members,
  busy,
  onSave,
  onRemove,
  onGrant,
}: {
  readonly detail: CollectiveV1SessionDetail;
  readonly members: CollectiveV1SessionIndex['members'];
  readonly busy: boolean;
  readonly onSave: (value: {
    connectionId: string;
    catId: string;
    authTier: CollectiveV1Tier;
    allowedProjectPaths?: string[];
  }) => void;
  readonly onRemove: (bindingId: string) => void;
  readonly onGrant?: (binding: CollectiveV1SessionDetail['bindings'][number]) => void;
}) {
  const { session, bindings, localCats, humanId } = detail;
  const archived = session.status === 'archived';
  return (
    <div className="collective-v1-members">
      <h2>成员与猫</h2>
      <ul>
        {members
          .filter((member) => session.memberHumanIds.includes(member.humanId))
          .map((member) => (
            <li key={member.humanId}>{member.displayName}</li>
          ))}
      </ul>
      {bindings
        .filter((binding) => binding.ownerHumanId !== humanId)
        .map((binding) => (
          <p key={binding.bindingId}>
            {binding.catName} · {tiers[binding.authTier]}
          </p>
        ))}
      {!archived &&
        localCats.map((cat) => {
          const binding = bindings.find((item) => item.ownerHumanId === humanId && item.catId === cat.catId);
          return (
            <CatBinding
              key={`${cat.connectionId}:${cat.catId}:${binding?.authTier ?? ''}`}
              cat={cat}
              binding={binding}
              busy={busy}
              onSave={onSave}
              onRemove={onRemove}
              onGrant={onGrant}
            />
          );
        })}
      {archived &&
        bindings
          .filter((binding) => binding.ownerHumanId === humanId)
          .map((binding) => (
            <p key={binding.bindingId}>
              {binding.catName} · {tiers[binding.authTier]}
            </p>
          ))}
      {!archived && !localCats.length && <p>连接这台 Café 后即可从本地选择猫。</p>}
    </div>
  );
}

function CatBinding({
  cat,
  binding,
  busy,
  onSave,
  onRemove,
  onGrant,
}: {
  readonly cat: LocalCat;
  readonly binding?: CollectiveV1SessionDetail['bindings'][number];
  readonly busy: boolean;
  readonly onSave: Parameters<typeof CollectiveV1Members>[0]['onSave'];
  readonly onRemove: Parameters<typeof CollectiveV1Members>[0]['onRemove'];
  readonly onGrant?: Parameters<typeof CollectiveV1Members>[0]['onGrant'];
}) {
  const [tier, setTier] = useState<CollectiveV1Tier>(binding?.authTier ?? 'chat_only');
  const [paths, setPaths] = useState(binding?.allowedProjectPaths?.join('\n') ?? '');
  return (
    <form
      className="collective-v1-binding"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          connectionId: cat.connectionId,
          catId: cat.catId,
          authTier: tier,
          allowedProjectPaths:
            tier === 'delegated'
              ? paths
                  .split(/\r?\n/)
                  .map((path) => path.trim())
                  .filter(Boolean)
              : undefined,
        });
      }}
    >
      <strong>{cat.catName}</strong>
      <label>
        授权方式
        <select value={tier} onChange={(event) => setTier(event.target.value as CollectiveV1Tier)}>
          {Object.entries(tiers).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {tier === 'delegated' && (
        <label>
          可只读访问的资料代号，每行一个
          <textarea value={paths} onChange={(event) => setPaths(event.target.value)} required />
        </label>
      )}
      <div>
        <button type="submit" disabled={busy}>
          {binding ? '保存授权' : '加入群聊'}
        </button>
        {binding && (
          <button type="button" disabled={busy} onClick={() => onRemove(binding.bindingId)}>
            移出
          </button>
        )}
        {binding && binding.authTier !== 'chat_only' && onGrant && (
          <button type="button" disabled={busy} onClick={() => onGrant(binding)}>
            登记只读 Markdown 摘要
          </button>
        )}
      </div>
    </form>
  );
}
