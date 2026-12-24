import type { ActionIntent, Message, QueueEntry } from "./api.ts";

export function stripHandoffMarkdown(raw: string): string {
  return raw
    .replace(/^[ \t]*(?:>[ \t]*)*(?:(?:#{1,6}|[-+*]|\d+[.)])[ \t]+)?/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__|\*|~~)(\S.*?)(?:\1)/g, "$2")
    .replace(/`+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildHandoffPreview(raw: string): string {
  return stripHandoffMarkdown(raw);
}

export function formatTooltipExcerpt(raw: string, maxChars = 160): string {
  const chars = Array.from(buildHandoffPreview(raw));
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("") + "…" : chars.join("");
}

export function queuePreview(entry: Pick<QueueEntry, "content" | "sourceType">, attachmentLabel: string) {
  const raw = entry.content || attachmentLabel;
  if (entry.sourceType !== "handoff" && raw.length <= 160 && !/[\r\n]/.test(raw)) {
    return { text: raw, title: raw };
  }
  return { text: buildHandoffPreview(raw), title: formatTooltipExcerpt(raw) };
}

export function resolveVisibleThenNotify(thenNotify?: string): string | undefined {
  const id = thenNotify?.trim();
  return id && id.toLowerCase() !== "human" ? id : undefined;
}

export function hasHandoffGoal(goal?: string): boolean {
  return Boolean(goal?.trim());
}

export function hasHandoffDetail(action: Pick<ActionIntent, "goal" | "dispatches">): boolean {
  if (hasHandoffGoal(action.goal)) return true;
  return Boolean(action.dispatches?.some((d) => hasHandoffGoal(d.goal) || Boolean(d.effort?.trim())));
}

export function isHandoffNotDispatched(status?: Message["status"]): boolean {
  return status === "error" || status === "interrupted";
}

export function formatHandoffCopyText(
  action: Pick<ActionIntent, "goal" | "dispatches">,
  resolveName: (id: string) => string,
): string {
  if (action.dispatches?.length) {
    return action.dispatches
      .map((d) => {
        const label = `@${resolveName(d.target)}`;
        const ef = d.effort?.trim() ? ` [${d.effort.trim()}]` : "";
        const g = d.goal?.trim() ?? "";
        return g ? `- ${label}${ef}: ${g}` : `- ${label}${ef}`;
      })
      .join("\n");
  }
  return action.goal ?? "";
}
