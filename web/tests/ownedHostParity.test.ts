import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { Agent, Attachment, TerminalSessionInfo } from "../src/lib/api.ts";
import { createMinimalReactDom, withViteSSR } from "./_helpers.ts";

const drain = async (maxTicks = 8) => {
  for (let i = 0; i < maxTicks; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "claude",
    name: "宪宪",
    adapter: "claude",
    displayName: "宪宪",
    avatar: "cat-1",
    color: "#D97757",
    aliases: ["宪宪"],
    model: "claude-sonnet",
    reasoningEffort: "",
    accountId: "acc-remote",
    role: "",
    systemPrompt: "",
    available: true,
    enabled: true,
    ...overrides,
  };
}

test("owned-host parity P1 regressions: host-bound member flush, drop/draft/sticker isolation, blob cleanup, and terminal reconnect", async () => {
  const dom = createMinimalReactDom();
  const restoreDom = dom.install();
  const origFetch = globalThis.fetch;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  try {
    await withViteSSR(async (vite) => {
      const { relayClient } = (await vite.ssrLoadModule("/src/lib/relayClient.ts")) as typeof import("../src/lib/relayClient.ts");
      const { useMembersDraft } = (await vite.ssrLoadModule("/src/components/settings/useMembersDraft.ts")) as typeof import("../src/components/settings/useMembersDraft.ts");
      const { uploadDroppedItems } = (await vite.ssrLoadModule("/src/lib/composerDrag.ts")) as typeof import("../src/lib/composerDrag.ts");
      const { useComposerAttachments } = (await vite.ssrLoadModule("/src/components/composer/useComposerAttachments.ts")) as typeof import("../src/components/composer/useComposerAttachments.ts");
      const { newTopicDraftKey, updateTopicDraft, getTopicDraft, resetDraftStoreForTest } = (await vite.ssrLoadModule("/src/lib/draftStore.ts")) as typeof import("../src/lib/draftStore.ts");
      const { stickersApi } = (await vite.ssrLoadModule("/src/lib/api/stickers.ts")) as typeof import("../src/lib/api/stickers.ts");
      const { useTerminalSession } = (await vite.ssrLoadModule("/src/components/terminal/useTerminalSession.ts")) as typeof import("../src/components/terminal/useTerminalSession.ts");

      const mgr = relayClient as unknown as {
        relayShell: boolean;
        activeHostId: string;
        hosts: Map<string, Record<string, unknown>>;
        emit: () => void;
        request: typeof relayClient.request;
        openWS: typeof relayClient.openWS;
      };
      const origShell = mgr.relayShell;
      const origActive = mgr.activeHostId;
      const origReq = mgr.request.bind(relayClient);
      const origOpenWS = mgr.openWS.bind(relayClient);

      mgr.relayShell = false;
      mgr.hosts.set("host-A", { deviceId: "host-A", deviceName: "Host A", online: true, sessionReady: true, fullControl: true });
      mgr.hosts.set("host-B", { deviceId: "host-B", deviceName: "Host B", online: true, sessionReady: true, fullControl: true });

      const localCalls: Array<{ path: string; method: string; body?: string }> = [];
      const remoteCalls: Array<{ hostId: string; path: string; method: string; body?: string }> = [];
      let resolveDeferredPinA: ((val: { stickers: Array<{ id: string; name: string }> }) => void) | null = null;
      let resolveDeferredBridge: ((res: Response) => void) | null = null;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/dropped-file/")) {
          return new Promise<Response>((resolve) => { resolveDeferredBridge = resolve; });
        }
        const bodyStr = typeof init?.body === "string" ? init.body : undefined;
        localCalls.push({ path: url, method: init?.method ?? "GET", body: bodyStr });
        if (url.startsWith("/api/v1/attachments")) {
          const att: Attachment = { id: "att-local", name: "冰美式.png", mimeType: "image/png", size: 4, isImage: true, isText: false, url: "/api/v1/attachments/att-local" };
          return new Response(JSON.stringify(att), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const patch = bodyStr ? (JSON.parse(bodyStr) as Partial<Agent>) : {};
        return new Response(JSON.stringify(makeAgent({ accountId: "acc-local", ...patch })), { status: 200 });
      }) as typeof fetch;

      mgr.request = (async (path: string, init?: RequestInit, deviceId?: string) => {
        const hostId = deviceId || mgr.activeHostId;
        const bodyStr = typeof init?.body === "string" ? init.body : undefined;
        remoteCalls.push({ hostId, path, method: init?.method ?? "GET", body: bodyStr });
        if (path.endsWith("/pin") && hostId === "host-A") {
          const body = await new Promise<unknown>((resolve) => { resolveDeferredPinA = resolve; });
          return { ok: true, status: 200, statusText: "OK", headers: {}, bytes: new Uint8Array(), text: () => JSON.stringify(body), json: <T>() => body as T };
        }
        if (path === "/api/v1/stickers" && hostId === "host-B") {
          const body = { stickers: [{ id: "stk-b", name: "B-cat", mimeType: "image/png", size: 10, sha256: "b", ext: ".png", url: "/api/v1/stickers/stk-b", createdAt: "" }] };
          return { ok: true, status: 200, statusText: "OK", headers: {}, bytes: new Uint8Array(), text: () => JSON.stringify(body), json: <T>() => body as T };
        }
        if (path === "/api/v1/attachments") {
          const att: Attachment = { id: "att-a", name: "pic.png", mimeType: "image/png", size: 4, isImage: true, isText: false, url: "/api/v1/attachments/att-a" };
          return { ok: true, status: 200, statusText: "OK", headers: {}, bytes: new Uint8Array(), text: () => JSON.stringify(att), json: <T>() => att as T };
        }
        const patch = bodyStr ? (JSON.parse(bodyStr) as Partial<Agent>) : {};
        const body = makeAgent(patch);
        return { ok: true, status: 200, statusText: "OK", headers: {}, bytes: new Uint8Array(), text: () => JSON.stringify(body), json: <T>() => body as T };
      }) as typeof relayClient.request;

      try {
        // 1. P1 #1: useMembersDraft unmount flush stays bound to origin host (Host A -> Local AND Local -> Host A).
        const stableL = (zh: string) => zh;
        const runMemberFlush = async (startHost: string, switchToHost: string) => {
          mgr.activeHostId = startHost;
          const initialAgents = [makeAgent({ model: startHost ? "remote-model" : "local-model" })];
          let latestApi: ReturnType<typeof useMembersDraft> | null = null;
          function Harness() {
            latestApi = useMembersDraft({
              agents: initialAgents,
              harnesses: [], presets: [], uiStyle: "catcafe",
              onAgentsChanged: () => {}, loadHarnesses: async () => true, L: stableL,
            });
            return null;
          }
          const container = dom.makeNode("div");
          const root = createRoot(container as unknown as Element);
          await act(async () => { root.render(React.createElement(Harness)); });
          await act(async () => {
            latestApi!.updateMemberDraft(latestApi!.draft!, "宪宪, 别名新", false);
          });
          mgr.activeHostId = switchToHost;
          await act(async () => { root.unmount(); });
          await drain();
        };

        await runMemberFlush("host-A", "");
        assert.equal(localCalls.filter((c) => c.path.includes("/api/v1/agents/claude")).length, 0, "remote edit must never flush PATCH to localhost");
        assert.equal(remoteCalls.filter((c) => c.hostId === "host-A" && c.path.includes("/api/v1/agents/claude")).length, 1);

        localCalls.length = 0;
        remoteCalls.length = 0;
        await runMemberFlush("", "host-A");
        assert.equal(localCalls.filter((c) => c.path.includes("/api/v1/agents/claude")).length, 1, "local edit must flush PATCH to localhost even after switching to remote");
        assert.equal(remoteCalls.filter((c) => c.hostId === "host-A" && c.path.includes("/api/v1/agents/claude")).length, 0);

        // 2a. P1 #2: Drag-drop discarded when switching Host A -> Host B during local bridge read.
        (window as unknown as Record<string, unknown>).__CLOWDER_DESKTOP__ = { bridgeUrl: "http://127.0.0.1:19999", token: "tok" };
        mgr.activeHostId = "host-A";
        let addedOnB = 0;
        const fakeComposer = { addFiles: () => { addedOnB += 1; }, insertLocalPaths: () => {}, insertInlineTokens: () => {}, replaceText: () => {}, focus: () => {} };
        uploadDroppedItems([{ path: "/tmp/a.png", name: "a.png", isDir: false, readToken: "tok-a" }], fakeComposer, () => {}, (zh) => zh);
        mgr.activeHostId = "host-B";
        resolveDeferredBridge?.(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "Content-Type": "image/png" } }));
        await drain();
        assert.equal(addedOnB, 0, "dropped file started on Host A must not upload to Host B after switch");

        // 2b. P1 #2: New-topic draft keys isolate hosts + blob URL revoked after attachment upload completes.
        resetDraftStoreForTest();
        updateTopicDraft(newTopicDraftKey("host-A"), { text: "only-A", attachments: [] });
        assert.equal(getTopicDraft(newTopicDraftKey("host-B")).text, "");
        assert.equal(getTopicDraft(newTopicDraftKey("")).text, "");

        let createdBlobs = 0;
        let revokedBlobs = 0;
        URL.createObjectURL = () => { createdBlobs += 1; return `blob:mock-${createdBlobs}`; };
        URL.revokeObjectURL = () => { revokedBlobs += 1; };

        mgr.activeHostId = "host-A";
        let latestDraft = { text: "", attachments: [] as Array<{ previewUrl?: string; status: string }> };
        let attHook: ReturnType<typeof useComposerAttachments> | null = null;
        function AttHarness() {
          const draftRef = React.useRef(latestDraft);
          draftRef.current = latestDraft;
          attHook = useComposerAttachments({
            draftKey: newTopicDraftKey("host-A"),
            draftRef: draftRef as never,
            isFocusedRef: React.useRef(false),
            editorRef: React.useRef(null),
            fileInputRef: React.useRef(null),
            onDraftChange: (updater) => {
              latestDraft = typeof updater === "function" ? updater(latestDraft as never) : (updater as never);
            },
            onSetSendError: () => {},
          });
          return null;
        }
        const attRoot = createRoot(dom.makeNode("div") as unknown as Element);
        await act(async () => { attRoot.render(React.createElement(AttHarness)); });
        await act(async () => {
          attHook!.enqueueFiles([new File([new Uint8Array([1, 2, 3])], "pic.png", { type: "image/png" })]);
        });
        await drain();
        assert.equal(createdBlobs, 1);
        assert.equal(revokedBlobs, 1, "local preview blob URL must be revoked once upload completes");
        assert.equal(latestDraft.attachments[0]?.previewUrl, "/api/v1/attachments/att-a");
        await act(async () => { attRoot.unmount(); });

        // 2b-social: Local social chat (uploadFilesOnly) picks/pastes real attachments instead of local paths.
        mgr.activeHostId = "";
        localCalls.length = 0;
        let socialDraft = { text: "", attachments: [] as Array<{ name?: string; status: string }> };
        let socialHook: ReturnType<typeof useComposerAttachments> | null = null;
        let fileInputClicks = 0;
        function SocialAttHarness() {
          const draftRef = React.useRef(socialDraft);
          draftRef.current = socialDraft;
          socialHook = useComposerAttachments({
            draftKey: "social-topic-1",
            topicId: "social-topic-1",
            uploadFilesOnly: true,
            draftRef: draftRef as never,
            isFocusedRef: React.useRef(false),
            editorRef: React.useRef(null),
            fileInputRef: React.useRef({ click: () => { fileInputClicks += 1; } } as unknown as HTMLInputElement),
            onDraftChange: (updater) => {
              socialDraft = typeof updater === "function" ? updater(socialDraft as never) : (updater as never);
            },
            onSetSendError: () => {},
          });
          return null;
        }
        const socialRoot = createRoot(dom.makeNode("div") as unknown as Element);
        await act(async () => { socialRoot.render(React.createElement(SocialAttHarness)); });
        await act(async () => { socialHook!.handlePickFilesClick(); });
        assert.equal(fileInputClicks, 1, "social chat paperclip must open browser file upload picker");
        assert.equal(localCalls.filter((c) => c.path.includes("local-paths")).length, 0);

        await act(async () => {
          socialHook!.handlePasteClipboardPayload({
            files: [new File([new Uint8Array([137, 80, 78, 71])], "冰美式.png", { type: "image/png" })],
            hasFileItems: true,
          });
        });
        await drain();
        assert.equal(localCalls.filter((c) => c.path.includes("local-paths")).length, 0, "social chat paste must not call readClipboardPaths");
        assert.equal(socialDraft.text, "", "social chat paste must not insert local path text");
        assert.equal(socialDraft.attachments[0]?.status, "ready");
        assert.equal(socialDraft.attachments[0]?.name, "冰美式.png");
        await act(async () => { socialRoot.unmount(); });

        // 2b-local: Local work topic stores pasted/picked local paths as zero-copy draft file blocks.
        let localTopicDraft = { text: "", attachments: [] as Array<{ name?: string; previewUrl?: string; localPath?: { path: string; isDir?: boolean } }> };
        let localTopicHook: ReturnType<typeof useComposerAttachments> | null = null;
        function LocalTopicHarness() {
          const draftRef = React.useRef(localTopicDraft);
          draftRef.current = localTopicDraft;
          localTopicHook = useComposerAttachments({
            draftKey: "work-topic-1",
            topicId: "work-topic-1",
            uploadFilesOnly: false,
            draftRef: draftRef as never,
            isFocusedRef: React.useRef(false),
            editorRef: React.useRef(null),
            fileInputRef: React.useRef(null),
            onDraftChange: (updater) => {
              localTopicDraft = typeof updater === "function" ? updater(localTopicDraft as never) : (updater as never);
            },
            onSetSendError: () => {},
          });
          return null;
        }
        const localTopicRoot = createRoot(dom.makeNode("div") as unknown as Element);
        await act(async () => { localTopicRoot.render(React.createElement(LocalTopicHarness)); });
        await act(async () => {
          localTopicHook!.insertLocalPathsAtRange([
            { path: "/Users/demo/Downloads/冰美式.png", name: "冰美式.png", isDir: false, size: 512 },
            { path: "/Users/demo/Downloads/冰美式.png", name: "冰美式.png", isDir: false, size: 512 },
            { path: "/Users/demo/repo/internal/friends", name: "friends", isDir: true },
          ]);
        });
        assert.equal(localTopicDraft.text, "", "local paths should live in draft file blocks instead of polluting draft text");
        assert.equal(localTopicDraft.attachments.length, 2, "duplicate local paths should be deduplicated");
        assert.equal(localTopicDraft.attachments[0]?.localPath?.path, "/Users/demo/Downloads/冰美式.png");
        assert.match(localTopicDraft.attachments[0]?.previewUrl ?? "", /\/api\/v1\/topics\/work-topic-1\/file\?path=.*raw=1/);
        assert.equal(localTopicDraft.attachments[1]?.localPath?.isDir, true);
        await act(async () => { localTopicRoot.unmount(); });

        // 2c. P1 #2: Late sticker pin response from Host A cannot overwrite Host B's sticker cache.
        mgr.activeHostId = "host-A";
        const pinPromise = stickersApi.pinSticker("stk-a");
        mgr.activeHostId = "host-B";
        resolveDeferredPinA?.({ stickers: [{ id: "stk-a", name: "A-cat" }] });
        await pinPromise;
        const bStickers = await stickersApi.listStickers();
        assert.deepEqual(bStickers.map((s) => s.id), ["stk-b"]);

        // 3. P1 #3: Remote terminal distinguishes disconnect from exit and reconnects to same sid on tunnel recovery.
        mgr.activeHostId = "host-A";
        const wsOpens: Array<{ path: string; handlers: { onOpen?: () => void; onMessage: (d: string | Uint8Array) => void; onClose?: (r?: string) => void }; sent: Array<string | Uint8Array> }> = [];
        mgr.openWS = ((path: string, handlers: { onOpen?: () => void; onMessage: (d: string | Uint8Array) => void; onClose?: (r?: string) => void }) => {
          const rec = { path, handlers, sent: [] as Array<string | Uint8Array> };
          wsOpens.push(rec);
          return {
            send: (d: string | Uint8Array) => rec.sent.push(d),
            close: () => {},
          };
        }) as typeof relayClient.openWS;

        const tabPatches: Array<{ status?: string }> = [];
        let lastConnErr: string | null = null;
        let lastExitCode: number | null = null;
        let termResets = 0;
        const wsRef: { current: { send: (d: string | Uint8Array) => void; close: () => void; isOpen: () => boolean } | null } = { current: null };
        const sessionIdRef: { current: string | undefined } = { current: "sid-1" };
        const fakeTerm = { cols: 80, rows: 24, write: () => {}, focus: () => {}, reset: () => { termResets += 1; } };

        function TermHarness() {
          useTerminalSession({
            disabled: false, cwd: "/repo", restartSeq: 0, reconnectSeq: 0,
            termRef: React.useRef(fakeTerm as never),
            fitRef: React.useRef({ fit: () => {} } as never),
            wsRef, sessionIdRef,
            onUpdateTab: (p) => tabPatches.push(p),
            onCwdResolved: () => {},
            onExitCode: (c) => { lastExitCode = c; },
            onConnError: (m) => { lastConnErr = m; },
            L: (zh) => zh,
          });
          return null;
        }
        const termRoot = createRoot(dom.makeNode("div") as unknown as Element);
        await act(async () => { termRoot.render(React.createElement(TermHarness)); });
        assert.equal(wsOpens.length, 1);
        assert.equal(wsOpens[0].path, "/api/v1/terminals/sid-1/ws");

        const aliveMeta: TerminalSessionInfo = { id: "sid-1", cwd: "/repo", shell: "zsh", alive: true, cols: 80, rows: 24, createdAt: "" };
        await act(async () => {
          wsOpens[0].handlers.onOpen?.();
          wsOpens[0].handlers.onMessage(JSON.stringify({ type: "meta", session: aliveMeta }));
        });
        assert.equal(wsRef.current?.isOpen(), true);
        assert.equal(tabPatches.at(-1)?.status, "running");
        assert.equal(lastConnErr, null);

        // Tunnel drops -> must leave "running", show disconnect notice, and reconnect to SAME sid when sessionReady returns.
        await act(async () => {
          mgr.hosts.set("host-A", { deviceId: "host-A", deviceName: "Host A", online: true, sessionReady: false, fullControl: true });
          wsOpens[0].handlers.onClose?.("session_closed");
        });
        assert.equal(wsRef.current?.isOpen(), false);
        assert.notEqual(tabPatches.at(-1)?.status, "running");
        assert.ok(lastConnErr, "disconnected terminal must display status notice instead of looking alive");

        await act(async () => {
          mgr.hosts.set("host-A", { deviceId: "host-A", deviceName: "Host A", online: true, sessionReady: true, fullControl: true });
          mgr.emit();
        });
        assert.equal(wsOpens.length, 2, "tunnel recovery must automatically open a new ws_open");
        assert.equal(wsOpens[1].path, "/api/v1/terminals/sid-1/ws");

        await act(async () => {
          wsOpens[1].handlers.onOpen?.();
          wsOpens[1].handlers.onMessage(JSON.stringify({ type: "meta", session: aliveMeta }));
        });
        assert.equal(termResets, 1, "reconnect meta must reset terminal cleanly before history replay");
        assert.equal(wsRef.current?.isOpen(), true);
        assert.equal(tabPatches.at(-1)?.status, "running");
        assert.equal(lastConnErr, null);

        // Normal exit must NOT trigger reconnect.
        await act(async () => {
          wsOpens[1].handlers.onMessage(JSON.stringify({ type: "exit", exitCode: 0 }));
          wsOpens[1].handlers.onClose?.("");
        });
        assert.equal(lastExitCode, 0);
        assert.equal(tabPatches.at(-1)?.status, "exited");
        assert.equal(wsOpens.length, 2);

        await act(async () => { termRoot.unmount(); });
      } finally {
        mgr.hosts.delete("host-A");
        mgr.hosts.delete("host-B");
        mgr.relayShell = origShell;
        mgr.activeHostId = origActive;
        mgr.request = origReq;
        mgr.openWS = origOpenWS;
        delete (window as unknown as Record<string, unknown>).__CLOWDER_DESKTOP__;
      }
    });
  } finally {
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    restoreDom();
  }
});
