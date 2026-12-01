export function threadImageExportPathSegment(pathname: string | null): string | null {
  return pathname?.match(/^\/thread-image-export\/([^/]+)$/)?.[1] ?? null;
}

/** The engine owns the export frame. This only binds address parameters to its data owner. */
export function readThreadExportAddress(address: { pathname?: string; hash: string; search: string }) {
  const encodedThreadId =
    threadImageExportPathSegment(address.pathname ?? null) ??
    (address.hash.startsWith('#export-') ? address.hash.slice('#export-'.length) : null);
  if (encodedThreadId === null) return null;
  const threadId = decodeURIComponent(encodedThreadId);
  if (!threadId) throw new Error('导出地址缺少对话 ID');
  const mids = new URLSearchParams(address.search).getAll('messageId');
  if (mids.some((mid) => !mid) || new Set(mids).size !== mids.length) throw new Error('导出消息 ID 无效');
  return { threadId, mids: mids.length ? mids : null };
}
