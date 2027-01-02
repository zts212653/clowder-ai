import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  api,
  type Agent,
  type CatCafePreset,
  type DetectedHarness,
  type TopicFileSearchHit,
  type Work,
} from "../../lib/api";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
  type CompletionKind,
  type CompletionTrigger,
} from "../../lib/composerCompletion";
import type { TopicDraft } from "../../lib/draftStore";
import {
  ALL_GROUP_MENTION_ALIASES,
  TOPIC_GROUP_MENTION_ALIASES,
} from "../../lib/composerHighlight";
import { isGroupHumanAgent, isGroupRemoteCatAgent } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { findCatCafePreset, useUIStyle } from "../../lib/uiStyle";
import { formatWorkToken, pickRecentWorks } from "../../lib/works";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import type { RichComposerHandle } from "./RichComposerInput";
import { getModeTags } from "./composerUtils";

export interface MentionCandidate {
  id: string;
  handle: string;
  label: string;
  aliases: string[];
  sub: string;
  subModel: string;
  subEffort: string;
  subEffortTier: ReturnType<typeof resolveFormattedAgentRuntime>["effortTier"];
  subEffortOverridden: boolean;
  subEffortTitle?: string;
  isHuman?: boolean;
  agent: Agent | undefined;
}

export type HashCandidate =
  | { kind: "work"; id: string; work: Work }
  | { kind: "file"; id: string; hit: TopicFileSearchHit }
  | { kind: "tag"; id: string; tag: string; label: string; sub: string };

interface UseComposerCompletionArgs {
  variant: "chat" | "draft";
  topicId?: string;
  hasProjects: boolean;
  isCatGroup?: boolean;
  isDirectFriendChat?: boolean;
  draftText: string;
  draftRef: MutableRefObject<TopicDraft>;
  selection: { start: number; end: number };
  setSelection: (next: { start: number; end: number }) => void;
  isFocused: boolean;
  setIsFocused: (focused: boolean) => void;
  availAgents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  works: readonly Work[];
  editorRef: RefObject<RichComposerHandle | null>;
  composingRef: MutableRefObject<boolean>;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onClearSendError: () => void;
}

function buildMentionCandidates({
  mentionQuery,
  availAgents,
  variant,
  isCatGroup,
  isDirectFriendChat,
  presets,
  harnesses,
  agentEfforts,
  L,
}: {
  mentionQuery: string | null;
  availAgents: Agent[];
  variant: "chat" | "draft";
  isCatGroup: boolean;
  isDirectFriendChat: boolean;
  presets: CatCafePreset[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  L: (zh: string, en: string) => string;
}): MentionCandidate[] {
  if (mentionQuery === null) return [];
  const specials = isCatGroup
    ? isDirectFriendChat
      ? []
      : [
          {
            id: "__all__",
            handle: L("所有人", "everyone"),
            label: L("所有人", "Everyone"),
            aliases: [...ALL_GROUP_MENTION_ALIASES],
            sub: L("提醒全体群友 · 不唤醒猫", "Notify all members · won't wake cats"),
            agent: undefined as Agent | undefined,
          },
        ]
    : [
        {
          id: "__all__",
          handle: "all",
          label: L("全体可用成员", "All available members"),
          aliases: [...ALL_GROUP_MENTION_ALIASES],
          sub: L("并行响应", "Parallel reply"),
          agent: undefined as Agent | undefined,
        },
        ...(variant === "chat"
          ? [
              {
                id: "__topic__",
                handle: "topic",
                label: L("本话题参与者", "Topic participants"),
                aliases: [...TOPIC_GROUP_MENTION_ALIASES],
                sub: L("帖内协作", "In-topic collaboration"),
                agent: undefined as Agent | undefined,
              },
            ]
          : []),
      ];
  const localItems: MentionCandidate[] = [
    ...availAgents.map((a) => {
      if (isCatGroup && isGroupHumanAgent(a)) {
        const onlineLabel = a.model === "online" ? L("在线", "Online") : L("离线", "Offline");
        const humanSub = L(
          `群友 · ${onlineLabel} · 仅提醒`,
          `Member · ${onlineLabel} · notify only`,
        );
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? [])],
          sub: humanSub,
          subModel: humanSub,
          subEffort: "",
          subEffortTier: null,
          subEffortOverridden: false,
          isHuman: true,
          agent: a,
        };
      }
      if (isCatGroup && isGroupRemoteCatAgent(a)) {
        const remoteSub = L("对方的猫 · 跨机唤醒", "Peer's cat · cross-host");
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? [])],
          sub: remoteSub,
          subModel: remoteSub,
          subEffort: "",
          subEffortTier: null,
          subEffortOverridden: false,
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
      const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts?.[a.id]);
      const localModel = isCatGroup ? `${L("我的猫", "My cat")} · ${spec.shortModelPart}` : spec.shortModelPart;
      return {
        id: a.id,
        handle: a.name,
        label: a.displayName,
        aliases: [...(a.aliases ?? []), ...extraAliases],
        sub: isCatGroup ? `${L("我的猫", "My cat")} · ${spec.fullText}` : spec.fullText,
        subModel: localModel,
        subEffort: spec.effortPart,
        subEffortTier: spec.effortTier,
        subEffortOverridden: spec.effortSource === "topic",
        subEffortTitle: spec.effortTitle,
        agent: a,
      };
    }),
    ...specials.map((s) => ({
      ...s,
      aliases: [...(s.aliases ?? [])],
      subModel: s.sub,
      subEffort: "",
      subEffortTier: null,
      subEffortOverridden: false,
    })),
  ];
  return filterAndRankMentions(localItems, mentionQuery);
}

function buildHashCandidates({
  hashQuery,
  fileHits,
  works,
  topicId,
  L,
}: {
  hashQuery: string | null;
  fileHits: TopicFileSearchHit[];
  works: readonly Work[];
  topicId?: string;
  L: <T>(zh: T, en: T) => T;
}): HashCandidate[] {
  if (hashQuery === null) return [];
  const qLower = hashQuery.trim().toLowerCase();
  const out: HashCandidate[] = [];

  if (works.length > 0) {
    const topicWorks = topicId ? works.filter((w) => w.topicId === topicId) : [];
    const otherWorks = topicId ? works.filter((w) => w.topicId !== topicId) : works;
    const ordered = [
      ...pickRecentWorks(topicWorks, topicWorks.length),
      ...pickRecentWorks(otherWorks, otherWorks.length),
    ];
    const matchedWorks = qLower
      ? ordered
          .filter(
            (w) =>
              w.title.toLowerCase().includes(qLower) ||
              w.slug.toLowerCase().includes(qLower) ||
              (w.latest?.fileName ?? "").toLowerCase().includes(qLower),
          )
          .slice(0, 6)
      : topicWorks.length > 0
        ? pickRecentWorks(topicWorks, 4)
        : pickRecentWorks(ordered, 3);
    for (const work of matchedWorks) {
      out.push({ kind: "work", id: `w:${work.id}`, work });
    }
  }

  for (const hit of fileHits) {
    out.push({ kind: "file", id: `f:${hit.path}`, hit });
  }
  for (const t of getModeTags(L)) {
    if (!qLower || t.tag.includes(qLower) || t.label.toLowerCase().includes(qLower)) {
      out.push({ kind: "tag", id: `t:${t.tag}`, ...t });
    }
  }
  return out;
}

function useTopicFileSearch(hashQuery: string | null, topicId?: string, hasProjects?: boolean) {
  const [fileHits, setFileHits] = useState<TopicFileSearchHit[]>([]);
  const fileSearchSeqRef = useRef(0);

  useEffect(() => {
    if (hashQuery === null || !topicId || !hasProjects) {
      setFileHits([]);
      return;
    }
    const seq = ++fileSearchSeqRef.current;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .searchTopicFiles(topicId, hashQuery, 14)
        .then((hits) => {
          if (!cancelled && fileSearchSeqRef.current === seq) setFileHits(hits);
        })
        .catch(() => {
          if (!cancelled && fileSearchSeqRef.current === seq) setFileHits([]);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hashQuery, topicId, hasProjects]);

  return fileHits;
}

interface PendingCompletionCommit {
  kind: CompletionKind;
  triggerStart: number;
  needsLeadingSpace: boolean;
  replacement: string;
  matchStrings: string[];
}

function resolveCommitTrigger(
  liveText: string,
  liveStart: number,
  liveEnd: number,
  opts: PendingCompletionCommit,
): CompletionTrigger | null {
  const detected = detectCompletionTrigger(liveText, liveStart, liveEnd);
  if (detected && detected.kind === opts.kind) return detected;
  const triggerChar = opts.kind === "mention" ? "@" : "#";
  if (
    opts.triggerStart >= 0 &&
    opts.triggerStart < liveText.length &&
    liveText[opts.triggerStart] === triggerChar &&
    liveStart >= opts.triggerStart + 1
  ) {
    return {
      kind: opts.kind,
      start: opts.triggerStart,
      end: liveStart,
      query: liveText.slice(opts.triggerStart + 1, liveStart),
      tail: "",
      needsLeadingSpace: opts.needsLeadingSpace,
    };
  }
  return null;
}

function resolveHashCandidateCommit(
  cand: HashCandidate,
): { replacement: string; matchStrings: string[] } | null {
  if (cand.kind === "work") {
    const token = formatWorkToken(cand.work.slug, cand.work.latestVersion);
    if (!token) return null;
    return {
      replacement: token,
      matchStrings: [cand.work.slug, cand.work.title, cand.work.latest?.fileName ?? ""],
    };
  }
  if (cand.kind === "file") {
    const parts = cand.hit.relPath.split("/");
    const fileName = parts[parts.length - 1] ?? cand.hit.relPath;
    return {
      replacement: `\`${cand.hit.projectName}/${cand.hit.relPath}\``,
      matchStrings: [cand.hit.relPath, fileName, `${cand.hit.projectName}/${cand.hit.relPath}`],
    };
  }
  return { replacement: `#${cand.tag}`, matchStrings: [cand.tag, cand.label] };
}

function useCompletionCommit({
  draftText,
  draftRef,
  selection,
  setSelection,
  setIsFocused,
  effectiveTrigger,
  editorRef,
  composingRef,
  onDraftChange,
  onClearSendError,
}: {
  draftText: string;
  draftRef: MutableRefObject<TopicDraft>;
  selection: { start: number; end: number };
  setSelection: (next: { start: number; end: number }) => void;
  setIsFocused: (focused: boolean) => void;
  effectiveTrigger: CompletionTrigger | null;
  editorRef: RefObject<RichComposerHandle | null>;
  composingRef: MutableRefObject<boolean>;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onClearSendError: () => void;
}) {
  const pendingCaretRef = useRef<{ expectedText: string; caret: number } | null>(null);
  const pendingComposeCommitRef = useRef<PendingCompletionCommit | null>(null);
  const pendingComposeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pendingComposeTimerRef.current !== null) window.clearTimeout(pendingComposeTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    pendingCaretRef.current = null;
    const el = editorRef.current;
    if (!el || el.value !== pending.expectedText) return;
    const clamped = Math.max(0, Math.min(pending.caret, el.value.length));
    el.setSelectionRange(clamped, clamped, { focus: true });
    setSelection({ start: clamped, end: clamped });
    setIsFocused(true);
  }, [draftText, editorRef, setSelection, setIsFocused]);

  const applyReplacementToText = useCallback(
    (liveText: string, liveStart: number, liveEnd: number, opts: PendingCompletionCommit) => {
      const trig = resolveCommitTrigger(liveText, liveStart, liveEnd, opts);
      if (!trig) return;
      const { text: nextText, caret: nextCaret } = applyCompletionReplacement(
        liveText,
        trig,
        opts.replacement,
        opts.matchStrings,
      );
      pendingCaretRef.current = { expectedText: nextText, caret: nextCaret };
      onClearSendError();
      onDraftChange((prev) => ({ ...prev, text: nextText }));
    },
    [onDraftChange, onClearSendError],
  );

  return useCallback(
    (kind: CompletionKind, replacement: string, matchStrings: string[]) => {
      if (!effectiveTrigger || effectiveTrigger.kind !== kind) return;
      const opts: PendingCompletionCommit = {
        kind,
        triggerStart: effectiveTrigger.start,
        needsLeadingSpace: effectiveTrigger.needsLeadingSpace,
        replacement,
        matchStrings,
      };
      const el = editorRef.current;

      if (composingRef.current && el) {
        pendingComposeCommitRef.current = opts;
        el.blur();
        if (pendingComposeTimerRef.current !== null) window.clearTimeout(pendingComposeTimerRef.current);
        pendingComposeTimerRef.current = window.setTimeout(() => {
          pendingComposeTimerRef.current = null;
          const pending = pendingComposeCommitRef.current;
          if (!pending) return;
          pendingComposeCommitRef.current = null;
          composingRef.current = false;
          const target = editorRef.current;
          if (!target) return;
          const liveSel = target.getSelection();
          applyReplacementToText(target.value, liveSel.start, liveSel.end, pending);
        }, 0);
        return;
      }

      const liveText = el ? el.value : draftRef.current.text;
      const liveSel = el ? el.getSelection() : selection;
      applyReplacementToText(liveText, liveSel.start, liveSel.end, opts);
    },
    [effectiveTrigger, selection, applyReplacementToText, editorRef, composingRef, draftRef],
  );
}

function useCompletionTriggerState(
  isFocused: boolean,
  draftText: string,
  selection: { start: number; end: number },
) {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const activeTrigger = useMemo(
    () => (isFocused ? detectCompletionTrigger(draftText, selection.start, selection.end) : null),
    [isFocused, draftText, selection.start, selection.end],
  );
  const triggerKey = activeTrigger ? `${activeTrigger.kind}:${activeTrigger.start}` : null;
  const effectiveTrigger = activeTrigger && triggerKey !== dismissedKey ? activeTrigger : null;

  useEffect(() => {
    if (triggerKey === null || (dismissedKey !== null && dismissedKey !== triggerKey)) {
      setDismissedKey(null);
    }
  }, [triggerKey, dismissedKey]);

  return { triggerKey, effectiveTrigger, setDismissedKey };
}

export function useComposerCompletion(args: UseComposerCompletionArgs) {
  const {
    variant, topicId, hasProjects, isCatGroup = false, isDirectFriendChat = false, draftText, selection, isFocused,
    availAgents, harnesses, agentEfforts, works,
  } = args;
  const { presets } = useUIStyle();
  const { L } = useI18n();
  const [highlight, setHighlight] = useState<number | string>(0);
  const popoverRef = useRef<HTMLDivElement>(null);

  const { triggerKey, effectiveTrigger, setDismissedKey } = useCompletionTriggerState(
    isFocused,
    draftText,
    selection,
  );
  const mentionQuery = effectiveTrigger?.kind === "mention" ? effectiveTrigger.query : null;
  const hashQuery = effectiveTrigger?.kind === "hash" ? effectiveTrigger.query : null;

  const mentionCandidates = useMemo(
    () =>
      buildMentionCandidates({
        mentionQuery,
        availAgents,
        variant,
        isCatGroup,
        isDirectFriendChat,
        presets,
        harnesses,
        agentEfforts,
        L,
      }),
    [mentionQuery, availAgents, variant, isCatGroup, isDirectFriendChat, presets, harnesses, agentEfforts, L],
  );
  const fileHits = useTopicFileSearch(hashQuery, topicId, hasProjects);
  const hashCandidates = useMemo(
    () => buildHashCandidates({ hashQuery, fileHits, works, topicId, L }),
    [hashQuery, fileHits, works, topicId, L],
  );

  const activeKind: CompletionKind | null =
    mentionCandidates.length > 0 ? "mention" : hashCandidates.length > 0 ? "hash" : null;
  const activeCount =
    activeKind === "mention" ? mentionCandidates.length : activeKind === "hash" ? hashCandidates.length : 0;
  // Presence can move a highlighted group member or cat while the menu is open.
  const isGroupMention = isCatGroup && activeKind === "mention";
  const indexOf = (value: number | string) =>
    typeof value === "number" ? value : Math.max(0, mentionCandidates.findIndex((item) => item.id === value));
  const safeActiveIdx = activeCount > 0 ? Math.min(indexOf(highlight), activeCount - 1) : 0;
  const setActiveIdx = (next: number | ((index: number) => number)) => {
    setHighlight((prev) => {
      const index = typeof next === "function" ? next(indexOf(prev)) : next;
      return isGroupMention ? mentionCandidates[index]?.id ?? 0 : index;
    });
  };
  const showUnmatchedMentionHint =
    effectiveTrigger?.kind === "mention" &&
    mentionQuery !== null &&
    mentionQuery.trim().length > 0 &&
    mentionCandidates.length === 0;

  useLayoutEffect(() => {
    // Pin the first result just like an arrow-key selection. A reorder alone must not reset it.
    setActiveIdx(0);
  }, [topicId, effectiveTrigger?.kind, effectiveTrigger?.start, effectiveTrigger?.query, isGroupMention]);

  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop || !activeKind) return;
    pop.querySelector<HTMLElement>(".mention-item.is-selected")?.scrollIntoView({ block: "nearest" });
  }, [safeActiveIdx, activeKind]);

  const commitCompletion = useCompletionCommit({
    draftText, draftRef: args.draftRef, selection, setSelection: args.setSelection,
    setIsFocused: args.setIsFocused, effectiveTrigger, editorRef: args.editorRef,
    composingRef: args.composingRef, onDraftChange: args.onDraftChange,
    onClearSendError: args.onClearSendError,
  });

  const applyMentionCandidate = useCallback(
    (item: MentionCandidate) => {
      commitCompletion("mention", `@${item.handle}`, [item.handle, item.label, ...item.aliases]);
    },
    [commitCompletion],
  );
  const applyHashCandidate = useCallback(
    (cand: HashCandidate) => {
      const payload = resolveHashCandidateCommit(cand);
      if (payload) commitCompletion("hash", payload.replacement, payload.matchStrings);
    },
    [commitCompletion],
  );

  return {
    popoverRef, triggerKey, setDismissedKey, activeKind, activeCount, safeActiveIdx,
    setActiveIdx, mentionCandidates, hashCandidates, showUnmatchedMentionHint,
    applyMentionCandidate, applyHashCandidate,
  };
}
