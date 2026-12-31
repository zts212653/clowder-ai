import { Check, Copy, Globe, RefreshCw, Terminal } from "lucide-react";
import { useMemo } from "react";
import type { EventMode, IngressSource } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { NumberField } from "../ui/NumberField";
import type { SourceDraft } from "./IngressSettingsParts";

export function IngressRelayGroup({
  isNew,
  src,
  draft,
  setDraft,
  relayAvailable,
  relayConnected,
  copiedKey,
  confirmRotateRelay,
  relayCurlOf,
  onCopy,
  onConfirmRotateRelay,
  onRotateRelay,
}: {
  isNew: boolean;
  src: IngressSource | null;
  draft: SourceDraft;
  setDraft: (d: SourceDraft) => void;
  relayAvailable: boolean;
  relayConnected: boolean;
  copiedKey: string;
  confirmRotateRelay: boolean;
  relayCurlOf: (url: string) => string;
  onCopy: (key: string, text: string) => void;
  onConfirmRotateRelay: () => void;
  onRotateRelay: (src: IngressSource) => void;
}) {
  const { L } = useI18n();
  const publicUrl = !isNew && src?.relayEnabled ? src.relayWebhookUrl ?? "" : "";

  return (
    <div className="inset-group">
      <div className="inset-row">
        <span className="inset-label ingress-label-with-ico">
          <Globe size={13} />
          <span>{L("中继公网 Webhook", "Public relay webhook")}</span>
        </span>
        <button
          type="button"
          className={`ingress-toggle-pill${draft.relayEnabled ? "" : " is-off"}`}
          onClick={() => setDraft({ ...draft, relayEnabled: !draft.relayEnabled })}
        >
          <span className={`ingress-dot${draft.relayEnabled ? "" : " is-off"}`} />
          <span>{draft.relayEnabled ? L("已开启", "On") : L("未开启", "Off")}</span>
        </button>
      </div>

      {draft.relayEnabled && (
        <>
          {publicUrl ? (
            <>
              <div className="inset-div" />
              <div className="inset-row ingress-relay-url-row">
                <code className="ingress-relay-url-val">{publicUrl}</code>
                <div className="ingress-inline-actions">
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    onClick={() => onCopy(`relay-url:${src!.id}`, publicUrl)}
                  >
                    {copiedKey === `relay-url:${src!.id}` ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === `relay-url:${src!.id}` ? L("已复制 URL", "URL copied") : L("复制 URL", "Copy URL")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    onClick={() => onCopy(`relay-curl:${src!.id}`, relayCurlOf(publicUrl))}
                  >
                    {copiedKey === `relay-curl:${src!.id}` ? <Check size={12} /> : <Terminal size={12} />}
                    <span>{copiedKey === `relay-curl:${src!.id}` ? L("已复制 curl", "curl copied") : L("复制 curl", "Copy curl")}</span>
                  </button>
                  {confirmRotateRelay ? (
                    <button
                      type="button"
                      className="btn danger btn-sm"
                      onClick={() => onRotateRelay(src!)}
                    >
                      {L("确认重置", "Confirm reset")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn subtle btn-sm"
                      onClick={onConfirmRotateRelay}
                    >
                      <RefreshCw size={12} />
                      <span>{L("重置地址", "Reset URL")}</span>
                    </button>
                  )}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="inset-div" />
              <div className="inset-row ingress-note-row">
                <span className="ingress-sub-note">
                  {isNew
                    ? L("创建后自动生成高熵公网 URL，外部无需鉴权即可直接 POST。", "A high-entropy public URL will be generated after creation for direct POST without auth headers.")
                    : !relayAvailable
                      ? L("当前未配置可用中继地址，请先在「设置 → 远程访问」配置中继。", "No relay URL is available. Configure a relay in Settings → Remote Access first.")
                      : L("保存修改后生成并同步公网地址。", "Save changes to generate and sync your public webhook URL.")}
                </span>
              </div>
            </>
          )}
          <div className="inset-div" />
          <div className="inset-row ingress-note-row">
            <span className="ingress-sub-note">
              {L(
                "默认免鉴权直 POST（纯文本 / JSON 照单全收）；离线时中继加密暂存最新 100 条，超限丢弃最老条并在上线时附概览，整批最多合并唤醒 1 次。",
                "Direct POST without auth headers (plain text or JSON); encrypted offline ring buffer keeps the latest 100 items, shows a drop overview on reconnect, and consolidates wakeups to at most once per batch.",
              )}
              {relayAvailable && !relayConnected && (
                <> · {L("中继连接中", "Relay reconnecting")}</>
              )}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export function IngressWakeConditionsGroup({
  draft,
  setDraft,
}: {
  draft: SourceDraft;
  setDraft: (d: SourceDraft) => void;
}) {
  const { L } = useI18n();
  const cooldownPresets = useMemo(
    () => [
      { value: 0, label: L("不限", "Off"), sub: L("每次", "Every") },
      { value: 60, label: L("1 分钟", "1m"), sub: "60s" },
      { value: 300, label: L("5 分钟", "5m"), sub: "300s" },
      { value: 1800, label: L("30 分钟", "30m"), sub: "1800s" },
    ],
    [L],
  );
  const timeoutPresets = useMemo(
    () => [
      { value: 10, label: L("10 秒", "10s"), sub: L("快检", "Fast") },
      { value: 30, label: L("30 秒", "30s"), sub: L("默认", "Default") },
      { value: 60, label: L("60 秒", "60s"), sub: L("常规", "Normal") },
      { value: 180, label: L("3 分钟", "3m"), sub: L("长检", "Long") },
    ],
    [L],
  );
  const fallbackModes: { id: EventMode; label: string }[] = useMemo(
    () => [
      { id: "record", label: L("仅留痕（0 Token）", "Log only (0 token)") },
      { id: "notify", label: L("直接喊我（0 Token）", "Notify me (0 token)") },
    ],
    [L],
  );

  if (draft.defaultMode !== "wake") return null;

  return (
    <div className="inset-group">
      <div className="inset-row">
        <span className="inset-label">
          {L("关键词 / 正则预筛", "Keyword / regex filter")}
          <span className="ingress-hint">{L("（0 Token）", " (0 token)")}</span>
        </span>
        <input
          className="ingress-inset-input is-mono"
          value={draft.wakePattern}
          onChange={(e) => setDraft({ ...draft, wakePattern: e.target.value })}
          placeholder={L("留空不限，例如 ERROR|failed", "Leave blank for all, e.g. ERROR|failed")}
        />
      </div>
      <div className="inset-div" />
      <div className="inset-row">
        <span className="inset-label">{L("唤醒冷却间隔", "Wake cooldown")}</span>
        <NumberField
          value={draft.wakeCooldownSec}
          min={0}
          max={86400}
          step={30}
          unit={L("秒", "s")}
          sentinel={{ value: 0, label: L("不限", "Off") }}
          variant="inset"
          size="sm"
          popTitle={L("唤醒冷却间隔", "Wake cooldown")}
          rangeHint={L("冷却内自动降级", "Falls back during cooldown")}
          customPlaceholder={L("输入秒数", "Seconds")}
          presets={cooldownPresets}
          slider={{ min: 0, max: 3600, step: 60 }}
          ariaLabel={L("唤醒冷却间隔", "Wake cooldown")}
          onChange={(next) => setDraft({ ...draft, wakeCooldownSec: Math.max(0, next) })}
        />
      </div>
      <div className="inset-div" />
      <div className="inset-row ingress-check-row">
        <div className="ingress-check-head">
          <span className="inset-label">
            {L("进阶检查脚本", "Pre-flight check script")}
            <span className="ingress-hint">{L("（可选 · 本机执行）", " (optional · local)")}</span>
          </span>
          <div className="ingress-check-timeout">
            <span className="ingress-hint">{L("超时", "Timeout")}</span>
            <NumberField
              value={draft.wakeCheckTimeoutSec}
              min={1}
              max={300}
              step={5}
              unit={L("秒", "s")}
              variant="inset"
              size="sm"
              presets={timeoutPresets}
              popTitle={L("检查脚本超时", "Script timeout")}
              customPlaceholder="30"
              ariaLabel={L("检查脚本超时", "Script timeout")}
              onChange={(next) => setDraft({ ...draft, wakeCheckTimeoutSec: Math.max(1, Math.min(300, next)) })}
            />
          </div>
        </div>
        <textarea
          className="ingress-check-textarea"
          rows={2}
          value={draft.wakeCheckCmd}
          onChange={(e) => setDraft({ ...draft, wakeCheckCmd: e.target.value })}
          placeholder={L("stdin 传入事件原文，退出码 0 唤醒猫，退出码 1 降级跳过", "Event body on stdin; exit 0 wakes agent, exit 1 skips")}
        />
      </div>
      <div className="inset-div" />
      <div className="inset-row">
        <span className="inset-label">{L("未命中时降级为", "Fallback when skipped")}</span>
        <div className="seg">
          {fallbackModes.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`seg-btn${draft.wakeFallbackMode === m.id ? " is-active" : ""}`}
              onClick={() => setDraft({ ...draft, wakeFallbackMode: m.id })}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
