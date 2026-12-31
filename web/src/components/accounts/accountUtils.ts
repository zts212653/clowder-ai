import type {
  APIProviderView,
  AccountQuotaWindow,
  AccountView,
  Agent,
  AccountsSnapshot,
  AdapterAccountCapability,
} from "../../lib/api";
import { tr } from "../../lib/i18n.ts";
import type { ToastInput } from "../../lib/toast";

// The batch endpoint returns a snapshot even when a probe failed or was skipped.
// Describe its current state, without inferring a number of successful requests.
export function quotaRefreshNotice(snap: AccountsSnapshot): ToastInput {
  const supported = new Set(snap.adapters.filter(a => a.supportsQuota).map(a => a.id));
  let signIn = 0, missing = 0, keys = 0, hasReading = false;
  for (const a of snap.accounts) {
    // Newer servers may identify an expired row as a previous login of the active account.
    if (!a.active && a.lapsed && "previousLogin" in a && a.previousLogin === true) continue;
    if (a.lapsed) signIn++;
    else if (a.quota?.error || (!a.quota && supported.has(a.adapter))) missing++;
    else if (a.quota) hasReading = true;
  }
  for (const provider of snap.providers ?? []) {
    for (const key of provider.keys) {
      if (!key.active) continue;
      if (!key.probe || key.probe.error || key.probe.invalid) keys++;
      else hasReading = true;
    }
  }
  const issues = [
    missing && tr(`${missing} 个账号额度未更新`, `Account quotas not updated (${missing})`),
    signIn && tr(`${signIn} 条记录标为需重登`, `Marked for sign-in (${signIn})`),
    keys && tr(`${keys} 个默认密钥状态未更新`, `Default keys not updated (${keys})`),
  ].filter(Boolean);
  if (issues.length) return { tone: "warning", title: issues.join(" · ") };
  if (!hasReading) return { tone: "info", title: tr("暂无可用的额度记录", "No quota readings available") };
  return { tone: "success", title: tr("额度检查完成", "Quota check complete") };
}

export type AddTabMode = "oauth" | "token" | "import";
export type AddEntityKind = "account" | "provider";
export type RailSelection =
  | { kind: "adapter"; id: string }
  | { kind: "provider"; id: string };

export interface AddModalRequest {
  adapterId: string;
  mode?: AddTabMode;
  presetAlias: string;
  entityKind: AddEntityKind;
  keyTargetProvider: APIProviderView | null;
  lockAdapter: boolean;
  initialPreset?: string;
}

export function fmtResetShort(iso: string, compact: boolean): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return tr("即将重置", "Resets soon");
  const mins = Math.floor(diff / 60000);
  const hrs = Math.floor(mins / 60);
  const duration =
    mins < 60
      ? mins + "m"
      : hrs < 48
        ? hrs + "h " + (mins % 60) + "m"
        : Math.floor(hrs / 24) + "d " + (hrs % 24) + "h";
  return compact ? duration : tr(duration + " 后重置", "Resets in " + duration);
}

export function fmtDateShort(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function fmtSourceLabel(acc: AccountView, label: string): string {
  switch (acc.source) {
    case "live":
      return tr(`本机 ${label}`, `Local ${label}`);
    case "magpie":
      return tr("Magpie 导入", "Magpie import");
    case "setup-token":
      return "setup-token";
    case "api-key":
      return tr("API Key / 配置", "API Key / Config");
    case "oauth":
      return tr("猫咖保险库", "Clowder Vault");
    default:
      return tr("猫咖保险库", "Clowder Vault");
  }
}

export function shortRailLabel(label: string): string {
  return label.replace(/\s*\(DSH\)$/, "");
}

export function maxUsedPercent(acc: AccountView): number | null {
  const wins = acc.quota?.windows ?? [];
  const pctWins = wins.filter((w) => !w.display || w.usedPercent > 0);
  if (pctWins.length === 0) return null;
  let maxPct = 0;
  for (const w of pctWins) {
    if (w.usedPercent > maxPct) maxPct = w.usedPercent;
  }
  return maxPct;
}

export function accountDotClass(acc: AccountView): string {
  if (acc.lapsed) return "is-danger";
  if (acc.active) {
    const pct = maxUsedPercent(acc);
    if (pct !== null && pct >= 80) return "is-amber";
    return "is-blue";
  }
  return acc.inPool ? "is-green" : "is-muted";
}

export function adapterDotClass(items: AccountView[]): string {
  if (items.length === 0) return "is-muted";
  if (items.some((a) => a.lapsed)) return "is-danger";
  const active = items.find((a) => a.active);
  if (active) {
    const pct = maxUsedPercent(active);
    if (pct !== null && pct >= 80) return "is-amber";
    return "is-blue";
  }
  return "is-green";
}

export function defaultAddModeFor(cap?: AdapterAccountCapability): AddTabMode {
  if (cap?.canOAuthAdd) return "oauth";
  if (cap?.canTokenAdd) return "token";
  return "import";
}

export function canAddAccount(cap: AdapterAccountCapability): boolean {
  return cap.canOAuthAdd || cap.canTokenAdd;
}

function hasAccountWorkspace(
  cap: AdapterAccountCapability,
  accounts: AccountView[],
  dismissedLive?: AccountsSnapshot["dismissedLive"],
) {
  if (!cap.supported) return false;
  // Built-in BYOK profiles live under API providers. Plugins may also manage their own keys.
  if (cap.accountKind === "byok" && cap.source !== "plugin") {
    return accounts.some((account) => account.adapter === cap.id && account.authKind === "oauth");
  }
  return (
    canAddAccount(cap) ||
    (dismissedLive?.[cap.id] ?? 0) > 0 ||
    accounts.some((account) => account.adapter === cap.id)
  );
}

export function platformAdapters(
  adapters: AccountsSnapshot["adapters"],
  accounts: AccountsSnapshot["accounts"],
  dismissedLive?: AccountsSnapshot["dismissedLive"],
) {
  return adapters.filter((cap) => hasAccountWorkspace(cap, accounts, dismissedLive));
}

// Keep explicit bindings manageable even if the server recognizes an older login.
export function accountSections(accounts: AccountView[], agents: Pick<Agent, "accountId" | "routes">[]) {
  const visible: AccountView[] = [], previous: AccountView[] = [];
  for (const a of accounts) {
    if (a.previousLogin && !a.active && a.lapsed && !agents.some(ag =>
      ag.accountId === a.id || ag.routes?.some(r => r.accountId === a.id))) {
      previous.push(a);
    } else visible.push(a);
  }
  return { visible, previous };
}

export function memberAccountOptions(data: AccountsSnapshot | null, adapter: string, boundId: string) {
  const cap = data?.adapters.find((a) => a.id === adapter);
  const isBYOK = Boolean(cap?.acceptsApiProviders);
  const accounts = data?.accounts ?? [];
  const providerProfiles = isBYOK && cap?.source !== "plugin";
  const adapterAccounts = accounts.filter(
    (a) => a.adapter === adapter && (a.id === boundId || (!a.previousLogin && (!providerProfiles || a.authKind === "oauth"))),
  );
  const canManage = isBYOK || (!!cap && hasAccountWorkspace(cap, accounts, data?.dismissedLive));
  return { adapterAccounts, canManage, isBYOK };
}

export function resolveRailSelection(
  data: AccountsSnapshot,
  prev: RailSelection,
  preferAdapter?: string,
): RailSelection {
  const accountAdapters = platformAdapters(data.adapters, data.accounts, data.dismissedLive);
  const provs = data.providers ?? [];
  const withAccounts = new Set(data.accounts.map((a) => a.adapter));

  if (preferAdapter) {
    const matchedCap = data.adapters.find((a) => a.id === preferAdapter);
    if (matchedCap?.accountKind === "byok" && !accountAdapters.includes(matchedCap)) {
      const matchedProv = provs.find((p) => p.targets?.[preferAdapter]) ?? provs[0];
      if (matchedProv) return { kind: "provider", id: matchedProv.id };
    }
    if (accountAdapters.some((a) => a.id === preferAdapter)) {
      return { kind: "adapter", id: preferAdapter };
    }
  }
  if (prev.kind === "provider" && prev.id && provs.some((p) => p.id === prev.id)) {
    return prev;
  }
  if (prev.kind === "adapter" && prev.id && accountAdapters.some((a) => a.id === prev.id)) {
    return prev;
  }
  const firstLogged = accountAdapters.find((a) => withAccounts.has(a.id));
  if (firstLogged) return { kind: "adapter", id: firstLogged.id };
  if (provs.length > 0) return { kind: "provider", id: provs[0].id };
  const firstInstalled = accountAdapters.find((a) => a.installed);
  return { kind: "adapter", id: firstInstalled?.id ?? accountAdapters[0]?.id ?? "" };
}

export function groupWindows(windows: AccountQuotaWindow[]) {
  const groups = new Map<string, AccountQuotaWindow[]>();
  for (const win of windows) {
    const key = win.group || win.name;
    const group = groups.get(key) ?? [];
    group.push(win);
    groups.set(key, group);
  }
  return groups;
}
