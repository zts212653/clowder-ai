import test from "node:test";
import assert from "node:assert/strict";
import { canConfirmReset, clearResetStorage } from "../src/lib/factoryReset.ts";

test("only the exact confirmation phrase unlocks reset", () => {
  for (const value of ["reset", "RESET ", "", "Reset"]) assert.equal(canConfirmReset(value), false);
  assert.equal(canConfirmReset("RESET"), true);
});

test("reset removes drafts and relay vault while preserving desktop bridge", async () => {
  const session = new Map([["draft", "one"], ["clowder-desktop-bridge-v1", "bridge"], ["topic", "two"]]);
  const local = new Map([["theme", "dark"]]);
  let deleted = "";
  await clearResetStorage(local as unknown as Storage, {
    get length() { return session.size; },
    key: (i: number) => Array.from(session.keys())[i],
    removeItem: (key: string) => session.delete(key),
  } as Storage, {
    deleteDatabase(name: string) {
      deleted = name;
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => request.onsuccess?.call(request, new Event("success")));
      return request;
    },
  } as IDBFactory);
  assert.equal(local.size, 0);
  assert.deepEqual([...session], [["clowder-desktop-bridge-v1", "bridge"]]);
  assert.equal(deleted, "clowder-relay-vault-v1");
});

test("a blocked relay vault does not prevent startup", async () => {
  const local = new Map([["draft", "old"]]);
  await clearResetStorage(local as unknown as Storage, { length: 0 } as Storage, {
    deleteDatabase() {
      assert.equal(local.size, 0);
      const req = {} as IDBOpenDBRequest;
      queueMicrotask(() => req.onblocked?.call(req, new Event("blocked") as IDBVersionChangeEvent));
      return req;
    },
  } as IDBFactory);
  assert.equal(local.size, 0);
});
