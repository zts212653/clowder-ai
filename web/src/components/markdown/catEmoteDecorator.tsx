import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
  COFFEE_EMOTE_ID,
  ICED_COFFEE_EMOTE_ID,
  splitTextWithCatEmotes,
  type CatEmote,
} from "../../lib/catEmotes";
import {
  COFFEE_EMOTE_TAPS,
  COFFEE_EMOTE_WINDOW_MS,
  createTapStreak,
  openIcedAmericanoEasterEgg,
} from "../../lib/icedAmericanoEasterEgg";

function CoffeeEmoteTrigger({ emote }: { emote: CatEmote }) {
  const streakRef = useRef(
    createTapStreak({ target: COFFEE_EMOTE_TAPS, windowMs: COFFEE_EMOTE_WINDOW_MS }),
  );
  const popTimerRef = useRef<number | null>(null);
  const [popping, setPopping] = useState(false);

  useEffect(() => {
    return () => {
      if (popTimerRef.current !== null) {
        window.clearTimeout(popTimerRef.current);
      }
    };
  }, []);

  const handleClick = (e: MouseEvent<HTMLImageElement>) => {
    if (typeof window !== "undefined" && window.getSelection?.()?.toString().trim()) {
      return;
    }
    e.stopPropagation();
    const res = streakRef.current.tap();
    if (res.triggered) {
      setPopping(false);
      openIcedAmericanoEasterEgg();
      return;
    }
    setPopping(false);
    if (popTimerRef.current !== null) window.clearTimeout(popTimerRef.current);
    // Restart micro-bounce on each tap without disturbing surrounding text flow.
    popTimerRef.current = window.setTimeout(() => {
      setPopping(true);
      popTimerRef.current = window.setTimeout(() => {
        setPopping(false);
        popTimerRef.current = null;
      }, 220);
    }, 0);
  };

  return (
    <img
      className={`md-cat-emote is-easter-trigger${popping ? " is-easter-pop" : ""}`}
      src={emote.url}
      alt={emote.code}
      title={emote.code}
      loading="lazy"
      decoding="async"
      data-no-bubble-tap="1"
      onClick={handleClick}
    />
  );
}

export function decorateCatEmotesInText(text: string, keyPrefix: string): ReactNode {
  const segs = splitTextWithCatEmotes(text);
  if (!segs) return text;
  return segs.map((seg, i) => {
    if (seg.kind === "text") return seg.text;
    const key = `${keyPrefix}-em-${i}`;
    if (seg.emote.id === COFFEE_EMOTE_ID || seg.emote.id === ICED_COFFEE_EMOTE_ID) {
      return <CoffeeEmoteTrigger key={key} emote={seg.emote} />;
    }
    return (
      <img
        key={key}
        className="md-cat-emote"
        src={seg.emote.url}
        alt={seg.emote.code}
        title={seg.emote.code}
        loading="lazy"
        decoding="async"
      />
    );
  });
}
