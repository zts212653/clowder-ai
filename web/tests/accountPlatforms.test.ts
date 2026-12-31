import assert from "node:assert/strict";
import test from "node:test";
import type { AccountsSnapshot, AccountView, AdapterAccountCapability, APIProviderKeyView } from "../src/lib/api/accounts.ts";
import {
  canAddAccount, defaultAddModeFor, memberAccountOptions, platformAdapters, quotaRefreshNotice, resolveRailSelection,
} from "../src/components/accounts/accountUtils.ts";
import { mergeAccountReadings } from "../src/lib/quotaTrend.ts";

const bridge: AdapterAccountCapability = {
  id: "bridge", label: "Bridge", source: "plugin", installed: true, supported: true,
  accountKind: "account", canOAuthAdd: false, canTokenAdd: false,
  supportsQuota: false, supportsAutoSwitch: false,
};
const keyed = { ...bridge, id: "keyed", accountKind: "byok", acceptsApiProviders: true, canTokenAdd: true };
const native = { ...keyed, id: "native", source: undefined };
const oauth = { ...bridge, id: "login", source: undefined, canOAuthAdd: true };
const account = (adapter: string, authKind = "api-key"): AccountView => ({
  id: adapter, adapter, authKind, active: true, alias: "", user: "test", source: "live",
  inPool: false, seenAt: "", updatedAt: "",
});
const empty: AccountsSnapshot = {
  adapters: [], accounts: [], autoSwitch: {}, magpieAvailable: false, magpieImportCount: 0,
};

test("batch refresh reports stale windows and sign-in flags without counting a record twice", () => {
  const quota = { windows: [{ name: "5h", usedPercent: 0 }], readAt: "2026-01-01T00:00:00Z" };
  const current = { ...account("login"), quota: { ...quota, error: "renew later" } };
  const old = [1, 2, 3].map(i => ({ ...current, id: String(i), active: false, lapsed: "sign in" }));
  const result = quotaRefreshNotice({ ...empty, accounts: [current, ...old] });
  assert.equal(result.tone, "warning");
  assert.equal(result.title, "1 个账号额度未更新 · 3 条记录标为需重登");
  assert.equal(quotaRefreshNotice({ ...empty, accounts: old }).tone, "warning");
  const history = old.map(a => ({ ...a, previousLogin: true }));
  assert.equal(quotaRefreshNotice({ ...empty, accounts: [current, ...history] }).title, "1 个账号额度未更新");
  assert.equal(quotaRefreshNotice({ ...empty, accounts: [{ ...current, quota }, ...history] }).tone, "success");
  assert.equal(quotaRefreshNotice({ ...empty, accounts: history }).tone, "info");
  const previous = { ...empty, accounts: [current] };
  const clean = { ...empty, accounts: [{ ...current, quota }] };
  assert.equal(quotaRefreshNotice(mergeAccountReadings(previous, clean)).tone, "warning");
  const fresh = { ...quota, readAt: "2026-01-01T01:00:00Z" };
  const next = { ...empty, accounts: [{ ...current, quota: fresh }] };
  assert.equal(quotaRefreshNotice(mergeAccountReadings(previous, next)).tone, "success");
});

test("batch refresh considers only the active provider key and does not claim missing readings", () => {
  const provider = {
    id: "p", name: "p", preset: "", protocol: "openai", baseUrl: "", models: [], targets: {},
    createdAt: "", updatedAt: "",
  };
  const key = { id: "k", bindingId: "", alias: "", maskedKey: "", active: true, createdAt: "", updatedAt: "" };
  const inactive = { ...key, id: "old", active: false, probe: { error: "old" } };
  const notice = (keys: APIProviderKeyView[]) =>
    quotaRefreshNotice({ ...empty, providers: [{ ...provider, keys }] });
  assert.equal(notice([inactive]).tone, "info");
  assert.equal(notice([key]).tone, "warning");
  assert.equal(notice([{ ...key, probe: { invalid: true } }]).tone, "warning");
  assert.equal(notice([inactive, { ...key, probe: { status: "ok" } }]).tone, "success");
  assert.equal(quotaRefreshNotice({ ...empty, accounts: [account(bridge.id)], adapters: [bridge] }).tone, "info");
  assert.equal(quotaRefreshNotice({ ...empty, accounts: [account(bridge.id)], adapters: [{ ...bridge, supportsQuota: true }] }).tone, "warning");
});

test("runtime-only plugins have no empty account entry, even when selected on entry", () => {
  const snap = { ...empty, adapters: [bridge, oauth] };
  assert.deepEqual(platformAdapters(snap.adapters, []), [oauth]);
  const stale = { kind: "adapter", id: bridge.id } as const;
  assert.deepEqual(resolveRailSelection(snap, stale, bridge.id), { kind: "adapter", id: oauth.id });
  assert.deepEqual(resolveRailSelection({ ...empty, adapters: [bridge] }, stale), { kind: "adapter", id: "" });
});

test("a plugin can add and manage its own key independently of shared API providers", () => {
  assert.deepEqual(platformAdapters([keyed], []), [keyed]);
  assert.equal(defaultAddModeFor(keyed), "token");
  const snap: AccountsSnapshot = {
    ...empty, adapters: [native, keyed], accounts: [account(keyed.id), account(native.id)],
    providers: [{
      id: "pool", name: "Pool", targets: { keyed: true, native: true }, preset: "custom",
      protocol: "openai-completions", baseUrl: "", models: [], keys: [], createdAt: "", updatedAt: "",
    }],
  };
  const provider = { kind: "provider", id: "pool" } as const;
  assert.deepEqual(platformAdapters(snap.adapters, snap.accounts), [keyed]);
  assert.deepEqual(resolveRailSelection(snap, provider, keyed.id), { kind: "adapter", id: keyed.id });
  assert.deepEqual(resolveRailSelection(snap, provider, native.id), provider);
  assert.deepEqual(platformAdapters([native], [account(native.id, "oauth")]), [native]);
});

test("live-only plugins keep existing and rediscoverable accounts, never unsupported entries", () => {
  assert.deepEqual(platformAdapters([bridge], [account(bridge.id)]), [bridge]);
  assert.equal(canAddAccount(bridge), false);
  assert.deepEqual(platformAdapters([bridge], [], { bridge: 1 }), [bridge]);
  assert.deepEqual(platformAdapters([{ ...keyed, supported: false }], [account(keyed.id)]), []);
});

test("provider-only plugins retain provider management without an empty platform entry", () => {
  const providerOnly = { ...keyed, canTokenAdd: false };
  const snap = { ...empty, adapters: [providerOnly] };
  assert.deepEqual(platformAdapters(snap.adapters, []), []);
  assert.equal(memberAccountOptions(snap, providerOnly.id, "").canManage, true);
});

test("member binding offers independent plugin keys without exposing built-in provider profiles", () => {
  const key = account(keyed.id);
  const profile = account(native.id, "profile");
  const snap = { ...empty, adapters: [bridge, native, keyed], accounts: [key, profile] };
  assert.equal(memberAccountOptions(snap, bridge.id, "").canManage, false);
  assert.deepEqual(memberAccountOptions(snap, keyed.id, "").adapterAccounts, [key]);
  assert.deepEqual(memberAccountOptions(snap, native.id, "").adapterAccounts, []);
  assert.deepEqual(memberAccountOptions(snap, native.id, profile.id).adapterAccounts, [profile]);
  assert.equal(memberAccountOptions(snap, native.id, "").canManage, true);
});
