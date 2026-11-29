'use client';

import { type MutableRefObject, useEffect, useLayoutEffect, useRef } from 'react';
import type { NewConversationAdmission } from '@/components/new-conversation/useNewConversationAdmission';
import { useDurableComposerDraft } from '@/components/useDurableComposerDraft';

export type DefaultComposerAdmission = Pick<
  ReturnType<typeof useDurableComposerDraft>,
  'beginAdmission' | 'markOptimisticallyCleared'
>;

export type DefaultComposerDraft = Pick<
  Parameters<typeof useDurableComposerDraft>[0],
  | 'images'
  | 'setImages'
  | 'contextAttachments'
  | 'setContextAttachments'
  | 'replyToMessage'
  | 'setInput'
  | 'setIsPreparingImages'
> & {
  controller: MutableRefObject<DefaultComposerAdmission | undefined>;
};

export function DefaultComposerDraftOwner({
  content,
  draft,
  admission,
}: {
  content: string;
  draft: DefaultComposerDraft;
  admission: NewConversationAdmission;
}) {
  const { controller, ...inputProps } = draft;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const { beginAdmission, markOptimisticallyCleared } = useDurableComposerDraft({
    ...inputProps,
    threadId: 'default',
    input: content,
    textareaRef,
  });
  useLayoutEffect(() => {
    const owner = { beginAdmission, markOptimisticallyCleared };
    controller.current = owner;
    return () => {
      if (controller.current === owner) controller.current = undefined;
    };
  }, [beginAdmission, controller, markOptimisticallyCleared]);
  const { ready, onDraftChange } = admission;
  const { images, contextAttachments } = draft;
  useEffect(() => {
    if (ready) onDraftChange({ text: content, files: images, contextAttachments });
  }, [ready, onDraftChange, content, images, contextAttachments]);
  return null;
}
