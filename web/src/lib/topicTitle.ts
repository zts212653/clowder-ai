import { tr } from "./i18n.ts";

export type TopicTitleLocalizeFn = (zh: string, en: string) => string;

/**
 * Returns a readable display title for a topic so legacy/corrupted empty or
 * whitespace-only titles never render blank rows or lose accessible names.
 */
export function getTopicDisplayTitle(
  title: string | null | undefined,
  L?: TopicTitleLocalizeFn,
): string {
  const trimmed = (title ?? "").trim();
  if (trimmed) return trimmed;
  return L ? L("未命名话题", "Untitled topic") : tr("未命名话题", "Untitled topic");
}
