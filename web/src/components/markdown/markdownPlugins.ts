import type { ComponentProps } from "react";
import type ReactMarkdown from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkAutolinkBoundary } from "./remarkAutolinkBoundary.ts";

/**
 * Shared remark plugin pipeline for MarkdownContent.
 *
 * Ordering matters:
 * 1. `remarkGfm` enables GFM tables, task lists, footnotes, autolinks, and `~~` strikethrough
 *    (`singleTilde: false` prevents numeric ranges like `3~5` or `~10` from becoming `<del>`).
 * 2. `remarkCjkFriendly` and `remarkCjkFriendlyGfmStrikethrough` MUST run after `remarkGfm` so
 *    emphasis (`*` / `**`) and strikethrough (`~~`) work naturally next to CJK characters and
 *    CJK/curly punctuation (e.g. `套**「AI」**的`, `把**“原因”**一刀扎透`, `旧~~「方案」~~新`).
 * 3. `remarkAutolinkBoundary` tightens bare URL boundaries before CJK text/punctuation.
 * 4. `remarkMath` parses `$...$` and `$$...$$` math nodes.
 */
export const REMARK_PLUGINS: ComponentProps<typeof ReactMarkdown>["remarkPlugins"] = [
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
  remarkAutolinkBoundary,
  remarkMath,
];
