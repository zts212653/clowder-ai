/**
 * Plugin Framework Types — F202 声明式插件注册与资源编排
 *
 * F240 KD-15: PluginConfigField replaced by shared ValueConfigField.
 * Alias kept for import compatibility during transition; plugins only use value fields.
 */

import type { ValueConfigField } from './config-field.js';

/** @deprecated Use ValueConfigField from config-field.ts directly. */
export type PluginConfigField = ValueConfigField;

/**
 * Human-readable plugin description carried by plugin.yaml.
 *
 * A plain string remains valid for legacy manifests. New manifests can keep a
 * locale-independent default plus BCP-47-keyed translations. The complete
 * value is projected to both Agent and Console consumers so neither surface
 * grows a second metadata store.
 */
export interface PluginLocalizedText {
  default: string;
  translations: Readonly<Record<string, string>>;
}

export type PluginDescription = string | PluginLocalizedText;

/** Legacy Hub icon name, or a package-relative SVG/PNG asset. */
export type PluginIconSpec = string | { type: 'svg' | 'png'; src: string };

function normalizeLocale(locale: string): string {
  return locale.trim().replaceAll('_', '-').toLocaleLowerCase();
}

export function resolvePluginDescription(description: PluginDescription, locale?: string): string {
  if (typeof description === 'string') return description;
  if (!locale) return description.default;

  const requested = normalizeLocale(locale);
  const language = requested.split('-')[0];
  const entries = Object.entries(description.translations);
  return (
    entries.find(([candidate]) => normalizeLocale(candidate) === requested)?.[1] ??
    entries.find(([candidate]) => normalizeLocale(candidate) === language)?.[1] ??
    description.default
  );
}

/** All text variants used by catalog/Host search. */
export function pluginDescriptionVariants(description: PluginDescription): string[] {
  return typeof description === 'string'
    ? [description]
    : [description.default, ...Object.values(description.translations)];
}

/** Plugin health check declaration */
export interface PluginHealthCheck {
  limbCommand?: string;
  mcpProbe?: string;
}

/** Plugin resource declaration */
export interface PluginResourceDef {
  type: 'skill' | 'mcp' | 'limb' | 'schedule';
  /** F202 Phase 2: Factory ID for schedule resources (white-list reference, no arbitrary scripts) */
  factoryId?: string;
  /** F202 Phase 2 follow-up: optional resources don't count toward 'partial' status when deps are missing */
  optional?: boolean;
  path?: string;
  name?: string;
  command?: string;
  args?: string[];
  transport?: string;
  url?: string;
}

/** Parsed plugin manifest (from plugin.yaml) */
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: PluginDescription;
  icon?: PluginIconSpec;
  iconBg?: string;
  builtin?: boolean;
  docsUrl?: string;
  setupSteps?: string[];
  config: PluginConfigField[];
  healthCheck?: PluginHealthCheck;
  resources: PluginResourceDef[];
}

/** Derived plugin status */
export type PluginStatus = 'enabled' | 'configured' | 'not_configured' | 'partial';

/** Per-resource activation status */
export interface PluginResourceStatus {
  type: string;
  path?: string;
  name?: string;
  enabled: boolean;
  error?: string;
}

/** Full plugin info returned by API (manifest + derived state) */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description?: PluginDescription;
  icon?: PluginIconSpec;
  iconBg?: string;
  docsUrl?: string;
  setupSteps?: string[];
  status: PluginStatus;
  configured: boolean;
  /** Config fields with current values. `sensitive` is computed from field type. */
  config: (ValueConfigField & { currentValue: string | null; sensitive: boolean })[];
  healthCheck?: PluginHealthCheck;
  resources: PluginResourceStatus[];
  hasHealthCheck: boolean;
}

/**
 * F202 terminal Plugin Manager public operations.
 *
 * This is intentionally narrower than internal lifecycle services. Generic
 * update/repair are not user or Agent capabilities.
 */
export const PLUGIN_MANAGER_PUBLIC_OPERATIONS = [
  'list',
  'search',
  'get',
  'install',
  'set-enabled',
  'uninstall',
] as const;

export type PluginManagerPublicOperation = (typeof PLUGIN_MANAGER_PUBLIC_OPERATIONS)[number];

export type PluginManagerArtifactState = 'absent' | 'staged' | 'verified' | 'installed' | 'quarantined';
export type PluginManagerConfigState = 'incomplete' | 'ready' | 'invalid';
export type PluginManagerAuthState = 'not-required' | 'disconnected' | 'pending' | 'connected' | 'expired' | 'error';
export type PluginManagerIntentState = 'disabled' | 'enabled';
export type PluginManagerLiveState = 'stopped' | 'starting' | 'handshaking' | 'running' | 'degraded' | 'crashed';

export type PluginManagerPackageSource =
  | {
      /** Older installed records may not have recorded their admission origin. This is read metadata, not install input. */
      kind: 'unknown';
      packageName: null;
      trust: 'unknown';
    }
  | {
      kind: 'catalog';
      catalogId: string;
      packageName: string;
      trust: 'official';
    }
  | {
      kind: 'local-directory' | 'local-archive';
      packageName: string | null;
      trust: 'unverified';
      dependencyClosure?: 'shipped' | 'materialized';
    }
  | {
      kind: 'git';
      url: string;
      packageName: string | null;
      trust: 'unverified';
      dependencyClosure?: 'shipped' | 'materialized';
      marketplace?: PluginMarketplaceSelection;
    }
  | {
      kind: 'bundled';
      packageName: string;
      trust: 'first-party';
    };

export type PluginManagerCapabilityKind =
  | 'mcp'
  | 'skill'
  | 'limb'
  | 'schedule'
  | 'direct-tool'
  | 'webhook'
  | 'messaging'
  | 'events'
  | 'identity'
  | 'connector'
  | 'service'
  | 'ui'
  | 'content-editor-provider'
  | 'content-preview-provider'
  | 'media-source'
  | 'cloud-conversation-host'
  | 'external-request'
  | 'desktop-window';

export interface PluginManagerCapability {
  id: string;
  kind: PluginManagerCapabilityKind;
  name: string;
  description?: string;
  /** Observation only. A visible label never grants runtime authority. */
  active: boolean;
}

/** Package-owned capability surface shown to people; distinct from Host permission grants. */
export interface PluginManagerContribution {
  id: string;
  kind: PluginManagerCapabilityKind | 'lifecycle-hook';
  name: string;
  description?: string;
}

/** Runtime-discovered tool exposed by one active MCP contribution. */
export interface PluginManagerContributionTool {
  contributionId: string;
  name: string;
  description?: string;
  inputSchema: Readonly<Record<string, unknown>>;
}

export interface PluginManagerContributionToolsResponse {
  pluginId: string;
  tools: PluginManagerContributionTool[];
}

export interface PluginManagerDiagnostic {
  code: string;
  /** F202 W2-6b: with `CAPABILITY_NOT_GRANTED`, the capability the Host refused. */
  capability?: string;
  message: string;
  occurredAt: number;
  revision: number | null;
}

export interface PluginManagerActions {
  /** Explicit retry of a failed activation through the existing lifecycle authority. */
  repair?: boolean;
  install: boolean;
  setEnabled: boolean;
  uninstall: boolean;
  blockingReasons: string[];
}

export type PluginManagerConfigFieldKind =
  | 'string'
  | 'secret'
  | 'select'
  | 'boolean'
  | 'number'
  | 'url'
  | 'list'
  | 'operation'
  | 'member'
  | 'thread';

export interface PluginManagerConfigOption {
  value: string;
  label: string;
  hint?: string;
  docsUrl?: string;
}

/**
 * Console-safe projection of a manifest's `configurationVariants`
 * (configurationVariants, design §3.1). The declaration's discriminator is
 * always a plain (non-secret) select, so the constrained `when` fragments and
 * branch field lists are safe to expose. The web form feeds this plus the
 * current draft through the contract package's pure functions — the same
 * implementation the server uses — so a mode switch re-derives the active
 * field set instantly, without saving and without a server round-trip.
 */
export interface PluginManagerConfigurationVariants {
  discriminator: string;
  branches: ReadonlyArray<{
    id: string;
    when: Readonly<Record<string, unknown>>;
    fields: readonly string[];
  }>;
}

/** Console/Agent-safe projection of a typed configuration contribution. */
export interface PluginManagerConfigField {
  key: string;
  label: string;
  description?: string;
  kind: PluginManagerConfigFieldKind;
  /** member / thread only: the value is a JSON array of ids. */
  multiple?: boolean;
  required: boolean;
  hidden?: boolean;
  requiredWhen?: {
    key: string;
    value: string | number | boolean | readonly (string | number | boolean)[];
  };
  /**
   * Present on every projected field when the manifest declares configuration
   * variants; identical across the fields of one plugin. Absent for pre-0.2.0
   * manifests, whose form keeps the legacy behavior.
   */
  configurationVariants?: PluginManagerConfigurationVariants;
  /** Server-evaluated condition for a masked secret selector whose value cannot be projected. */
  requiredNow?: boolean;
  default?: string | number | boolean | string[];
  options?: PluginManagerConfigOption[];
  /** Secret fields expose only the fixed mask or null, never the stored value. */
  currentValue: string | null;
  sensitive: boolean;
  /** Operation-only projection. Callback method names stay Host-private. */
  target?: string[];
  /** True when all declared operation target fields have effective values; absent without targets. */
  configured?: boolean;
  actions?: Array<{
    id: string;
    label: string;
    render: 'button' | 'polling' | 'status';
    resultRender?: string;
    next?: string;
    rollback?: string;
    timeout?: number;
    /** Plain text; when present the owner must confirm before every invocation. */
    confirm?: string;
  }>;
  /**
   * Actions callable only from one row of this operation's `rows` result, with that row's input
   * (F202 W2-3 h1). Never rendered as standalone buttons.
   */
  rowActions?: Array<{
    id: string;
    label: string;
    /** Plain text; a row's own `confirm` may replace the wording but never skips the step. */
    confirm?: string;
    next?: string;
  }>;
  operationState?: {
    currentAction: string;
    updatedAt?: number;
  };
}

/**
 * The data of a `rows` operation result, as the Host passes it on after validating it against the
 * declaring operation (F202 W2-3 h1). Mirrors the contract's OperationRows.
 */
export interface PluginOperationRows {
  /** At most 200; keys are unique within the result. */
  rows: PluginOperationRow[];
  /** Plain text shown when there are no rows. */
  empty?: string;
  /** Absolute Unix epoch milliseconds after which this exact response must not be acted on. */
  validUntil?: number;
  /** Absolute Unix epoch milliseconds bounding read-only observation of an external transition. */
  pollUntil?: number;
}

export interface PluginOperationRow {
  key: string;
  label: string;
  detail?: string;
  /** At most 4. */
  actions?: PluginOperationRowAction[];
}

export interface PluginOperationRowAction {
  /** The id of one of the operation's `rowActions`. */
  action: string;
  label?: string;
  /** Sent as the action's input when the owner invokes it from this row. */
  input: Record<string, string | number | boolean>;
  /** Plain text; replaces the declared confirmation wording, or asks where none is declared. */
  confirm?: string;
}

/** Compact list/search projection. All lifecycle axes remain independent. */
export interface PluginManagerListItem {
  /** Editable Host instance presentation; never package configuration. */
  address?: { alias: string; revision: number; icon?: string };
  pluginId: string;
  pluginInstanceId: string | null;
  displayName: string;
  description?: PluginDescription;
  icon?: PluginIconSpec;
  iconBg?: string;
  publisher?: string;
  keywords?: readonly string[];
  category?: 'core' | 'workspace' | 'connector' | 'agent' | 'media' | 'other';
  setupLevel?: 'zero-config' | 'requires-config' | 'requires-cli';
  capabilityTags?: readonly string[];
  platforms?: readonly string[];
  platformSupported?: boolean;
  summaryZh?: string;
  bundled?: boolean;
  source: PluginManagerPackageSource;
  availableVersion: string | null;
  installedVersion: string | null;
  packageDigest: string | null;
  /** Console availability from a verified installed package read. */
  consolePdl?: 'present' | 'none' | 'unknown';
  artifact: PluginManagerArtifactState;
  config: PluginManagerConfigState;
  auth: PluginManagerAuthState;
  intent: PluginManagerIntentState;
  live: PluginManagerLiveState;
  /** Current Host activation error, independent of desired intent and historical diagnostics. */
  activationFailed?: boolean;
  lifecycleRevision: number | null;
  capabilitySummary: Array<Pick<PluginManagerCapability, 'id' | 'kind' | 'name' | 'active'>>;
  actions: PluginManagerActions;
  diagnostic?: PluginManagerDiagnostic;
  /** Install / update / uninstall request still running for this plugin. */
  operation?: PluginManagerOperation;
}

/** A mention recipient that has no member model/client configuration. */
export interface PluginMentionTarget {
  installed?: boolean;
  enabled?: boolean;
  addressRevision: number;
  kind: 'plugin';
  id: string;
  pluginId: string;
  alias: string;
  icon?: PluginIconSpec;
  displayName: string;
  lifecycleRevision: number;
}

export type PluginManagerOperation = 'install' | 'update' | 'uninstall';

export interface PluginManagerDetail extends PluginManagerListItem {
  /** Older official release retained by this Host and eligible for a confirmation offer. */
  retainedRollback?: { version: string; packageDigest: string };
  /** Owner-scoped Host bindings; absent when this projection is unavailable. */
  bindings?: Array<{ key: string; threadId: string; threadTitle: string | null; createdAt: number }>;
  capabilities: PluginManagerCapability[];
  /** Absent only when legacy/catalog metadata cannot yet expose a verified manifest. */
  contributions?: PluginManagerContribution[];
  docsUrl?: string;
  setupSteps?: string[];
  /** Package-contract setup guidance. Kept distinct from legacy repository setupSteps. */
  steps?: Array<string | { text: string; mode?: string }>;
  permissions?: { label: string };
  testable?: boolean;
  configFields: PluginManagerConfigField[];
}

export interface PluginManagerCatalogProjection {
  status: 'loading' | 'fresh' | 'stale' | 'degraded' | 'unavailable';
  refreshedAt: number | null;
  message?: string;
}

export interface PluginManagerListResponse {
  plugins: PluginManagerListItem[];
  catalog: PluginManagerCatalogProjection;
}

export interface PluginManagerDetailResponse {
  plugin: PluginManagerDetail;
  catalog: PluginManagerCatalogProjection;
}

/** Console-only human documentation; intentionally excluded from the Agent Manager projection. */
export interface PluginManagerDocumentationResponse {
  readmeMarkdown?: string;
}

export type PluginManagerInstallRequest =
  | {
      source: { kind: 'catalog'; catalogId: string };
      expectedVersion: string;
      expectedDigest: string;
      rollback?: { confirmation?: import('../plugin-archive-replacement.js').PluginArchiveReplacementConfirmation };
    }
  | {
      source: { kind: 'local-directory'; path: string };
    }
  | {
      source: { kind: 'local-archive'; path: string };
      replacement?: import('../plugin-archive-replacement.js').PluginArchiveReplacementConfirmation;
    }
  | {
      source: { kind: 'git'; url: string; marketplace?: PluginMarketplaceSelection };
    };

/** A discovered directory selection, not an archive digest or execution grant. */
export interface PluginMarketplaceSelection {
  sourceId: string;
  commit: string;
  path: string;
  pluginId: string;
  version: string;
}

export interface PluginManagerSetEnabledRequest {
  enabled: boolean;
  expectedRevision: number;
}

export interface PluginManagerUninstallRequest {
  expectedRevision: number;
}

/** Typed contribution write; intentionally not a seventh generic management operation. */
export interface PluginManagerConfigureRequest {
  expectedRevision: number;
  updates: Array<{ key: string; value: string | null }>;
}
