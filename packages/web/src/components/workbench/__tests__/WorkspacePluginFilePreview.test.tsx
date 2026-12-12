import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { WorkspacePluginFilePreview } from '../WorkspacePluginFilePreview';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/content-review/FileActions', () => ({
  FileActions: ({ source, appearance }: { source: { path: string; worktreeId: string }; appearance: string }) => (
    <span data-file-appearance={appearance} data-file-owner={source.worktreeId} data-file-path={source.path} />
  ),
}));

const origin = 'http://editor-00000000000000000000000000000000.localhost:56123';

describe('WorkspacePluginFilePreview', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const port1 = { close: vi.fn(), postMessage: vi.fn() };
  const port2 = {};

  beforeEach(() => {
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
  ) {
    await act(async () => {
      root.render(
        <WorkspacePluginFilePreview
          target={{ worktreeId: 'project', path }}
          onBack={onBack}
          showPluginSettings={showPluginSettings}
          fallback={<p>System application fallback</p>}
        />,
      );
    });
  }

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
    const connectCalls = postMessage.mock.calls.filter(
      ([msg]) => (msg as { kind?: string }).kind === 'cat-cafe-content-preview-connect',
    );
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0]).toEqual([
      { v: 1, kind: 'cat-cafe-content-preview-connect', bridgeVersion: '1.0.0', handshakeNonce },
      origin,
      [port2],
    ]);
    expect(port1.postMessage).toHaveBeenCalledOnce();
    expect(port1.close).toHaveBeenCalledOnce();
  });

  it('pushes host theme tokens to the preview iframe on connect and live theme changes', async () => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.style.setProperty('--bg-page', '#f5f1ea');
    document.documentElement.style.setProperty('--accent', '#a9624a');
    document.documentElement.style.setProperty('--font-text', '"Inter", sans-serif');
    try {
      const { ready, handshakeNonce, postMessage } = await open();
      ready('1.0.0');
      const themeCalls = () =>
        postMessage.mock.calls
          .map(
            ([msg]) =>
              msg as { kind?: string; handshakeNonce?: string; mode?: string; tokens?: Record<string, string> },
          )
          .filter((msg) => msg.kind === 'cat-cafe-content-preview-theme');

      expect(themeCalls()).toHaveLength(1);
      expect(themeCalls()[0]).toMatchObject({
        v: 1,
        kind: 'cat-cafe-content-preview-theme',
        handshakeNonce,
        mode: 'light',
      });
      expect(themeCalls()[0]?.tokens?.['--bg-page']).toBe('#f5f1ea');
      expect(themeCalls()[0]?.tokens?.['--font-text']).toBe('"Inter", sans-serif');

      act(() => {
        document.documentElement.style.setProperty('--bg-page', '#ffffff');
        document.documentElement.style.setProperty('--accent', '#0f1115');
        document.documentElement.style.setProperty('--font-text', '"Source Serif 4", serif');
      });
      await vi.waitFor(() => expect(themeCalls()).toHaveLength(2));
      expect(themeCalls()[1]?.mode).toBe('light');
      expect(themeCalls()[1]?.tokens?.['--bg-page']).toBe('#ffffff');
      expect(themeCalls()[1]?.tokens?.['--font-text']).toBe('"Source Serif 4", serif');

      act(() => {
        document.documentElement.dataset.theme = 'dark';
        document.documentElement.style.setProperty('--bg-page', '#151517');
      });
      await vi.waitFor(() => expect(themeCalls()).toHaveLength(3));
      expect(themeCalls()[2]?.mode).toBe('dark');
      expect(themeCalls()[2]?.tokens?.['--bg-page']).toBe('#151517');
    } finally {
      delete document.documentElement.dataset.theme;
      document.documentElement.removeAttribute('style');
    }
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

  it.each([
    'deliver',
    'switch',
    'mismatch',
  ])('starts the XLSX renderer before the body arrives (%s)', async (outcome) => {
    const preview = {
      rendererOrigin: origin,
      entrypointPath: '/packages/1a2b/assets/preview/index.html',
      bridgeVersion: '1.0.0',
      mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileName: '测试.xlsx',
    };
    const response = new Response(null, {
      headers: { 'x-clowder-workspace-preview': encodeURIComponent(JSON.stringify(preview)) },
    });
    const body = Promise.withResolvers<{ bytesBase64: string } & typeof preview>();
    vi.spyOn(response, 'json').mockReturnValue(body.promise);
    vi.mocked(apiFetch).mockResolvedValueOnce(response);

    await renderPreview('docs/测试.xlsx');
    const frame = container.querySelector('iframe');
    expect(frame?.title).toBe(preview.fileName);
    const source = frame?.contentWindow;
    if (!frame || !source) throw new Error('Renderer iframe missing');
    const handshakeNonce = new URLSearchParams(new URL(frame.src).hash.slice(1)).get('cat-cafe-handshake');
    expect(container.textContent).toContain('正在打开预览');
    const ready = () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source,
          origin,
          data: { v: 1, kind: 'cat-cafe-content-preview-ready', handshakeNonce, bridgeVersion: '1.0.0' },
        }),
      );
    act(() => {
      ready();
      ready();
    });
    expect(port1.postMessage).not.toHaveBeenCalled();
    expect(container.textContent).toContain('正在打开预览');

    if (outcome === 'switch') {
      vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(() => {}));
      await renderPreview('docs/next.xlsx');
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.textContent).toContain('正在打开预览');
    }
    const fileName = outcome === 'mismatch' ? 'unexpected.xlsx' : preview.fileName;
    await act(async () => body.resolve({ ...preview, fileName, bytesBase64: 'AAEC' }));
    expect(port1.postMessage).toHaveBeenCalledTimes(outcome === 'deliver' ? 1 : 0);
    if (outcome === 'deliver') expect(container.textContent).not.toContain('正在打开预览');
    if (outcome === 'mismatch') expect(container.textContent).toContain('无法加载文件预览');
  });

  it('shows the preview limit and points to the default application', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 413 }));
    await renderPreview();
    expect(container.textContent).toContain('32 MiB');
    expect(container.textContent).toContain('可用默认应用打开');
    expect(container.textContent).not.toContain('System application fallback');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('points a supported spreadsheet without a preview provider to plugin settings', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/report.XLSX', true);
    expect(container.textContent).toContain('可在插件设置中检查预览插件');
  });

  it('identifies the workspace original and the separately saved collaborative DOCX', async () => {
    await renderPreview('docs/report.docx', true);
    expect(container.textContent).toContain('工作区原文件的只读预览');
    expect(container.textContent).toContain('协作版本单独保存');
  });

  it('explains how to open a DOCX when the current preview provider is unavailable', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/report.docx', true);
    expect(container.textContent).toContain('当前没有可用的 DOCX 只读预览');
    expect(container.textContent).toContain('协作编辑');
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

  it('keeps the caller fallback and checks native actions for that file', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await renderPreview('docs/unknown.bin', false);
    expect(container.textContent).toContain('System application fallback');
    expect(container.querySelector('[data-file-appearance="preview-fallback"]')?.getAttribute('data-file-path')).toBe(
      'docs/unknown.bin',
    );
  });
});
