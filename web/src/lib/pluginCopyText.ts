import { tr } from "./i18n.ts";

export async function handlePluginCopyText(
  data: Record<string, unknown>,
  reply: (ok: boolean, result: unknown) => void,
) {
  const text = data.text;
  if (typeof text !== "string" || text.length < 1 || text.length > 32768) {
    return reply(false, tr("文本无效或过长", "Text is invalid or too long"));
  }
  try {
    if (typeof navigator.clipboard?.writeText !== "function") {
      return reply(false, tr("剪贴板不可用，无法复制", "Clipboard is unavailable"));
    }
    await navigator.clipboard.writeText(text);
  } catch {
    return reply(false, tr("复制失败，请检查剪贴板权限", "Copy failed — please check clipboard permissions"));
  }
  return reply(true, null);
}
