import assert from "node:assert/strict";
import test from "node:test";
import type { AccountsSnapshot, AccountView } from "../src/lib/api/accounts.ts";
import { accountSections, memberAccountOptions } from "../src/components/accounts/accountUtils.ts";

test("previous logins stay accessible for existing bindings without being offered as new accounts", () => {
  const current: AccountView = {
    id: "current", adapter: "kimi", authKind: "oauth", active: true, alias: "", user: "current",
    source: "live", inPool: true, seenAt: "", updatedAt: "",
  };
  const old = { ...current, active: false, previousLogin: true, lapsed: "expired", id: "past" };
  const pinned = { ...old, id: "pinned" };
  const routed = { ...old, id: "routed" };
  const other = { ...old, id: "other", previousLogin: false };
  const accounts = [current, old, pinned, routed, other];
  const bindings = [{ accountId: pinned.id }, { routes: [{ adapter: current.adapter, accountId: routed.id }] }];
  const { visible, previous } = accountSections(accounts, bindings);
  assert.deepEqual(visible, [current, pinned, routed, other]);
  assert.deepEqual(previous, [old]);
  const snap: AccountsSnapshot = {
    accounts, adapters: [], autoSwitch: {}, magpieAvailable: false, magpieImportCount: 0,
  };
  assert.deepEqual(memberAccountOptions(snap, current.adapter, "").adapterAccounts, [current, other]);
  assert.deepEqual(memberAccountOptions(snap, current.adapter, pinned.id).adapterAccounts, [current, pinned, other]);
});
