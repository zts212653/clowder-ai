import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TopicDraft } from "../src/lib/draftStore.ts";
import { createMinimalReactDom, withViteSSR } from "./_helpers.ts";

test("only a confirmed miss may retry the same relay video, on the same host and topic", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const root = createRoot(dom.container as unknown as Element);
  try {
    await withViteSSR(async (vite) => {
      const { useMobileComposerAttachments } = await vite.ssrLoadModule("/src/components/mobile/useMobileComposerAttachments.ts") as typeof import("../src/components/mobile/useMobileComposerAttachments.ts");
      const { api, ApiError } = await vite.ssrLoadModule("/src/lib/api.ts") as typeof import("../src/lib/api.ts");
      const { relayClient } = await vite.ssrLoadModule("/src/lib/relayClient.ts") as typeof import("../src/lib/relayClient.ts");
      const draftRef = { current: { text: "keep", attachments: [] } as TopicDraft };
      let actions!: ReturnType<typeof useMobileComposerAttachments>;
      let topicId = "t";
      const notices: string[] = [];
      function Capture() {
        actions = useMobileComposerAttachments({
          topicId, draftRef, onToast: (msg) => notices.push(msg),
          onDraftChange: (v) => { draftRef.current = typeof v === "function" ? v(draftRef.current) : v; },
        });
        return null;
      }

      const file = new File(["short"], "v.mp4", { type: "video/mp4" });
      const saved = { id: "att-video", name: file.name, size: file.size, isImage: false, isText: false,
        mimeType: file.type, url: "/api/v1/topics/t/attachments/att-video" };
      const uploads: unknown[] = [];
      const checks: unknown[] = [];
      let host = "a";
      let mode = "offline";
      const original = { uploadAttachment: api.uploadAttachment, getDraftUploadReceipt: api.getDraftUploadReceipt };
      const relay = { getActiveHostId: relayClient.getActiveHostId, isRelayOnlyMode: relayClient.isRelayOnlyMode };
      try {
        relayClient.getActiveHostId = () => host;
        relayClient.isRelayOnlyMode = () => true;
        api.uploadAttachment = async (...args) => {
          uploads.push(args);
          if (mode === "offline") throw Error("timeout");
          if (mode === "race") throw new ApiError(409, "late commit");
          return saved;
        };
        api.getDraftUploadReceipt = async (...args) => {
          checks.push(args);
          if (mode === "offline") throw Error("no receipt");
          if (mode === "miss" || mode === "remove" || (mode === "race" && checks.length === 1)) return undefined;
          const draftUploadId = mode === "swapped" ? "previous-capture" : args[1];
          const attachment = mode === "wrong" ? { ...saved, url: "/api/v1/topics/other/attachments/att-video" } : saved;
          return { draftUploadId, attachment };
        };
        await act(async () => root.render(React.createElement(Capture)));
        const emptyInput = { files: [], accept: "video/*", hasAttribute: (k: string) => k === "capture", value: "" };
        await act(async () => actions.handleFileInputChange({ target: emptyInput } as never));
        assert.match(notices.at(-1)!, /未收到视频|No video returned/);
        await act(async () => actions.uploadFiles([new File([], "empty.mp4", { type: "video/mp4" })]));
        assert.equal(uploads.length, 0);
        assert.equal(draftRef.current.attachments.length, 0);
        assert.match(notices.at(-1)!, /空|empty/i);
        for (topicId of ["", " "]) {
          await act(async () => root.render(React.createElement(Capture)));
          await act(async () => actions.uploadFiles([file]));
          assert.equal(draftRef.current.attachments.pop()?.relayVideo, undefined);
          assert.deepEqual(uploads.splice(0), [[file, topicId, "a", undefined]]);
        }
        topicId = "t";
        await act(async () => root.render(React.createElement(Capture)));
        const retry = async () => {
          const att = draftRef.current.attachments.at(-1)!;
          await act(async () => {
            actions.retryDraftAttachment(att);
            actions.retryDraftAttachment(att);
          });
        };
        for (const result of ["hit", "miss", "race", "remove"]) {
          mode = "offline";
          await act(async () => actions.uploadFiles([file]));
          const failed = draftRef.current.attachments.at(-1)!;
          assert.equal(failed.status, "error");
          const args = [file, "t", "a", failed.localId];
          assert.deepEqual(uploads.splice(0), [args]);
          host = "b";
          await retry();
          assert.deepEqual(checks, []);
          host = "a";
          for (mode of ["offline", "wrong", "swapped"]) {
            await retry();
            assert.equal(draftRef.current.attachments.at(-1)?.status, "error");
            assert.deepEqual(checks.splice(0), [["t", failed.localId, "a"]]);
            assert.deepEqual(uploads, []);
          }
          mode = result;
          if (result === "remove") {
            const att = draftRef.current.attachments.at(-1)!;
            await act(async () => {
              actions.retryDraftAttachment(att);
              actions.removeDraftAttachment(draftRef.current.attachments.at(-1)!);
            });
            assert.equal(draftRef.current.attachments.length, 3);
          } else {
            await retry();
            const ready = draftRef.current.attachments.at(-1)!;
            assert.equal(ready.localId, failed.localId);
            assert.equal(ready.server?.id, saved.id);
          }
          assert.deepEqual(checks.splice(0), Array(result === "race" ? 2 : 1).fill(["t", failed.localId, "a"]));
          assert.deepEqual(uploads.splice(0), result === "miss" || result === "race" ? [args] : []);
          assert.equal(draftRef.current.text, "keep");
        }
      } finally {
        Object.assign(api, original);
        Object.assign(relayClient, relay);
      }
    });
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});
