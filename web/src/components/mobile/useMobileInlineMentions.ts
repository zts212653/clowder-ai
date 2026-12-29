import { useCallback, useEffect, useMemo, useState } from "react";
import type { Agent, DetectedHarness } from "../../lib/api";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
} from "../../lib/composerCompletion";
import { ALL_GROUP_MENTION_ALIASES } from "../../lib/composerHighlight";
import type { DraftAttachment, useTopicDraft } from "../../lib/draftStore";
import { isGroupHumanAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { findCatCafePreset, useUIStyle } from "../../lib/uiStyle";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import type { InlineMentionCandidate } from "./MobileComposerBar";

function buildInlineMentionCandidates(
  query: string,
  readyAgents: Agent[],
  presets: ReturnType<typeof useUIStyle>["presets"],
  harnesses: DetectedHarness[],
  agentEfforts: Record<string, string>,
  isCatGroup: boolean,
  isDirectFriendChat: boolean,
  L: (zh: string, en: string) => string,
): InlineMentionCandidate[] {
  const items: InlineMentionCandidate[] = [
    ...readyAgents.map((a) => {
      if (isCatGroup && isGroupHumanAgent(a)) {
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? [])],
          isHuman: true,
          spec: null,
          agent: a,
        };
      }
      const extraAliases: string[] = [];
      if (!a.customName) {
        const preset = findCatCafePreset(presets, a.adapter);
        if (preset) {
          extraAliases.push(
            preset.nickname,
            ...(preset.nicknameZh ? [preset.nicknameZh] : []),
            ...(preset.nicknameEn ? [preset.nicknameEn] : []),
            preset.minimalName,
            preset.adapter,
          );
        }
      }
      return {
        id: a.id,
        handle: a.name,
        label: a.displayName,
        aliases: [...(a.aliases ?? []), ...extraAliases],
        spec: resolveFormattedAgentRuntime(a, harnesses, agentEfforts[a.id]),
        agent: a,
      };
    }),
    ...(!isCatGroup || !isDirectFriendChat
      ? [
          {
            id: "__all__",
            handle: isCatGroup ? L("所有人", "everyone") : "all",
            label: isCatGroup ? L("所有人", "Everyone") : L("全体成员", "All members"),
            aliases: [...ALL_GROUP_MENTION_ALIASES],
            spec: null,
            agent: undefined,
          },
        ]
      : []),
  ];
  return filterAndRankMentions(items, query);
}

export function useMobileInlineMentions({
  focused,
  draftText,
  selection,
  readyAgents,
  harnesses,
  agentEfforts,
  isCatGroup,
  isDirectFriendChat,
  draftRef,
  inputRef,
  onDraftChange,
  setSelection,
}: {
  focused: boolean;
  draftText: string;
  selection: { start: number; end: number };
  readyAgents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  isCatGroup: boolean;
  isDirectFriendChat: boolean;
  draftRef: React.MutableRefObject<{ text: string; attachments: DraftAttachment[] }>;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onDraftChange: ReturnType<typeof useTopicDraft>[1];
  setSelection: (s: { start: number; end: number }) => void;
}) {
  const { L } = useI18n();
  const { presets } = useUIStyle();
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);

  const activeTrigger = useMemo(() => {
    if (!focused) return null;
    const trig = detectCompletionTrigger(draftText, selection.start, selection.end);
    return trig?.kind === "mention" ? trig : null;
  }, [focused, draftText, selection.start, selection.end]);

  const triggerKey = activeTrigger ? `${activeTrigger.kind}:${activeTrigger.start}` : null;
  const effectiveTrigger =
    activeTrigger && triggerKey !== dismissedTriggerKey ? activeTrigger : null;

  useEffect(() => {
    if (triggerKey === null || (dismissedTriggerKey !== null && dismissedTriggerKey !== triggerKey)) {
      setDismissedTriggerKey(null);
    }
  }, [triggerKey, dismissedTriggerKey]);

  const candidates = useMemo(
    () =>
      effectiveTrigger
        ? buildInlineMentionCandidates(
            effectiveTrigger.query,
            readyAgents,
            presets,
            harnesses,
            agentEfforts,
            isCatGroup,
            isDirectFriendChat,
            L,
          )
        : [],
    [effectiveTrigger, readyAgents, presets, harnesses, agentEfforts, isCatGroup, isDirectFriendChat, L],
  );

  const applyInlineMention = useCallback(
    (item: InlineMentionCandidate) => {
      if (!effectiveTrigger) return;
      const { text: nextText, caret: nextCaret } = applyCompletionReplacement(
        draftRef.current.text,
        effectiveTrigger,
        `@${item.handle}`,
        [item.handle, item.label, ...item.aliases],
      );
      onDraftChange((prev) => ({ ...prev, text: nextText }));
      setSelection({ start: nextCaret, end: nextCaret });
      window.setTimeout(() => {
        const ta = inputRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCaret, nextCaret);
        }
      }, 0);
    },
    [effectiveTrigger, draftRef, inputRef, onDraftChange, setSelection],
  );

  return { effectiveTrigger, triggerKey, candidates, applyInlineMention, setDismissedTriggerKey };
}
