import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { WorkspacePluginFilePreview } from '../WorkspacePluginFilePreview';

const actions = vi.hoisted(() => ({ real: false }));
vi.mock('@/utils/api-client', () => ({ API_URL: 'http://localhost:3102', apiFetch: vi.fn() }));
vi.mock('@/components/content-review/FileActions', async () => {
  const actual = await vi.importActual<typeof import('@/components/content-review/FileActions')>(
    '@/components/content-review/FileActions',
  );
  return {
    FileActions: (props: Parameters<typeof actual.FileActions>[0]) =>
      actions.real ? (
        <actual.FileActions {...props} />
      ) : (
        <span
          data-file-appearance={props.appearance}
          data-file-owner={props.source.kind === 'workspace' ? props.source.worktreeId : ''}
          data-file-path={props.source.kind === 'workspace' ? props.source.path : ''}
        />
      ),
  };
});

const origin = 'http://editor-00000000000000000000000000000000.localhost:56123';

describe('WorkspacePluginFilePreview', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const port1 = { close: vi.fn(), postMessage: vi.fn() };
  const port2 = {};

  beforeEach(() => {
    actions.real = false;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = port1;
        port2 = port2;
      },
    );
    vi.mocked(apiFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          rendererOrigin: origin,
          entrypointPath: '/packages/1a2b/assets/preview/index.html',
          bridgeVersion: '1.0.0',
          fileName: 'sample.pdf',
          mediaType: 'application/pdf',
          bytesBase64: 'cGRm',
        }),
      ),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function renderPreview(
    path = 'docs/sample.pdf',
    showPluginSettings = true,
    onBack: () => void = () => undefined,
    embedded = false,
  ) {
    await act(async () => {
      root.render(
        <WorkspacePluginFilePreview
          target={{ worktreeId: 'project', path }}
          onBack={onBack}
          showPluginSettings={showPluginSettings}
          embedded={embedded}
          fallback={<p>System application fallback</p>}
        />,
      );
    });
  }

  it('lets the embedding host own the file identity and actions while retaining the renderer', async () => {
    await renderPreview('docs/sample.pdf', true, undefined, true);
    expect(container.querySelector('h2')).toBeNull();
    expect([...container.querySelectorAll('button')].some((node) => node.textContent === '返回')).toBe(false);
    expect(container.querySelector('iframe')?.title).toBe('sample.pdf');

    await renderPreview();
    expect(container.querySelector('h2')?.textContent).toBe('sample.pdf');
    expect([...container.querySelectorAll('button')].some((node) => node.textContent === '返回')).toBe(true);
  });

  it('opens the shared filename menu from the successful preview heading', async () => {
    actions.real = true;
    vi.mocked(apiFetch).mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            url.includes('/file-info')
              ? { local: false }
              : {
                  rendererOrigin: origin,
                  entrypointPath: '/packages/1a2b/assets/preview/index.html',
                  bridgeVersion: '1.0.0',
                  fileName: 'sample.pdf',
                  mediaType: 'application/pdf',
                  bytesBase64: 'cGRm',
                },
          ),
        ),
    );
    await renderPreview();
    const heading = container.querySelector('h2');
    expect(heading).not.toBeNull();
    await act(async () =>
      heading?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 12 }),
      ),
    );
    const menu = document.body.querySelector('[role="menu"]');
    expect(menu, 'the filename and toolbar must expose the same existing file actions').not.toBeNull();
    expect(menu?.textContent).toContain('复制完整文件名');
  });

  async function open(path?: string, onBack?: () => void) {
    await renderPreview(path, true, onBack);
    const frame = container.querySelector('iframe');
    if (!frame?.contentWindow) throw new Error('Renderer iframe missing');
    const source = frame.contentWindow;
    const postMessage = vi.spyOn(source, 'postMessage');
    const fragment = new URLSearchParams(new URL(frame.src).hash.slice(1));
    const handshakeNonce = fragment.get('cat-cafe-handshake');

    const ready = (bridgeVersion?: string, eventOrigin = origin) => {
      act(() =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source,
            origin: eventOrigin,
            data: { v: 1, kind: 'cat-cafe-content-preview-ready', handshakeNonce, bridgeVersion },
          }),
        ),
      );
    };
    return { ready, handshakeNonce, postMessage };
  }

  it('delivers one snapshot only after an exact renderer and protocol match', async () => {
    const { ready, handshakeNonce, postMessage } = await open();
    ready('1.0.0', 'http://localhost:56123');
    expect(postMessage).not.toHaveBeenCalled();
    ready('1.0.0');
    ready('1.0.0');
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      { v: 1, kind: 'cat-cafe-content-preview-connect', bridgeVersion: '1.0.0', handshakeNonce },
      origin,
      [port2],
    );
    expect(port1.postMessage).toHaveBeenCalledOnce();
    expect(port1.close).toHaveBeenCalledOnce();
  });

  it.each([undefined, '2.0.0'])('falls back before transfer for renderer version %s', async (version) => {
    const { ready, postMessage } = await open();
    ready(version);
    expect(postMessage).not.toHaveBeenCalled();
    expect(port1.postMessage).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('无法加载文件预览');
    expect(container.textContent).not.toContain('System application fallback');
  });

  it('shows the preview limit and points to the default application', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 413 }));
    await renderPreview();
    expect(container.textContent).toContain('32 MiB');
    expect(container.textContent).toContain('可用默认应用打开');
    expect(container.textContent).not.toContain('System application fallback');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it.each([
    [409, 'preview_source_changed', '原文件已变化，请重新打开预览。'],
    [403, 'document_unavailable', '无法安全读取原文件。可用默认应用打开。'],
  ])('shows an actionable message for preview response %s %s', async (status, code, message) => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: { code } }), { status }));
    await renderPreview();

    expect(container.textContent).toContain(message);
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('explains unsupported spreadsheets without suggesting a plugin install', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/report.XLSX', false);
    expect(container.textContent).toContain('此格式暂不支持预览');
    const actions = container.querySelector('[data-file-appearance="preview-fallback"]');
    expect(actions?.getAttribute('data-file-owner')).toBe('project');
    expect(actions?.getAttribute('data-file-path')).toBe('docs/report.XLSX');
    expect(container.textContent).not.toContain('System application fallback');
    expect(container.textContent).not.toContain('可在插件设置中检查预览插件');
  });

  it('points a supported spreadsheet without a preview provider to plugin settings', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/report.XLSX', true);
    expect(container.textContent).toContain('可在插件设置中检查预览插件');
  });

  it('keeps the DOCX original and collaborative-version explanation through a slow preview and returns', async () => {
    vi.useFakeTimers();
    try {
      const onBack = vi.fn();
      const { ready } = await open('docs/report.docx', onBack);
      expect(container.textContent).toContain('工作区原文件的只读预览');
      expect(container.textContent).toContain('协作版本单独保存');
      act(() => vi.advanceTimersByTime(3_000));
      expect(container.textContent).toContain('预览仍在准备');
      ready('1.0.0');
      expect(container.textContent).not.toContain('正在打开预览');
      expect(container.textContent).toContain('协作版本单独保存');
      act(() => container.querySelector('button')?.click());
      expect(onBack).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('explains how to open a DOCX when the current preview provider is unavailable', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/report.docx', true);
    expect(container.textContent).toContain('当前没有可用的 DOCX 只读预览');
    expect(container.textContent).toContain('协作编辑');
  });

  it('discards ready after the workspace preview has closed', async () => {
    const { ready, postMessage } = await open();
    act(() => root.render(null));
    ready('1.0.0');
    expect(postMessage).not.toHaveBeenCalled();
    expect(port1.postMessage).not.toHaveBeenCalled();
  });

  it('stays terse for three seconds, then shows one expectation line until data arrives', async () => {
    vi.useFakeTimers();
    try {
      const { ready } = await open();
      expect(container.textContent).toContain('正在打开预览…');
      expect(container.textContent).not.toContain('预览仍在准备');

      act(() => vi.advanceTimersByTime(2_999));
      expect(container.textContent).toContain('正在打开预览…');
      expect(container.textContent).not.toContain('预览仍在准备');

      act(() => vi.advanceTimersByTime(1));
      expect(container.textContent).toContain('正在打开预览…');
      expect(container.textContent).toContain('预览仍在准备，完成后会自动显示，无需重新打开。');
      expect(container.textContent).not.toContain('秒');
      // The PDL sidebar keeps <output> inline and never loads utility CSS:
      // the expectation must be its own block element, not a styled span.
      expect(container.querySelector('output > div')?.textContent).toContain('预览仍在准备');

      ready('1.0.0');
      expect(container.textContent).not.toContain('正在打开预览');
      expect(container.textContent).not.toContain('预览仍在准备');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a new wait when the open file changes', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}));
      await renderPreview('docs/first.xlsx');
      act(() => vi.advanceTimersByTime(3_100));
      expect(container.textContent).toContain('预览仍在准备');

      await renderPreview('docs/second.xlsx');
      expect(container.textContent).toContain('正在打开预览…');
      expect(container.textContent).not.toContain('预览仍在准备');
      act(() => vi.advanceTimersByTime(3_100));
      expect(container.textContent).toContain('预览仍在准备');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a fast preview clear after the three-second threshold', async () => {
    vi.useFakeTimers();
    try {
      const { ready } = await open();
      ready('1.0.0');
      act(() => vi.advanceTimersByTime(3_000));
      expect(container.querySelector('output')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces the waiting lines with the failure reason when a slow request fails', async () => {
    vi.useFakeTimers();
    try {
      let respond: (response: Response) => void = () => {};
      vi.mocked(apiFetch).mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve;
          }),
      );
      await renderPreview();
      act(() => vi.advanceTimersByTime(3_000));
      expect(container.textContent).toContain('预览仍在准备');

      await act(async () => {
        respond(new Response(JSON.stringify({ error: { code: 'preview_source_changed' } }), { status: 409 }));
      });
      expect(container.textContent).toContain('原文件已变化，请重新打开预览。');
      expect(container.textContent).not.toContain('正在打开预览');
      expect(container.textContent).not.toContain('预览仍在准备');
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the waiting lines when the renderer never completes the handshake', async () => {
    vi.useFakeTimers();
    try {
      await open();
      act(() => vi.advanceTimersByTime(3_000));
      expect(container.textContent).toContain('预览仍在准备');

      act(() => vi.advanceTimersByTime(7_000));
      expect(container.textContent).toContain('无法加载文件预览');
      expect(container.textContent).not.toContain('正在打开预览');
      expect(container.textContent).not.toContain('预览仍在准备');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the caller fallback and checks native actions for that file', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/unknown.bin', false);
    expect(container.textContent).toContain('System application fallback');
    expect(container.querySelector('[data-file-appearance="preview-fallback"]')?.getAttribute('data-file-path')).toBe(
      'docs/unknown.bin',
    );
  });

  it('keeps a system open action when the embedded shared route has only an unavailable message', async () => {
    actions.real = true;
    vi.mocked(apiFetch).mockImplementation(async (url) =>
      url === '/api/workspace/content-preview'
        ? new Response(null, { status: 204 })
        : Response.json({
            local: true,
            path: '/tmp/report.docx',
            canOpen: true,
            canOpenWith: true,
            defaultApplication: 'Office',
          }),
    );
    await renderPreview('docs/report.docx', true, undefined, true);
    expect(container.textContent).toContain('当前没有可用的 DOCX 只读预览');
    expect(container.querySelector('h2')).toBeNull();
    const open = [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
      node.textContent?.includes('Office'),
    );
    expect(open).toBeDefined();
    await act(async () => open?.click());
    const request = vi.mocked(apiFetch).mock.calls.find(([url]) => url.includes('/file/actions/open?'));
    expect(request?.[1]?.method).toBe('POST');
    expect(new URL(String(request?.[0]), 'http://localhost:3102').searchParams.get('path')).toBe('docs/report.docx');
  });
});
