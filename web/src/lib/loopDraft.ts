import type { CompanionOpenLoop } from "./api/systemTypes.ts";
import { buildLoopMarkdownLink } from "./loopLink.ts";
import { buildTopicMarkdownLink } from "./topicLink.ts";

export function loopDraftText(loop: Pick<CompanionOpenLoop, "id" | "title" | "desc" | "sourceTopicId" | "sourceTopicTitle">): string {
  const source = loop.sourceTopicId
    ? buildTopicMarkdownLink(loop.sourceTopicId, loop.sourceTopicTitle || "")
    : buildLoopMarkdownLink(loop.id, loop.title);
  return [loop.desc.trim() || loop.title, source].join("\n\n");
}
