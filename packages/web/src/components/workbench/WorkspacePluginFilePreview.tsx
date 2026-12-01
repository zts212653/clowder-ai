'use client';

import { contentFileExtension } from '@cat-cafe/shared';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { FileActions } from '@/components/content-review/FileActions';
import { apiFetch } from '@/utils/api-client';

type Preview = {
  rendererOrigin: string;
  entrypointPath: string;
  bridgeVersion: '1.0.0';
  fileName: string;
  mediaType: string;
  bytesBase64: string;
};
const SLOW_OPEN_HINT_MS = 3_000;
const SYSTEM_APP_OFFICE_FORMATS = new Set(['doc', 'ppt', 'xls', 'xlsx']);
const DOCX_PREVIEW_UNAVAILABLE = '当前没有可用的 DOCX 只读预览。已安装的编辑插件可通过「协作编辑」打开文档。';
const PREVIEW_RESPONSE_STATE = { 204: 'unavailable', 413: 'too-large' } as const;
const PREVIEW_FALLBACK_MESSAGE = {
  'too-large': '文件超过 32 MiB，暂不支持预览。可用默认应用打开。',
  failed: '无法加载文件预览。可用默认应用打开。',
  unavailable: '暂无可用的预览插件。可用默认应用打开。',
  'source-changed': '原文件已变化，请重新打开预览。',
  'source-denied': '无法安全读取原文件。可用默认应用打开。',
} as const;

type PreviewFailure = keyof typeof PREVIEW_FALLBACK_MESSAGE;
type PreviewState = 'loading' | PreviewFailure | { preview: Omit<Preview, 'bytesBase64'>; nonce: string };

async function previewFailure(response: Response): Promise<PreviewFailure> {
  if (response.status === 204 || response.status === 413) return PREVIEW_RESPONSE_STATE[response.status];
  const payload: { error?: { code?: string } } | null = await response.json().catch(() => null);
  if (response.status === 409 && payload?.error?.code === 'preview_source_changed') return 'source-changed';
  if (response.status === 403 && payload?.error?.code === 'document_unavailable') return 'source-denied';
  return 'failed';
}

function parsePreview(input: unknown): Preview {
  if (!input || typeof input !== 'object') throw new Error('invalid preview response');
  const record = input as Record<string, unknown>;
  const { rendererOrigin, entrypointPath, bridgeVersion, fileName, mediaType, bytesBase64 } = record;
  if (
    typeof rendererOrigin !== 'string' ||
    !/^http:\/\/editor-[a-f0-9]{32}\.localhost:[0-9]+$/.test(rendererOrigin) ||
    typeof entrypointPath !== 'string' ||
    !/^\/packages\/[a-f0-9-]+\/assets\/[A-Za-z0-9._~/-]+\.html$/.test(entrypointPath) ||
    bridgeVersion !== '1.0.0' ||
    typeof fileName !== 'string' ||
    typeof mediaType !== 'string' ||
    typeof bytesBase64 !== 'string'
  ) {
    throw new Error('invalid preview response');
  }
  return { rendererOrigin, entrypointPath, bridgeVersion, fileName, mediaType, bytesBase64 };
}

function PreviewWaiting({ slow }: { slow: boolean }) {
  return (
    <output className="p-4 text-xs text-cafe-muted">
      正在打开预览…
      {slow && <div className="pt-1">预览仍在准备，完成后会自动显示，无需重新打开。</div>}
    </output>
  );
}

export function WorkspacePluginFilePreview({
  target,
  onBack,
  showPluginSettings,
  fallback,
  fallbackOwnsChrome = false,
  embedded = false,
  onOpenOfficeEditor,
}: {
  target: { worktreeId: string; path: string };
  onBack?: () => void;
  showPluginSettings: boolean;
  fallback: ReactNode;
  fallbackOwnsChrome?: boolean;
  embedded?: boolean;
  onOpenOfficeEditor?: () => void;
}) {
  const [state, setState] = useState<PreviewState>('loading');
  const [wait, setWait] = useState<'opening' | 'slow' | 'ready'>('opening');
  const frame = useRef<HTMLIFrameElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const payload = useRef<ArrayBuffer | null>(null);
  const { worktreeId, path } = target;
  useEffect(() => {
    setState('loading');
    setWait('opening');
    const slowTimer = window.setTimeout(
      () => setWait((current) => (current === 'opening' ? 'slow' : current)),
      SLOW_OPEN_HINT_MS,
    );
    const controller = new AbortController();
    void apiFetch('/api/workspace/content-preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ worktreeId, path }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 204 || !response.ok) {
          const failure = await previewFailure(response);
          if (!controller.signal.aborted) setState(failure);
          return;
        }
        const { bytesBase64, ...preview } = parsePreview(await response.json());
        if (controller.signal.aborted) return;
        const decoded = atob(bytesBase64);
        const bytes = new Uint8Array(decoded.length);
        for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
        payload.current = bytes.buffer;
        const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
          value.toString(16).padStart(2, '0'),
        ).join('');
        setState({ preview, nonce: `handshake_${nonce}` });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('failed');
      });
    return () => {
      window.clearTimeout(slowTimer);
      controller.abort();
      payload.current = null;
    };
  }, [worktreeId, path]);

  useEffect(() => {
    if (typeof state === 'string') return;
    const { preview, nonce } = state;
    const receiveReady = (event: MessageEvent<unknown>) => {
      const recipient = frame.current?.contentWindow;
      if (!recipient || event.source !== recipient || event.origin !== preview.rendererOrigin || !payload.current)
        return;
      const message = event.data;
      if (typeof message !== 'object' || message === null) return;
      const ready = message as Record<string, unknown>;
      if (ready.v !== 1 || ready.kind !== 'cat-cafe-content-preview-ready' || ready.handshakeNonce !== nonce) return;
      if (ready.bridgeVersion !== preview.bridgeVersion) {
        payload.current = null;
        setState('failed');
        return;
      }

      const bytes = payload.current;
      payload.current = null;
      const { port1, port2 } = new MessageChannel();
      recipient.postMessage(
        { v: 1, kind: 'cat-cafe-content-preview-connect', bridgeVersion: preview.bridgeVersion, handshakeNonce: nonce },
        preview.rendererOrigin,
        [port2],
      );
      port1.postMessage(
        {
          v: 1,
          kind: 'cat-cafe-content-preview-snapshot',
          fileName: preview.fileName,
          mediaType: preview.mediaType,
          bytes,
        },
        [bytes],
      );
      port1.close();
      setWait('ready');
    };
    window.addEventListener('message', receiveReady);
    const timer = window.setTimeout(() => {
      if (payload.current) {
        payload.current = null;
        setState('failed');
      }
    }, 10_000);
    return () => {
      window.removeEventListener('message', receiveReady);
      window.clearTimeout(timer);
    };
  }, [state]);

  // A complete file reader already owns its filename, navigation and actions.
  if (state === 'unavailable' && fallbackOwnsChrome) return <>{fallback}</>;

  const title = path.split('/').at(-1) || path;
  const extension = contentFileExtension(path);
  const isDocx = extension === 'docx';
  let content: ReactNode = null;
  if (typeof state === 'string' && state !== 'loading') {
    const systemAppOnly = SYSTEM_APP_OFFICE_FORMATS.has(extension) && (extension !== 'xlsx' || !showPluginSettings);
    const unsupported = state === 'unavailable' && systemAppOnly;
    const useFallback = state === 'unavailable' && !showPluginSettings && !unsupported;
    const message = unsupported
      ? '此格式暂不支持预览。可用默认应用打开。'
      : state === 'unavailable' && isDocx
        ? DOCX_PREVIEW_UNAVAILABLE
        : PREVIEW_FALLBACK_MESSAGE[state];
    // A failed preview stays in place: its reason (or the caller's fallback) and an explicit open action.
    content = (
      <>
        {useFallback ? (
          fallback
        ) : (
          <output className="shrink-0 px-3 py-2 text-xs text-cafe-muted">
            {message}
            {showPluginSettings && state === 'unavailable' && !unsupported && ' 可在插件设置中检查预览插件。'}
          </output>
        )}
        <div className="px-3">
          <FileActions
            source={{ kind: 'workspace', worktreeId, path }}
            filename={title}
            appearance="preview-fallback"
          />
        </div>
      </>
    );
  } else if (typeof state !== 'string') {
    content = (
      <iframe
        ref={frame}
        title={state.preview.fileName}
        className="min-h-0 w-full flex-1 border-0"
        sandbox="allow-scripts allow-same-origin"
        referrerPolicy="no-referrer"
        src={`${state.preview.rendererOrigin}${state.preview.entrypointPath}#${new URLSearchParams({
          'cat-cafe-parent-origin': window.location.origin,
          'cat-cafe-handshake': state.nonce,
        })}`}
      />
    );
  }
  // A failed open shows only its reason; the waiting lines cover loading and handshake.
  const waiting = wait !== 'ready' && (state === 'loading' || typeof state !== 'string');
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!embedded && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2">
          <h2 ref={titleRef} className="min-w-[8rem] flex-1 truncate text-sm font-semibold" title={title}>
            {title}
          </h2>
          {isDocx && onOpenOfficeEditor && typeof state !== 'string' && (
            <button
              type="button"
              className="shrink-0 text-xs text-cafe-accent hover:underline"
              onClick={onOpenOfficeEditor}
            >
              协作编辑
            </button>
          )}
          <FileActions
            source={{ kind: 'workspace', worktreeId, path }}
            filename={title}
            contextRef={titleRef}
            copyName
            appearance="toolbar"
          />
          {onBack && (
            <button type="button" onClick={onBack}>
              返回
            </button>
          )}
        </div>
      )}
      {isDocx && (state === 'loading' || typeof state !== 'string') && (
        <p className="shrink-0 px-3 py-1 text-xs text-cafe-muted">
          工作区原文件的只读预览（原文件快照）。协作版本单独保存，可点「协作编辑」查看。
        </p>
      )}
      {waiting && <PreviewWaiting slow={wait === 'slow'} />}
      {content}
    </div>
  );
}
