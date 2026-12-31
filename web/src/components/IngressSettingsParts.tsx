import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { Agent, EventMode, IngressSource, Locale, Project } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { NumberField } from "../ui/NumberField";
import { SelectField } from "../ui/SelectField";

export type IngressView = "list" | "detail" | "new";

export interface SourceDraft {
  id: string;
  name: string;
  defaultMode: EventMode;
  defaultProjectId: string;
  defaultTargets: string[];
  maxWakesText: string;
  hmacSecret: string;
  clearHmac: boolean;
  enabled: boolean;
  relayEnabled: boolean;
  wakePattern: string;
  wakeCooldownSec: number;
  wakeCheckCmd: string;
  wakeCheckTimeoutSec: number;
  wakeFallbackMode: EventMode;
}

export function blankDraft(): SourceDraft {
  return {
    id: "", name: "", defaultMode: "wake", defaultProjectId: "",
    defaultTargets: [], maxWakesText: "10", hmacSecret: "", clearHmac: false, enabled: true,
    relayEnabled: false, wakePattern: "", wakeCooldownSec: 0,
    wakeCheckCmd: "", wakeCheckTimeoutSec: 30, wakeFallbackMode: "record",
  };
}

export function draftFromSource(src: IngressSource): SourceDraft {
  return {
    id: src.id, name: src.name, defaultMode: src.defaultMode,
    defaultProjectId: src.defaultProjectId ?? "", defaultTargets: [...(src.defaultTargets ?? [])],
    maxWakesText: String(src.maxWakesPerHour), hmacSecret: "", clearHmac: false, enabled: src.enabled,
    relayEnabled: Boolean(src.relayEnabled),
    wakePattern: src.wakePattern ?? "",
    wakeCooldownSec: src.wakeCooldownSec ?? 0,
    wakeCheckCmd: src.wakeCheckCmd ?? "",
    wakeCheckTimeoutSec: src.wakeCheckTimeoutSec || 30,
    wakeFallbackMode: src.wakeFallbackMode === "notify" ? "notify" : "record",
  };
}

export function parseMaxWakes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 10;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || String(n) !== trimmed) return null;
  if (n === 0 || n < -1 || n > 500) return null;
  return n;
}

export function formatLastEvent(iso?: string, locale?: Locale): string {
  if (!iso) return tr("尚未收到事件", "No events yet", locale);
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return tr("尚未收到事件", "No events yet", locale);
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return tr("刚刚收到事件", "Just now", locale);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr(`${diffMin} 分钟前`, `${diffMin}m ago`, locale);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return tr(`${diffHour} 小时前`, `${diffHour}h ago`, locale);
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) {
    return tr(`昨天 ${hh}:${mm}`, `Yesterday ${hh}:${mm}`, locale);
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function sameTargets(a: string[] = [], b: string[] = []): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

export function IngressTokenBanner({
  freshToken, onlyForSourceId, copiedKey, onCopy, onDismiss,
}: {
  freshToken: { sourceId: string; token: string } | null;
  onlyForSourceId?: string;
  copiedKey: string;
  onCopy: (key: string, text: string) => void;
  onDismiss: () => void;
}) {
  const { L } = useI18n();
  if (!freshToken) return null;
  if (onlyForSourceId && freshToken.sourceId !== onlyForSourceId) return null;
  const copied = copiedKey === "fresh-token";
  return (
    <div className="ingress-token-box">
      <div className="ingress-token-head">
        <span>
          <strong>{freshToken.sourceId}</strong> {L("新 Token（仅展示一次，请立即保存）", "new token (shown once — save it now)")}
        </span>
        <div className="ingress-inline-actions">
          <button type="button" className="btn primary btn-sm" onClick={() => onCopy("fresh-token", freshToken.token)}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? L("已复制", "Copied") : L("复制 Token", "Copy token")}</span>
          </button>
          <button type="button" className="icon-btn" title={L("收起", "Dismiss")} onClick={onDismiss}>
            <X size={14} />
          </button>
        </div>
      </div>
      <code className="ingress-token-val">{freshToken.token}</code>
    </div>
  );
}

export function IngressIdentityGroup({
  isNew, src, draft, setDraft, copiedKey, confirmRotate,
  endpointOf, curlOf, onCopy, onConfirmRotate, onRotate,
}: {
  isNew: boolean;
  src: IngressSource | null;
  draft: SourceDraft;
  setDraft: (d: SourceDraft) => void;
  copiedKey: string;
  confirmRotate: boolean;
  endpointOf: (id: string) => string;
  curlOf: (src: IngressSource) => string;
  onCopy: (key: string, text: string) => void;
  onConfirmRotate: () => void;
  onRotate: (src: IngressSource) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inset-group">
      <div className="inset-row">
        <span className="inset-label">{L("显示名称", "Display name")}</span>
        <input className="ingress-inset-input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={L("例如 GitHub Webhook", "e.g., GitHub Webhook")} />
      </div>
      <div className="inset-div" />
      <div className="inset-row">
        <span className="inset-label">{L("收件口 ID", "Ingress ID")}</span>
        {isNew ? (
          <input className="ingress-inset-input is-mono" value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} placeholder="github / monitor / feishu" />
        ) : (
          <code className="ingress-path-val">/api/v1/ingest/{src?.id}</code>
        )}
      </div>

      {!isNew && src && (
        <>
          <div className="inset-div" />
          <div className="inset-row">
            <span className="inset-label">
              {L("接入与调试", "Endpoint & test")}
              {src.tokenPrefix && <code className="ingress-token-prefix">{src.tokenPrefix}</code>}
            </span>
            <div className="ingress-inline-actions">
              <button type="button" className="btn subtle btn-sm" onClick={() => onCopy(`url:${src.id}`, endpointOf(src.id))}>
                {copiedKey === `url:${src.id}` ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === `url:${src.id}` ? L("已复制 URL", "URL copied") : L("复制 URL", "Copy URL")}</span>
              </button>
              <button type="button" className="btn subtle btn-sm" onClick={() => onCopy(`curl:${src.id}`, curlOf(src))}>
                {copiedKey === `curl:${src.id}` ? <Check size={12} /> : <Terminal size={12} />}
                <span>{copiedKey === `curl:${src.id}` ? L("已复制 curl", "curl copied") : L("复制 curl", "Copy curl")}</span>
              </button>
              {confirmRotate ? (
                <button type="button" className="btn danger btn-sm" onClick={() => onRotate(src)}>
                  {L("确认轮换", "Confirm rotate")}
                </button>
              ) : (
                <button type="button" className="btn subtle btn-sm" onClick={onConfirmRotate}>
                  <KeyRound size={12} /><span>{L("轮换 Token", "Rotate token")}</span>
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export function IngressRoutingGroup({
  isNew, src, draft, setDraft, projects, availableAgents, modeMeta, maxWakesPresets, onToggleTarget,
}: {
  isNew: boolean;
  src: IngressSource | null;
  draft: SourceDraft;
  setDraft: (d: SourceDraft) => void;
  projects: Project[];
  availableAgents: Agent[];
  modeMeta: Record<EventMode, { short: string; label: string; cls: string }>;
  maxWakesPresets: { value: number; label: string; sub: string }[];
  onToggleTarget: (agentId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inset-group">
      <div className="inset-row">
        <span className="inset-label">{L("默认处理方式", "Default handling")}</span>
        <div className="seg">
          {(["wake", "record", "notify"] as EventMode[]).map((m) => (
            <button key={m} type="button" className={`seg-btn${draft.defaultMode === m ? " is-active" : ""}`} onClick={() => setDraft({ ...draft, defaultMode: m })}>
              {modeMeta[m].label}
            </button>
          ))}
        </div>
      </div>
      <div className="inset-div" />
      <div className="inset-row">
        <span className="inset-label">{L("默认绑定项目", "Default project")}</span>
        <SelectField
          variant="inset" defaultValue="" ariaLabel={L("默认绑定项目", "Default project")} value={draft.defaultProjectId}
          options={[{ value: "", label: L("不预设项目", "None") }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
          onChange={(next) => setDraft({ ...draft, defaultProjectId: next })}
        />
      </div>
      <div className="inset-div" />
      <div className="inset-row">
        <span className="inset-label">{L("每小时最多唤醒次数", "Max wakes per hour")}</span>
        <NumberField
          value={draft.maxWakesText.trim() !== "" && Number.isFinite(Number(draft.maxWakesText)) ? Number(draft.maxWakesText) : -1}
          min={-1} max={500} step={5} unit={L("次", "/hr")} sentinel={{ value: -1, label: L("不限", "Unlimited") }}
          variant="inset" size="sm" popTitle={L("每小时唤醒上限", "Hourly wake limit")} rangeHint={L("防循环触发", "Prevents loops")}
          customPlaceholder={L("输入次数", "Enter count")} presets={maxWakesPresets} slider={{ min: 5, max: 120, step: 5 }}
          ariaLabel={L("每小时最多唤醒次数", "Max wakes per hour")}
          onChange={(next) => setDraft({ ...draft, maxWakesText: String(next) })}
        />
      </div>
      {availableAgents.length > 0 && (
        <>
          <div className="inset-div" />
          <div className="inset-row ingress-targets-row">
            <span className="inset-label">
              {L("默认唤醒成员", "Default members")}<span className="ingress-hint">{L("（可选）", " (optional)")}</span>
            </span>
            <div className="ingress-avatar-row" role="group" aria-label={L("默认唤醒成员", "Default members")}>
              {availableAgents.map((a) => {
                const active = draft.defaultTargets.includes(a.id);
                const hasAny = draft.defaultTargets.length > 0;
                return (
                  <button
                    key={a.id} type="button"
                    className={`ingress-av-btn${active ? " is-active" : hasAny ? " is-dim" : " is-idle"}`}
                    aria-pressed={active}
                    aria-label={active ? L(`取消默认唤醒 ${a.displayName}`, `Remove ${a.displayName} from default wake`) : L(`默认唤醒 ${a.displayName}`, `Wake ${a.displayName} by default`)}
                    title={active ? L(`${a.displayName}（已选 · 点击取消）`, `${a.displayName} (selected — click to remove)`) : L(`${a.displayName}（点击设为默认唤醒）`, `${a.displayName} (click to wake by default)`)}
                    onClick={() => onToggleTarget(a.id)}
                  >
                    <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                    {active && <span className="ingress-av-check" aria-hidden="true"><Check size={8} strokeWidth={3} /></span>}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
      <div className="inset-div" />
      <div className="inset-row">
        <span className="inset-label">{L("可选 HMAC-SHA256 密钥", "Optional HMAC-SHA256 secret")}</span>
        <div className="ingress-hmac-cell">
          <input
            type="password" className="ingress-inset-input" value={draft.hmacSecret}
            onChange={(e) => setDraft({ ...draft, hmacSecret: e.target.value, clearHmac: false })}
            placeholder={!isNew && src?.hasHmacSecret && !draft.clearHmac ? L("已配置（留空保持不变）", "Configured (leave blank to keep)") : L("留空则仅用 Bearer Token", "Leave blank for Bearer token only")}
          />
          {!isNew && src?.hasHmacSecret && !draft.clearHmac && !draft.hmacSecret && (
            <button type="button" className="ingress-clear-link" onClick={() => setDraft({ ...draft, clearHmac: true })}>
              {L("清除", "Clear")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function IngressDetailFooter({
  isNew, src, confirmDelete, savedNotice, submitting, isDetailDirty,
  onAskDelete, onCancelDelete, onDelete, onCancelNew, onCreate, onSave,
}: {
  isNew: boolean;
  src: IngressSource | null;
  confirmDelete: boolean;
  savedNotice: string;
  submitting: boolean;
  isDetailDirty: boolean;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: (src: IngressSource) => void;
  onCancelNew: () => void;
  onCreate: () => void;
  onSave: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="member-detail-foot">
      {!isNew && src ? (
        confirmDelete ? (
          <div className="ingress-inline-confirm">
            <span>{L("删除后外部请求将返回 404", "Incoming requests will return 404 after deletion")}</span>
            <button type="button" className="btn danger btn-sm" onClick={() => onDelete(src)}>{L("确认删除", "Confirm delete")}</button>
            <button type="button" className="btn ghost btn-sm" onClick={onCancelDelete}>{L("取消", "Cancel")}</button>
          </div>
        ) : (
          <button type="button" className="btn ghost btn-sm ingress-del-btn" onClick={onAskDelete}>
            <Trash2 size={13} /><span>{L("删除收件口", "Delete ingress")}</span>
          </button>
        )
      ) : (
        <button type="button" className="btn ghost" onClick={onCancelNew}>{L("取消", "Cancel")}</button>
      )}

      <div className="ingress-inline-actions">
        {savedNotice && <span className="ingress-saved-msg">{savedNotice}</span>}
        {isNew ? (
          <button type="button" className="btn primary" disabled={submitting} onClick={onCreate}>
            {submitting ? L("创建中...", "Creating…") : L("创建并生成 Token", "Create & generate token")}
          </button>
        ) : (
          <button type="button" className="btn primary" disabled={!isDetailDirty || submitting} onClick={onSave}>
            {submitting ? L("保存中...", "Saving…") : L("保存修改", "Save changes")}
          </button>
        )}
      </div>
    </div>
  );
}

export function IngressSourceRow({
  src, idx, modeMeta, projects, agents, resolvedLocale, copiedKey,
  endpointOf, curlOf, relayCurlOf, onOpenDetail, onCopy,
}: {
  src: IngressSource;
  idx: number;
  modeMeta: Record<EventMode, { short: string; label: string; cls: string }>;
  projects: Project[];
  agents: Agent[];
  resolvedLocale: Locale;
  copiedKey: string;
  endpointOf: (id: string) => string;
  curlOf: (src: IngressSource) => string;
  relayCurlOf: (url: string) => string;
  onOpenDetail: (src: IngressSource) => void;
  onCopy: (key: string, text: string) => void;
}) {
  const { L } = useI18n();
  const mm = modeMeta[src.defaultMode];
  const projName = projects.find((p) => p.id === src.defaultProjectId)?.name;
  const targetAgents = (src.defaultTargets ?? [])
    .map((id) => agents.find((a) => a.id === id))
    .filter((a): a is Agent => Boolean(a));
  const hasPublicUrl = Boolean(src.relayEnabled && src.relayWebhookUrl);
  const hasWakeConditions = src.defaultMode === "wake" && Boolean(src.wakePattern || src.wakeCooldownSec || src.wakeCheckCmd);
  const copyUrl = hasPublicUrl ? src.relayWebhookUrl! : endpointOf(src.id);
  const copyCurl = hasPublicUrl ? relayCurlOf(src.relayWebhookUrl!) : curlOf(src);

  return (
    <div>
      {idx > 0 && <div className="inset-div" />}
      <div
        className={`ingress-list-row${src.enabled ? "" : " is-dim"}`} role="button" tabIndex={0}
        onClick={() => onOpenDetail(src)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpenDetail(src); } }}
      >
        <div className="ingress-row-main">
          <div className="ingress-row-top">
            <span className={`ingress-dot${src.enabled ? "" : " is-off"}`} />
            <span className="ingress-row-name">{src.name}</span>
            <span className={`ingress-mode-pill is-${mm.cls}`}>{mm.short}</span>
            {targetAgents.length > 0 && (
              <span className="ingress-row-avatars" title={L(`默认唤醒：${targetAgents.map((a) => a.displayName).join("、")}`, `Default wake: ${targetAgents.map((a) => a.displayName).join(", ")}`)}>
                {targetAgents.map((a) => (
                  <span key={a.id} className="ingress-row-av"><AgentAvatar agent={a} size={AVATAR_SIZE.compact} /></span>
                ))}
              </span>
            )}
            {src.relayEnabled && <span className="ingress-micro-tag is-public">{L("公网", "Public")}</span>}
            {src.hasHmacSecret && <span className="ingress-micro-tag">HMAC</span>}
          </div>
          <div className="ingress-row-meta">
            <code>/api/v1/ingest/{src.id}</code>
            {projName && <span>· {projName}</span>}
            {hasWakeConditions && <span>· {L("条件唤醒", "Conditional")}</span>}
            <span>· {src.maxWakesPerHour < 0 ? L("不限频", "Unlimited") : L(`${src.maxWakesPerHour} 次/时`, `${src.maxWakesPerHour}/hr`)}</span>
            <span>· {formatLastEvent(src.lastEventAt, resolvedLocale)}</span>
          </div>
        </div>
        <div className="ingress-row-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="icon-btn"
            title={hasPublicUrl ? L("复制公网 Webhook URL", "Copy public webhook URL") : L("复制 Webhook URL", "Copy webhook URL")}
            onClick={() => onCopy(`url:${src.id}`, copyUrl)}
          >
            {copiedKey === `url:${src.id}` ? <Check size={13} /> : <Copy size={13} />}
          </button>
          <button type="button" className="icon-btn" title={L("复制 curl 示例", "Copy curl example")} onClick={() => onCopy(`curl:${src.id}`, copyCurl)}>
            {copiedKey === `curl:${src.id}` ? <Check size={13} /> : <Terminal size={13} />}
          </button>
          <span className="ingress-row-chev"><ChevronRight size={15} /></span>
        </div>
      </div>
    </div>
  );
}

export function IngressLocalCliDock({
  localCliExample, copiedKey, cliExpanded, onCopy, onToggleExpand,
}: {
  localCliExample: string;
  copiedKey: string;
  cliExpanded: boolean;
  onCopy: () => void;
  onToggleExpand: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ingress-cli-dock">
      <div className="ingress-cli-dock-row">
        <div className="ingress-cli-dock-left">
          <Terminal size={14} className="ingress-cli-ico" />
          <span className="ingress-cli-title">{L("本机 CLI 免配置", "Zero-config local CLI")}</span>
          <code className="ingress-cli-inline">{localCliExample}</code>
        </div>
        <div className="ingress-inline-actions">
          <button type="button" className="btn btn-sm" onClick={onCopy}>
            {copiedKey === "cli-example" ? <Check size={12} /> : <Copy size={12} />}
            <span>{copiedKey === "cli-example" ? L("已复制", "Copied") : L("复制命令", "Copy command")}</span>
          </button>
          <button type="button" className="icon-btn" title={cliExpanded ? L("收起示例", "Collapse example") : L("展开示例", "Expand example")} onClick={onToggleExpand}>
            {cliExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        </div>
      </div>
      {cliExpanded && (
        <div className="ingress-cli-expand">
          <pre className="ingress-cli-pre">{localCliExample}</pre>
          <div className="ingress-cli-note">
            {L("本机脚本或 Cron 直接运行即可投递事件，无需预先创建收件口或填写 Token。", "Local scripts and cron jobs can emit events directly without creating an ingress or token.")}
          </div>
        </div>
      )}
    </div>
  );
}
