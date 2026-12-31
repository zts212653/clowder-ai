import { ApiError, worksApi, type Locale, type Message, type Work, type WorkCardRef } from "./api.ts";
import type { ContextMenuEntry } from "./contextMenu.ts";
import { getRevealActionLabel } from "./fileRef.ts";
import { tr } from "./i18n.ts";
import { writeTextToClipboard } from "./messageCopy.ts";
import { relayClient } from "./relayClient.ts";
import { toast } from "./toast.ts";

export interface WorkTokenRef {
  raw: string;
  slug: string;
  version?: number;
}

const WORK_TOKEN_RE = /^work:([\p{L}\p{N}][\p{L}\p{N}._-]{0,127})(?:@v([1-9]\d*))?$/u;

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

export function formatCompactSourcePath(raw: string, tailSegments = 2): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const homeShort = trimmed
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~");
  const parts = homeShort.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= tailSegments + 1 && homeShort.length <= 36) return homeShort;
  return `…/${parts.slice(-tailSegments).join("/")}`;
}

export async function copyWorkSourcePath(sourcePath: string, locale: Locale): Promise<void> {
  const ok = await writeTextToClipboard(sourcePath);
  if (ok) toast.success(tr("已复制源文件路径", "Source path copied", locale));
  else toast.error(tr("复制失败", "Copy failed", locale));
}

export async function triggerWorkSourceAction(opts: {
  workId: string;
  version: number;
  sourcePath: string;
  sourceStatus?: "present" | "missing";
  locale: Locale;
  onRefresh?: () => void;
}): Promise<void> {
  const { workId, version, sourcePath, sourceStatus, locale, onRefresh } = opts;
  if (relayClient.isRemoteMode() || sourceStatus !== "present") {
    await copyWorkSourcePath(sourcePath, locale);
    return;
  }
  try {
    await worksApi.revealWorkSource(workId, version);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      onRefresh?.();
      toast.error(tr("源文件已移走或删除", "Source file has been moved or deleted", locale));
      return;
    }
    toast.error(
      err instanceof Error && err.message
        ? err.message
        : tr("无法打开源文件位置", "Unable to reveal source file", locale),
    );
  }
}

export interface BuildWorkContextMenuInput {
  workId?: string;
  title: string;
  slug?: string;
  version?: number;
  topicId?: string;
  sourcePath?: string;
  sourceStatus?: "present" | "missing";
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
  if (input.sourcePath && input.workId && input.version && !relayClient.isRemoteMode() && input.sourceStatus === "present") {
    const { workId, version, sourcePath, sourceStatus, locale } = input;
    items.push({
      kind: "item",
      id: "work-reveal-source",
      label: getRevealActionLabel(),
      icon: "external",
      onSelect: () => triggerWorkSourceAction({ workId, version, sourcePath, sourceStatus, locale }),
    });
  }
  items.push({ kind: "separator" });
  if (input.sourcePath) {
    const src = input.sourcePath;
    items.push({
      kind: "item",
      id: "work-copy-source",
      label: L("复制源文件路径", "Copy source path"),
      icon: "copy",
      onSelect: () => copyWorkSourcePath(src, input.locale),
    });
  }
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
