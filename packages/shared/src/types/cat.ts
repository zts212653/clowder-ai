/**
 * Cat Types and Configurations
 * 三只 AI 猫猫的类型定义和配置
 */

import type { CliConfig } from './cat-breed.js';
import type { CatCarrier } from './cat-carrier.js';
import type { CatId, SessionId } from './ids.js';
import { createCatId } from './ids.js';
import type { VoiceConfig } from './tts.js';

/**
 * CLI client identity used to invoke a cat (e.g. 'anthropic' → claude CLI, 'openai' → codex CLI).
 * Renamed from CatProvider in clowder-ai#340 P5.
 */
export const MEMBER_CLIENT_IDS = [
  'anthropic',
  'openai',
  'google',
  'kimi',
  'antigravity',
  'opencode',
  'catagent',
  'a2a',
  'codeagent',
  'acp', // Generic ACP client for unknown/user-provided ACP agents
] as const;
export type MemberClientId = (typeof MEMBER_CLIENT_IDS)[number];
export type ClientId = MemberClientId | 'pi';

/** @deprecated clowder-ai#340: Use {@link ClientId} instead. Kept as alias for backward compatibility. */
export type CatProvider = ClientId;

/**
 * Cat status in the system
 */
export type CatStatus = 'idle' | 'thinking' | 'working' | 'error' | 'offline';

/**
 * Cat color configuration
 */
export interface CatColor {
  readonly primary: string;
  readonly secondary: string;
}

/**
 * F210 Phase G: Isolated Antigravity CLI profile binding.
 * The API runtime uses this to create a per-cat HOME sandbox before invoking `agy`.
 */
export interface AgyProfileConfig {
  readonly enabled?: boolean;
  /** F325 staged migration: each profile has exactly one selected execution carrier. */
  readonly carrier?: 'legacy' | 'native' | 'acp';
  readonly profileId?: string;
  readonly homeRoot?: string;
  readonly model?: string;
  readonly autoApprove?: boolean;
  /** Allow safe in-workspace file edits under request-review without enabling autoApprove. */
  readonly allowWorkspaceWrites?: boolean;
  /** Explicitly trust workspace .agents executable hooks/MCP/plugins in operator-admitted repos. */
  readonly allowWorkspaceExecutableConfig?: boolean;
  readonly trustedWorkspaces?: readonly string[];
}

/**
 * Cat configuration (immutable)
 */
export interface CatConfig {
  readonly accountBindingMode?: 'follow' | 'override';
  readonly id: CatId;
  readonly name: string;
  readonly displayName: string;
  /** Nickname given by co-creator (e.g. 宪宪, 砚砚). See docs/stories/cat-names/ */
  readonly nickname?: string;
  readonly avatar: string;
  readonly banner?: string;
  readonly color: CatColor;
  readonly mentionPatterns: readonly string[];
  readonly accountRef?: string;
  /** Native tools own authentication and omitted model/effort defaults. */
  readonly configurationSource?: 'native_tool' | 'managed_account';
  /** Explicit runtime choice: null uses the member's native/manual carrier; absent keeps legacy bindings. */
  readonly agentProvider?: string | null;
  /** clowder-ai#340 P5: CLI client identity (renamed from `provider`). */
  readonly clientId: ClientId;
  /** Canonical, config-resolved member access mode. */
  readonly carrier: CatCarrier;
  readonly defaultModel: string;
  /** Host-owned ACP confirmation mode. Omitted retains automatic approval. */
  readonly executionApproval?: 'auto' | 'ask_user';
  readonly mcpSupport: boolean;
  /** Explicit process inputs; ordinary ${HOST_KEY} references are resolved before admission. */
  readonly env?: Readonly<Record<string, string>>;
  readonly cli?: CliConfig;
  readonly agyProfile?: AgyProfileConfig;
  readonly commandArgs?: readonly string[];
  /** clowder-ai#1208: explicit member-level context window cap (tokens).
   *  undefined = Auto; positive integer = Manual cap. */
  readonly contextWindow?: number;
  readonly roleDescription: string;
  readonly personality: string;
  /** Read-time provenance from the same catalog/template snapshot; never persisted as member input. */
  readonly identitySources?: Readonly<
    Partial<
      Record<
        | 'name'
        | 'displayName'
        | 'nickname'
        | 'roleDescription'
        | 'personality'
        | 'teamStrengths'
        | 'caution'
        | 'restrictions',
        'variant' | 'breed' | 'default_variant' | 'template'
      >
    >
  >;
  /** F32-b: Which breed this cat belongs to (for frontend grouping) */
  readonly breedId?: string;
  /** F231: Stable relationship persona key. Explicitly independent from routing/model/breed grouping. */
  readonly relationshipKey?: string;
  /** F32-b P4: Human-readable variant label (e.g. "4.5", "Sonnet") */
  readonly variantLabel?: string;
  /** F32-b P4: Whether this is the default variant for its breed */
  readonly isDefaultVariant?: boolean;
  /** F32-b P4: Breed-level display name (for group headings in UI) */
  readonly breedDisplayName?: string;
  /** F-Ground-3: Human-readable strengths for teammate roster */
  readonly teamStrengths?: string;
  /** F-Ground-3: Caution note for teammate roster. null = explicitly no warning (overrides breed). */
  readonly caution?: string | null;
  /** F167 Phase E (KD-20): hard task restrictions — natural-language bans
   *  (e.g. `["禁止写代码"]`). Surfaced to teammates via buildTeammateRoster
   *  and to the cat itself via buildStaticIdentity. Data-driven replacement
   *  for the retired L3 role-gate hardcoded regex. */
  readonly restrictions?: readonly string[];
  /** F127 Screen 3: editable strength tags */
  readonly strengths?: readonly string[];
  /** F127 Screen 3: whether session chain is enabled for this member */
  readonly sessionChain?: boolean;
  /** F103/F190: Per-cat TTS voice configuration, including optional refAudio. */
  readonly voiceConfig?: VoiceConfig;
  /** F127: Extra CLI --config key=value pairs passed to the client at invocation time. */
  readonly cliConfigArgs?: readonly string[];
  /** clowder-ai#340 P5: Model provider name for api_key routing (renamed from `ocProviderName`).
   *  e.g. "openrouter", "maas", "deepseek". Runtime assembles provider/model for the -m flag. */
  readonly provider?: string;
}

/**
 * Cat runtime state
 */
export interface CatState {
  readonly id: CatId;
  readonly status: CatStatus;
  readonly currentTask?: string;
  readonly lastActiveAt: Date;
  readonly sessionId?: SessionId;
}
