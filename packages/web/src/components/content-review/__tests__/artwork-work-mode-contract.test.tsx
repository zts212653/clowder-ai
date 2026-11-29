// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MediaGalleryBlock } from '@/components/rich/MediaGalleryBlock';
import { writeShellPresentation } from '@/components/shell/shell-presentation';
import { ThreadComposerHost } from '@/components/thread-chat/ThreadComposerHost';
import { syncContextAttachmentDraftToStorage } from '@/components/thread-drafts';
import { createArtifactWorkPresentationState } from '@/components/workbench/artifact-work-presentation';
import { toggleArtifactWorkFullWindow } from '@/components/workbench/artifact-work-presentation-actions';
import {
  mediaView,
  reviewId,
  revision,
} from '@/components/workbench/content-review/__tests__/WorkspaceContentReviewSurface.fixture';
import { useF307ExperienceWorkbenchStore } from '@/components/workbench/experience-workbench-store';
import { F307ExperienceWorkbench } from '@/components/workbench/F307ExperienceWorkbench';
import { useArtifactWorkHostPresentation } from '@/components/workbench/useArtifactWorkHostPresentation';
import { createInitialWorkbenchState } from '@/components/workbench/workbench-model';
import { useChatStore } from '@/stores/chatStore';
import { ArtworkLightboxHost } from '../ArtworkLightboxHost';
import { ArtworkLightboxProvider } from '../ArtworkLightboxScope';
import { ArtworkWorkModeScope } from '../ArtworkWorkModeScope';

const contract =
  '原话（You，2026-10-15）：浮窗 → 作品模式 → 整窗（中间不经过右边窄栏）是ok的。' +
  '出处：/thread/thread_mulzdwvps2dh01b3?message=0001792092282776-000591-ee8aaeea。' +
  '本轮防回归要求（2026-11-23，Task414/694）：保留同一输入框、选区和返回；改用法先交You判断。' +
  '来源：/thread/thread_musexwixc8dkh0au?message=0001795439655371-000694-a32519eb。';
const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/api-client', () => ({
  API_URL: 'http://api.test',
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}));
vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => true }));
// The owner resolver/network is a controlled boundary. Its returned review and media interaction are real.
// Component coverage is the rich gallery file entry. Actual ChatContainer wiring, catalogue entries
// and browser selection run in native artwork-focus; this harness cannot certify them.
vi.mock('@/components/workbench/F307OwnerSurfaceRenderer', async () => {
  const { WorkspaceContentReviewSurface } = await import(
    '@/components/workbench/content-review/WorkspaceContentReviewSurface'
  );
  return {
    F307OwnerSurfaceRenderer: () => (
      <WorkspaceContentReviewSurface
        worktreeId="worktree-a"
        path="cover.png"
        sourceText=""
        sourceTextRevision=""
        onBack={() => {}}
      />
    ),
  };
});
const threadId = 'contract-artwork-thread';
const origin = { kind: 'chat-file-link' as const, threadId, messageId: 'original-publication' };
let root: Root, container: HTMLDivElement, mounts: number;
function Composer() {
  useEffect(() => {
    mounts++;
  }, []);
  return <textarea aria-label="原消息输入" defaultValue="同一个输入框，先别发送" />;
}
function Client() {
  const request = useChatStore((state) => state.workspaceOpenRequest);
  const panel = useChatStore((state) => state.rightPanelOpen);
  const presentation = useArtifactWorkHostPresentation({
    threadId,
    currentThreadId: threadId,
    viewMode: 'single',
    isDesktop: true,
    statusPanelOpen: panel,
    rightPanelMode: 'workspace',
    workModeRequested: request?.presentation === 'work-mode',
  });
  const returnToChat = () => {
    presentation.invalidateHost();
    useChatStore.getState().closeRightPanel();
  };
  const toggle = () => {
    const state = useF307ExperienceWorkbenchStore.getState();
    const surface = state.layout.surfaces.find((item) => item.id === state.layout.activeSurfaceId);
    if (surface) toggleArtifactWorkFullWindow(threadId, surface);
  };
  return (
    <>
      <MediaGalleryBlock
        publication={{ threadId, messageId: origin.messageId, messageRevision: '7' }}
        block={{
          kind: 'media_gallery',
          v: 1,
          id: 'original-gallery',
          items: [{ url: '/api/workspace/file/raw?worktreeId=worktree-a&path=cover.png', alt: '原作品' }],
        }}
      />
      <ThreadComposerHost threadId={threadId}>
        <Composer />
      </ThreadComposerHost>
      <ArtworkLightboxHost />
      <output data-testid="host-mode">
        {JSON.stringify({ work: presentation.workModeActive, full: presentation.fullWindowActive })}
      </output>
      <section hidden={!panel}>
        <ArtworkWorkModeScope
          onReturn={presentation.workModeActive ? returnToChat : null}
          fullWindowAction={{ active: presentation.fullWindowActive, onToggle: toggle }}
        >
          <F307ExperienceWorkbench
            threadId={threadId}
            worktreeId="worktree-a"
            openFilePath={null}
            preview={{ path: '/' }}
            onSelectDevSurface={() => {}}
            onOpenAppRoute={() => {}}
            artifactWorkHostAvailable
            workspaceOpenRequest={request}
            onWorkspaceOpenRequestConsumed={(revision) => useChatStore.getState().consumeWorkspaceOpenRequest(revision)}
          />
        </ArtworkWorkModeScope>
      </section>
    </>
  );
}
const byId = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const mode = (): { work: boolean; full: boolean } =>
  JSON.parse(document.querySelector('[data-testid="host-mode"]')?.textContent ?? '{}');
function required<T>(node: T | null | undefined): T {
  expect(node, contract).toBeTruthy();
  if (!node) throw new Error(contract);
  return node;
}
async function click(node: HTMLElement | null | undefined) {
  await act(async () => required(node).click());
}
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  writeShellPresentation('v2');
  mounts = 0;
  syncContextAttachmentDraftToStorage(threadId, []);
  useChatStore.setState({
    currentThreadId: threadId,
    rightPanelOpen: false,
    rightPanelMode: 'status',
    workspaceOpenRequest: null,
    pendingChatInsert: null,
    queue: [],
  });
  useF307ExperienceWorkbenchStore.setState({
    layout: createInitialWorkbenchState(),
    hydrated: true,
    artifactWorkPresentation: createArtifactWorkPresentationState(),
    mainAreaAttentionSurfaceId: null,
  });
  mocks.apiFetch.mockImplementation(async (url: string) => {
    if (url === '/api/workspace/content-reviews/prepare' || url === `/api/workspace/content-reviews/${reviewId}`)
      return new Response(JSON.stringify(mediaView()));
    if (url.startsWith('/api/workspace/file?'))
      return new Response(
        JSON.stringify({ path: 'cover.png', mime: 'image/png', content: '', contentRevision: revision }),
      );
    return new Response(JSON.stringify({ artifacts: [], messages: [], threads: [], worktrees: [] }));
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <ArtworkLightboxProvider threadId={threadId}>
        <Client />
      </ArtworkLightboxProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  writeShellPresentation('classic');
});
it('honors the signed floating → work mode → full window contract with the same composer, media region and return', async () => {
  const input = container.querySelector('textarea');
  expect(input, contract).toBeTruthy();
  if (!input) throw Error(contract);
  input.value = '原草稿 sentinel';
  input.focus();
  const requests: string[] = [];
  const unsubscribe = useChatStore.subscribe((state) => {
    if (state.workspaceOpenRequest) requests.push(state.workspaceOpenRequest.presentation ?? 'right-rail');
  });
  try {
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="打开作品 原作品"]'));
    const dialog = required(document.querySelector('[role="dialog"]'));
    expect(dialog, contract).toBeTruthy();
    expect(dialog?.querySelector('textarea'), contract).toBe(input);
    expect(useChatStore.getState().workspaceOpenRequest, contract).toBeNull();
    const image = required(dialog.querySelector<HTMLImageElement>('[data-testid="workspace-content-review-media"]'));
    expect(image, contract).toBeTruthy();
    Object.defineProperties(image, {
      complete: { value: true },
      naturalWidth: { value: 160 },
      naturalHeight: { value: 100 },
      currentSrc: { get: () => image.src },
      decode: { value: () => Promise.resolve() },
    });
    await act(async () => image.dispatchEvent(new Event('load')));
    const circle = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '圈选');
    await click(circle);
    const stage = required(dialog.querySelector<HTMLElement>('[data-testid="review-media-stage"]'));
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 160, 100));
    const overlay = required(dialog.querySelector<SVGSVGElement>('svg[aria-label="图片或视频上的批注"]'));
    overlay.setPointerCapture = vi.fn();
    overlay.hasPointerCapture = () => false;
    for (const [type, x, y] of [
      ['pointerdown', 30, 20],
      ['pointermove', 100, 80],
      ['pointerup', 100, 80],
    ] as const) {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      await act(async () => overlay.dispatchEvent(event));
    }
    const selection = useChatStore.getState().pendingChatInsert;
    expect(selection?.contextAttachments, contract).toMatchObject([
      {
        kind: 'media',
        source: {
          kind: 'workspace',
          locator: { worktreeId: 'worktree-a', path: 'cover.png' },
          expectedSourceRevision: revision,
        },
        selections: [{ selection: { kind: 'image-region', x: 30, y: 20, width: 70, height: 60 } }],
      },
    ]);
    input.focus();
    await click(byId('lightbox-open-workspace'));
    expect(document.querySelector('[role="dialog"]'), contract).toBeNull();
    expect(mode(), contract).toEqual({ work: true, full: false });
    expect(requests.length, contract).toBeGreaterThan(0);
    expect(new Set(requests), contract).toEqual(new Set(['work-mode']));
    expect(document.querySelector('textarea[aria-label="原消息输入"]'), contract).toBe(input);
    expect(useChatStore.getState().pendingChatInsert, contract).toBe(selection);
    await click(byId('f307-artifact-enter-full-window'));
    expect(mode(), contract).toEqual({ work: true, full: true });
    expect(document.querySelector('textarea[aria-label="原消息输入"]'), contract).toBe(input);
    expect(useChatStore.getState().pendingChatInsert, contract).toBe(selection);
    await click(byId('f307-artifact-exit-full-window'));
    expect(mode(), contract).toEqual({ work: true, full: false });
    await click(byId('artwork-work-mode-return'));
    expect(mode(), contract).toEqual({ work: false, full: false });
    expect(document.querySelector('textarea[aria-label="原消息输入"]'), contract).toBe(input);
    expect(input.value, contract).toBe('原草稿 sentinel');
    expect(mounts, contract).toBe(1);
    expect(useChatStore.getState().pendingChatInsert, contract).toBe(selection);
    expect(selection?.threadId, contract).toBe(threadId);
  } finally {
    unsubscribe();
  }
});
