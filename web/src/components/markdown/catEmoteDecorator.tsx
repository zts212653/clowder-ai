import type { MouseEvent, ReactNode } from "react";
import { COFFEE_EMOTE_ID, ICED_COFFEE_EMOTE_ID, splitTextWithCatEmotes } from "../../lib/catEmotes";
import { tapIcedAmericano } from "../../lib/icedAmericanoEasterEgg";

function handleCoffeeTap(e: MouseEvent<HTMLImageElement>) {
  if (window.getSelection()?.toString().trim()) return;
  e.stopPropagation();
  tapIcedAmericano(e.currentTarget, "emote");
}

export function decorateCatEmotesInText(text: string, keyPrefix: string): ReactNode {
  const segs = splitTextWithCatEmotes(text);
  if (!segs) return text;
  return segs.map((seg, i) => {
    if (seg.kind === "text") return seg.text;
    const coffee = seg.emote.id === COFFEE_EMOTE_ID || seg.emote.id === ICED_COFFEE_EMOTE_ID;
    return (
      <img
        key={`${keyPrefix}-em-${i}`}
        className={coffee ? "md-cat-emote is-easter-trigger" : "md-cat-emote"}
        data-no-bubble-tap={coffee ? "1" : undefined}
        onClick={coffee ? handleCoffeeTap : undefined}
        src={seg.emote.url}
        alt={seg.emote.code}
        title={seg.emote.code}
        loading="lazy"
        decoding="async"
      />
    );
  });
}
