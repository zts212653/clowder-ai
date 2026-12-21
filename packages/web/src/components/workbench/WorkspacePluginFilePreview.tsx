'use client';

import { contentFileExtension } from '@cat-cafe/shared';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FileActions } from '@/components/content-review/FileActions';
import { subscribeHostTheme } from '@/components/workbench/host-theme-tokens';
import { apiFetch } from '@/utils/api-client';

type Preview = {
  rendererOrigin: string;
  entrypointPath: string;
  bridgeVersion: '1.0.0';
  fileName: string;
  mediaType: string;
};
type PreviewState =
  | 'loading'
  | 'unavailable'
  | 'too-large'
  | 'failed'
  | { preview: Preview; nonce: string; transfer: PreviewTransfer };

type PreviewTransfer = { bytes: ArrayBuffer | null; deliver: (() => void) | null };
type ThemeTarget = { recipient: Window; rendererOrigin: string; handshakeNonce: string };

const SYSTEM_APP_OFFICE_FORMATS = new Set(['doc', 'ppt', 'xls']);
const DOCX_PREVIEW_UNAVAILABLE = '当前没有可用的 DOCX 只读预览。已安装的编辑插件可通过「协作编辑」打开文档。';
const PREVIEW_RESPONSE_STATE = { 204: 'unavailable', 413: 'too-large' } as const;
const PREVIEW_FALLBACK_MESSAGE = {
  'too-large': '文件超过 32 MiB，暂不支持预览。可用默认应用打开。',
  failed: '无法加载文件预览。可用默认应用打开。',
  unavailable: '暂无可用的预览插件。可用默认应用打开。',
} as const;
/** Fast opens stay terse; only a visibly slow wait gets one honest expectation line. */
const SLOW_OPEN_HINT_MS = 3_000;

function parsePreview(input: unknown): Preview {
  if (!input || typeof input !== 'object') throw new Error('invalid preview response');
  const record = input as Record<string, unknown>;
  const { rendererOrigin, entrypointPath, bridgeVersion, fileName, mediaType } = record;
  if (
    typeof rendererOrigin !== 'string' ||
    !/^http:\/\/editor-[a-f0-9]{32}\.localhost:[0-9]+$/.test(rendererOrigin) ||
    typeof entrypointPath !== 'string' ||
    !/^\/packages\/[a-f0-9-]+\/assets\/[A-Za-z0-9._~/-]+\.html$/.test(entrypointPath) ||
    bridgeVersion !== '1.0.0' ||
    typeof fileName !== 'string' ||
    typeof mediaType !== 'string'
  ) {
    throw new Error('invalid preview response');
  }
  return { rendererOrigin, entrypointPath, bridgeVersion, fileName, mediaType };
}

export function WorkspacePluginFilePreview({
  target,
  onBack,
  showPluginSettings,
  showFileToolbar = true,
  fallback,
}: {
  target: { worktreeId: string; path: string };
  onBack?: () => void;
  showPluginSettings: boolean;
  showFileToolbar?: boolean;
  fallback: ReactNode;
}) {
  const [state, setState] = useState<PreviewState>('loading');
  const [waitingForRenderer, setWaitingForRenderer] = useState(true);
  const [slowOpen, setSlowOpen] = useState(false);
  const [themeTarget, setThemeTarget] = useState<ThemeTarget | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const { worktreeId, path } = target;
  useEffect(() => {
    setState('loading');
    setWaitingForRenderer(true);
    setSlowOpen(false);
    setThemeTarget(null);
    const slowTimer = window.setTimeout(() => setSlowOpen(true), SLOW_OPEN_HINT_MS);
    const controller = new AbortController();
    void apiFetch(
      '/api/workspace/content-preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ worktreeId, path }),
        signal: controller.signal,
      },
      { mutationTimeoutMs: 120_000 },
    )
      .then(async (response) => {
        if (controller.signal.aborted) return;
        if (response.status === 204 || response.status === 413) {
          setState(PREVIEW_RESPONSE_STATE[response.status]);
          return;
        }
        if (!response.ok) throw new Error('preview unavailable');
        const descriptor = response.headers.get('x-clowder-workspace-preview');
        const earlyPreview = descriptor ? parsePreview(JSON.parse(decodeURIComponent(descriptor))) : null;
        const transfer: PreviewTransfer = { bytes: null, deliver: null };
        const nonce =
          'handshake_' +
          Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, '0')).join(
            '',
          );
        // The authorized response can start the renderer while the snapshot body is still arriving.
        if (earlyPreview) setState({ preview: earlyPreview, nonce, transfer });
        const body: unknown = await response.json();
        if (controller.signal.aborted) return;
        const preview = parsePreview(body);
        const { bytesBase64 } = body as Record<string, unknown>;
        if (
          typeof bytesBase64 !== 'string' ||
          (earlyPreview && JSON.stringify(earlyPreview) !== JSON.stringify(preview))
        ) {
          throw new Error('invalid preview snapshot');
        }
        const decoded = atob(bytesBase64);
        const bytes = new Uint8Array(decoded.length);
        for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
        transfer.bytes = bytes.buffer;
        if (earlyPreview) transfer.deliver?.();
        else setState({ preview, nonce, transfer });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('failed');
      });
    return () => {
      window.clearTimeout(slowTimer);
      controller.abort();
    };
  }, [worktreeId, path]);

  useLayoutEffect(() => {
    if (typeof state === 'string') return;
    const { preview, nonce, transfer } = state;
    let accepted = false;
    let port: MessagePort | null = null;
    const timer = window.setTimeout(() => setState('failed'), 10_000);
    const receiveReady = (event: MessageEvent<unknown>) => {
      const recipient = frame.current?.contentWindow;
      if (accepted || !recipient || event.source !== recipient || event.origin !== preview.rendererOrigin) return;
      const message = event.data;
      if (typeof message !== 'object' || message === null) return;
      const ready = message as Record<string, unknown>;
      if (ready.v !== 1 || ready.kind !== 'cat-cafe-content-preview-ready' || ready.handshakeNonce !== nonce) return;
      if (ready.bridgeVersion !== preview.bridgeVersion) {
        setState('failed');
        return;
      }

      accepted = true;
      window.clearTimeout(timer);
      const { port1, port2 } = new MessageChannel();
      port = port1;
      recipient.postMessage(
        { v: 1, kind: 'cat-cafe-content-preview-connect', bridgeVersion: preview.bridgeVersion, handshakeNonce: nonce },
        preview.rendererOrigin,
        [port2],
      );
      setThemeTarget({ recipient, rendererOrigin: preview.rendererOrigin, handshakeNonce: nonce });
      transfer.deliver = () => {
        const bytes = transfer.bytes;
        if (!bytes || frame.current?.contentWindow !== recipient) return;
        transfer.bytes = null;
        transfer.deliver = null;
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
        port = null;
        setWaitingForRenderer(false);
      };
      transfer.deliver();
    };
    window.addEventListener('message', receiveReady);
    return () => {
      window.removeEventListener('message', receiveReady);
      window.clearTimeout(timer);
      transfer.bytes = null;
      transfer.deliver = null;
      port?.close();
    };
  }, [state]);

  useEffect(() => {
    if (!themeTarget) return;
    return subscribeHostTheme((snapshot) => {
      if (frame.current?.contentWindow !== themeTarget.recipient) return;
      themeTarget.recipient.postMessage(
        {
          v: 1,
          kind: 'cat-cafe-content-preview-theme',
          handshakeNonce: themeTarget.handshakeNonce,
          mode: snapshot.mode,
          tokens: snapshot.tokens,
        },
        themeTarget.rendererOrigin,
      );
    });
  }, [themeTarget]);

  const title = path.split('/').at(-1) || path;
  const extension = contentFileExtension(path);
  if (state === 'unavailable' || state === 'too-large' || state === 'failed') {
    const unsupported = state === 'unavailable' && SYSTEM_APP_OFFICE_FORMATS.has(extension);
    const useFallback = state === 'unavailable' && !showPluginSettings && !unsupported && extension !== 'docx';
    const fallbackMessages = {
      ...PREVIEW_FALLBACK_MESSAGE,
      unavailable: extension === 'docx' ? DOCX_PREVIEW_UNAVAILABLE : PREVIEW_FALLBACK_MESSAGE.unavailable,
    };
    const message = unsupported ? '此格式暂不支持预览。可用默认应用打开。' : fallbackMessages[state];
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <h2 className="truncate px-3 pt-2 text-sm font-semibold">{title}</h2>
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
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {showFileToolbar && (
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2">
          <h2 className="truncate text-sm font-semibold">{title}</h2>
          <FileActions source={{ kind: 'workspace', worktreeId, path }} filename={title} appearance="toolbar" />
          {onBack && (
            <button type="button" onClick={onBack}>
              返回
            </button>
          )}
        </div>
      )}
      {extension === 'docx' && (
        <p className="shrink-0 px-3 py-1 text-xs text-cafe-muted">
          工作区原文件的只读预览。协作版本单独保存，可点「协作编辑」查看。
        </p>
      )}
      {waitingForRenderer && (
        <output className="p-4 text-xs text-cafe-muted">
          正在打开预览…
          {slowOpen && <div className="pt-1">预览仍在准备，完成后会自动显示，无需重新打开。</div>}
        </output>
      )}
      {typeof state === 'object' && (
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
      )}
    </div>
  );
}
