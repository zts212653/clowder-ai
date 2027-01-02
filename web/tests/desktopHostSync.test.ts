import assert from "node:assert/strict";
import test from "node:test";
import type { Approval, Topic } from "../src/lib/api.ts";
import {
  LOCAL_HOST_ID,
  consumeOpenLocalDevicesSettings,
  consumePendingHostJump,
  mergeCrossHostPendingEntries,
  pickNextDesktopHostId,
  requestOpenLocalDevicesSettings,
  resolveInboxAttentionTopics,
  setPendingHostJump,
  type CrossHostInboxEntry,
} from "../src/lib/desktopHostSync.ts";
import {
  persistTopicSelection,
  readInitialTopicSelection,
} from "../src/lib/scrollMemory.ts";
import { isDeviceDMMessage, isFriendDMMessage, parseOwnedDeviceIdFromPeerTopic } from "../src/lib/friendPrivacy.ts";
import { buildLanTunnelWSURL, cleanLanAddrs, ownedNodeToPairedHost } from "../src/lib/relayLanTunnel.ts";

function makeApproval(id: string, topicId: string, createdAt: string): Approval {
  return {
    id,
    topicId,
    topicTitle: `Topic ${topicId}`,
    kind: "action",
    status: "pending",
    title: `Approval ${id}`,
    createdAt,
    updatedAt: createdAt,
  } as Approval;
}

function makeTopic(id: string, status: Topic["status"], updatedAt: string): Topic {
  return {
    id,
    title: `Topic ${id}`,
    status,
    archived: false,
    pinned: false,
    projects: [],
    createdAt: updatedAt,
    updatedAt,
  } as Topic;
}

test("mergeCrossHostPendingEntries merges active and remote pending entries, counts per host, and filters cleanly", () => {
  const activeApprovals = [makeApproval("a-local", "t-1", "2026-12-27T10:00:00Z")];
  const activeTopics = [makeTopic("t-2", "needs_reply", "2026-12-27T09:00:00Z")];
  const winEntry: CrossHostInboxEntry = {
    key: "apr:a-win",
    kind: "action",
    topicId: "win-t1",
    topicTitle: "Win Smoke",
    title: "Allow elevation",
    badgeLabel: "Approval",
    timestamp: "2026-12-27T11:00:00Z",
    hostId: "win-dev-1",
    hostName: "fnos-win11",
  };

  const all = mergeCrossHostPendingEntries({
    activeHostId: LOCAL_HOST_ID,
    activeHostName: "Mac Mini",
    activePendingApprovals: activeApprovals,
    activeTopics,
    otherHostsEntries: { "win-dev-1": [winEntry] },
  });

  assert.equal(all.totalCount, 3);
  assert.equal(all.otherHostsCount, 1);
  assert.deepEqual(all.countByHost, { [LOCAL_HOST_ID]: 2, "win-dev-1": 1 });
  assert.deepEqual(
    all.entries.map((e) => e.key),
    ["apr:a-win", "apr:a-local", "ping:t-2"],
  );

  const onlyWin = mergeCrossHostPendingEntries({
    activeHostId: LOCAL_HOST_ID,
    activeHostName: "Mac Mini",
    activePendingApprovals: activeApprovals,
    activeTopics,
    otherHostsEntries: { "win-dev-1": [winEntry] },
    filterHostId: "win-dev-1",
  });
  assert.equal(onlyWin.entries.length, 1);
  assert.equal(onlyWin.entries[0].hostId, "win-dev-1");
  assert.equal(onlyWin.totalCount, 3);
});

test("pickNextDesktopHostId cycles local and online hosts while skipping offline hosts", () => {
  const hosts = [
    { deviceId: "win-1", online: true },
    { deviceId: "air-2", online: false },
    { deviceId: "nas-3", online: true },
  ];
  assert.equal(pickNextDesktopHostId(LOCAL_HOST_ID, hosts), "win-1");
  assert.equal(pickNextDesktopHostId("win-1", hosts), "nas-3");
  assert.equal(pickNextDesktopHostId("nas-3", hosts), LOCAL_HOST_ID);
  assert.equal(pickNextDesktopHostId("air-2", hosts), LOCAL_HOST_ID);
  assert.equal(pickNextDesktopHostId(LOCAL_HOST_ID, [{ deviceId: "air-2", online: false }]), null);
  assert.equal(pickNextDesktopHostId("air-2", [{ deviceId: "air-2", online: false }]), LOCAL_HOST_ID);
});

test("pending host jump and local devices settings handoff consume once per matching host", () => {
  setPendingHostJump({ hostId: "win-1", topicId: "win-t1", focusMessageId: "m-1", approvalKey: "apr:1" });
  assert.equal(consumePendingHostJump(LOCAL_HOST_ID), null);
  const hit = consumePendingHostJump("win-1");
  assert.equal(hit?.topicId, "win-t1");
  assert.equal(hit?.focusMessageId, "m-1");
  assert.equal(consumePendingHostJump("win-1"), null);

  assert.equal(consumeOpenLocalDevicesSettings(), false);
  requestOpenLocalDevicesSettings();
  assert.equal(consumeOpenLocalDevicesSettings(), true);
  assert.equal(consumeOpenLocalDevicesSettings(), false);
});

test("buildLanTunnelWSURL allows desktop http LAN addresses and blocks HTTPS mixed content or malformed hosts", () => {
  assert.equal(buildLanTunnelWSURL("192.168.1.50:18991", "http:"), "ws://192.168.1.50:18991/friends/v1/tunnel");
  assert.equal(buildLanTunnelWSURL("192.168.1.50:18991", "https:"), null);
  assert.equal(buildLanTunnelWSURL("192.168.1.50:18991/evil", "http:"), null);
  assert.deepEqual(cleanLanAddrs([" 192.168.1.5:18991 ", "192.168.1.5:18991", "bad host", "10.0.0.2:18991"]), [
    "192.168.1.5:18991",
    "10.0.0.2:18991",
  ]);
  const paired = ownedNodeToPairedHost({
    deviceId: "abc12345def67890",
    fingerprint: "ABC1 · 2345 · DEF6 · 7890",
    signPub: "pub",
    name: "fnos-win11",
    relayUrl: "https://relay.example.com/",
    lanAddrs: ["192.168.1.50:18991"],
    manualLanAddrs: ["10.0.0.9:18991"],
    addedAt: "2026-12-27T00:00:00Z",
    status: "lan",
  });
  assert.equal(paired.relayUrl, "https://relay.example.com");
  assert.deepEqual(paired.lanAddrs, ["10.0.0.9:18991", "192.168.1.50:18991"]);
});

test("device DM messages stay strictly separated from external friend DM messages", () => {
  const devMsg = { peerTopicId: "device:win11host", eventMeta: { eventType: "device_message" } };
  const friendMsg = { peerTopicId: "friend:alicehost", eventMeta: { eventType: "friend_message" } };
  assert.equal(parseOwnedDeviceIdFromPeerTopic(devMsg.peerTopicId), "win11host");
  assert.equal(isDeviceDMMessage(devMsg), true);
  assert.equal(isFriendDMMessage(devMsg), false);
  assert.equal(isDeviceDMMessage(friendMsg), false);
  assert.equal(isFriendDMMessage(friendMsg), true);
});

test("scrollMemory topic selection isolates remote host scope from local host selection", () => {
  const store = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const origWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    location: { href: "http://127.0.0.1:3030/", search: "", pathname: "/", hash: "" },
    localStorage: fakeStorage,
    sessionStorage: fakeStorage,
    history: { replaceState: () => {} },
  };
  try {
    persistTopicSelection({ activeTopicId: "local-t1", creatingNewTopic: false });
    persistTopicSelection({ activeTopicId: "remote-t9", creatingNewTopic: false }, "win-1");

    assert.equal(readInitialTopicSelection().activeTopicId, "local-t1");
    assert.equal(readInitialTopicSelection("win-1").activeTopicId, "remote-t9");
    assert.equal(readInitialTopicSelection("nas-2").activeTopicId, null);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test("resolveInboxAttentionTopics skips /api/v1/topics when inbox.attentionTopics is present and falls back for legacy hosts", async () => {
  const attn = [makeTopic("t-attn", "needs_reply", "2026-12-27T10:00:00Z")];
  let fallbackCalls = 0;
  const fallback = async () => {
    fallbackCalls += 1;
    return [makeTopic("t-legacy", "error", "2026-12-27T09:00:00Z")];
  };

  const direct = await resolveInboxAttentionTopics(
    { pendingApprovals: [], handledApprovals: [], attentionTopics: attn },
    fallback,
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(direct, attn);

  const emptyDirect = await resolveInboxAttentionTopics(
    { pendingApprovals: [], handledApprovals: [], attentionTopics: [] },
    fallback,
  );
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(emptyDirect, []);

  const legacy = await resolveInboxAttentionTopics(
    { pendingApprovals: [], handledApprovals: [] } as never,
    fallback,
  );
  assert.equal(fallbackCalls, 1);
  assert.equal(legacy[0]?.id, "t-legacy");
});
