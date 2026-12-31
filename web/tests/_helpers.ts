import { after } from "node:test";
import { createServer, type ViteDevServer } from "vite";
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

let sharedVite: Promise<ViteDevServer> | null = null;
let sharedViteUses = 0;

after(async () => {
  const p = sharedVite;
  sharedVite = null;
  sharedViteUses = 0;
  if (p) await p.then((v) => v.close()).catch(() => {});
});

export async function withViteSSR<T>(fn: (vite: ViteDevServer) => Promise<T>): Promise<T> {
  sharedVite ??= createServer({
    configFile: false,
    appType: "custom",
    publicDir: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic", sourcemap: false },
    plugins: [{
      name: "ssr-test-skip-css",
      enforce: "pre",
      resolveId(source) {
        if (/\.(?:css|less|scss|sass|styl)(?:\?.*)?$/.test(source)) return "\0empty-style";
      },
      load(id) {
        if (id === "\0empty-style") return "export default '';";
      },
    }],
  });
  const vite = await sharedVite;
  if (sharedViteUses++ > 0) {
    // Vite drops transforms started in the same millisecond as an invalidation, so on fast machines invalidateAll()
    // lets one module evaluate twice and split its state. Backdate the invalidation instead.
    const graph = vite.environments.ssr.moduleGraph;
    const seen = new Set<Parameters<typeof graph.invalidateModule>[0]>();
    const before = Date.now() - 1;
    graph.idToModuleMap.forEach((mod) => graph.invalidateModule(mod, seen, before));
  }
  return await fn(vite);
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
