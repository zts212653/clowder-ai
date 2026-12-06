import type { CollectiveV1Session } from '@cat-cafe/shared';
import { useState } from 'react';
import { MaterialDialogFrame } from './MaterialDialogFrame.js';

const prompts = {
  archive: '将这条会话置为全员只读？',
  leave: '退出这条协作会话并解绑你的猫？',
  delete: '删除此协作会话？',
};
type ConfirmationAction = keyof typeof prompts;
type LifecycleAction = 'collapse' | 'expand' | ConfirmationAction;

export function CollectiveV1Lifecycle({
  session,
  humanId,
  creator,
  busy,
  onApply,
}: {
  readonly session: CollectiveV1Session;
  readonly humanId: string;
  readonly creator: boolean;
  readonly busy: boolean;
  readonly onApply: (sessionId: string, action: LifecycleAction) => void;
}) {
  const [pending, setPending] = useState<ConfirmationAction>();
  const collapsed = session.collapsedByHumanIds.includes(humanId);
  const close = () => setPending(undefined);

  return (
    <>
      <details className="collective-v1-lifecycle">
        <summary>会话管理</summary>
        <button
          type="button"
          disabled={busy}
          onClick={() => onApply(session.sessionId, collapsed ? 'expand' : 'collapse')}
        >
          {collapsed ? '取消折叠' : '折叠'}
        </button>
        {creator && session.status !== 'archived' && (
          <button type="button" disabled={busy} onClick={() => setPending('archive')}>
            归档
          </button>
        )}
        {creator ? (
          <button type="button" disabled={busy} onClick={() => setPending('delete')}>
            删除会话
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={() => setPending('leave')}>
            退出会话
          </button>
        )}
      </details>
      {pending && (
        <MaterialDialogFrame label={prompts[pending]} onClose={close}>
          <h2>{prompts[pending]}</h2>
          <button type="button" onClick={close}>
            取消
          </button>{' '}
          <button
            type="button"
            className="primary"
            onClick={() => {
              close();
              onApply(session.sessionId, pending);
            }}
          >
            确认
          </button>
        </MaterialDialogFrame>
      )}
    </>
  );
}
