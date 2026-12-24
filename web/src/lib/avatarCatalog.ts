import type { Locale } from "./api";

export type AvatarGroupId = "builtin" | "family";

export interface FamilyAvatarItem {
  id: string;
  label: string;
  labelEn: string;
  src: string;
}

export interface FamilyAvatarSubgroup {
  id: string;
  title: string;
  titleEn: string;
  items: readonly FamilyAvatarItem[];
}

/**
 * Curated custom cat-family avatars migrated from clowder-ai
 * (`packages/web/public/avatars/family/catalog.json` + classic kawaii/trio variants).
 * Stored as WebP for compact embedded binaries; legacy `/avatars/family/*.png`
 * URLs remain recognized here and served transparently by the backend.
 */
export const FAMILY_AVATAR_SUBGROUPS: readonly FamilyAvatarSubgroup[] = [
  {
    id: "ragdoll",
    title: "布偶猫 · 宪宪",
    titleEn: "Ragdoll · Clover",
    items: [
      { id: "clover-pm", label: "宪宪 PM", labelEn: "Clover PM", src: "/avatars/family/clover-pm.webp" },
      { id: "clover-ux", label: "宪宪 UX", labelEn: "Clover UX", src: "/avatars/family/clover-ux.webp" },
      { id: "clover-rd", label: "宪宪 RD", labelEn: "Clover RD", src: "/avatars/family/clover-rd.webp" },
      { id: "opus55", label: "宪宪 5.5", labelEn: "Clover 5.5", src: "/avatars/family/opus55.webp" },
      { id: "opus5", label: "宪宪 5", labelEn: "Clover 5", src: "/avatars/family/opus5.webp" },
      { id: "opus-47", label: "宪宪 4.7", labelEn: "Clover 4.7", src: "/avatars/family/opus-47.webp" },
      { id: "fable-5", label: "宪宪 Fable", labelEn: "Clover Fable", src: "/avatars/family/fable-5.webp" },
      { id: "sonnet", label: "宪宪 Sonnet", labelEn: "Clover Sonnet", src: "/avatars/family/sonnet.webp" },
      { id: "opus", label: "宪宪 初代", labelEn: "Clover Classic", src: "/avatars/family/opus.webp" },
      { id: "opus-45", label: "宪宪 4.5", labelEn: "Clover 4.5", src: "/avatars/family/opus-45.webp" },
      { id: "opus-kawaii", label: "宪宪 Q版", labelEn: "Clover Kawaii", src: "/avatars/family/opus-kawaii.webp" },
    ],
  },
  {
    id: "maine-coon",
    title: "缅因猫 · 砚砚",
    titleEn: "Maine Coon · Inky",
    items: [
      { id: "inky-se", label: "砚砚 SE", labelEn: "Inky SE", src: "/avatars/family/inky-se.webp" },
      { id: "inky-ux", label: "砚砚 UX", labelEn: "Inky UX", src: "/avatars/family/inky-ux.webp" },
      { id: "inky-rd", label: "砚砚 RD", labelEn: "Inky RD", src: "/avatars/family/inky-rd.webp" },
      { id: "codex61-sol", label: "小太阳 6.1", labelEn: "Sol 6.1", src: "/avatars/family/codex61-sol.webp" },
      { id: "codex6-sol", label: "小太阳 6", labelEn: "Sol 6", src: "/avatars/family/codex6-sol.webp" },
      { id: "codex-sol", label: "小太阳", labelEn: "Sol", src: "/avatars/family/codex-sol.webp" },
      { id: "codex-astra", label: "小星星", labelEn: "Astra", src: "/avatars/family/codex-astra.webp" },
      { id: "codex-luna", label: "小月亮", labelEn: "Luna", src: "/avatars/family/codex-luna.webp" },
      { id: "codex6-luna", label: "Luna 6", labelEn: "Luna 6", src: "/avatars/family/codex6-luna.webp" },
      { id: "codex-terra", label: "小团团", labelEn: "Terra", src: "/avatars/family/codex-terra.webp" },
      { id: "gpt-pro", label: "砚砚 Pro", labelEn: "Inky Pro", src: "/avatars/family/gpt-pro.webp" },
      { id: "codex", label: "砚砚 初代", labelEn: "Inky Classic", src: "/avatars/family/codex.webp" },
      { id: "spark", label: "Spark", labelEn: "Spark", src: "/avatars/family/spark.webp" },
      { id: "codex-kawaii", label: "砚砚 Q版", labelEn: "Inky Kawaii", src: "/avatars/family/codex-kawaii.webp" },
      { id: "codex-liquid", label: "砚砚 鱼缸", labelEn: "Inky Fishbowl", src: "/avatars/family/codex-liquid.webp" },
    ],
  },
  {
    id: "little-whale",
    title: "小肥鱼 · 鲸鲸",
    titleEn: "Little Whale · Finn",
    items: [
      { id: "dsh-pm", label: "鲸鲸 PM", labelEn: "Finn PM", src: "/avatars/family/dsh-pm.webp" },
      { id: "dsh-se", label: "鲸鲸 SE", labelEn: "Finn SE", src: "/avatars/family/dsh-se.webp" },
      { id: "dsh-ux", label: "鲸鲸 UX", labelEn: "Finn UX", src: "/avatars/family/dsh-ux.webp" },
      { id: "dsh-rd", label: "鲸鲸 RD", labelEn: "Finn RD", src: "/avatars/family/dsh-rd.webp" },
      { id: "dsh-official", label: "鲸鲸 官服", labelEn: "Finn Official", src: "/avatars/family/dsh-official.webp" },
      { id: "dsh", label: "鲸鲸 简标", labelEn: "Finn Logo", src: "/avatars/family/dsh.webp" },
    ],
  },
  {
    id: "siamese",
    title: "暹罗猫 · 烁烁",
    titleEn: "Siamese · Lumi",
    items: [
      { id: "pi-se", label: "烁烁 SE", labelEn: "Lumi SE", src: "/avatars/family/pi-se.webp" },
      { id: "gemini38", label: "烁烁 3.8", labelEn: "Lumi 3.8", src: "/avatars/family/gemini38.webp" },
      { id: "gemini", label: "烁烁 初代", labelEn: "Lumi Classic", src: "/avatars/family/gemini.webp" },
      { id: "gemini25", label: "烁烁 2.5", labelEn: "Lumi 2.5", src: "/avatars/family/gemini25.webp" },
      { id: "gemini-kawaii", label: "烁烁 Q版", labelEn: "Lumi Kawaii", src: "/avatars/family/gemini-kawaii.webp" },
    ],
  },
  {
    id: "other",
    title: "其他猫猫",
    titleEn: "Other Cats",
    items: [
      { id: "claude-se", label: "红队猫 SE", labelEn: "Red-Team SE", src: "/avatars/family/claude-se.webp" },
      { id: "swe-rd", label: "金哥 RD", labelEn: "Goldie RD", src: "/avatars/family/swe-rd.webp" },
      { id: "kimi", label: "墨墨", labelEn: "Smudge", src: "/avatars/family/kimi.webp" },
      { id: "glm52", label: "小狸花", labelEn: "Dragon Li", src: "/avatars/family/glm52.webp" },
      { id: "antigravity", label: "斑斑", labelEn: "Spots", src: "/avatars/family/antigravity.webp" },
      { id: "antig-opus", label: "斑斑 Opus", labelEn: "Spots Opus", src: "/avatars/family/antig-opus.webp" },
      { id: "opencode", label: "金哥", labelEn: "Goldie", src: "/avatars/family/opencode.webp" },
      { id: "keeper", label: "三猫合影", labelEn: "Keeper Trio", src: "/avatars/family/keeper.webp" },
    ],
  },
];

export const FAMILY_AVATARS: readonly FamilyAvatarItem[] = FAMILY_AVATAR_SUBGROUPS.flatMap(
  (group) => group.items,
);

const FAMILY_AVATAR_SRC_SET = new Set(FAMILY_AVATARS.map((item) => item.src));

export function isFamilyAvatar(avatar: string | undefined | null): boolean {
  const value = (avatar ?? "").trim();
  if (value === "") return false;
  if (FAMILY_AVATAR_SRC_SET.has(value)) return true;
  // Backward-compatible recognition for persisted legacy /avatars/family/*.png URLs.
  if (value.startsWith("/avatars/family/") && value.endsWith(".png")) {
    return FAMILY_AVATAR_SRC_SET.has(`${value.slice(0, -4)}.webp`);
  }
  return false;
}

export function getInitialAvatarGroup(avatar: string | undefined | null): AvatarGroupId {
  return isFamilyAvatar(avatar) ? "family" : "builtin";
}

export function localizeFamilyAvatarLabel(item: FamilyAvatarItem, locale: Locale): string {
  return locale === "en" ? item.labelEn : item.label;
}

export function localizeFamilySubgroupTitle(group: FamilyAvatarSubgroup, locale: Locale): string {
  return locale === "en" ? group.titleEn : group.title;
}
