import type { ReactNode } from "react";
import { splitTextWithCatEmotes } from "../../lib/catEmotes";

export function decorateCatEmotesInText(text: string, keyPrefix: string): ReactNode {
  const segs = splitTextWithCatEmotes(text);
  if (!segs) return text;
  return segs.map((seg, i) =>
    seg.kind === "text" ? (
      seg.text
    ) : (
      <img
        key={`${keyPrefix}-em-${i}`}
        className="md-cat-emote"
        src={seg.emote.url}
        alt={seg.emote.code}
        title={seg.emote.code}
        loading="lazy"
        decoding="async"
      />
    ),
  );
}
