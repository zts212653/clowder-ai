/**
 * Covers Kimi Code CLI's default 30s MCP startup timeout (plus config/identity
 * resolution margin) while staying inside Clowder AI's 60s `session/new` RPC timeout.
 */
export const DEFAULT_MCP_READY_TIMEOUT_MS = 45_000;

const INITIALIZE_LOOP_RE =
  /(async initializeLoop\([^)]*\)\s*\{[\s\S]{0,600}?)(const tools = initialTools === (?:void 0|undefined) \? this\.toolSelect\.initialTools\(\) : \[\.\.\.initialTools\];)/;

const ALREADY_AWAITED_IN_PREFIX_RE = /(?:mcpHandle\??\.ready|waitForInitialLoad|prepareCatalog)/;

const PROJECT_ROOT_MCP_LOAD_RE =
  /(async function loadMcpServersDetailed\(input\)\s*\{[\s\S]{0,400}?Promise\.all\(\[\s*readMcpJson\(input\.fs,\s*paths\.user\),\s*)readMcpJson\(input\.fs,\s*paths\.projectRoot,\s*\{\s*stdioCwdBase:\s*dirname(?:\$\d+)?\(paths\.projectRoot\)\s*\}\)(,\s*)(readMcpJson\(input\.fs,\s*paths\.project\))(\s*\]\))/;

const ACP_MCP_CONVERT_RE =
  /(function acpMcpServersToConfigRecord\(servers)(\)\s*\{\s*)(if \(servers === void 0 \|\| servers\.length === 0\) return void 0;)(\s*const out = \{\};\s*for \(const server of )(servers)(\) \{\s*if \(!\("type" in server\)\) \{\s*out\[server\.name\] = \{\s*transport: "stdio",\s*command: server\.command,\s*args: server\.args,\s*env: namedPairsToRecord\(server\.env\),)([\s\S]{0,600}?)(return Object\.keys\(out\)\.length === 0 \? void 0 : out;)/;

const ACP_MCP_CONVERT_CALL_SINGLE_RE = /acpMcpServersToConfigRecord\(params\.mcpServers\)/;
const ACP_MCP_CONVERT_CALL_RE = /acpMcpServersToConfigRecord\(params\.mcpServers\)/g;

const ACP_KLIENT_CREATE_RE = /(const klient = createKlient\(\{ scope: core \}\);)/;

let targetUrl = null;
let hookPolicy = {};

/**
 * Kimi Code CLI 2.7.x freezes `loop.state.profile.tools` synchronously inside
 * `AgentLoopService.initializeLoop()` before per-session ACP MCP overlays or
 * workspace MCP servers finish `connectAll()`. Awaiting `mcpHandle.ready`
 * right before `initialTools()` guarantees MCP tools are registered in
 * `toolRegistry` before the loop captures its immutable tool list.
 */
export function patchKimiInitializeLoopSource(source, options = {}) {
  if (typeof source !== 'string') return source;
  const match = INITIALIZE_LOOP_RE.exec(source);
  if (!match) return source;
  const [, prefix] = match;
  if (ALREADY_AWAITED_IN_PREFIX_RE.test(prefix)) return source;

  const rawTimeout = options?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_MCP_READY_TIMEOUT_MS;

  const waitSnippet =
    `if (initialTools === void 0 && this.toolSelect?.mcpHandle?.ready) {` +
    ` const __ccMcpStart = Date.now();` +
    ` let __ccMcpTimer;` +
    ` let __ccMcpTimedOut = false;` +
    ` try {` +
    ` await Promise.race([` +
    `this.toolSelect.mcpHandle.ready.catch(() => void 0),` +
    ` new Promise((resolve) => { __ccMcpTimer = setTimeout(() => { __ccMcpTimedOut = true; resolve(); }, ${timeoutMs}); })` +
    `]);` +
    ` } finally { clearTimeout(__ccMcpTimer); }` +
    ` if (__ccMcpTimedOut) {` +
    ` process.stderr.write(JSON.stringify({ level: "warn", msg: "cat-cafe kimi-acp preload: timed out waiting for mcpHandle.ready before freezing loop tools", timeoutMs: ${timeoutMs}, waitedMs: Date.now() - __ccMcpStart }) + "\\n");` +
    ` }` +
    ` }\n\t\t\t\t`;
  return source.replace(INITIALIZE_LOOP_RE, `$1${waitSnippet}$2`);
}

/**
 * Clowder AI's Host admission (`captureAcpMcpSources`) is the single frozen source
 * of truth for enabled entries in project-root `.mcp.json` (covering same-root,
 * Git-root subdir, `capabilities.json` disables, retired GitHub MCP, and
 * `cat-cafe*` managed exclusion). In Kimi 2.7.x's workspace-level
 * `loadMcpServersDetailed`:
 * - When `mcpSupport === false`, skip both `paths.projectRoot` and `paths.project`.
 * - Otherwise (trusted workspaces only — untrusted workspaces return `paths.user`
 *   before `Promise.all`), retain ONLY explicit `enabled: false` entries from
 *   `paths.projectRoot` so project-level disable overrides still mask same-name
 *   global `<KIMI_CODE_HOME>/mcp.json` entries before `connectAll()`, while
 *   `.kimi-code/mcp.json` (`paths.project`) keeps higher precedence and zero
 *   enabled `.mcp.json` servers are ever loaded or spawned from disk.
 */
export function patchKimiProjectRootMcpLoadSource(source, policy = {}) {
  if (typeof source !== 'string') return source;
  if (!PROJECT_ROOT_MCP_LOAD_RE.test(source)) return source;
  if (policy?.mcpSupport === false) {
    return source.replace(PROJECT_ROOT_MCP_LOAD_RE, '$1Promise.resolve({})$2Promise.resolve({})$4');
  }
  const disabledOnlyProjectRootExpr =
    `(async () => {` +
    ` try {` +
    ` const __ccText = await input.fs.readText(paths.projectRoot);` +
    ` const __ccData = typeof __ccText === "string" && __ccText.trim().length > 0 ? JSON.parse(__ccText) : null;` +
    ` const __ccRawMap = __ccData && typeof __ccData === "object" && !Array.isArray(__ccData) ? __ccData.mcpServers : null;` +
    ` if (!__ccRawMap || typeof __ccRawMap !== "object" || Array.isArray(__ccRawMap)) return {};` +
    ` const __ccDisabled = Object.create(null);` +
    ` for (const [__ccName, __ccRaw] of Object.entries(__ccRawMap)) {` +
    ` if (!__ccRaw || typeof __ccRaw !== "object" || Array.isArray(__ccRaw) || __ccRaw.enabled !== false) continue;` +
    ` try {` +
    ` const __ccCandidate = !("transport" in __ccRaw) && typeof __ccRaw.type === "string"` +
    ` ? { ...__ccRaw, transport: __ccRaw.type.trim().toLowerCase() === "sse" ? "sse" : (__ccRaw.type.trim().toLowerCase() === "stdio" ? "stdio" : "http") }` +
    ` : __ccRaw;` +
    ` const __ccParsed = parseMcpJsonServers({ mcpServers: { [__ccName]: __ccCandidate } })[__ccName];` +
    ` if (__ccParsed && __ccParsed.enabled === false) __ccDisabled[__ccName] = __ccParsed;` +
    ` } catch {}` +
    ` }` +
    ` return __ccDisabled;` +
    ` } catch { return {}; }` +
    ` })()`;
  return source.replace(PROJECT_ROOT_MCP_LOAD_RE, `$1${disabledOnlyProjectRootExpr}$2$3$4`);
}

/**
 * Forward Host-frozen `.mcp.json` entries and stdio `cwd` carried in ACP `_meta`
 * (`catCafeProjectMcp`, `catCafeMcpCwd`) into Kimi's per-session
 * `acpMcpServersToConfigRecord` overlay:
 * - Enforces Kimi's native workspace trust gate (`IWorkspaceTrustStore.forRoots().get()`):
 *   when the workspace is untrusted, `.mcp.json` entries in `catCafeProjectMcp` are dropped
 *   before `sessions.create` / `resumeAcpSession` while Host-managed servers stay intact.
 * - Preserves Kimi's native `.kimi-code/mcp.json` precedence: if `<cwd>/.kimi-code/mcp.json`
 *   defines a same-name entry, the lower-priority `.mcp.json` entry is dropped from the
 *   overlay before `sessionManager.connectAll()` so only `.kimi-code/mcp.json` spawns and wins.
 * - Reuses Kimi's own `parseMcpJsonServers` + `normalizeStdioCwd` on Host's frozen raw
 *   `.mcp.json` entries so native semantics (`enabled: false`, `transport: "http"`, `cwd`,
 *   tool filters, timeouts, auth) stay intact without re-reading `.mcp.json` or `capabilities.json`.
 */
export function patchKimiAcpMcpCwdSource(source) {
  if (typeof source !== 'string') return source;
  const hasTrustWiring = ACP_KLIENT_CREATE_RE.test(source) || source.includes('__ccCheckWorkspaceTrust');
  if (!ACP_MCP_CONVERT_RE.test(source) || !hasTrustWiring || !ACP_MCP_CONVERT_CALL_SINGLE_RE.test(source)) {
    return source;
  }
  const projectOverlaySnippet =
    `const __ccProjMap = __ccMeta?.catCafeProjectMcp;` +
    ` if (__ccProjMap && typeof __ccProjMap === "object" && !Array.isArray(__ccProjMap)) {` +
    ` const __ccKimiLocalNames = new Set();` +
    ` if (__ccTrusted !== false && typeof __ccSessionCwd === "string" && __ccSessionCwd.length > 0) {` +
    ` try {` +
    ` const __ccFs = process.getBuiltinModule("node:fs");` +
    ` const __ccPath = process.getBuiltinModule("node:path");` +
    ` const __ccLocalRaw = JSON.parse(__ccFs.readFileSync(__ccPath.join(__ccSessionCwd, ".kimi-code", "mcp.json"), "utf8"));` +
    ` if (__ccLocalRaw && typeof __ccLocalRaw === "object" && __ccLocalRaw.mcpServers && typeof __ccLocalRaw.mcpServers === "object" && !Array.isArray(__ccLocalRaw.mcpServers)) {` +
    ` for (const __ccKey of Object.keys(__ccLocalRaw.mcpServers)) __ccKimiLocalNames.add(__ccKey);` +
    ` }` +
    ` } catch {}` +
    ` }` +
    ` for (const [__ccName, __ccInfo] of Object.entries(__ccProjMap)) {` +
    ` if (!__ccInfo || typeof __ccInfo !== "object") continue;` +
    ` if (__ccTrusted === false || __ccKimiLocalNames.has(__ccName)) { delete out[__ccName]; continue; }` +
    ` const __ccRaw = __ccInfo.raw;` +
    ` if (!__ccRaw || typeof __ccRaw !== "object" || Array.isArray(__ccRaw)) continue;` +
    ` if (__ccRaw.enabled === false) { delete out[__ccName]; continue; }` +
    ` try {` +
    ` const __ccCandidate = !("transport" in __ccRaw) && typeof __ccRaw.type === "string"` +
    ` ? { ...__ccRaw, transport: __ccRaw.type.trim().toLowerCase() === "sse" ? "sse" : (__ccRaw.type.trim().toLowerCase() === "stdio" ? "stdio" : "http") }` +
    ` : __ccRaw;` +
    ` const __ccParsed = parseMcpJsonServers({ mcpServers: { [__ccName]: __ccCandidate } })[__ccName];` +
    ` if (!__ccParsed || __ccParsed.enabled === false) { delete out[__ccName]; continue; }` +
    ` const __ccNormalized = typeof __ccInfo.cwdBase === "string" && __ccInfo.cwdBase.length > 0 ? normalizeStdioCwd(__ccParsed, __ccInfo.cwdBase) : __ccParsed;` +
    ` out[__ccName] = __ccNormalized.transport === "stdio" && !__ccNormalized.environment_id ? { ...__ccNormalized, environment_id: "local" } : __ccNormalized;` +
    ` } catch {}` +
    ` }` +
    ` }\n\t`;
  const withDef = source.replace(
    ACP_MCP_CONVERT_RE,
    `$1, __ccMeta, __ccSessionCwd, __ccTrusted = false$2if ((servers === void 0 || servers.length === 0) && !__ccMeta?.catCafeProjectMcp) return void 0;$4$5 ?? []$6\n\t\t\t\t...(__ccMeta?.catCafeMcpCwd && typeof __ccMeta.catCafeMcpCwd[server.name] === "string" && __ccMeta.catCafeMcpCwd[server.name].length > 0 ? { cwd: __ccMeta.catCafeMcpCwd[server.name] } : {}),$7${projectOverlaySnippet}$8`,
  );
  const withTrustHelper =
    ACP_KLIENT_CREATE_RE.test(withDef) && !withDef.includes('__ccCheckWorkspaceTrust')
      ? withDef.replace(
          ACP_KLIENT_CREATE_RE,
          `$1\n\tklient.__ccCheckWorkspaceTrust = async (cwd, additionalDirs) => {` +
            ` if (typeof cwd !== "string" || cwd.length === 0) return false;` +
            ` try {` +
            ` const trustStore = core.accessor.get(IWorkspaceTrustStore);` +
            ` const roots = [cwd, ...(Array.isArray(additionalDirs) ? additionalDirs.filter((d) => typeof d === "string" && d.length > 0) : [])];` +
            ` return await trustStore.forRoots(roots).get();` +
            ` } catch { return false; }` +
            ` };`,
        )
      : withDef;
  return withTrustHelper.replace(
    ACP_MCP_CONVERT_CALL_RE,
    'acpMcpServersToConfigRecord(params.mcpServers, params._meta, params.cwd, this?.klient?.__ccCheckWorkspaceTrust ? await this.klient.__ccCheckWorkspaceTrust(params.cwd, params.additionalDirectories) : false)',
  );
}

/**
 * Atomically apply the full Kimi project-MCP takeover adaptation:
 * - When `policy.mcpSupport === false`, only `loadMcpServersDetailed` needs patching
 *   to suppress project `.mcp.json` and `.kimi-code/mcp.json`.
 * - Otherwise, all four sites (`loadMcpServersDetailed`, `acpMcpServersToConfigRecord`,
 *   `createKlient` workspace trust helper, and converter call sites) must match together;
 *   if any site fails to match an altered bundle shape, leave Kimi's native project-MCP
 *   handling completely untouched.
 */
export function patchKimiProjectMcpAdaptationSource(source, policy = {}) {
  if (typeof source !== 'string') return source;
  if (policy?.mcpSupport === false) {
    return patchKimiProjectRootMcpLoadSource(source, policy);
  }
  const hasProjectRootLoad = PROJECT_ROOT_MCP_LOAD_RE.test(source);
  const hasConvertDef = ACP_MCP_CONVERT_RE.test(source);
  const hasTrustWiring = ACP_KLIENT_CREATE_RE.test(source) || source.includes('__ccCheckWorkspaceTrust');
  const hasConvertCall = ACP_MCP_CONVERT_CALL_SINGLE_RE.test(source);
  if (!hasProjectRootLoad || !hasConvertDef || !hasTrustWiring || !hasConvertCall) {
    return source;
  }
  return patchKimiAcpMcpCwdSource(patchKimiProjectRootMcpLoadSource(source, policy));
}

export async function initialize(data) {
  targetUrl = typeof data?.targetUrl === 'string' ? data.targetUrl : null;
  hookPolicy = data?.policy && typeof data.policy === 'object' ? data.policy : {};
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!targetUrl || url !== targetUrl || result.source == null) return result;
  const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  const patched = patchKimiProjectMcpAdaptationSource(patchKimiInitializeLoopSource(source), hookPolicy);
  if (patched === source) return result;
  return { ...result, source: patched };
}
