import {
  ArrowLeft, ArrowRight, Bot, Clock, Copy, ExternalLink, Globe,
  Layers, MessageSquareQuote, PauseCircle, RotateCw, WifiOff, X,
} from "lucide-react";
import type { ReactNode, RefObject } from "react";
import type { Agent } from "../lib/api";
import { classifyBrowserError } from "../lib/browserViewport";
import type { BrowserState } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";

export interface BrowserEventBanner { kind: "ok" | "neutral" | "error"; text: string; }

type Localize = ReturnType<typeof useI18n>["L"];

function getBrowserErrorReason(issue: string | undefined, L: Localize): string {
  switch (classifyBrowserError(issue)) {
    case "blocked_origin": return L("为保护本机安全，内置浏览器不支持访问猫咖自身地址，请在默认浏览器中打开", "For local security, the built-in browser cannot open Clowder's own address. Open it in your default browser.");
    case "cert": return L("无法验证此网站的安全证书", "The site certificate could not be verified");
    case "timeout": return L("连接超时，请稍后重试", "Connection timed out. Try again later.");
    case "interrupted": return L("连接已中断，请重试", "Connection interrupted. Try again.");
    case "offline": return L("网络已断开，请检查连接", "You appear to be offline.");
    case "not_found": return L("找不到网站，请检查网址", "Site not found. Check the address.");
    case "connect": return L("无法连接到网站", "Could not connect to the site");
    default: return L("请检查网址或稍后重试", "Check the address or try again later.");
  }
}

function formatBrowserOperationLabel(op: string | undefined, L: Localize): string {
  switch (op) {
    case "browser_navigate": return L("跳转网页", "Navigating");
    case "browser_snapshot": return L("读取页面快照", "Reading snapshot");
    case "browser_click": return L("点击页面元素", "Clicking element");
    case "browser_type": return L("输入文本", "Typing text");
    case "browser_press": return L("按键操作", "Pressing key");
    case "browser_hover": return L("悬停元素", "Hovering element");
    case "browser_select": return L("选择下拉项", "Selecting option");
    case "browser_scroll": return L("滚动页面", "Scrolling page");
    case "browser_upload": return L("上传文件", "Uploading file");
    case "browser_screenshot": return L("截取画面", "Taking screenshot");
    case "browser_dialog": return L("处理弹窗", "Handling dialog");
    case "browser_wait": return L("等待页面就绪", "Waiting for page");
    case "browser_console": return L("读取控制台", "Reading console");
    default: return L("执行页面操作", "Operating page");
  }
}

function BrowserActionButton({ label, icon, onClick, disabled = false, compact = false }: {
  label: string; icon: ReactNode; onClick: () => void; disabled?: boolean; compact?: boolean;
}) {
  return (
    <button className={compact ? "browser-extra" : ""} data-native-tooltip title={label} aria-label={label} disabled={disabled} onClick={onClick}>
      {icon}
    </button>
  );
}

export function BrowserToolbar({
  addressRef, url, current, state, loading, issue, limit, notice,
  onUrlChange, onRun, onNotice, onCopy, onQuote, onExternal,
}: {
  addressRef: RefObject<HTMLInputElement | null>; url: string; current: string;
  state?: BrowserState; loading: boolean; issue?: string; limit?: BrowserState["limit"];
  notice?: { text: string; warning?: boolean };
  onUrlChange: (next: string) => void; onRun: (action: string, target?: string) => void;
  onNotice: (next: { text: string; warning?: boolean }) => void;
  onCopy: () => void; onQuote: () => void; onExternal: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="browser-bar">
      <BrowserActionButton label={L("后退", "Back")} icon={<ArrowLeft />} onClick={() => onRun("back")} disabled={!state?.canBack} />
      <BrowserActionButton label={L("前进", "Forward")} icon={<ArrowRight />} onClick={() => onRun("forward")} disabled={!state?.canForward} compact />
      {loading && !issue ? (
        <BrowserActionButton label={L("停止", "Stop")} icon={<X />} onClick={() => onRun("stop")} disabled={!state?.navigationId} />
      ) : (
        <BrowserActionButton
          label={L("刷新", "Reload")}
          icon={<RotateCw />}
          onClick={() => onRun(issue || limit ? "navigate" : "reload")}
          disabled={!current}
        />
      )}
      <div className="browser-address">
        <input
          ref={addressRef}
          autoFocus={!current}
          value={url}
          placeholder={L("输入网址", "Enter URL")}
          onChange={(e) => onUrlChange(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              onUrlChange(current);
              e.currentTarget.blur();
            }
            if (e.key !== "Enter" || !url.trim()) return;
            const raw = url.trim();
            const target =
              /^[a-z][a-z+.-]*:/i.test(raw) && !/^[^/]+:\d+/.test(raw)
                ? raw
                : (/^(localhost|127\.|\[::1\])/i.test(raw) ? "http://" : "https://") + raw;
            if (!/^https?:\/\//i.test(target)) {
              onNotice({ text: L("仅支持 HTTP(S) 网址", "HTTP(S) only"), warning: true });
              return;
            }
            e.currentTarget.blur();
            onRun("navigate", target);
          }}
        />
        {notice && (
          <span role="status" data-warning={notice.warning}>
            {notice.text}
          </span>
        )}
      </div>
      <BrowserActionButton label={L("复制链接", "Copy link")} icon={<Copy />} onClick={onCopy} disabled={!current} compact />
      <BrowserActionButton label={L("发到聊天", "Send to chat")} icon={<MessageSquareQuote />} onClick={onQuote} disabled={!current} compact />
      <BrowserActionButton label={L("在默认浏览器打开", "Open externally")} icon={<ExternalLink />} onClick={onExternal} disabled={!current} />
      {loading && !issue && <span className="browser-progress" role="progressbar" />}
    </div>
  );
}

export function BrowserAgentBar({
  state, agents, busy, disconnected, reconnecting, eventBanner, onControl, onReconnect, onDismissBanner,
}: {
  state?: BrowserState; agents: Agent[]; busy: boolean; disconnected?: boolean; reconnecting?: boolean;
  eventBanner?: BrowserEventBanner; onControl: (action: "pause" | "resume" | "keep") => void;
  onReconnect?: () => void; onDismissBanner: () => void;
}) {
  const { L } = useI18n();
  const isManaged = Boolean(state?.owner);
  const isPaused = Boolean(state?.paused);
  const isActing = Boolean(state?.operation) && !isPaused;
  const step = !isPaused && !isActing ? state?.step : undefined;
  const isHolding = Boolean(step || (!isManaged && !isPaused && !isActing && state?.operator));
  if (!disconnected && !isActing && !isHolding && !isPaused && !isManaged && !eventBanner) return null;

  const operator = state?.operator || step?.agent;
  const operatorAgent = operator ? agents.find((a) => a.id === operator) : undefined;
  const operatorName = operatorAgent?.name || operator || L("猫猫", "Agent");
  const avatar = operatorAgent ? (
    <AgentAvatar agent={operatorAgent} size={AVATAR_SIZE.control} />
  ) : (
    <span className="browser-agent-fallback" aria-hidden="true">
      <Bot size={13} />
    </span>
  );
  const inlineBanner = eventBanner && <span className="browser-agent-sub"> · {eventBanner.text}</span>;
  const keepBtn = isManaged && (
    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("keep")}>
      {L("保留为我的页面", "Keep as my tab")}
    </button>
  );
  const pauseBtn = (
    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("pause")}>
      {L("暂停 / 接管", "Pause / take over")}
    </button>
  );

  let cls = "";
  let showAvatar = true;
  let body: ReactNode;
  let actions: ReactNode;

  if (disconnected) {
    cls = " is-error";
    showAvatar = false;
    body = (
      <>
        <strong>{L("与桌面宿主连接已断开", "Disconnected from desktop host")}</strong>
        {inlineBanner || <span className="browser-agent-sub"> · {L("重连后将自动同步归属状态", "Ownership syncs after reconnect")}</span>}
      </>
    );
    actions = onReconnect && (
      <button type="button" className="btn btn-sm" disabled={reconnecting} onClick={onReconnect}>
        {reconnecting ? L("重连中…", "Reconnecting…") : L("立即重连", "Reconnect")}
      </button>
    );
  } else if (isPaused) {
    cls = " is-paused";
    body = (
      <>
        <strong>{L("已暂停猫猫操控", "Agent control paused")}</strong>
        {inlineBanner || ` · ${L("宿主层已硬拦截后续指令，当前由你接管", "Host blocks further actions while you take over")}`}
      </>
    );
    actions = (
      <>
        {keepBtn}
        <button type="button" className="btn primary btn-sm" disabled={busy} onClick={() => onControl("resume")}>
          {L("恢复操控", "Resume")}
        </button>
      </>
    );
  } else if (isActing || isHolding) {
    const opLabel = formatBrowserOperationLabel(state?.operation || step?.tool, L);
    const outcome = step && {
      done: L("已完成", "Done"), failed: L("失败", "Failed"),
      sent: L("已派发，结果未确认", "Sent, outcome unconfirmed"),
      changed: L("页面有变化", "Page changed"), dialog: L("等待处理弹窗", "Dialog open"),
    }[step.result];
    const count = step?.tool === "browser_type" ? L(`${step.count} 字`, `${step.count} chars`) : "";
    const summary = step && [opLabel, step.target, count, outcome, `${step.ms} ms`].filter(Boolean).join(" · ");
    const page = step?.tool === "browser_type" ? undefined : state?.title;
    if (step?.result === "failed") cls = " is-error";
    body = (
      <>
        <strong>{operatorName}</strong>{" "}
        {summary ? <span title={[summary, page].filter(Boolean).join(" · ")}>
          {summary}{page && <span className="browser-agent-sub"> · {page}</span>}
        </span> : isHolding
          ? L("正在协同（空闲间隙可随时接管）", "co-operating (ready to take over)")
          : isManaged
            ? L(`正在操控托管页 · ${opLabel}`, `operating managed tab · ${opLabel}`)
            : L(`正在协同操控 · ${opLabel}`, `co-operating · ${opLabel}`)}
        {inlineBanner || (!step && !isManaged && <span className="browser-agent-sub"> · {L("永不关闭你的标签页", "Never closes your tab")}</span>)}
      </>
    );
    actions = (
      <>
        {keepBtn}
        {pauseBtn}
      </>
    );
  } else if (eventBanner && !isManaged) {
    cls = eventBanner.kind === "ok" ? " is-ok" : eventBanner.kind === "error" ? " is-error" : " is-neutral";
    showAvatar = false;
    body = <strong>{eventBanner.text}</strong>;
    actions = (
      <button type="button" className="btn ghost btn-sm" onClick={onDismissBanner}>
        {L("知道了", "Dismiss")}
      </button>
    );
  } else {
    cls = " is-neutral";
    body = (
      <>
        <strong>{L("Agent 托管页", "Agent-managed tab")}</strong>
        {inlineBanner || ` · ${L("空闲或会话结束后自动回收", "Auto-closes when idle or after session")}`}
      </>
    );
    actions = (
      <>
        {keepBtn}
        {pauseBtn}
      </>
    );
  }

  return (
    <div className={`browser-agent-bar${cls}`} role="status">
      <div className="browser-agent-left">
        {showAvatar && avatar}
        <span className="browser-agent-text">{body}</span>
      </div>
      <div className="browser-agent-acts">{actions}</div>
    </div>
  );
}

export function BrowserStatusOverlay(props: {
  supported: boolean;
  limit?: BrowserState["limit"];
  keepMode?: boolean;
  managedCount?: number;
  issue?: string;
  slow: boolean;
  current: string;
  waiting: boolean;
  covered: boolean;
  releasing: boolean;
  onReplacePage: (id: string) => void;
  onCleanManaged: () => void;
  onCancelKeep: () => void;
  onRetry: () => void;
  onExternal: () => void;
  onCopy: () => void;
}) {
  const { L } = useI18n();
  const { supported, limit, keepMode, managedCount = 0, issue, slow, current, waiting, covered, releasing } = props;
  const reason = getBrowserErrorReason(issue, L);

  return (
    <div className="browser-status" role="status">
      {limit ? <Layers /> : issue ? <WifiOff /> : slow || waiting ? <Clock /> : covered ? <PauseCircle /> : <Globe />}
      <strong>
        {!supported
          ? L("当前环境不支持内嵌网页", "Embedded browsing unavailable")
          : limit
            ? keepMode
              ? L("自有页已满（3/3），选择释放一页以保留当前页", "User tabs full (3/3) — close one to keep this tab")
              : L("已打开 3 个网页", "Three pages are open")
            : issue
              ? L("网页加载失败", "Page failed to load")
              : slow
                ? L("加载时间较长", "Still loading")
                : !current
                  ? L("新标签页", "New tab")
                  : waiting
                    ? L("正在加载…", "Loading…")
                    : L("已暂停显示", "Page hidden")}
      </strong>
      <span>
        {!supported
          ? L("可在默认浏览器中继续", "Continue in the default browser")
          : limit
            ? L("选择要关闭的网页，未提交的内容可能丢失。", "Choose a page to close. Unsaved changes may be lost.")
            : issue
              ? reason
              : slow
                ? L("可以继续等待，或重新加载网页", "Wait a little longer or try again.")
                : !current
                  ? L("在上方输入网址，按回车打开", "Enter a URL above and press Enter")
                  : waiting
                    ? L("正在连接网站", "Connecting to the site")
                    : L("关闭弹层或结束拖动后恢复", "Close the overlay or finish resizing to resume.")}
      </span>
      {limit && (
        <div className="browser-quota-metrics">
          <div className="browser-quota-box">
            <div className="browser-quota-label">{L("你的自有标签页", "Your tabs")}</div>
            <div className="browser-quota-val">3 / 3 {L("页", "")}</div>
            <div className="browser-quota-hint">{L("永不自动关闭", "Never auto-closed")}</div>
          </div>
          <div className="browser-quota-box">
            <div className="browser-quota-label">{L("猫猫托管标签页", "Agent-managed")}</div>
            <div className="browser-quota-val">{managedCount} / 4 {L("页", "")}</div>
            <div className="browser-quota-hint is-amber">{L("独立配额 · 可安全清理", "Separate quota")}</div>
          </div>
        </div>
      )}
      {issue && <small>{issue}</small>}
      {current && (!supported || limit || issue || slow) && (
        <div className="browser-actions">
          {limit?.map((item) => (
            <button
              key={item.tabId}
              disabled={releasing}
              data-native-tooltip
              title={item.title}
              onClick={() => props.onReplacePage(item.tabId)}
            >
              <span>
                {item.pinned && L("固定页 · ", "Pinned · ")}
                {L("关闭「", "Close “")}
                {item.title}
              </span>
              {keepMode ? L("」并保留", "” and keep") : L("」并加载", "” and load")}
            </button>
          ))}
          {limit && !keepMode && managedCount > 0 && (
            <button disabled={releasing} onClick={props.onCleanManaged}>
              {L("仅清理托管页", "Clean managed tabs")}
            </button>
          )}
          {limit && keepMode && (
            <button disabled={releasing} onClick={props.onCancelKeep}>
              {L("取消保留", "Cancel")}
            </button>
          )}
          {supported && !limit && <button onClick={props.onRetry}>{L("重试", "Retry")}</button>}
          <button onClick={props.onExternal}>{L("在默认浏览器打开", "Open externally")}</button>
          {!supported && <button onClick={props.onCopy}>{L("复制链接", "Copy link")}</button>}
        </div>
      )}
    </div>
  );
}
