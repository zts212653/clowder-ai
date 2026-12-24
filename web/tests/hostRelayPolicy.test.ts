import assert from "node:assert/strict";
import test from "node:test";
import { VIEW_CACHE_KEYS, clearViewCache, getCached, setCached, type HostRelayPolicyCache } from "../src/lib/viewCache.ts";

test("viewCache stores and retrieves hostRelayPolicy cleanly", () => {
  clearViewCache();
  assert.equal(getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy), undefined);
  setCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, {
    remoteDevicesDisabled: true,
    publicRelayDisabled: true,
  });
  assert.deepEqual(getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy), {
    remoteDevicesDisabled: true,
    publicRelayDisabled: true,
  });
  clearViewCache();
});
