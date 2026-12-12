'use client';

/**
 * F32-b Phase 3: Central hook for dynamic cat data from /api/cats.
 * Fetches once per session, caches module-level. All consumers share same data.
 */

import type { AgyProfileConfig, CatConfig, MemberVisualAssets } from '@cat-cafe/shared';
import { type BuiltinCloudIdentityProtection, CAT_CARRIERS, type CatCarrier } from '@cat-cafe/shared';
import type { DossierProfile } from '@cat-cafe/shared/dossier';
import { useEffect, useMemo, useState } from 'react';
import { formatCatDisplayName } from '@/lib/cat-display-name';
import { UNKNOWN_CAT_COLOR } from '@/lib/color-defaults';
import { refreshMentionData } from '@/lib/mention-highlight';
import { sortCatsByOrder } from '@/lib/sort-cats-by-order';
import { apiFetch } from '@/utils/api-client';
import { refreshSpeechAliases } from '@/utils/transcription-corrector';

export interface CatData {
  visualAssets?: MemberVisualAssets;
  configurationRevision?: string;
  id: string;
  name?: string;
  displayName: string;
  nickname?: string;
  color: { primary: string; secondary: string };
  mentionPatterns: string[];
  breedId?: string;
  /** Stable relationship owner; never infer it from a nickname or model. */
  relationshipKey?: string;
  accountRef?: string;
  accountBindingMode?: 'follow' | 'override';
  /** clowder-ai#340 P5: CLI client identity (renamed from provider). */
  clientId: string;
  configurationSource?: 'native_tool' | 'managed_account';
  agentProvider?: string | null;
  /** Non-secret Desktop launch binding; credential values are never returned. */
  env?: Record<string, string>;
  /** Canonical member access mode resolved by the server config boundary. */
  carrier: CatCarrier;
  defaultModel: string;
  /** Runtime-configured responder used when a new thread has no routing history. */
  isDefaultResponder?: boolean;
  /** Static concrete-client delivery truth used before opening a Steer cutover. */
  messageDeliveryCapabilities?: {
    guideReply: boolean;
  };
  cli?: {
    command?: string;
    outputFormat?: string;
    defaultArgs?: string[];
    effort?: string;
    /** F291: requested Codex OAuth service tier. Absent = inherit Codex user config. */
    serviceTier?: 'standard' | 'fast';
  };
  commandArgs?: string[];
  cliConfigArgs?: string[];
  /** Public settings only; operator-issued task grants are never returned to this form. */
  agyProfile?: AgyProfileConfig;
  /** clowder-ai#340 P5: Model provider name (renamed from ocProviderName). */
  provider?: string;
  /** F161: ACP transport config. Presence means this member runs through ACP instead of legacy CLI. */
  acp?: {
    agentProvider?: string;
    command: string;
    startupArgs: string[];
    /** F161 Phase C: wire transport. 'stdio' (default) or 'httpstream'. */
    transport?: 'stdio' | 'httpstream';
    /** Required for httpstream until ACP publishes a stable HTTP transport spec. */
    experimental?: boolean;
    mcpWhitelist?: string[];
    supportsMultiplexing?: boolean;
    pool?: {
      maxLiveProcesses?: number;
      idleTtlMs?: number;
    };
  };
  /** clowder-ai#1208: explicit context window cap. undefined=Auto, positive int=Manual. */
  contextWindow?: number;
  /** clowder-ai#1208 Items 4+6: resolved context capacity for Hub display. */
  resolvedContext?: {
    windowTokens?: number;
    inputCeilingTokens?: number;
    source?: string;
    provenance?: string;
    actionable?: boolean;
    /** #1208 Item 6: client context capability reason for Hub display. */
    capabilityReason?: string;
    reportsRuntimeWindow?: boolean;
    authoritativeUsage?: boolean;
    usageTelemetry?: 'available' | 'conditional' | 'unavailable';
    nativeWindowControl?: boolean;
    nativeCompressionControl?: boolean;
    observesCompression?: boolean;
  } | null;
  avatar: string;
  banner?: string;
  roleDescription: string;
  personality: string;
  identitySources?: CatConfig['identitySources'];
  /** Same snapshot inputs used by the prompt compiler; never submitted as member edits. */
  identityProfile?: Pick<DossierProfile, 'entityId' | 'l0RosterSummary' | 'l0RoutingNote'> | null;
  teamStrengths?: string;
  caution?: string | null;
  strengths?: string[];
  sessionChain?: boolean;
  /** #712: MCP support toggle — when false, disables all MCP for this cat. */
  executionApproval?: 'auto' | 'ask_user';
  mcpSupport?: boolean;
  /** F247: immutable transport identity for the built-in ChatGPT Pro cloud member. */
  identityProtection?: BuiltinCloudIdentityProtection;
  /** Runtime plugin/registration unavailability surfaced to member settings. */
  unavailableReason?: { code: string; message: string };
  /** F32-b P4: Human-readable variant label (e.g. "4.5", "Sonnet") */
  variantLabel?: string;
  /** F32-b P4: Whether this is the default variant for its breed */
  isDefaultVariant?: boolean;
  /** F32-b P4: Breed-level display name (e.g. "布偶猫"), for group headings */
  breedDisplayName?: string;
  voiceConfig?: {
    voice: string;
    langCode: string;
    speed?: number;
    refAudio?: string;
    refText?: string;
    instruct?: string;
    temperature?: number;
  };
  /** F127: Roster metadata used by Hub ownership/lead markers */
  roster?: {
    family: string;
    roles: string[];
    lead: boolean;
    available: boolean;
    evaluation: string;
  } | null;
}

// ── Module-level cache ──────────────────────────────────
let _cached: CatData[] | null = null;
let _fetchPromise: Promise<FetchResult> | null = null;
let _catOrder: string[] = [];
const _listeners = new Set<(cats: CatData[]) => void>();
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 10_000;

function notifyListeners(cats: CatData[]): void {
  for (const listener of _listeners) {
    listener(cats);
  }
}

interface FetchResult {
  cats: CatData[];
  fromApi: boolean;
}

async function fetchCatOrder(headers?: HeadersInit): Promise<string[]> {
  try {
    const res = await apiFetch('/api/config/cat-order', headers ? { headers } : undefined);
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data?.catOrder)) return [];
    return (data.catOrder as unknown[]).filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

async function fetchCats(headers?: HeadersInit): Promise<FetchResult> {
  try {
    const [catsRes, orderIds] = await Promise.all([
      apiFetch('/api/cats', headers ? { headers } : undefined),
      fetchCatOrder(headers),
    ]);
    _catOrder = orderIds;
    if (!catsRes.ok) return { cats: [], fromApi: false };
    const data = await catsRes.json();
    const normalized = Array.isArray(data?.cats) ? normalizeCats(data.cats) : null;
    return { cats: normalized ? sortCatsByOrder(normalized, _catOrder) : [], fromApi: normalized !== null };
  } catch {
    return { cats: [], fromApi: false };
  }
}

function requireCarrier(value: unknown, catId: string | undefined): CatCarrier {
  if (typeof value === 'string' && CAT_CARRIERS.includes(value as CatCarrier)) {
    return value as CatCarrier;
  }
  throw new Error(`Invalid /api/cats response: member ${catId ?? '<unknown>'} has no valid carrier`);
}

function normalizeCats(rawCats: unknown[]): CatData[] {
  return rawCats.map((raw) => {
    const cat = raw as Partial<CatData>;
    const carrier = requireCarrier(cat.carrier, cat.id);
    return {
      ...cat,
      id: cat.id ?? '',
      displayName: cat.displayName ?? cat.id ?? '',
      color: cat.color ?? UNKNOWN_CAT_COLOR,
      mentionPatterns: Array.isArray(cat.mentionPatterns) ? cat.mentionPatterns : [],
      accountRef: cat.accountRef,
      clientId: cat.clientId ?? 'openai',
      carrier,
      defaultModel: cat.defaultModel ?? '',
      cli: cat.cli,
      avatar: cat.avatar ?? '',
      ...(cat.banner ? { banner: cat.banner } : {}),
      roleDescription: cat.roleDescription ?? '',
      personality: cat.personality ?? '',
      teamStrengths: cat.teamStrengths,
      caution: cat.caution,
      strengths: Array.isArray(cat.strengths) ? cat.strengths : undefined,
      sessionChain: cat.sessionChain,
      roster: cat.roster ?? null,
    };
  });
}

export async function refreshCatsNow(headers?: HeadersInit): Promise<FetchResult> {
  const prev = _cached;
  _cached = null;
  _fetchPromise = fetchCats(headers);
  const result = await _fetchPromise;
  if (result.fromApi) {
    _cached = result.cats;
  } else {
    // Preserve previous cache on failure — avoids false-empty states during transient outages
    _cached = prev;
    _fetchPromise = null;
  }
  const effective = result.fromApi ? result.cats : (_cached ?? []);
  refreshMentionData(effective);
  refreshSpeechAliases(effective);
  notifyListeners(effective);
  return { cats: effective, fromApi: result.fromApi };
}

function refreshCatsOnConfigChange(): void {
  void refreshCatsNow();
}

// ── Hook ────────────────────────────────────────────────

interface UseCatDataOptions {
  /**
   * Subscribe to the shared registry without starting a request.
   *
   * Leaf presentation components use this mode because the Console shell already
   * owns registry loading. It keeps name projection reactive without turning each
   * label into an independent data-fetch boundary.
   */
  fetch?: boolean;
}

export function useCatData({ fetch: shouldFetch = true }: UseCatDataOptions = {}) {
  const [cats, setCats] = useState<CatData[]>(() => _cached ?? []);
  const [isLoading, setIsLoading] = useState(shouldFetch && !_cached);
  const [hasFetched, setHasFetched] = useState(!!_cached);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    const listener = (nextCats: CatData[]) => {
      setCats(nextCats);
      setIsLoading(false);
    };
    _listeners.add(listener);
    if (_listeners.size === 1) window.addEventListener('cat-config-changed', refreshCatsOnConfigChange);
    return () => {
      _listeners.delete(listener);
      if (_listeners.size === 0) window.removeEventListener('cat-config-changed', refreshCatsOnConfigChange);
    };
  }, []);

  useEffect(() => {
    if (!shouldFetch) {
      setCats(_cached ?? []);
      setIsLoading(false);
      return;
    }
    if (_cached) {
      setCats(_cached);
      setIsLoading(false);
      return;
    }
    if (!_fetchPromise) {
      _fetchPromise = fetchCats();
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    _fetchPromise.then(({ cats: result, fromApi }) => {
      if (fromApi) {
        _cached = result;
      } else {
        _fetchPromise = null;
        // Schedule retry for already-mounted hooks (max 3 attempts, 10s apart)
        if (retryCount < MAX_RETRIES) {
          retryTimer = setTimeout(() => {
            if (!cancelled) setRetryCount((c) => c + 1);
          }, RETRY_DELAY_MS);
        }
      }
      refreshMentionData(result);
      refreshSpeechAliases(result);
      notifyListeners(result);
      if (!cancelled) {
        setCats(result);
        setIsLoading(false);
        if (fromApi) setHasFetched(true);
      }
    });
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  }, [retryCount, shouldFetch]);

  const refresh = useMemo(
    () => async (headers?: HeadersInit) => {
      setIsLoading(true);
      const result = await refreshCatsNow(headers);
      setCats(result.cats);
      if (result.fromApi) setHasFetched(true);
      setIsLoading(false);
      return result.cats;
    },
    [],
  );

  const getCatById = useMemo(() => {
    const map = new Map(cats.map((c) => [c.id, c]));
    return (id: string) => map.get(id);
  }, [cats]);

  const getCatsByBreed = useMemo(() => {
    return () => {
      const groups = new Map<string, CatData[]>();
      for (const cat of cats) {
        const key = cat.breedId ?? cat.id;
        const arr = groups.get(key) ?? [];
        arr.push(cat);
        groups.set(key, arr);
      }
      return groups;
    };
  }, [cats]);

  return { cats, isLoading, hasFetched, getCatById, getCatsByBreed, refresh };
}

/** Format cat name with optional variant label for multi-variant disambiguation */
export function formatCatName(cat: { displayName: string; variantLabel?: string }): string {
  return formatCatDisplayName(cat);
}

/** Get cached cats synchronously (for non-hook contexts). Returns empty if not loaded. */
export function getCachedCats(): CatData[] {
  return _cached ?? [];
}

/** Reset module-level cache (for testing) */
export function _resetCatDataCache(): void {
  _cached = null;
  _fetchPromise = null;
  _catOrder = [];
  _saveSeq = 0;
  _lastSuccessSeq = 0;
  _listeners.clear();
}

let _saveSeq = 0;
let _lastSuccessSeq = 0;

/**
 * F166: Persist custom cat order and update the cached list optimistically.
 * Throws on network failure — callers are expected to roll back UI state.
 * Uses monotonic sequences: _saveSeq tracks all requests, _lastSuccessSeq tracks
 * the newest successful one. Stale success still updates cache if no newer success exists.
 */
export async function saveCatOrder(catOrder: string[]): Promise<void> {
  const mySeq = ++_saveSeq;
  const res = await apiFetch('/api/config/cat-order', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ catOrder }),
  });
  if (!res.ok) throw new Error(`Failed to save cat order: ${res.status}`);
  if (mySeq <= _lastSuccessSeq) return;
  _lastSuccessSeq = mySeq;
  _catOrder = catOrder;
  if (_cached) {
    const reordered = sortCatsByOrder(_cached, catOrder);
    _cached = reordered;
    notifyListeners(reordered);
  }
}
