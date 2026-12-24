import { req } from "./client.ts";

export interface DetectedBrowserInfo {
  id: string;
  name: string;
  extensionsUrl: string;
  running: boolean;
  isDefault: boolean;
}

export interface BrowserOpenResult {
  browserId?: string;
  browserName?: string;
  extensionsUrl?: string;
  openedExtensionsPage: boolean;
  activatedBrowser: boolean;
  copiedUrl: boolean;
  revealedFolder: boolean;
  fallbackReason?: string;
}

export interface BrowserStatus {
  connected: boolean;
  embeddedConnected?: boolean;
  extensionConnected?: boolean;
  browsers: {
    id: string;
    browser: string;
    kind?: "embedded" | "extension" | string;
    version: string;
    managedCount: number;
    connectedAt: string;
  }[];
  detectedBrowsers?: DetectedBrowserInfo[];
  managedCount: number;
  activeSessions: number;
  extensionId: string;
  extensionVersion: string;
  extensionDir: string;
  extensionWritten: boolean;
  config: {
    idleTimeoutSec: number;
    maxTabsPerSession: number;
  };
  binPath: string;
  serverUrl: string;
}

export interface WebSearchAPIItem {
  id?: string;
  vendor: string;
  key?: string;
  url?: string;
  off?: boolean;
}

export interface WebSearchConfig {
  defaultCount: number;
  codexEnabled: boolean;
  contextDevEnabled: boolean;
  youFreeEnabled: boolean;
  apis: WebSearchAPIItem[];
  order?: string[];
}

export interface WebSearchStatus {
  ready: boolean;
  activeBackend: string;
  backends: string[];
  codexDetected: boolean;
  codexAccount?: string;
  config: WebSearchConfig;
  binPath: string;
}

export interface WebSearchTestResult {
  query: string;
  source: string;
  elapsedMs: number;
  results: { title: string; url: string; snippet: string }[];
}

export type MemoryScope = "global" | "project" | "agent";
export type MemoryKind =
  | "profile" | "preference" | "rule" | "reference"
  | "fact" | "procedure" | "episode";

export interface MemoryConfig {
  enabled: boolean;
  dreamEnabled: boolean;
  dreamIntervalMinutes: number;
  agentId: string;
}

export interface MemoryStatus { config: MemoryConfig; }

export interface MemoryItem { id: string; scope: string; kind: string; text: string; projectId: string; agentId: string; updatedAt: string; }

export interface MemoryCreateRequest { text: string; kind: MemoryKind; scope: MemoryScope; projectId: string; agentId: string; }

export interface MemoryItemsResponse { items: MemoryItem[]; }

export interface MemoryDreamRun {
  id: string;
  createdAt: string;
  summary: string;
  rolledBack: boolean;
  reason?: string;
  scope?: string;
  owner?: string;
  changeCount?: number;
  restorableCount?: number;
  preview?: string;
  previewHidden?: boolean;
}

export interface MemoryDreamRef {
  id: string;
  kind: string;
  text: string;
}

export interface MemoryDreamChange {
  action: string;
  before?: MemoryDreamRef;
  after: { archived: string };
  related?: MemoryDreamRef;
  restorable: boolean;
  unavailable?: "forgotten" | "missing" | string;
  relatedUnavailable?: "forgotten" | string;
}

export interface MemoryDreamDetail {
  id: string;
  createdAt: string;
  reason?: string;
  scope?: string;
  owner?: string;
  summary: string;
  changeCount: number;
  rolledBack: boolean;
  changes: MemoryDreamChange[];
}

export interface MemoryDreamRollbackResult {
  restored: number;
  skipped: number;
  rolledBack: boolean;
}

export interface MemoryDreamsResponse { runs: MemoryDreamRun[]; }

export interface LibraryTargetInfo {
  appliedMcp?: string[];
  id: string;
  name: string;
  iconUrl?: string;
  installed: boolean;
  instructionsPath?: string;
  overridePath?: string;
  overrideExists?: boolean;
  mcpPath?: string;
  mcpFormat?: string;
  skillsDir?: string;
  sameAs?: string[];
  projectInstr?: string;
  projectSkills?: string;
  projectMcp?: string;
  canInstructions: boolean;
  canMcp: boolean;
  canSkills: boolean;
  ownInstrLines?: number;
  managedInstr?: boolean;
}

export interface LibraryInstrSet {
  id: string;
  name: string;
  on: boolean;
  agents: string[];
  picked: boolean;
  text: string;
  lines: number;
  builtin?: boolean;
}

export interface LibraryBuiltinInstrTemplate {
  id: string;
  name: string;
  nameEn?: string;
  summary: string;
  summaryEn?: string;
  defaultText: string;
  defaultTextEn?: string;
  defaultOn?: boolean;
}

export interface LibraryMCPServer {
  allAgents?: boolean;
  name: string;
  pluginId?: string;
  transport: "stdio" | "http" | "sse" | string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  agents: string[];
  startupTimeout?: number;
  callTimeout?: number;
  local?: boolean;
  disabled?: boolean;
  pausedAgents?: string[];
  note?: string;
  routeMode?: "router" | "direct" | string;
}

export interface LibraryMCPRouterServerInfo {
  toolCount: number;
  status?: "ready" | "error" | "idle" | string;
  lastError?: string;
  updatedAt?: string;
}

export interface LibraryMCPRouterView {
  enabled: boolean;
  entryName: string;
  agents?: Record<string, "ondemand" | "passthrough" | "direct" | string>;
  nativeLazy?: Record<string, boolean>;
  serverTools?: Record<string, LibraryMCPRouterServerInfo>;
}

export interface LibraryDiscoveredMCP {
  name: string;
  agentId: string;
  agentName: string;
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  parseIncomplete?: boolean;
}

export interface LibraryBuiltinMCPResidual {
  name: string;
  agents: string[];
  stalePath?: boolean;
  sampleCommand?: string;
}

export interface LibraryDiscoveredMCPVariant {
  id: string;
  agents: string[];
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  envSummary?: Record<string, string>;
  headerKeys?: string[];
  headerSummary?: Record<string, string>;
  parseIncomplete?: boolean;
  sameAsLibrary?: boolean;
}

export interface LibraryDiscoveredMCPGroup {
  name: string;
  transport: string;
  agents: string[];
  hasDiff?: boolean;
  parseIncomplete?: boolean;
  inLibrary?: boolean;
  variants: LibraryDiscoveredMCPVariant[];
}

export interface LibraryMCPCleanupResult {
  name: string;
  removed?: string[];
  failed?: Record<string, string>;
  backupPaths?: string[];
  sync: LibrarySyncResult;
}

export interface LibraryMCPTakeoverResult {
  name: string;
  agents?: string[];
  failed?: Record<string, string>;
  backupPaths?: string[];
  sync: LibrarySyncResult;
}

export interface LibraryMCPDisableVerify {
  agent: string;
  kind: string;
  path: string;
  observedAfter: boolean;
}

export interface LibraryMCPDisableResult {
  name: string;
  agents?: string[];
  failed?: Record<string, string>;
  backupPaths?: string[];
  verifications?: LibraryMCPDisableVerify[];
  configFingerprint?: string;
  sync: LibrarySyncResult;
}

export interface LibrarySkill {
  allAgents?: boolean;
  name: string;
  description: string;
  agents: string[];
  source?: string;
  path: string;
  hasSkillMd: boolean;
  updatedAt?: string;
}

export interface LibraryDiscoveredSkillVariant {
  id: string;
  agents: string[];
  description?: string;
  hasSkillMd: boolean;
  fileCount: number;
  totalBytes: number;
  compareIncomplete?: boolean;
  sameAsLibrary?: boolean;
}

export interface LibraryDiscoveredSkillGroup {
  name: string;
  agents: string[];
  hasDiff?: boolean;
  compareIncomplete?: boolean;
  inLibrary?: boolean;
  variants: LibraryDiscoveredSkillVariant[];
}

export interface LibraryDiscoveredSkillPreview {
  name: string;
  agent: string;
  variantId: string;
  content: string;
  hasSkillMd: boolean;
  truncated?: boolean;
  files: string[];
}

export interface LibrarySkillTakeoverResult {
  name: string;
  backupDir?: string;
  agents?: string[];
  failed?: Record<string, string>;
  sync: LibrarySyncResult;
}

export interface LibraryProject {
  dir: string;
  name: string;
  exists: boolean;
  inGit: boolean;
  copy?: boolean;
  instr: string;
  instrAgents: string[];
  skills: Record<string, string[]>;
  servers: Record<string, string[]>;
  placedCount: number;
}

export interface LibraryProblem {
  scope: string;
  kind: string;
  item?: string;
  code?: string;
  path?: string;
  agents?: string[];
  error: string;
}

export interface LibrarySkillBackup {
  agent: string;
  agents?: string[];
  path: string;
}

export type LibrarySkillConflictAction = "takeover" | "stop";

export interface LibrarySkillConflictItem {
  name: string;
  agents: string[];
}

export interface LibrarySkillConflictResolution {
  name: string;
  agents: string[];
  status: "ok" | "failed" | "skipped" | string;
  error?: string;
}

export interface LibraryResolveSkillConflictsResponse extends LibraryMutationResponse {
  backups?: LibrarySkillBackup[];
  results?: LibrarySkillConflictResolution[];
}

export interface LibrarySyncResult {
  syncedAt: string;
  changed: number;
  problems?: LibraryProblem[];
}

export interface LibraryMcpObservationSource {
  agentId: string;
  agents: string[];
  configPaths: string[];
  fingerprint: string;
  parseIncomplete?: boolean;
  different?: boolean;
}

export interface LibraryMcpObservation {
  name: string;
  inLibrary: boolean;
  builtin?: boolean;
  disabled: boolean;
  local?: boolean;
  states: string[];
  agents?: string[];
  libraryHash?: string;
  configPath?: string;
  parseIncomplete?: boolean;
  sources?: LibraryMcpObservationSource[];
}

export interface LibraryViewData {
  mcpObservations?: LibraryMcpObservation[];
  dir: string;
  skillMode: "link" | "copy" | string;
  targets: LibraryTargetInfo[];
  instrAgents: string[];
  instrExtras?: Record<string, string>;
  instrSets: LibraryInstrSet[];
  builtinInstrTemplates?: LibraryBuiltinInstrTemplate[];
  mcp: LibraryMCPServer[];
  mcpRouter?: LibraryMCPRouterView;
  discoveredMcp?: LibraryDiscoveredMCP[];
  discoveredMcpGroups?: LibraryDiscoveredMCPGroup[];
  builtinMcpResiduals?: LibraryBuiltinMCPResidual[];
  skills: LibrarySkill[];
  discoveredSkillGroups?: LibraryDiscoveredSkillGroup[];
  projects: LibraryProject[];
  magpieDir?: string;
  magpieDetected: boolean;
  problems?: LibraryProblem[];
}

export interface LibraryMutationResponse {
  sync: LibrarySyncResult;
  view: LibraryViewData;
}

export interface LibraryImportMagpieResult {
  sourceDir: string;
  dryRun: boolean;
  setsImported: number;
  mcpImported: number;
  skillsImported: number;
  projectsImported: number;
  skipped?: string[];
  sync?: LibrarySyncResult;
}


export const libraryApi = {
  // Library (Instructions, Skills, MCP & Project-level Overrides)
  getLibrary: () => req<LibraryViewData>("/api/v1/library"),
  syncLibrary: () => req<LibraryMutationResponse>("/api/v1/library/sync", { method: "POST" }),
  importMagpieLibrary: (body: { sourceDir?: string; dryRun?: boolean; takeover?: boolean }) =>
    req<{ result: LibraryImportMagpieResult; view: LibraryViewData }>(
      "/api/v1/library/import-magpie",
      { method: "POST", body: JSON.stringify(body) },
    ),
  setLibraryInstrAgents: (agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/instructions/agents", {
      method: "PUT",
      body: JSON.stringify({ agents }),
    }),
  createLibraryInstrSet: (body: { name: string; text: string; agents?: string[]; on?: boolean }) =>
    req<LibraryMutationResponse & { set: LibraryInstrSet }>("/api/v1/library/instructions/sets", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateLibraryInstrSet: (
    id: string,
    body: { name?: string; text?: string; on?: boolean; agents?: string[]; picked?: boolean },
  ) =>
    req<LibraryMutationResponse>(`/api/v1/library/instructions/sets/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteLibraryInstrSet: (id: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/instructions/sets/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  restoreLibraryBuiltinInstrSet: (id: string) =>
    req<LibraryMutationResponse & { set: LibraryInstrSet }>(
      `/api/v1/library/instructions/presets/${encodeURIComponent(id)}/restore`,
      { method: "POST" },
    ),
  getLibraryMCP: (name: string) =>
    req<LibraryMCPServer>(`/api/v1/library/mcp/${encodeURIComponent(name)}`),
  upsertLibraryMCP: (srv: LibraryMCPServer) =>
    req<LibraryMutationResponse>("/api/v1/library/mcp", {
      method: "POST",
      body: JSON.stringify(srv),
    }),
  setLibraryMCPAgents: (name: string, agents: string[], allAgents = false) =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}/agents`, {
      method: "POST",
      body: JSON.stringify({ agents, allAgents }),
    }),
  toggleLibraryMCP: (name: string, enabled: boolean) =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  deleteLibraryMCP: (name: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  cleanupBuiltinMCPResidual: (name: string) =>
    req<LibraryMutationResponse & { result: LibraryMCPCleanupResult }>(
      `/api/v1/library/mcp/residuals/${encodeURIComponent(name)}/cleanup`,
      { method: "POST" },
    ),
  takeoverDiscoveredMCP: (name: string, sourceAgentId: string, agents: string[], variantId?: string) =>
    req<LibraryMutationResponse & { result: LibraryMCPTakeoverResult }>(
      `/api/v1/library/mcp/discovered/${encodeURIComponent(name)}/takeover`,
      {
        method: "POST",
        body: JSON.stringify({ sourceAgentId, variantId: variantId ?? "", agents }),
      },
    ),
  disableExternalMCP: (name: string, agentId: string, fingerprint: string) =>
    req<LibraryMutationResponse & { result: LibraryMCPDisableResult }>(
      `/api/v1/library/mcp/external/${encodeURIComponent(name)}/disable`,
      {
        method: "POST",
        body: JSON.stringify({ agentId, fingerprint }),
      },
    ),
  setLibraryMCPRouter: (enabled: boolean) =>
    req<LibraryMutationResponse>("/api/v1/library/mcp/router", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  setLibraryMCPRouteMode: (name: string, routeMode: "router" | "direct") =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/${encodeURIComponent(name)}/route`, {
      method: "PUT",
      body: JSON.stringify({ routeMode }),
    }),
  setLibraryMCPRouterAgentMode: (agentId: string, mode: "ondemand" | "passthrough" | "direct" | "") =>
    req<LibraryMutationResponse>(`/api/v1/library/mcp/router/agents/${encodeURIComponent(agentId)}`, {
      method: "PUT",
      body: JSON.stringify({ mode }),
    }),
  resetLibraryMCPRouterAgents: () =>
    req<LibraryMutationResponse>("/api/v1/library/mcp/router/agents/reset", {
      method: "POST",
    }),
  refreshLibraryMCPRouter: () =>
    req<{ view: LibraryViewData }>("/api/v1/library/mcp/router/refresh", {
      method: "POST",
    }),
  importLibrarySkills: (
    source: string,
    agents: string[],
    allAgents = false,
    replaceNames?: string[],
  ) =>
    req<LibraryMutationResponse & { imported: LibrarySkill[] }>("/api/v1/library/skills/import", {
      method: "POST",
      body: JSON.stringify({
        source,
        agents,
        allAgents,
        ...(replaceNames && replaceNames.length > 0 ? { replaceNames } : {}),
      }),
    }),
  takeoverLibrarySkill: (name: string, agents: string[]) =>
    req<LibraryMutationResponse & { backups?: LibrarySkillBackup[] }>(
      `/api/v1/library/skills/${encodeURIComponent(name)}/takeover`,
      {
        method: "POST",
        body: JSON.stringify({ agents }),
      },
    ),
  resolveLibrarySkillConflicts: (
    action: LibrarySkillConflictAction,
    items: LibrarySkillConflictItem[],
  ) =>
    req<LibraryResolveSkillConflictsResponse>("/api/v1/library/skills/resolve-conflicts", {
      method: "POST",
      body: JSON.stringify({ action, items }),
    }),
  setLibrarySkillAgents: (name: string, agents: string[], allAgents = false) =>
    req<LibraryMutationResponse>(`/api/v1/library/skills/${encodeURIComponent(name)}/agents`, {
      method: "POST",
      body: JSON.stringify({ agents, allAgents }),
    }),
  setLibrarySkillMode: (mode: "link" | "copy") =>
    req<LibraryMutationResponse>("/api/v1/library/skills/mode", {
      method: "PUT",
      body: JSON.stringify({ mode }),
    }),
  deleteLibrarySkill: (name: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/skills/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  getLibrarySkillContent: (name: string) =>
    req<{ name: string; content: string }>(
      `/api/v1/library/skills/${encodeURIComponent(name)}/content`,
    ),
  previewDiscoveredSkill: (name: string, agent: string, variantId: string) =>
    req<LibraryDiscoveredSkillPreview>(
      `/api/v1/library/skills/discovered/${encodeURIComponent(name)}/preview?agent=${encodeURIComponent(agent)}&variantId=${encodeURIComponent(variantId)}`,
    ),
  takeoverDiscoveredSkill: (name: string, sourceAgent: string, variantId: string, targetAgents: string[]) =>
    req<LibraryMutationResponse & { result: LibrarySkillTakeoverResult }>(
      `/api/v1/library/skills/discovered/${encodeURIComponent(name)}/takeover`,
      {
        method: "POST",
        body: JSON.stringify({ sourceAgent, variantId, targetAgents }),
      },
    ),
  addLibraryProject: (dir: string) =>
    req<LibraryMutationResponse>("/api/v1/library/projects", {
      method: "POST",
      body: JSON.stringify({ dir }),
    }),
  deleteLibraryProject: (dir: string) =>
    req<LibraryMutationResponse>(`/api/v1/library/projects?dir=${encodeURIComponent(dir)}`, {
      method: "DELETE",
    }),
  setLibraryProjectInstr: (dir: string, instr: string, agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/projects/instructions", {
      method: "PUT",
      body: JSON.stringify({ dir, instr, agents }),
    }),
  setLibraryProjectSkill: (dir: string, skill: string, agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/projects/skills", {
      method: "PUT",
      body: JSON.stringify({ dir, skill, agents }),
    }),
  setLibraryProjectMCP: (dir: string, server: string, agents: string[]) =>
    req<LibraryMutationResponse>("/api/v1/library/projects/mcp", {
      method: "PUT",
      body: JSON.stringify({ dir, server, agents }),
    }),

  // Built-in Clowder Browser MCP & Chrome extension
  getBrowserStatus: () => req<BrowserStatus>("/api/v1/browser/status"),
  installBrowserExtension: () =>
    req<BrowserStatus>("/api/v1/browser/install", { method: "POST", body: JSON.stringify({}) }),
  cleanBrowserTabs: () =>
    req<{ closed: number; status: BrowserStatus }>("/api/v1/browser/clean", { method: "POST" }),
  updateBrowserConfig: (cfg: { idleTimeoutSec: number; maxTabsPerSession: number }) =>
    req<BrowserStatus>("/api/v1/browser/config", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  enableBrowserMCP: (
    openGuide = true,
    opts?: { browserId?: string; browserHint?: string },
  ) =>
    req<
      LibraryMutationResponse & {
        status: BrowserStatus;
        launchedChrome?: boolean;
        openResult?: BrowserOpenResult;
      }
    >("/api/v1/browser/enable-mcp", {
      method: "POST",
      body: JSON.stringify({ openGuide, ...opts }),
    }),
  uninstallBrowserMCP: (opts: {
    removeFolder: boolean;
    openChrome: boolean;
    browserId?: string;
    browserHint?: string;
  }) =>
    req<
      LibraryMutationResponse & {
        status: BrowserStatus;
        closedTabs: number;
        folderRemoved: boolean;
        folderRemoveError?: string;
        launchedChrome: boolean;
        openResult?: BrowserOpenResult;
      }
    >("/api/v1/browser/uninstall", {
      method: "POST",
      body: JSON.stringify(opts),
    }),
  openBrowserChrome: (opts: {
    focusExtension?: boolean;
    revealFolder?: boolean;
    openBrowser?: boolean;
    activateOnFallback?: boolean;
    browserId?: string;
    browserHint?: string;
  }) =>
    req<{ ok: boolean; status: BrowserStatus; openResult?: BrowserOpenResult }>(
      "/api/v1/browser/open-chrome",
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    ),

  // Built-in Clowder Web Search MCP (keyless Codex + Context.dev / You.com)
  getWebSearchStatus: () => req<WebSearchStatus>("/api/v1/web-search/status"),
  updateWebSearchConfig: (cfg: WebSearchConfig) =>
    req<WebSearchStatus>("/api/v1/web-search/config", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  testWebSearch: (query: string, count = 3, sourceId?: string) =>
    req<WebSearchTestResult>("/api/v1/web-search/test", {
      method: "POST",
      body: JSON.stringify({ query, count, ...(sourceId ? { sourceId } : {}) }),
    }),
  enableWebSearchMCP: () =>
    req<LibraryMutationResponse & { status: WebSearchStatus }>("/api/v1/web-search/enable-mcp", {
      method: "POST",
    }),
  uninstallWebSearchMCP: (resetConfig = false) =>
    req<LibraryMutationResponse & { status: WebSearchStatus }>("/api/v1/web-search/uninstall", {
      method: "POST",
      body: JSON.stringify({ resetConfig }),
    }),

  // Built-in Clowder Memory
  getMemoryStatus: () => req<MemoryStatus>("/api/v1/memory/status"),
  updateMemoryConfig: (cfg: MemoryConfig) =>
    req<MemoryStatus>("/api/v1/memory/config", { method: "PUT", body: JSON.stringify(cfg) }),
  setMemoryMCP: (enabled: boolean) =>
    req<LibraryMutationResponse>("/api/v1/memory/mcp", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  setArtifactsMCP: (enabled: boolean) =>
    req<LibraryMutationResponse>("/api/v1/artifacts/mcp", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  listMemoryItems: (q?: string, scope?: MemoryScope | "") => {
    const params = new URLSearchParams(), query = (q ?? "").trim();
    if (query) params.set("q", query);
    if (scope) params.set("scope", scope);
    return req<MemoryItemsResponse>(`/api/v1/memory/items${params.size ? `?${params}` : ""}`);
  },
  createMemoryItem: (body: MemoryCreateRequest) =>
    req<{ ok: boolean }>("/api/v1/memory/items", { method: "POST", body: JSON.stringify(body) }),
  updateMemoryItem: (id: string, body: { text: string; kind: MemoryKind }) =>
    req<{ ok: boolean }>(`/api/v1/memory/items/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(body) }),
  deleteMemoryItem: (id: string) =>
    req<{ ok: boolean }>(`/api/v1/memory/items/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listMemoryDreams: () => req<MemoryDreamsResponse>("/api/v1/memory/dreams"),
  getMemoryDreamDetail: (id: string, signal?: AbortSignal) =>
    req<MemoryDreamDetail>(`/api/v1/memory/dreams/${encodeURIComponent(id)}`, signal ? { signal } : undefined),
  runMemoryDream: () => req<{ ok: boolean }>("/api/v1/memory/dreams", { method: "POST" }),
  rollbackMemoryDream: (id: string) =>
    req<MemoryDreamRollbackResult>(`/api/v1/memory/dreams/${encodeURIComponent(id)}/rollback`, { method: "POST" }),
};
