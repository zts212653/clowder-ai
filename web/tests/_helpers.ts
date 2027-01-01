import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, Approval, Message, Project, Topic } from "../src/lib/api.ts";

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? "p1",
    name: overrides.name ?? "clowder",
    path: overrides.path ?? "/workspace/clowder",
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

export function makeTopic(overrides: Partial<Topic> = {}): Topic {
  const updatedAt = overrides.updatedAt ?? "2026-12-20T00:00:00Z";
  return {
    id: overrides.id ?? "t1",
    title: overrides.title ?? "Topic",
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    lastReadSeq: overrides.lastReadSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    leadAgentId: overrides.leadAgentId ?? "",
    projects: overrides.projects ?? [],
    preferredAgentIds: overrides.preferredAgentIds ?? [],
    pinned: overrides.pinned ?? false,
    sortOrder: overrides.sortOrder ?? 0,
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? updatedAt,
    updatedAt,
    lastActivityAt: overrides.lastActivityAt ?? updatedAt,
    ...overrides,
  };
}

export function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? "claude";
  const name = overrides.name ?? id;
  return {
    id,
    name,
    displayName: overrides.displayName ?? name,
    avatar: overrides.avatar ?? "",
    color: overrides.color ?? "#4A80F5",
    adapter: overrides.adapter ?? "claude",
    model: overrides.model ?? "",
    reasoningEffort: overrides.reasoningEffort ?? "",
    aliases: overrides.aliases ?? [],
    available: overrides.available ?? true,
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

export function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: overrides.id ?? "m1",
    topicId: overrides.topicId ?? "t1",
    seq: overrides.seq ?? 1,
    channel: overrides.channel ?? "public",
    senderType: overrides.senderType ?? "agent",
    agentId: overrides.agentId ?? "claude",
    content: overrides.content ?? "",
    status: overrides.status ?? "complete",
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

export function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: overrides.id ?? "apr-1",
    topicId: overrides.topicId ?? "t1",
    topicTitle: overrides.topicTitle ?? "Topic",
    agentId: overrides.agentId ?? "claude",
    agentName: overrides.agentName ?? "Claude",
    kind: overrides.kind ?? "action",
    actionType: overrides.actionType ?? "schedule.create",
    actionLabel: overrides.actionLabel ?? "定时任务",
    title: overrides.title ?? "审批标题",
    allowNote: overrides.allowNote ?? true,
    status: overrides.status ?? "pending",
    execStatus: overrides.execStatus ?? "none",
    wakePolicy: overrides.wakePolicy ?? "always",
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

export function makeMemoryStorage(initial?: Record<string, string>): Storage & { dump(): Record<string, string> } {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    dump() {
      return Object.fromEntries(store.entries());
    },
  };
}

export class FakeEventSource {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readyState = 1;
  closed = false;
  onopen: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  private listeners = new Map<string, Set<(ev: { data: string }) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: { data: string }) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: { data: string }) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const fn of this.listeners.get(type) ?? []) fn({ data });
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  static reset(): void {
    FakeEventSource.instances = [];
  }
}

export function installGlobals(patch: Record<string, unknown>): () => void {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, { had: Object.prototype.hasOwnProperty.call(g, k), value: g[k] });
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  return () => {
    for (const [k, s] of saved.entries()) {
      if (s.had) g[k] = s.value;
      else delete g[k];
    }
  };
}

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const SSR_RUN_PREFIX = "?__ssr_run=";
const STYLE_SPECIFIER_RE = /\.(?:css|less|scss|sass|styl)(?:\?.*)?$/;
const ASSET_SPECIFIER_RE = /\.(?:svg|png|jpe?g|webp|gif|ico)(?:\?.*)?$/;
const EXT_CANDIDATES = ["", ".ts", ".tsx", ".mts", ".js", ".jsx"];
const INDEX_CANDIDATES = ["index.ts", "index.tsx", "index.js"];

let ssrHooksInstalled = false;
let ssrRunSeq = 0;
let cachedEsbuild: { transformSync: (input: string, opts: Record<string, unknown>) => { code: string } } | null = null;
const resolvedPathCache = new Map<string, string | null>();
const tsxTransformCache = new Map<string, string>();

function getEsbuild() {
  if (!cachedEsbuild) {
    const req = createRequire(import.meta.url);
    cachedEsbuild = createRequire(req.resolve("vite"))("esbuild") as typeof cachedEsbuild;
  }
  return cachedEsbuild!;
}

let esbuildInitialized = false;
function transformTsx(filePath: string, source: string): string {
  const esbuild = getEsbuild();
  const opts = {
    loader: filePath.endsWith(".tsx") ? "tsx" : "jsx",
    jsx: "automatic",
    target: "node22",
    format: "esm",
    sourcefile: filePath,
  };
  if (esbuildInitialized) return esbuild.transformSync(source, opts).code;
  // Keep esbuild's long-lived Go service single-threaded so concurrent test workers don't spawn N*CPU Go threads.
  esbuildInitialized = true;
  const prevGoMaxProcs = process.env.GOMAXPROCS;
  if (!prevGoMaxProcs) process.env.GOMAXPROCS = "1";
  try {
    return esbuild.transformSync(source, opts).code;
  } finally {
    if (!prevGoMaxProcs) delete process.env.GOMAXPROCS;
  }
}

function resolveLocalFile(basePath: string): string | null {
  const cached = resolvedPathCache.get(basePath);
  if (cached !== undefined) return cached;
  for (const ext of EXT_CANDIDATES) {
    const candidate = basePath + ext;
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      resolvedPathCache.set(basePath, candidate);
      return candidate;
    }
  }
  for (const indexName of INDEX_CANDIDATES) {
    const candidate = path.join(basePath, indexName);
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      resolvedPathCache.set(basePath, candidate);
      return candidate;
    }
  }
  resolvedPathCache.set(basePath, null);
  return null;
}

function ensureSSRHooks(): void {
  if (ssrHooksInstalled) return;
  ssrHooksInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentUrl = context.parentURL ?? "";
      const runIdx = parentUrl.indexOf(SSR_RUN_PREFIX);
      if (runIdx < 0) return nextResolve(specifier, context);
      const runTag = parentUrl.slice(runIdx);
      if (STYLE_SPECIFIER_RE.test(specifier)) {
        return { url: "data:text/javascript,export default '';", shortCircuit: true };
      }
      if (ASSET_SPECIFIER_RE.test(specifier)) {
        return { url: `data:text/javascript,export default ${JSON.stringify(specifier)};`, shortCircuit: true };
      }
      if (specifier.startsWith("/src/")) {
        const qIdx = specifier.indexOf("?");
        const clean = qIdx >= 0 ? specifier.slice(0, qIdx) : specifier;
        const resolved = resolveLocalFile(path.join(WEB_ROOT, clean.slice(1)));
        if (resolved) return { url: pathToFileURL(resolved).href + runTag, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && parentUrl.startsWith("file://")) {
        const parentFile = fileURLToPath(parentUrl.slice(0, runIdx));
        const qIdx = specifier.indexOf("?");
        const clean = qIdx >= 0 ? specifier.slice(0, qIdx) : specifier;
        const resolved = resolveLocalFile(path.resolve(path.dirname(parentFile), clean));
        if (resolved) return { url: pathToFileURL(resolved).href + runTag, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const runIdx = url.indexOf(SSR_RUN_PREFIX);
      if (runIdx >= 0 && url.startsWith("file://")) {
        const cleanUrl = url.slice(0, runIdx);
        const filePath = fileURLToPath(cleanUrl);
        if (filePath.endsWith(".tsx") || filePath.endsWith(".jsx")) {
          let code = tsxTransformCache.get(filePath);
          if (code === undefined) {
            code = transformTsx(filePath, fs.readFileSync(filePath, "utf8"));
            tsxTransformCache.set(filePath, code);
          }
          return { format: "module", source: code, shortCircuit: true };
        }
        if (filePath.endsWith(".ts") || filePath.endsWith(".mts")) {
          return nextLoad(cleanUrl, context);
        }
      }
      return nextLoad(url, context);
    },
  });
}

export interface SSRModuleLoader {
  // oxlint-disable-next-line typescript/no-explicit-any
  ssrLoadModule: (url: string) => Promise<Record<string, any>>;
}

export async function withViteSSR<T>(
  fn: (vite: SSRModuleLoader) => Promise<T>,
): Promise<T> {
  ensureSSRHooks();
  const runTag = `${SSR_RUN_PREFIX}${++ssrRunSeq}`;
  return await fn({
    ssrLoadModule: (url) => {
      const raw = url.startsWith("/src/")
        ? path.join(WEB_ROOT, url.slice(1))
        : path.resolve(import.meta.dirname, url);
      const resolved = resolveLocalFile(raw) ?? raw;
      return import(`${pathToFileURL(resolved).href}${runTag}`);
    },
  });
}

export function createMinimalReactDom(opts?: { getElementById?: (id: string) => unknown }) {
  const makeNode = (tag: string, nodeType = 1) => ({
    nodeType, nodeName: tag.toUpperCase(), tagName: tag.toUpperCase(),
    childNodes: [] as unknown[], parentNode: null as unknown, style: {},
    dataset: {} as Record<string, string>, scrollTop: 0, scrollHeight: 12000, clientHeight: 400,
    isConnected: true, ownerDocument: null as unknown,
    get firstChild() { return this.childNodes[0] ?? null; },
    appendChild(c: Record<string, unknown>) { c.parentNode = this; this.childNodes.push(c); return c; },
    removeChild(c: Record<string, unknown>) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; },
    insertBefore(c: Record<string, unknown>, ref: unknown) { c.parentNode = this; const i = this.childNodes.indexOf(ref); if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); return c; },
    addEventListener() {}, removeEventListener() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400, left: 0, right: 400, width: 400 }),
    scrollTo({ top }: { top?: number }) { if (typeof top === "number") this.scrollTop = top; },
  });
  const doc: Record<string, unknown> = {
    nodeType: 9, visibilityState: "visible", activeElement: null, defaultView: null as unknown,
    body: makeNode("body"),
    createElement: (tag: string) => { const n = makeNode(tag, 1); n.ownerDocument = doc; return n; },
    createTextNode: (v: string) => { const n = makeNode("#text", 3); (n as Record<string, unknown>).nodeValue = v; n.ownerDocument = doc; return n; },
    createComment: () => { const n = makeNode("#comment", 8); n.ownerDocument = doc; return n; },
    getElementById: opts?.getElementById ?? (() => null),
    addEventListener() {}, removeEventListener() {},
  };
  const win: Record<string, unknown> = {
    document: doc, location: { origin: "http://localhost", pathname: "/", search: "", hash: "" },
    localStorage: makeMemoryStorage(), HTMLIFrameElement: class {},
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {}, performance, Event, CustomEvent,
  };
  doc.defaultView = win;
  const install = () => installGlobals({
    IS_REACT_ACT_ENVIRONMENT: true, window: win, document: doc, localStorage: win.localStorage,
    EventSource: FakeEventSource, Element: class {}, HTMLElement: class {},
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
  });
  return { doc, win, makeNode, container: doc.createElement("div") as Record<string, unknown>, install };
}
