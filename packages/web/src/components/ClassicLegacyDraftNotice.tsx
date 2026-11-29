'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useToastStore } from '@/stores/toastStore';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import { hasLegacyThreadDraft, readVerifiedLegacyThreadDraft } from './thread-drafts';
import { useOptionalConfirm } from './useConfirm';

const subscribeNothing = () => () => {};

type LegacyDraft = NonNullable<Awaited<ReturnType<typeof readVerifiedLegacyThreadDraft>>>;

/** The same explicit, ownership-checked legacy recovery offered by the PDL composer. */
export function ClassicLegacyDraftNotice({
  threadId,
  disabled,
  restore,
}: {
  threadId?: string;
  disabled: boolean;
  restore: (draft: LegacyDraft) => boolean;
}) {
  const session = useSyncExternalStore(
    apiSessionIdentity.subscribe,
    apiSessionIdentity.getSnapshot,
    apiSessionIdentity.getSnapshot,
  );
  const hydrated = useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false,
  );
  const confirm = useOptionalConfirm();
  const current = useRef({ threadId, session, restore });
  current.current = { threadId, session, restore };
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    setChecking(false);
  }, [session, threadId]);
  if (!hydrated || !threadId || !session.ownerUserId || !hasLegacyThreadDraft(threadId)) return null;

  const recover = async () => {
    if (!confirm || checking || disabled) return;
    const stillHere = () => current.current.threadId === threadId && current.current.session === session;
    setChecking(true);
    try {
      const legacy = await readVerifiedLegacyThreadDraft(threadId, session).catch(() => undefined);
      if (!stillHere()) return;
      if (!legacy) {
        useToastStore.getState().addToast({
          type: 'info',
          title: '旧草稿仍保留在本机',
          message:
            threadId === 'default'
              ? '首页首发前的旧草稿缺少可核验的会话归属，当前暂不在界面恢复；原记录仍在本机。'
              : '当前无法核验旧草稿的归属，原记录仍在本机。请由本机维护者核实后处置。',
          duration: 8000,
        });
        return;
      }
      if (
        !(await confirm({
          title: '恢复本机旧草稿',
          message: '这份旧记录属于当前账号的原会话。请确认是你写下的内容，再恢复到空输入框。原记录会继续保留。',
          confirmLabel: '是我写的，恢复',
          cancelLabel: '暂不恢复',
        })) ||
        !stillHere()
      )
        return;
      if (!current.current.restore(legacy)) {
        useToastStore.getState().addToast({
          type: 'info',
          title: '请先处理当前草稿',
          message: '当前草稿和旧记录均已保留。空输入框可以恢复已核验的旧稿。',
          duration: 6000,
        });
      }
    } finally {
      if (stillHere()) setChecking(false);
    }
  };
  return (
    <div className="flex items-center justify-between gap-3 px-4 pt-2 text-xs text-gray-500">
      <span>本机留有旧草稿，可核对归属后恢复。</span>
      <button
        type="button"
        className="shrink-0 text-cocreator-primary hover:underline disabled:opacity-50"
        disabled={disabled || checking || !confirm}
        onClick={() => void recover()}
      >
        {checking ? '正在核验…' : '检查旧草稿'}
      </button>
    </div>
  );
}
