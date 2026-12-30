import { updateTopicDraft } from "./draftStore.ts";
import { tr } from "./i18n.ts";
import { openExternalLink, parseSafeExternalURL } from "./openRouter.ts";
import { appendQuoteBlockToDraftText } from "./selectionQuote.ts";
import { getToasts, toast } from "./toast.ts";

type Reply = (ok: boolean, result: unknown) => void;
/** Was the page just clicked? "unclear": the click may belong to the host or to an earlier request. */
export type PageClick = "yes" | "unclear" | "no";

const CLICK_MS = 5000; // Browsers let one click count for this long.
const GAP_MS = 1000;
const PRESSES = ["pointerdown", "pointerup", "keydown"] as const;
const ASK_ID = "plugin-page-request";

export function watchPageClicks() {
  let hostPressedAt = performance.now(); // Opening the page was a press in the host.
  let usedAt = -Infinity;
  const onPress = () => { hostPressedAt = performance.now(); };
  for (const type of PRESSES) window.addEventListener(type, onPress, true);
  return {
    stop: () => {
      for (const type of PRESSES) window.removeEventListener(type, onPress, true);
      toast.dismiss(ASK_ID);
    },
    take: (event: MessageEvent, frame: Element): PageClick => {
      const now = performance.now();
      // Chromium reports whether the sending page itself was clicked, if it posts with includeUserActivation. Elsewhere a
      // click counts for every frame and a page can take the focus, so soon after a press in the host it could be either.
      const reported = "userActivation" in event;
      const own = reported ? (event as { userActivation?: UserActivation | null }).userActivation?.isActive : document.activeElement === frame;
      if (!navigator.userActivation?.isActive || !own || now - usedAt < GAP_MS) return "no";
      const clear = now - Math.max(usedAt, reported ? -Infinity : hostPressedAt) >= CLICK_MS;
      usedAt = now;
      // window.open spends the click. The desktop bridge does not, and there one click could open page after page.
      setTimeout(() => { if (!navigator.userActivation?.isActive) usedAt = -Infinity; });
      return clear ? "yes" : "unclear";
    },
  };
}

const notClicked = () => tr("请在页面里点击后再操作", "Click in the page to do this");

/** The host draws this notice, so its button is a click no page can make. */
function askUser(reply: Reply, title: string, detail: string, label: string, onClick: () => void) {
  // What the user is about to press must not change under the pointer.
  if (getToasts().some((item) => item.key === ASK_ID)) return reply(false, tr("请先处理顶部的提示", "Answer the notice at the top first"));
  toast.show({ id: ASK_ID, title, detail: detail.length > 200 ? `${detail.slice(0, 200)}…` : detail, durationMs: 12_000, action: { label, onClick } });
  reply(true, null);
}

export async function handlePluginOpenUrl(data: Record<string, unknown>, reply: Reply, title: string, click: () => PageClick) {
  const target = typeof data.url === "string" ? parseSafeExternalURL(data.url) : null;
  if (target?.scheme !== "http" && target?.scheme !== "https") return reply(false, tr("链接无效", "Invalid link"));
  const made = click();
  if (made === "no") return reply(false, notClicked());
  if (made === "unclear") {
    const { host } = new URL(target.url);
    return askUser(reply, tr(`「${title}」想打开 ${host}`, `“${title}” wants to open ${host}`), target.url, tr("打开", "Open"), () => void openExternalLink(target.url));
  }
  // The page reports the failure, so the host toast stays quiet.
  const opened = await openExternalLink(target.url, { silent: true });
  return reply(opened, opened ? null : tr("无法打开链接", "Couldn't open the link"));
}

export function handlePluginTopicDraft(data: Record<string, unknown>, reply: Reply, title: string, click: () => PageClick, start?: (text: string) => void) {
  const { text } = data;
  if (!start) return reply(false, tr("当前挂点不支持该操作", "This action isn't supported in this slot"));
  if (typeof text !== "string" || !text.trim() || text.length > 8000) return reply(false, tr("文本无效或过长", "Invalid or overly long text"));
  const made = click();
  if (made === "no") return reply(false, notClicked());
  if (made === "unclear") return askUser(reply, tr(`「${title}」想开一个新话题`, `“${title}” wants to start a new topic`), text, tr("去看看", "Take a look"), () => start(text));
  reply(true, null);
  start(text);
}

export function startPluginTopicDraft(key: string, text: string, startNewTopic: (projectId: null) => void) {
  updateTopicDraft(key, (prev) => (prev.text.includes(text) ? prev : { ...prev, text: appendQuoteBlockToDraftText(prev.text, text) }));
  // Plugin text may come from a third party. Don't inherit the open topic's project folder.
  startNewTopic(null);
}
