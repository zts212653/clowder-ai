import type { Locale, Message, Work, WorkCardRef } from "./api.ts";
import type { ContextMenuEntry } from "./contextMenu.ts";
import { tr } from "./i18n.ts";
import { writeTextToClipboard } from "./messageCopy.ts";
import { toast } from "./toast.ts";

export interface WorkTokenRef {
  raw: string;
  slug: string;
  version?: number;
}

const WORK_TOKEN_RE = /^work:([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:@v([1-9]\d*))?$/;

export function formatWorkToken(slug: string, version?: number): string {
  const clean = slug.trim();
  if (!clean) return "";
  return version && version > 0 ? `\`work:${clean}@v${version}\`` : `\`work:${clean}\``;
}

export function parseWorkTokenRef(rawText: string): WorkTokenRef | null {
  const raw = rawText.trim();
  if (!raw || raw.length > 160 || /[\r\n\t\s]/.test(raw)) return null;
  const match = raw.match(WORK_TOKEN_RE);
  if (!match) return null;
  const version = match[2] ? Number(match[2]) : undefined;
  return { raw, slug: match[1], version };
}

export function workQuote(work: Pick<Work, "slug">, version?: number): string {
  return formatWorkToken(work.slug, version);
}

export interface BuildWorkContextMenuInput {
  title: string;
  slug?: string;
  version?: number;
  topicId?: string;
  locale: Locale;
  onOpen: () => void;
  onQuote?: () => void;
  onJumpToTopic?: (topicId: string) => void;
}

export function buildWorkContextMenuItems(
  input: BuildWorkContextMenuInput,
): ContextMenuEntry[] {
  const L = (zh: string, en: string) => tr(zh, en, input.locale);
  const workToken = input.slug ? formatWorkToken(input.slug, input.version) : "";
  const items: ContextMenuEntry[] = [
    {
      kind: "item",
      id: "work-open",
      label: L("打开预览", "Open preview"),
      icon: "eye",
      onSelect: input.onOpen,
    },
  ];
  if (input.onQuote) {
    items.push({
      kind: "item",
      id: "work-quote",
      label: L("引用到当前对话", "Quote in chat"),
      icon: "quote",
      onSelect: input.onQuote,
    });
  }
  if (input.topicId && input.onJumpToTopic) {
    const tid = input.topicId;
    items.push({
      kind: "item",
      id: "work-jump-topic",
      label: L("跳回来源话题", "Open source topic"),
      icon: "message",
      onSelect: () => input.onJumpToTopic?.(tid),
    });
  }
  items.push({ kind: "separator" });
  items.push({
    kind: "item",
    id: "work-copy-title",
    label: L("复制作品标题", "Copy title"),
    icon: "copy",
    onSelect: async () => {
      const ok = await writeTextToClipboard(input.title);
      if (ok) toast.success(L("已复制作品标题", "Work title copied"));
      else toast.error(L("复制失败", "Copy failed"));
    },
  });
  if (workToken) {
    items.push({
      kind: "item",
      id: "work-copy-token",
      label: L("复制引用标记", "Copy work reference"),
      icon: "copy",
      onSelect: async () => {
        const ok = await writeTextToClipboard(workToken);
        if (ok) toast.success(L("已复制引用标记", "Work reference copied"));
        else toast.error(L("复制失败", "Copy failed"));
      },
    });
  }
  return items;
}

function workTimestampMs(iso: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Return up to `limit` most recently updated works, falling back to original order on ties.
 */
export function pickRecentWorks(works: readonly Work[], limit = 3): Work[] {
  if (limit <= 0 || works.length === 0) return [];
  return [...works]
    .sort((a, b) => {
      const diff = workTimestampMs(b.updatedAt) - workTimestampMs(a.updatedAt);
      if (diff !== 0) return diff;
      return workTimestampMs(b.createdAt) - workTimestampMs(a.createdAt);
    })
    .slice(0, limit);
}

/** Pick the latest HTML board for an RSI topic, preferring `rsi-radar*` slugs. */
export function pickRsiBoard(works: readonly Work[]): Work | null {
  const html = works.filter((w) => w.kind === "html");
  if (html.length === 0) return null;
  const preferred = html.filter((w) => w.slug.startsWith("rsi-radar"));
  return pickRecentWorks(preferred.length > 0 ? preferred : html, 1)[0] ?? null;
}

/**
 * Collect deduplicated work card refs attached to a message, preferring `workRefs`
 * while staying backward-compatible with legacy singular `workRef` system rows.
 */
export function collectMessageWorkRefs(
  msg: Pick<Message, "workRef" | "workRefs">,
): WorkCardRef[] {
  const refs = new Map<string, WorkCardRef>();
  for (const ref of [...(msg.workRefs ?? []), msg.workRef]) {
    if (!ref?.workId) continue;
    const previous = refs.get(ref.workId);
    if (!previous || ref.version > previous.version) refs.set(ref.workId, ref);
  }
  return [...refs.values()];
}

/** Plan cards before windowing. Keep the newest snapshot on the reply, even if
 * a standalone system row carries the newer version. Never rewrite stored messages. */
export function collectTimelineWorkRefs(messages: readonly Message[]) {
  const byMessage = new Map<string, WorkCardRef[]>();
  const turn = new Map<string, { owner: Message; ref: WorkCardRef }>();
  const standalone = new Map<string, string>();
  const redirects = new Map<string, string>();

  function flush() {
    for (const { owner, ref } of turn.values()) {
      const refs = byMessage.get(owner.id) ?? [];
      refs.push(ref);
      byMessage.set(owner.id, refs);
    }
    // Published versions retain the original system message ID for “回原话题”.
    for (const [id, workId] of standalone) {
      const target = turn.get(workId)?.owner.id;
      if (target && !byMessage.has(id)) redirects.set(id, target);
    }
    standalone.clear();
    turn.clear();
  }

  for (const m of messages) {
    if (m.channel === "dm") continue;
    if (m.senderType !== "agent" && m.senderType !== "system") {
      flush(); // A user message, external event or schedule starts a new turn.
      continue;
    }
    if (!m.workRef && !m.workRefs?.length) continue;
    for (const ref of collectMessageWorkRefs(m)) {
      if (m.senderType === "system" && !m.content && !m.approvalId) {
        standalone.set(m.id, ref.workId);
      }
      const card = turn.get(ref.workId);
      if (!card) {
        turn.set(ref.workId, { owner: m, ref });
        continue;
      }
      if (m.senderType === "agent" && (card.owner.senderType === "system" || m.content.trim())) {
        card.owner = m;
      }
      if (ref.version > card.ref.version) card.ref = ref;
    }
  }
  flush();
  return { byMessage, redirects };
}
