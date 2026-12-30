import { Check, ChevronDown, ChevronRight, LogIn, Plus, RefreshCw } from "lucide-react";
import { useRef, type RefObject } from "react";
import type { AccountsSnapshot, Agent, DetectedHarness } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import { memberAccountOptions } from "../accounts/accountUtils";
import { MemberPopoverPortal } from "./MemberPopoverPortal";
import type { MemberPopover } from "./useMembersDraft";

export interface MemberAccountRowProps {
  draft: Agent;
  aliasesText: string;
  currentHarness: DetectedHarness;
  accountsSnap: AccountsSnapshot | null;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  onRefresh: () => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenAccountsTab: (adapter: string) => void;
}

interface ProviderKeyOption {
  id: string;
  label: string;
  sub: string;
  invalid: boolean;
  active: boolean;
}

function buildMemberAccountDisplay(
  draft: Agent,
  currentHarness: DetectedHarness,
  accountsSnap: AccountsSnapshot | null,
  L: (zh: string, en: string) => string,
) {
  const trimmedAccId = (draft.accountId ?? "").trim();
  const { adapterAccounts, isBYOK, canManage } = memberAccountOptions(accountsSnap, draft.adapter, trimmedAccId);
  const unavailable = accountsSnap?.providerTargets?.find((t) => t.id === draft.adapter)?.unavailable;
  const providerKeyOptions: ProviderKeyOption[] =
    isBYOK && !unavailable
      ? (accountsSnap?.providers ?? []).flatMap((p) =>
          p.keys.map((k) => ({
            id: k.bindingId,
            label:
              k.alias && !/^(?:默认\s*Key|Default\s*Key)$/i.test(k.alias)
                ? `${p.name} · ${k.alias}`
                : p.name,
            sub: [k.maskedKey, k.probe?.balance || k.probe?.status || "", k.active ? L("默认", "Default") : ""]
              .filter(Boolean)
              .join(" · "),
            invalid: Boolean(k.probe?.invalid),
            active: k.active,
          })),
        )
      : [];
  const syncedProviderCount =
    isBYOK && !unavailable ? (accountsSnap?.providers ?? []).filter((p) => p.targets?.[draft.adapter]).length : 0;

  const boundAcc = trimmedAccId ? adapterAccounts.find((a) => a.id === trimmedAccId) ?? null : null;
  const boundProvKey = trimmedAccId ? providerKeyOptions.find((k) => k.id === trimmedAccId) ?? null : null;
  const activeHostAcc = adapterAccounts.find((a) => a.active) ?? null;
  const missingProvider = currentHarness.authProvider && currentHarness.authStatus === "logged_out";
  const hostLabel = currentHarness.authProvider ? (missingProvider ? "" : currentHarness.authProvider) : isBYOK
    ? syncedProviderCount > 0
      ? L(`已同步 ${syncedProviderCount} 个服务商`, `${syncedProviderCount} providers synced`)
      : activeHostAcc?.alias || (currentHarness.authStatus === "logged_in" ? [L("本机配置", "Local config"), currentHarness.id === "deepseek" && currentHarness.authAccount].filter(Boolean).join(" · ") : "")
    : activeHostAcc?.alias ||
      (currentHarness.authStatus === "logged_in" ? currentHarness.authAccount || L("已登录", "Signed in") : "");
  const isBound = Boolean(trimmedAccId);
  const dotTone = boundProvKey
    ? boundProvKey.invalid ? "is-danger" : "is-blue"
    : boundAcc
      ? boundAcc.lapsed ? "is-danger" : "is-blue"
      : isBound ? "is-warn" : hostLabel ? "is-ok" : "is-warn";
  const triggerLabel = boundProvKey
    ? boundProvKey.label
    : boundAcc
      ? boundAcc.alias
      : isBound
        ? L("绑定凭据已失效", "Bound credential expired")
        : missingProvider ? (currentHarness.authDetail || L("缺少环境变量", "Missing env var"))
        : hostLabel
          ? isBYOK ? hostLabel : L(`跟随当前 · ${hostLabel}`, `Follow active · ${hostLabel}`)
          : isBYOK ? L("未配密钥", "No key") : L("未登录", "Not signed in");

  return {
    isBYOK, canManage, unavailable, adapterAccounts, providerKeyOptions,
    boundAcc, boundProvKey, hostLabel, isBound, dotTone, triggerLabel,
  };
}

interface MemberAccountPopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
  draft: Agent;
  currentHarness: DetectedHarness;
  isBYOK: boolean;
  hostLabel: string;
  isBound: boolean;
  providerKeyOptions: ProviderKeyOption[];
  adapterAccounts: NonNullable<AccountsSnapshot["accounts"]>;
  onSelectAccountId: (id: string) => void;
  onClose: () => void;
  onRefresh: () => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenAccountsTab?: (adapter: string) => void;
}

function MemberNativeAccountsSection({
  draft, currentHarness, isBYOK, adapterAccounts, onSelectAccountId,
}: {
  draft: Agent;
  currentHarness: DetectedHarness;
  isBYOK: boolean;
  adapterAccounts: NonNullable<AccountsSnapshot["accounts"]>;
  onSelectAccountId: (id: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="custom-pop-div" />
      <div className="custom-pop-sec">
        {isBYOK ? L("独立绑定原生账号（可并发隔离）", "Dedicated native account (isolated concurrency)") : L("独立绑定账号（可并发隔离）", "Dedicated account (isolated concurrency)")}
      </div>
      {adapterAccounts.length > 0 ? (
        adapterAccounts.map((acc) => {
          const subText = acc.lapsed
            ? L("凭据已失效，请先重登", "Credentials expired; sign in again")
            : [acc.email && acc.email !== acc.alias ? acc.email : "", acc.plan || "", acc.active && !currentHarness.authProvider ? L("本机当前", "Active local") : ""]
                .filter(Boolean).join(" · ");
          return (
            <button
              key={acc.id} type="button"
              className={`custom-pop-item member-acct-opt${acc.lapsed ? " is-disabled" : ""}`}
              disabled={Boolean(acc.lapsed)} onClick={() => onSelectAccountId(acc.id)}
            >
              <span className={`member-acct-dot ${acc.lapsed ? "is-danger" : acc.active ? "is-blue" : "is-ok"}`} />
              <span className="member-acct-opt-txt">
                <span className="member-acct-opt-name">{acc.alias}</span>
                {subText && <span className="member-acct-opt-sub">{subText}</span>}
              </span>
              {draft.accountId === acc.id && <Check size={13} color="var(--blue)" />}
            </button>
          );
        })
      ) : (
        <div className="member-acct-empty">{L(`暂无已保存的 ${currentHarness.label} 账号`, `No saved ${currentHarness.label} accounts`)}</div>
      )}
    </>
  );
}

function MemberAccountPopover({
  anchorRef, draft, currentHarness, isBYOK, hostLabel, isBound,
  providerKeyOptions, adapterAccounts,
  onSelectAccountId, onClose, onRefresh, onRequestHarnessLogin, onOpenAccountsTab,
}: MemberAccountPopoverProps) {
  const { L } = useI18n();
  return (
    <MemberPopoverPortal anchorRef={anchorRef} align="right" className="member-acct-pop">
      <button type="button" className="custom-pop-item member-acct-opt" onClick={() => onSelectAccountId("")}>
        <span className={`member-acct-dot ${hostLabel ? "is-ok" : "is-warn"}`} />
        <span className="member-acct-opt-txt">
          <span className="member-acct-opt-name">
            {currentHarness.authProvider
              ? L("跟随本机当前供应商", "Follow local provider")
              : !isBYOK
                ? L("跟随本机当前账号", "Follow active local account")
                : currentHarness.id === "deepseek" || adapterAccounts.length > 0
                  ? L("跟随本机 / 已同步服务商", "Follow local / synced providers")
                  : L("跟随已同步服务商", "Follow synced providers")}
          </span>
          <span className="member-acct-opt-sub">
            {currentHarness.authProvider && !hostLabel ? currentHarness.authDetail : hostLabel
              ? L(`当前：${hostLabel}`, `Current: ${hostLabel}`)
              : isBYOK ? L("尚未同步 API 服务商", "No API providers synced yet") : L("当前未登录", "Not signed in")}
          </span>
        </span>
        {!isBound && <Check size={13} color="var(--blue)" />}
      </button>

      {isBYOK && (
        <>
          <div className="custom-pop-div" />
          <div className="custom-pop-sec">{L("独立绑定 API 密钥（并发隔离）", "Dedicated API key (isolated concurrency)")}</div>
          {providerKeyOptions.length > 0 ? (
            providerKeyOptions.map((opt) => (
              <button
                key={opt.id} type="button"
                className={`custom-pop-item member-acct-opt${opt.invalid ? " is-disabled" : ""}`}
                disabled={opt.invalid} onClick={() => onSelectAccountId(opt.id)}
              >
                <span className={`member-acct-dot ${opt.invalid ? "is-danger" : opt.active ? "is-blue" : "is-ok"}`} />
                <span className="member-acct-opt-txt">
                  <span className="member-acct-opt-name">{opt.label}</span>
                  {opt.sub && <span className="member-acct-opt-sub">{opt.sub}</span>}
                </span>
                {draft.accountId === opt.id && <Check size={13} color="var(--blue)" />}
              </button>
            ))
          ) : (
            <div className="member-acct-empty">{L("暂无已保存的 API 服务商密钥", "No saved API provider keys")}</div>
          )}
        </>
      )}

      {(!isBYOK || adapterAccounts.length > 0) && (
        <MemberNativeAccountsSection
          draft={draft} currentHarness={currentHarness} isBYOK={isBYOK}
          adapterAccounts={adapterAccounts} onSelectAccountId={onSelectAccountId}
        />
      )}

      <div className="custom-pop-div" />
      {currentHarness.authProvider && currentHarness.authStatus === "logged_out" && (
        <button type="button" className="custom-pop-item" onClick={() => { onClose(); onRefresh(); }}>
          <RefreshCw size={13} />
          <span className="custom-pop-label">{L("重新检测本机配置", "Check local configuration again")}</span>
        </button>
      )}
      {!currentHarness.authProvider && currentHarness.authStatus === "logged_out" && currentHarness.canLogin && onRequestHarnessLogin && (
        <button
          type="button" className="custom-pop-item"
          onClick={() => {
            onClose();
            onRequestHarnessLogin({
              adapter: currentHarness.id,
              reason: L(`${currentHarness.label} 当前未登录，完成授权后即可使用`, `${currentHarness.label} is not signed in. Authorize to start using it.`),
            });
          }}
        >
          <LogIn size={13} />
          <span className="custom-pop-label">{L(`立即登录 ${currentHarness.label}`, `Sign in to ${currentHarness.label}`)}</span>
        </button>
      )}
      {onOpenAccountsTab && (
        <button type="button" className="custom-pop-item" onClick={() => onOpenAccountsTab(draft.adapter)}>
          <Plus size={13} />
          <span className="custom-pop-label">{L(`添加 / 管理 ${currentHarness.label} 账号`, `Add / manage ${currentHarness.label} accounts`)}</span>
          <ChevronRight size={13} style={{ color: "var(--ink-3)" }} />
        </button>
      )}
    </MemberPopoverPortal>
  );
}

export function MemberAccountRow({
  draft, aliasesText, currentHarness, accountsSnap, openPop, setOpenPop,
  updateMemberDraft, onRefresh, onRequestHarnessLogin, onOpenAccountsTab,
}: MemberAccountRowProps) {
  const { L } = useI18n();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const display = buildMemberAccountDisplay(draft, currentHarness, accountsSnap, L);
  const { isBYOK, unavailable, boundAcc, boundProvKey, hostLabel, dotTone, triggerLabel } = display;
  if (!display.canManage && !display.isBound && !currentHarness.canLogin && !currentHarness.authProvider) {
    return null;
  }

  return (
    <>
      <div className="inset-row" onClick={(e) => e.stopPropagation()}>
        <span className="inset-label">{isBYOK ? L("密钥", "API Key") : L("账号", "Account")}</span>
        <button
          ref={triggerRef}
          type="button"
          className={`inset-ghost-btn inset-value-btn${openPop === "account" ? " is-open" : ""}`}
          title={
            boundProvKey
              ? L(`独立绑定 API 密钥：${boundProvKey.label}`, `Bound API key: ${boundProvKey.label}`)
              : boundAcc
                ? L(`独立绑定账号：${boundAcc.alias}${boundAcc.email && boundAcc.email !== boundAcc.alias ? ` (${boundAcc.email})` : ""}`, `Bound account: ${boundAcc.alias}${boundAcc.email && boundAcc.email !== boundAcc.alias ? ` (${boundAcc.email})` : ""}`)
                : hostLabel
                  ? L(`跟随当前 ${currentHarness.label} 配置：${hostLabel}`, `Follow active ${currentHarness.label} config: ${hostLabel}`)
                  : L(`${currentHarness.label} 尚未配置凭据`, `${currentHarness.label} has no credentials configured`)
          }
          onClick={() => setOpenPop(openPop === "account" ? "none" : "account")}
        >
          <span className={`member-acct-dot ${dotTone}`} />
          <span className="inset-value-txt">{triggerLabel}</span>
          {(boundAcc || boundProvKey) && <span className="member-acct-tag">{L("独立", "Dedicated")}</span>}
          <ChevronDown size={13} className="custom-select-caret" />
        </button>

        {openPop === "account" && (
          <MemberAccountPopover
            anchorRef={triggerRef}
            draft={draft} currentHarness={currentHarness} isBYOK={isBYOK}
            hostLabel={hostLabel} isBound={display.isBound}
            providerKeyOptions={display.providerKeyOptions} adapterAccounts={display.adapterAccounts}
            onSelectAccountId={(id) => { updateMemberDraft({ ...draft, accountId: id }, aliasesText, true); setOpenPop("none"); }}
            onClose={() => setOpenPop("none")}
            onRefresh={onRefresh} onRequestHarnessLogin={onRequestHarnessLogin}
            onOpenAccountsTab={display.canManage ? onOpenAccountsTab : undefined}
          />
        )}
      </div>
      {unavailable && (
        <div className="inset-hint">
          {L("OpenCode 2.x 仅支持跟随本机配置，独立密钥请用 Pi 或 DSH。", "OpenCode 2.x uses local credentials. Use Pi or DSH for per-member keys.")}
        </div>
      )}
      <div className="inset-div" />
    </>
  );
}
