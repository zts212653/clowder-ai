import assert from "node:assert/strict";
import test from "node:test";
import {
  createFSTreeMulticast,
  createFSWatchCoordinator,
  isRSIReportPath,
} from "../src/lib/fsWatchCoordinator.ts";
import type { TreeListing } from "../src/lib/api.ts";

function listing(dirPath: string): TreeListing {
  return { path: dirPath, entries: [] };
}

test("fsWatchCoordinator merges sources, deduplicates, and preserves sibling paths on cleanup", async () => {
  const calls: string[][] = [];
  const coord = createFSWatchCoordinator(async (paths) => {
    calls.push([...paths]);
    return {};
  });

  await coord.setSourcePaths("tree", ["/repo", "/repo/src"]);
  await coord.setSourcePaths("rsi-viewer", ["/repo/rsi", "/repo"]);
  assert.deepEqual(coord.getMergedPaths(), ["/repo", "/repo/rsi", "/repo/src"]);

  // Duplicate merged set should not send an extra PUT.
  await coord.setSourcePaths("rsi-viewer", ["/repo/rsi", "/repo"]);
  assert.equal(calls.length, 2);

  // Removing rsi-viewer keeps tree paths intact.
  await coord.setSourcePaths("rsi-viewer", []);
  assert.deepEqual(coord.getMergedPaths(), ["/repo", "/repo/src"]);

  // Removing tree leaves empty watch set.
  await coord.setSourcePaths("tree", []);
  assert.deepEqual(coord.getMergedPaths(), []);
  assert.equal(calls.length, 4);
});

test("fsWatchCoordinator serializes concurrent updates so earlier calls cannot overwrite later state", async () => {
  const order: string[][] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const coord = createFSWatchCoordinator(async (paths) => {
    order.push([...paths]);
    if (order.length === 1) await firstGate;
    return {};
  });

  const p1 = coord.setSourcePaths("tree", ["/repo"]);
  const p2 = coord.setSourcePaths("rsi-viewer", ["/repo/rsi"]);
  releaseFirst();
  await Promise.all([p1, p2]);

  assert.deepEqual(order, [["/repo"], ["/repo", "/repo/rsi"]]);
});

test("fsTreeMulticast notifies all subscribers and cleanly unregisters", () => {
  const bus = createFSTreeMulticast();
  const seenA: string[] = [];
  const seenB: string[] = [];
  const offA = bus.subscribe((l) => seenA.push(l.path));
  const offB = bus.subscribe((l) => seenB.push(l.path));
  assert.equal(bus.size, 2);

  bus.emit(listing("/repo/rsi"));
  offA();
  bus.emit(listing("/repo/rsi"));
  offB();

  assert.deepEqual(seenA, ["/repo/rsi"]);
  assert.deepEqual(seenB, ["/repo/rsi", "/repo/rsi"]);
  assert.equal(bus.size, 0);
});

test("isRSIReportPath matches only RSI report artifacts on POSIX and Windows paths", () => {
  assert.equal(isRSIReportPath("rsi/index.html"), true);
  assert.equal(isRSIReportPath("E:\\proj\\rsi\\evolution.md"), true);
  assert.equal(isRSIReportPath("/tmp/proj/rsi/INDEX.HTML"), true);
  assert.equal(isRSIReportPath("/tmp/proj/src/index.html"), false);
  assert.equal(isRSIReportPath("/tmp/proj/docs/evolution.md"), false);
  assert.equal(isRSIReportPath("/tmp/proj/myrsi/index.html"), false);
});
