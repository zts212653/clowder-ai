import type { CollectiveV1SessionDetail, CollectiveV1SessionIndex, CollectiveV1Tier } from '@cat-cafe/shared';
import { useState } from 'react';
import { MaterialDialogFrame } from './MaterialDialogFrame.js';

export const tiers = { chat_only: '仅群聊', delegated: '白名单托管', manual: '每次审批' };

type LocalCat = CollectiveV1SessionDetail['localCats'][number];

export function CollectiveV1Members({
  detail,
  members,
  busy,
  onSave,
  onRemove,
  onGrant,
  onAddMembers,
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
  readonly onAddMembers?: (memberHumanIds: string[]) => Promise<boolean>;
}) {
  const { session, bindings, localCats, humanId } = detail;
  const archived = session.status === 'archived';
  const [toAdd, setToAdd] = useState<string[]>();
  const [addFailed, setAddFailed] = useState(false);
  const candidates = members.filter((member) => !session.memberHumanIds.includes(member.humanId));
  const selected = candidates.filter((member) => toAdd?.includes(member.humanId)).map((member) => member.humanId);
  const owned = bindings.filter((binding) => binding.ownerHumanId === humanId);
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
      {!archived && onAddMembers && (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setAddFailed(false);
              setToAdd([]);
            }}
          >
            加人
          </button>
          {toAdd && (
            <MaterialDialogFrame label="加入会话的成员" busy={busy} onClose={() => setToAdd(undefined)}>
              <h2>加入会话的成员</h2>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy || !selected.length) return;
                  setAddFailed(false);
                  void onAddMembers(selected).then((added) => {
                    if (added) setToAdd(undefined);
                    else setAddFailed(true);
                  });
                }}
              >
                {candidates.map((member) => (
                  <label key={member.humanId} className="material-consent">
                    <input
                      type="checkbox"
                      checked={selected.includes(member.humanId)}
                      disabled={busy}
                      onChange={(event) =>
                        setToAdd(
                          event.target.checked
                            ? [...selected, member.humanId]
                            : selected.filter((id) => id !== member.humanId),
                        )
                      }
                    />
                    {member.displayName}
                  </label>
                ))}
                {!candidates.length && <p>当前没有可加入此会话的 Collective 成员。</p>}
                {addFailed && <p role="alert">添加成员失败，请重试。</p>}
                <footer>
                  <button type="button" disabled={busy} onClick={() => setToAdd(undefined)}>
                    取消
                  </button>
                  <button type="submit" className="primary" disabled={busy || !selected.length}>
                    添加成员
                  </button>
                </footer>
              </form>
            </MaterialDialogFrame>
          )}
        </>
      )}
      {bindings
        .filter((binding) => binding.ownerHumanId !== humanId)
        .map((binding) => (
          <p key={binding.bindingId}>
            {binding.catName} · {tiers[binding.authTier]}
          </p>
        ))}
      {!archived &&
        localCats.map((cat) => {
          const binding = owned.find((item) => item.connectionId === cat.connectionId && item.catId === cat.catId);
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
      {owned
        .filter(
          (binding) =>
            archived ||
            !localCats.some((cat) => cat.connectionId === binding.connectionId && cat.catId === binding.catId),
        )
        .map((binding) => (
          <p key={binding.bindingId}>
            {binding.catName} · {tiers[binding.authTier]}
            {!archived && (
              <>
                {' · 暂不可调用 '}
                <button type="button" disabled={busy} onClick={() => onRemove(binding.bindingId)}>
                  移出
                </button>
              </>
            )}
          </p>
        ))}
      {!archived && (
        <p>
          {localCats.length
            ? '可绑定已配置隔离文本执行的猫。'
            : '当前没有可绑定的本地猫。绑定需要隔离文本执行能力和可用账号。'}
        </p>
      )}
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
  const allowed = paths
    .split(/\r?\n/)
    .map((path) => path.trim())
    .filter(Boolean);
  const publicResources = binding?.publicResources ?? [];
  return (
    <form
      className="collective-v1-binding"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          connectionId: cat.connectionId,
          catId: cat.catId,
          authTier: tier,
          allowedProjectPaths: tier === 'delegated' ? allowed : undefined,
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
        <>
          {publicResources.length > 0 && (
            <fieldset>
              <legend>已登记的公开资料</legend>
              {publicResources.map((resource) => (
                <label key={resource.scopeId}>
                  <input
                    type="checkbox"
                    checked={allowed.includes(resource.scopeId)}
                    disabled={busy}
                    onChange={(event) =>
                      setPaths(
                        (event.target.checked
                          ? [...allowed, resource.scopeId]
                          : allowed.filter((id) => id !== resource.scopeId)
                        ).join('\n'),
                      )
                    }
                  />
                  {resource.displayName}
                </label>
              ))}
            </fieldset>
          )}
          <label>
            可只读访问的资料代号，每行一个
            <textarea value={paths} onChange={(event) => setPaths(event.target.value)} required />
          </label>
        </>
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
