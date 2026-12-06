import type { CollectiveV1SessionIndex } from '@cat-cafe/shared';
import { useState } from 'react';

type Session = CollectiveV1SessionIndex['sessions'][number];

export function CollectiveV1Sessions({
  index,
  selected,
  onSelect,
  onCreate,
}: {
  readonly index?: CollectiveV1SessionIndex;
  readonly selected?: string;
  readonly onSelect: (id: string) => void;
  readonly onCreate: () => void;
}) {
  const mine = index?.humanId ?? '';
  const sessions = index?.sessions ?? [];
  const collapsed = (session: Session) => session.collapsedByHumanIds.includes(mine);
  const groups = [
    { title: '进行中', sessions: sessions.filter((session) => session.status === 'active' && !collapsed(session)) },
    { title: '已折叠', sessions: sessions.filter((session) => session.status === 'active' && collapsed(session)) },
    { title: '只读归档', sessions: sessions.filter((session) => session.status === 'archived') },
  ];
  return (
    <>
      <button className="collective-v1-primary collective-v1-new" type="button" onClick={onCreate} disabled={!index}>
        新协作对话
      </button>
      {groups.map((group) => (
        <section key={group.title} aria-label={group.title}>
          <h2>{group.title}</h2>
          {group.sessions.map((session) => (
            <button
              key={session.sessionId}
              type="button"
              aria-current={selected === session.sessionId ? 'page' : undefined}
              className="collective-v1-session-row"
              onClick={() => onSelect(session.sessionId)}
            >
              <strong>{session.title}</strong>
              <small>
                <i className={session.status} />
                {session.memberHumanIds.length} 位成员
              </small>
            </button>
          ))}
        </section>
      ))}
    </>
  );
}

export function CollectiveV1CreateSession({
  index,
  busy,
  close,
  onSubmit,
}: {
  readonly index: CollectiveV1SessionIndex;
  readonly busy: boolean;
  readonly close: () => void;
  readonly onSubmit: (title: string, humans: string[]) => void;
}) {
  const [title, setTitle] = useState('');
  const [humans, setHumans] = useState<string[]>([]);
  return (
    <form
      className="collective-v1-popover"
      aria-label="新协作对话"
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim()) onSubmit(title.trim(), humans);
      }}
    >
      <h2>新协作对话</h2>
      <label>
        会话名称
        <input value={title} onChange={(event) => setTitle(event.target.value)} required />
      </label>
      <fieldset>
        <legend>邀请团队成员</legend>
        {index.members
          .filter((member) => member.humanId !== index.humanId)
          .map((member) => (
            <label key={member.humanId}>
              <input
                type="checkbox"
                checked={humans.includes(member.humanId)}
                onChange={(event) =>
                  setHumans(
                    event.target.checked
                      ? [...humans, member.humanId]
                      : humans.filter((human) => human !== member.humanId),
                  )
                }
              />
              {member.displayName}
            </label>
          ))}
      </fieldset>
      <p>每位成员可以在入群后加入自己名下的猫。</p>
      <footer>
        <button type="button" onClick={close}>
          取消
        </button>
        <button type="submit" className="collective-v1-primary" disabled={busy || !title.trim()}>
          创建
        </button>
      </footer>
    </form>
  );
}
