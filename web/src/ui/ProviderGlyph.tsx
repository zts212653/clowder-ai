import { Server } from "lucide-react";
import { HarnessGlyph } from "./AgentAvatar";

/** Official brand SVG glyphs for shared upstream API providers. */
export function ProviderGlyph({ preset, size = 15 }: { preset: string; size?: number }) {
  switch (preset) {
    case "opencode-go":
      return <HarnessGlyph adapter="opencode" size={size} />;
    case "deepseek":
      return <HarnessGlyph adapter="deepseek" size={size} />;
    case "openai":
      return <HarnessGlyph adapter="codex" size={size} />;
    case "kimi":
      return <HarnessGlyph adapter="kimi" size={size} />;
    case "gemini":
      return <HarnessGlyph adapter="gemini" size={size} />;
    case "anthropic":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="#D97757" aria-hidden="true">
          <path d="M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223 2.291-5.946 2.292 5.946Z" />
        </svg>
      );
    case "openrouter":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="var(--ink-strong)" aria-hidden="true">
          <path d="M18.654 3.87a5.087 5.087 0 110 10.174L23.7 19.09c.64.641.187 1.737-.72 1.737H8.48a8.479 8.479 0 010-16.958h10.175zM8.479 7.26a5.087 5.087 0 100 10.176 5.087 5.087 0 000-10.175z" />
        </svg>
      );
    case "zai":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M5 6h14l-14 12h14"
            stroke="#2D68FF"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    default:
      return <Server size={size} strokeWidth={1.9} color="var(--ink-2)" aria-hidden="true" />;
  }
}
