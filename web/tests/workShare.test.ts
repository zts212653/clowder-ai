import assert from "node:assert/strict";
import test from "node:test";
import type { FriendView } from "../src/lib/api/friends.ts";
import { parseGroupFileAttachmentUrl, type CatGroupView } from "../src/lib/api/groups.ts";
import { makeFileCenterTab } from "../src/lib/workbenchTabs.ts";
import { buildWorkShareTargets, filterWorkShareTargets } from "../src/lib/workShare.ts";

function makeFriend(overrides: Partial<FriendView>): FriendView {
  return {
    deviceId: "dev_friend",
    friendId: "AAAA-BBBB-CCCC-DDDD",
    fingerprint: "fp",
    name: "泽丰",
    lanAddrs: [],
    manualLanAddrs: [],
    cats: [],
    addedAt: "2026-12-24T00:00:00Z",
    status: "relay",
    ...overrides,
  };
}

function makeGroup(overrides: Partial<CatGroupView>): CatGroupView {
  return {
    id: "grp_1",
    topicId: "tp_1",
    hubUrl: "https://relay.example",
    name: "群聊",
    epoch: 1,
    lastSyncedSeq: 0,
    myCatIds: [],
    wakePolicy: "all",
    members: [],
    createdAt: "2026-12-24T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
    ...overrides,
  };
}

test("buildWorkShareTargets deduplicates 2-person direct friend groups and preserves multi-member groups", () => {
  const friends = [
    makeFriend({ deviceId: "dev_b", name: "泽丰", status: "lan" }),
    makeFriend({ deviceId: "dev_c", name: "小王", status: "offline" }),
  ];
  const groups = [
    // Direct 2-person group with 泽丰 -> should fold into friend entry
    makeGroup({
      id: "grp_direct_b",
      name: "政东 的好友对话",
      members: [
        { groupId: "grp_direct_b", deviceId: "dev_me", displayName: "政东", cats: [], online: true, joinedAt: "" },
        { groupId: "grp_direct_b", deviceId: "dev_b", displayName: "泽丰", cats: [], online: true, joinedAt: "" },
      ],
    }),
    // 3-person group -> should remain in Cat Groups section
    makeGroup({
      id: "grp_team",
      name: "产品设计群",
      members: [
        { groupId: "grp_team", deviceId: "dev_me", displayName: "政东", cats: [], online: true, joinedAt: "" },
        { groupId: "grp_team", deviceId: "dev_b", displayName: "泽丰", cats: [], online: true, joinedAt: "" },
        { groupId: "grp_team", deviceId: "dev_c", displayName: "小王", cats: [], online: false, joinedAt: "" },
      ],
    }),
  ];

  const withHub = buildWorkShareTargets(friends, groups, "dev_me", true);
  assert.equal(withHub.friends.length, 2);
  assert.equal(withHub.friends[0].subtitle, "lan");
  assert.equal(withHub.friends[1].subtitle, "offline_queued");
  assert.equal(withHub.friends[1].offlineTolerant, true);
  assert.equal(withHub.groups.length, 1);
  assert.equal(withHub.groups[0].id, "grp_team");

  const lanOnly = buildWorkShareTargets(friends, [], "dev_me", false);
  assert.equal(lanOnly.friends[1].subtitle, "offline");
  assert.equal(lanOnly.friends[1].offlineTolerant, false);

  const filtered = filterWorkShareTargets([...withHub.friends, ...withHub.groups], "产品");
  assert.deepEqual(filtered.map((t) => t.id), ["grp_team"]);
});

test("parseGroupFileAttachmentUrl extracts group and file ids safely", () => {
  assert.deepEqual(
    parseGroupFileAttachmentUrl("/api/v1/groups/grp_abc/files/file_123"),
    { groupId: "grp_abc", fileId: "file_123" },
  );
  assert.deepEqual(
    parseGroupFileAttachmentUrl("/api/v1/groups/grp_abc/files/file_123?download=1"),
    { groupId: "grp_abc", fileId: "file_123" },
  );
  assert.equal(parseGroupFileAttachmentUrl("/api/v1/topics/tp_1/attachments/att_1"), null);
  assert.equal(parseGroupFileAttachmentUrl(""), null);
});

test("makeFileCenterTab strips attachment id prefix inside .attachments dirs without touching project files", () => {
  const attTab = makeFileCenterTab(
    "/Users/demo/.clowder-l/clowder.db.attachments/tp_1/47ef1644-77e5-44f2-bacf-1c5278270c51__q4-slides.html",
    [],
  );
  assert.equal(attTab.title, "q4-slides.html");

  const grpTab = makeFileCenterTab(
    "/Users/demo/.clowder-l/clowder.db.attachments/tp_2/rf_abcd1234__deck.html",
    [],
  );
  assert.equal(grpTab.title, "deck.html");

  const pyTab = makeFileCenterTab("/Users/demo/repo/pkg/__init__.py", []);
  assert.equal(pyTab.title, "__init__.py");
});
