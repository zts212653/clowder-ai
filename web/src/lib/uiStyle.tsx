import { createContext, useContext } from "react";
import type { CatCafePreset, Locale, UIStyle, UserProfile } from "./api";

export const AVATAR_GLYPH_SENTINEL = "glyph:";
export const UI_STYLE_STORAGE_KEY = "clowder-ui-style";
export const USER_PROFILE_STORAGE_KEY = "clowder-user-profile";

export const DEFAULT_USER_PROFILE: UserProfile = { name: "", avatar: "" };

export function readCachedUserProfile(): UserProfile {
  if (typeof window === "undefined") return DEFAULT_USER_PROFILE;
  try {
    const raw = localStorage.getItem(USER_PROFILE_STORAGE_KEY);
    if (!raw) return DEFAULT_USER_PROFILE;
    const parsed = JSON.parse(raw) as Partial<UserProfile>;
    return {
      name: typeof parsed.name === "string" ? parsed.name : "",
      avatar: typeof parsed.avatar === "string" ? parsed.avatar : "",
    };
  } catch {
    return DEFAULT_USER_PROFILE;
  }
}

export function writeCachedUserProfile(prof: UserProfile): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(USER_PROFILE_STORAGE_KEY, JSON.stringify(prof));
  } catch {
    // ignore storage errors
  }
}

/** Fallback mirror of backend BuiltinCatCafePresets (synced live from GET /api/v1/ui-style). */
export const DEFAULT_CAT_CAFE_PRESETS: CatCafePreset[] = [
  {
    adapter: "claude",
    nickname: "宪宪",
    nicknameEn: "Clover",
    breed: "布偶猫",
    breedEn: "Ragdoll",
    minimalName: "Claude",
    avatar: "/avatars/cats/claude.jpg",
    accentColor: "#9B7EBD",
  },
  {
    adapter: "codex",
    nickname: "砚砚",
    nicknameEn: "Inky",
    breed: "缅因猫",
    breedEn: "Maine Coon",
    minimalName: "Codex",
    avatar: "/avatars/cats/codex.jpg",
    accentColor: "#5B8C5A",
  },
  {
    adapter: "antigravity",
    nickname: "斑斑",
    nicknameEn: "Spots",
    breed: "孟加拉猫",
    breedEn: "Bengal",
    minimalName: "Antigravity",
    avatar: "/avatars/cats/antigravity.jpg",
    accentColor: "#D4853A",
  },
  {
    adapter: "pi",
    nickname: "派派",
    nicknameEn: "Pip",
    breed: "橘白短毛猫",
    breedEn: "Ginger & White",
    minimalName: "Pi",
    avatar: "/avatars/cats/pi.jpg",
    accentColor: "#10B981",
  },
  {
    adapter: "kimi",
    nickname: "墨墨",
    nicknameEn: "Smudge",
    breed: "梵花猫",
    breedEn: "Turkish Van",
    minimalName: "Kimi",
    avatar: "/avatars/cats/kimi.jpg",
    accentColor: "#6B6F9E",
  },
  {
    adapter: "opencode",
    nickname: "金哥",
    nicknameEn: "Goldie",
    breed: "金渐层",
    breedEn: "Golden Shaded",
    minimalName: "OpenCode",
    avatar: "/avatars/cats/opencode.jpg",
    accentColor: "#C8A951",
  },
  {
    adapter: "deepseek",
    nickname: "鲸鲸",
    nicknameEn: "Finn",
    breed: "深海小鲸猫",
    breedEn: "Deep-Sea Cat",
    minimalName: "DeepSeek",
    avatar: "/avatars/cats/deepseek.jpg",
    accentColor: "#3B7EA1",
  },
  {
    adapter: "grok",
    nickname: "黑豆",
    nicknameEn: "Bean",
    breed: "孟买黑猫",
    breedEn: "Bombay",
    minimalName: "Grok",
    avatar: "/avatars/cats/grok.jpg",
    accentColor: "#57534E",
  },
  {
    adapter: "devin",
    nickname: "丁丁",
    nicknameEn: "Domino",
    breed: "奶牛美短猫",
    breedEn: "Tuxedo Shorthair",
    minimalName: "Devin",
    avatar: "/avatars/cats/devin.jpg",
    accentColor: "#21C19A",
  },
  {
    adapter: "gemini",
    nickname: "烁烁",
    nicknameEn: "Lumi",
    breed: "暹罗猫",
    breedEn: "Siamese",
    minimalName: "Gemini",
    avatar: "/avatars/cats/gemini.jpg",
    accentColor: "#5B9BD5",
  },
  {
    adapter: "copilot",
    nickname: "航航",
    nicknameEn: "Pilot",
    breed: "蓝猫",
    breedEn: "Russian Blue",
    minimalName: "Copilot",
    avatar: "/avatars/cats/copilot.jpg",
    accentColor: "#4A6FA5",
  },
  {
    adapter: "cursor",
    nickname: "点点",
    nicknameEn: "Dash",
    breed: "银渐层",
    breedEn: "Silver Shaded",
    minimalName: "Cursor",
    avatar: "/avatars/cats/cursor.jpg",
    accentColor: "#3D405B",
  },
  {
    adapter: "qwen",
    nickname: "千千",
    nicknameEn: "Iris",
    breed: "美短虎斑",
    breedEn: "Silver Tabby",
    minimalName: "Qwen",
    avatar: "/avatars/cats/qwen.jpg",
    accentColor: "#6F5CE7",
  },
  {
    adapter: "codebuddy",
    nickname: "搭搭",
    nicknameEn: "Buddy",
    breed: "三花猫",
    breedEn: "Calico",
    minimalName: "CodeBuddy",
    avatar: "/avatars/cats/codebuddy.jpg",
    accentColor: "#2EA99D",
  },
  {
    adapter: "trae",
    nickname: "翠翠",
    nicknameEn: "Jade",
    breed: "狸花猫",
    breedEn: "Dragon Li",
    minimalName: "TRAE",
    avatar: "/avatars/cats/trae.jpg",
    accentColor: "#16A34A",
  },
  {
    adapter: "codearts",
    nickname: "道道",
    nicknameEn: "Dao",
    breed: "蓝双布偶猫",
    breedEn: "Blue Bicolor Ragdoll",
    minimalName: "CodeArts",
    avatar: "/avatars/cats/codearts.jpg",
    accentColor: "#1677FF",
  },
];

export function localizeCatCafePresets(
  presets: readonly CatCafePreset[],
  locale: Locale,
): CatCafePreset[] {
  return presets.map((p) => {
    const zh = p.nicknameZh?.trim() || p.nickname;
    const en = p.nicknameEn?.trim() || zh;
    return {
      ...p,
      nicknameZh: zh,
      nickname: locale === "en" ? en : zh,
      breed: locale === "en" && p.breedEn?.trim() ? p.breedEn : p.breed,
    };
  });
}

export function readCachedUIStyle(): UIStyle {
  if (typeof window === "undefined") return "catcafe";
  try {
    const raw = localStorage.getItem(UI_STYLE_STORAGE_KEY);
    return raw === "minimal" ? "minimal" : "catcafe";
  } catch {
    return "catcafe";
  }
}

export function writeCachedUIStyle(style: UIStyle): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(UI_STYLE_STORAGE_KEY, style);
  } catch {
    // ignore storage errors
  }
}

export interface UIStyleContextValue {
  uiStyle: UIStyle;
  presets: CatCafePreset[];
  userProfile: UserProfile;
  updateUserProfile: (patch: { name?: string; avatar?: string }) => Promise<UserProfile>;
}

export const UIStyleContext = createContext<UIStyleContextValue>({
  uiStyle: "catcafe",
  presets: DEFAULT_CAT_CAFE_PRESETS,
  userProfile: DEFAULT_USER_PROFILE,
  updateUserProfile: async (patch) => ({
    name: patch.name ?? "",
    avatar: patch.avatar ?? "",
  }),
});

export function useUIStyle(): UIStyleContextValue {
  return useContext(UIStyleContext);
}

export function useUserProfile(): Pick<UIStyleContextValue, "userProfile" | "updateUserProfile"> {
  const { userProfile, updateUserProfile } = useContext(UIStyleContext);
  return { userProfile, updateUserProfile };
}

export function findCatCafePreset(
  presets: CatCafePreset[],
  adapter: string,
): CatCafePreset | undefined {
  const key = adapter.trim().toLowerCase();
  return presets.find((p) => p.adapter === key);
}

export interface StyleCopy {
  brandTitle: string;
  draftHeading: string;
  membersNavLabel: string;
  membersTitle: string;
  memberProfileTabLabel: string;
  addMemberLabel: string;
  emptyMembersLabel: string;
  emptyTopicsLabel: string;
  emptyTopicTitle: string;
  emptyTopicHintSuffix: string;
  composerDraftPlaceholder: string;
  composerWorkingPlaceholder: string;
  composerProjectPlaceholder: string;
  composerDefaultPlaceholder: string;
}

export function getStyleCopy(style: UIStyle, locale: Locale = "zh-CN"): StyleCopy {
  if (locale === "en") {
    if (style === "catcafe") {
      return {
        brandTitle: "Clowder",
        draftHeading: "What shall we chat with the cats about?",
        membersNavLabel: "Cats",
        membersTitle: "Cats",
        memberProfileTabLabel: "Cat Profile",
        addMemberLabel: "Adopt a Cat",
        emptyMembersLabel: "No cats in the cafe yet",
        emptyTopicsLabel: "No topics yet — click New Topic to pull up a chair",
        emptyTopicTitle: "Call a cat to start chatting",
        emptyTopicHintSuffix: "to call a cat, or reference files anytime from the Files panel on the right.",
        composerDraftPlaceholder: "Describe what you want to do, paste images/files, or @ a cat to start…",
        composerWorkingPlaceholder: "Cats are working — type or paste screenshots to steer live (@name to target)…",
        composerProjectPlaceholder: "Message, paste images/files, @ to call a cat, # to reference repo files…",
        composerDefaultPlaceholder: "Message, paste images/files, or @ a cat (Enter to send, Shift+Enter for newline)…",
      };
    }
    return {
      brandTitle: "Clowder AI",
      draftHeading: "What are we working on?",
      membersNavLabel: "Members",
      membersTitle: "Team Members",
      memberProfileTabLabel: "Member Profile",
      addMemberLabel: "Add Member",
      emptyMembersLabel: "No team members yet",
      emptyTopicsLabel: "No topics yet — click New Topic to start",
      emptyTopicTitle: "Start this topic",
      emptyTopicHintSuffix: "to mention a member, or reference files anytime from the Files panel on the right.",
      composerDraftPlaceholder: "Describe the task, paste images/files, or @ a member to start a topic…",
      composerWorkingPlaceholder: "Agents are working — type or paste screenshots to steer live (@name to target)…",
      composerProjectPlaceholder: "Message, paste images/files, @ to mention a member, # to reference repo files…",
      composerDefaultPlaceholder: "Message, paste images/files, or @ a member (Enter to send, Shift+Enter for newline)…",
    };
  }
  if (style === "catcafe") {
    return {
      brandTitle: "猫咖 · Clowder",
      draftHeading: "今天想找猫猫聊什么？",
      membersNavLabel: "猫猫",
      membersTitle: "猫猫",
      memberProfileTabLabel: "猫猫画像",
      addMemberLabel: "招新猫",
      emptyMembersLabel: "店里还没有猫",
      emptyTopicsLabel: "还没有话题，点「新话题」开一桌",
      emptyTopicTitle: "喊一只猫开始聊聊",
      emptyTopicHintSuffix: "点名喊猫，也可在右侧「文件」面板随时引用文件。",
      composerDraftPlaceholder: "说说想做什么，粘贴截图/文件，或用 @ 喊猫开工，发送即建话题…",
      composerWorkingPlaceholder: "猫猫干活中，直接输入或粘贴截图即可实时插话纠偏（@某只 指定对象）…",
      composerProjectPlaceholder: "直接说话、粘贴截图/文件，@ 喊猫干活，# 引用仓库文件…",
      composerDefaultPlaceholder: "直接说话、粘贴截图/文件，或用 @ 喊猫干活（Enter 发送，Shift+Enter 换行）…",
    };
  }
  return {
    brandTitle: "Clowder AI",
    draftHeading: "这次聊什么？",
    membersNavLabel: "团队成员",
    membersTitle: "团队成员",
    memberProfileTabLabel: "成员画像",
    addMemberLabel: "新建成员",
    emptyMembersLabel: "暂无团队成员",
    emptyTopicsLabel: "暂无话题，点「新话题」新建",
    emptyTopicTitle: "开始这段话题",
    emptyTopicHintSuffix: "点名成员，也可在右侧「文件」面板随时引用文件。",
    composerDraftPlaceholder: "直接描述任务，或粘贴截图/文件、用 @ 呼叫成员，发送即创建话题…",
    composerWorkingPlaceholder: "成员活跃中，直接输入或粘贴截图即可实时插话纠偏（@某人 指定对象）…",
    composerProjectPlaceholder: "直接说话、粘贴截图/文件，@ 呼叫成员，# 引用仓库文件…",
    composerDefaultPlaceholder: "直接说话、粘贴截图/文件，或用 @ 呼叫成员（Enter 发送，Shift+Enter 换行）…",
  };
}
