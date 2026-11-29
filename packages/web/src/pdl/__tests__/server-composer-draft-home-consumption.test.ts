import type { ContextAttachment } from '@cat-cafe/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { observeApiSessionOwner } from '@/utils/api-session-identity';
import { type ComposerDraft, useServerComposerDraft } from '../useServerComposerDraft';
import { cleanup, renderHook, waitFor } from './hook-host';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  observeApiSessionOwner('home-draft-owner');
});
afterEach(cleanup);

const quote = { v: 1, id: 'q1', kind: 'thread', threadId: 't9', title: 'Elsewhere' } as unknown as ContextAttachment;
const calls = () =>
  vi.mocked(apiFetch).mock.calls.map(([path, init]) => [init?.method ?? 'GET', String(path), init?.body]);
const writes = () => calls().filter(([method]) => method !== 'GET');
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets React run the renders and effects a rerender queued, optionally across some time. */
const flushed = async (ms = 0) => {
  await waitFor(() => {});
  if (ms) await settle(ms);
  await waitFor(() => {});
};

/** Mounts the hook the way the host does: a restore fills the composer, and the composer feeds the next render. */
function mount(draft: ComposerDraft, threadId = 't1') {
  const state = { draft, threadId };
  const host: { rerender?: () => void } = {};
  const restore = vi.fn((saved: ComposerDraft) => {
    state.draft = saved;
    host.rerender?.();
  });
  const hook = renderHook(() =>
    useServerComposerDraft({ threadId: state.threadId, enabled: true, ownerMirror: true, draft: state.draft, restore }),
  );
  host.rerender = hook.rerender;
  return { hook, restore, state };
}

it('shows the draft the server keeps when the conversation opens, without writing it back', async () => {
  vi.mocked(apiFetch).mockResolvedValue(
    Response.json({
      draft: { text: '写到一半', contentBlocks: [{ type: 'context_attachment', attachment: quote }], replyTo: 'm1' },
      revision: 3,
    }),
  );
  const { restore } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() =>
    expect(restore).toHaveBeenCalledWith(
      { text: '写到一半', images: [], contexts: [quote], replyTo: 'm1' },
      expect.any(Function),
    ),
  );
  await flushed(700);
  expect(writes()).toEqual([]);
});

it('empties what this browser kept when the draft was sent or cleared elsewhere', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ draft: null, revision: 4 }));
  const { restore } = mount({ text: 'stale words', images: [], contexts: [] });
  await waitFor(() =>
    expect(restore).toHaveBeenCalledWith({ text: '', images: [], contexts: [] }, expect.any(Function)),
  );
  await flushed(700);
  expect(writes()).toEqual([]);
});

it('keeps the old browser draft when the server has no saved revision yet', async () => {
  vi.mocked(apiFetch).mockImplementation(async (_path, init) =>
    init?.method === 'PUT' ? Response.json({ draft: { revision: 1 } }) : Response.json({ draft: null, revision: 0 }),
  );
  const draft = { text: '旧稿', images: [], contexts: [quote], replyTo: 'm1' };
  const { restore } = mount(draft);
  await waitFor(() =>
    expect(writes()).toEqual([
      [
        'PUT',
        '/api/threads/t1/composer-draft',
        JSON.stringify({
          expectedRevision: 0,
          text: '旧稿',
          contentBlocks: [{ type: 'context_attachment', attachment: quote }],
          replyTo: 'm1',
        }),
      ],
    ]),
  );
  expect(restore).not.toHaveBeenCalled();
});

it('keeps words typed before the server answered and writes them back', async () => {
  let answer: (response: Response) => void = () => {};
  vi.mocked(apiFetch).mockImplementation((_path, init) =>
    init?.method
      ? Promise.resolve(Response.json({ draft: { revision: 3 } }))
      : new Promise<Response>((resolve) => {
          answer = resolve;
        }),
  );
  const { hook, restore, state } = mount({ text: '', images: [], contexts: [] });
  state.draft = { text: 'typed first', images: [], contexts: [] };
  hook.rerender();
  await flushed();
  answer(Response.json({ draft: { text: 'older' }, revision: 2 }));
  await waitFor(() =>
    expect(writes()).toEqual([
      ['PUT', '/api/threads/t1/composer-draft', JSON.stringify({ expectedRevision: 2, text: 'typed first' })],
    ]),
  );
  expect(restore).not.toHaveBeenCalled();
});

const fileA = { type: 'file', url: '/uploads/a.txt', fileName: 'a.txt', mimeType: 'text/plain', fileSize: 1 } as const;
const fileB = { type: 'file', url: '/uploads/b.txt', fileName: 'b.txt', mimeType: 'text/plain', fileSize: 2 } as const;

/** A tab that read revision 4 (text + file A) while another tab saved revision 5 with file B added. */
function conflicting(server5: { text: string; contentBlocks: unknown[] }) {
  let reads = 0;
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (!init?.method)
      return reads++ === 0
        ? Response.json({ draft: { text: 'base', contentBlocks: [fileA] }, revision: 4 })
        : Response.json({ draft: server5, revision: 5 });
    const body = JSON.parse(String(init.body)) as { expectedRevision: number };
    return body.expectedRevision === 5
      ? Response.json({ draft: { revision: 6 } })
      : Response.json({ code: 'DRAFT_REVISION_MISMATCH', actualRevision: 5 }, { status: 409 });
  });
}

it('on a revision conflict reads the draft again, keeps what the other tab added and writes the edit of this tab over it', async () => {
  conflicting({ text: 'base', contentBlocks: [fileA, fileB] });
  const { hook, restore, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(state.draft).toEqual({ text: 'base', images: [fileA], contexts: [] }));
  state.draft = { ...state.draft, text: 'base edited' };
  hook.rerender();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()).toEqual([
    [
      'PUT',
      '/api/threads/t1/composer-draft',
      JSON.stringify({ expectedRevision: 4, text: 'base edited', contentBlocks: [fileA] }),
    ],
    [
      'PUT',
      '/api/threads/t1/composer-draft',
      JSON.stringify({ expectedRevision: 5, text: 'base edited', contentBlocks: [fileA, fileB] }),
    ],
  ]);
  // The input shows the file the other tab added.
  expect(restore).toHaveBeenLastCalledWith(
    { text: 'base edited', images: [fileA, fileB], contexts: [] },
    expect.any(Function),
  );
});

it('on a revision conflict a file this tab removed stays removed', async () => {
  conflicting({ text: 'base', contentBlocks: [fileA, fileB] });
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(state.draft.images).toEqual([fileA]));
  state.draft = { ...state.draft, images: [] };
  hook.rerender();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]).toEqual([
    'PUT',
    '/api/threads/t1/composer-draft',
    JSON.stringify({ expectedRevision: 5, text: 'base', contentBlocks: [fileB] }),
  ]);
});

it('words typed before the server answered keep the attachments the server holds, shown and written together', async () => {
  let answer: (r: Response) => void = () => {};
  vi.mocked(apiFetch).mockImplementation((_path, init) =>
    init?.method
      ? Promise.resolve(Response.json({ draft: { revision: 3 } }))
      : new Promise<Response>((resolve) => {
          answer = resolve;
        }),
  );
  const { hook, restore, state } = mount({ text: '', images: [], contexts: [] });
  state.draft = { text: 'typed first', images: [], contexts: [] };
  hook.rerender();
  await flushed();
  answer(
    Response.json({
      draft: { text: 'older', contentBlocks: [{ type: 'image', url: '/uploads/i.png' }, fileA] },
      revision: 2,
    }),
  );
  const merged = { text: 'typed first', images: [{ type: 'image', url: '/uploads/i.png' }, fileA], contexts: [] };
  await waitFor(() => expect(restore).toHaveBeenCalledWith(merged, expect.any(Function)));
  await waitFor(() =>
    expect(writes()).toEqual([
      [
        'PUT',
        '/api/threads/t1/composer-draft',
        JSON.stringify({ expectedRevision: 2, text: 'typed first', contentBlocks: merged.images }),
      ],
    ]),
  );
});

it('writes an edit still waiting at once when the owner moves to another conversation', async () => {
  vi.mocked(apiFetch).mockImplementation(async (_path, init) =>
    init?.method ? Response.json({ draft: { revision: 1 } }) : Response.json({ draft: null, revision: 0 }),
  );
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
  state.draft = { text: 'half a thought', images: [], contexts: [] };
  hook.rerender();
  await flushed();
  state.threadId = 't2';
  state.draft = { text: '', images: [], contexts: [] };
  hook.rerender();
  await flushed(100);
  expect(writes()).toEqual([
    ['PUT', '/api/threads/t1/composer-draft', JSON.stringify({ expectedRevision: 0, text: 'half a thought' })],
  ]);
});

it('retires only the observed revision when the server accepts the send', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ draft: { text: 'sent soon' }, revision: 2 }));
  const { hook, state } = mount({ text: 'sent soon', images: [], contexts: [] });
  await waitFor(() => expect(apiFetch).toHaveBeenCalled());
  await settle(50);
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ cleared: true, revision: 3 }));
  const finish = hook.result.current.beginSend('t1', state.draft);
  state.draft = { text: '', images: [], contexts: [] };
  hook.rerender();
  await finish.settle(state.draft);
  await waitFor(() =>
    expect(writes()).toContainEqual([
      'DELETE',
      '/api/threads/t1/composer-draft',
      JSON.stringify({ expectedRevision: 2 }),
    ]),
  );
});

it('releases a refused send back to normal autosave without consuming its draft', async () => {
  vi.mocked(apiFetch).mockImplementation(async (_path, init) =>
    init?.method ? Response.json({ draft: { revision: 1 } }) : Response.json({ draft: null, revision: 0 }),
  );
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
  await flushed();
  state.draft = { text: 'try again', images: [], contexts: [quote] };
  hook.rerender();
  await flushed();
  const finish = hook.result.current.beginSend('t1', state.draft);
  await flushed(700);
  expect(writes()).toEqual([]);
  finish.settle();
  await waitFor(() => expect(writes().map(([method]) => method)).toEqual(['PUT']));
  expect(state.draft).toEqual({ text: 'try again', images: [], contexts: [quote] });
});

it('leaves a later revision alone when another tab saved during a send', async () => {
  conflicting({ text: 'newer draft in another tab', contentBlocks: [fileB] });
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(state.draft.text).toBe('base'));
  await flushed();
  const finish = hook.result.current.beginSend('t1', state.draft);
  state.draft = { text: '', images: [], contexts: [] };
  hook.rerender();
  await finish.settle(state.draft);
  await flushed(700);
  expect(writes()).toEqual([['DELETE', '/api/threads/t1/composer-draft', JSON.stringify({ expectedRevision: 4 })]]);
  expect(state.draft).toEqual({ text: 'newer draft in another tab', images: [fileB], contexts: [] });
});

it('does not bring back an earlier autosave of the text that was just sent', async () => {
  let releaseSave: ((response: Response) => void) | undefined;
  const staged = { text: 'sent', images: [], contexts: [] };
  const submitted = { ...staged, text: 'sent whole message', contexts: [quote] };
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT')
      return new Promise((resolve) => {
        releaseSave = resolve;
      });
    if (init?.method === 'DELETE') return Response.json({ cleared: true, revision: 2 });
    return releaseSave
      ? Response.json({ draft: { text: staged.text }, revision: 1 })
      : Response.json({ draft: null, revision: 0 });
  });
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
  await flushed();
  state.draft = staged;
  hook.rerender();
  await waitFor(() => expect(releaseSave).toBeDefined());
  state.draft = submitted;
  hook.rerender();
  await flushed();
  const finish = hook.result.current.beginSend('t1', submitted);
  state.draft = { text: '', images: [], contexts: [] };
  hook.rerender();
  const cleanup = finish.settle(state.draft);
  releaseSave?.(Response.json({ draft: { revision: 1 } }));
  await cleanup;
  expect(state.draft).toEqual({ text: '', images: [], contexts: [] });
  expect(writes().at(-1)).toEqual([
    'DELETE',
    '/api/threads/t1/composer-draft',
    JSON.stringify({ expectedRevision: 1 }),
  ]);
});

it('preserves both the other tab’s revision and a reply added locally during cleanup', async () => {
  let releaseDelete: ((response: Response) => void) | undefined;
  let reads = 0;
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (init?.method === 'DELETE')
      return new Promise((resolve) => {
        releaseDelete = resolve;
      });
    if (init?.method === 'PUT') return Response.json({ draft: { revision: 6 } });
    return reads++ === 0
      ? Response.json({ draft: { text: 'base', contentBlocks: [fileA] }, revision: 4 })
      : Response.json({ draft: { text: 'newer in another tab', contentBlocks: [fileB] }, revision: 5 });
  });
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(state.draft.text).toBe('base'));
  await flushed();
  const finish = hook.result.current.beginSend('t1', state.draft);
  state.draft = { text: '', images: [], contexts: [] };
  hook.rerender();
  const cleanup = finish.settle(state.draft);
  await waitFor(() => expect(releaseDelete).toBeDefined());
  state.draft = { ...state.draft, replyTo: 'm-later' };
  hook.rerender();
  await flushed();
  releaseDelete?.(Response.json({}, { status: 409 }));
  await cleanup;
  expect(writes().map(([method, , body]) => [method, JSON.parse(String(body))])).toEqual([
    ['DELETE', { expectedRevision: 4 }],
    ['PUT', { expectedRevision: 5, text: 'newer in another tab', contentBlocks: [fileB], replyTo: 'm-later' }],
  ]);
  expect(state.draft).toEqual({ text: 'newer in another tab', images: [fileB], contexts: [], replyTo: 'm-later' });
});

it('uses the admission’s same-thread receipt without clearing that draft a second time', async () => {
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ draft: { text: 'sent text' }, revision: 2 }));
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(state.draft.text).toBe('sent text'));
  await flushed();
  const finish = hook.result.current.beginSend('t1', state.draft);
  expect(finish.observed?.revision).toBe(2);
  finish.observed?.consumed({ threadId: 't1', expectedRevision: 2, revision: 3 });
  state.draft = { text: '', images: [], contexts: [] };
  hook.rerender();
  await finish.settle(state.draft);
  await flushed(700);
  expect(writes()).toEqual([]);
  expect(state.draft.text).toBe('');
});

it('puts back the images and files of a saved draft, writes nothing while they are read, and keeps them with their details in later writes', async () => {
  let readBack: (files: unknown) => void = () => {};
  vi.mocked(apiFetch).mockImplementation(async (_path, init) =>
    init?.method === 'PUT'
      ? Response.json({ draft: { revision: 8 } })
      : Response.json({
          draft: {
            text: 'see this',
            contentBlocks: [
              { type: 'image', url: '/uploads/a.png' },
              {
                type: 'file',
                url: '/uploads/notes.pdf',
                fileName: 'notes.pdf',
                mimeType: 'application/pdf',
                fileSize: 12,
              },
            ],
          },
          revision: 7,
        }),
  );
  const state = { draft: { text: '', images: [], contexts: [] } as ComposerDraft };
  const host: { rerender?: () => void } = {};
  const restore = vi.fn((saved: ComposerDraft) => {
    // The input shows the words at once; the images arrive once they are read back.
    state.draft = { ...saved, images: [] };
    host.rerender?.();
    return new Promise((resolve) => {
      readBack = () => {
        state.draft = saved;
        host.rerender?.();
        resolve(undefined);
      };
    });
  });
  const hook = renderHook(() =>
    useServerComposerDraft({ threadId: 't1', enabled: true, ownerMirror: true, draft: state.draft, restore }),
  );
  host.rerender = hook.rerender;
  await waitFor(() =>
    expect(restore).toHaveBeenCalledWith(
      {
        text: 'see this',
        images: [
          { type: 'image', url: '/uploads/a.png' },
          { type: 'file', url: '/uploads/notes.pdf', fileName: 'notes.pdf', mimeType: 'application/pdf', fileSize: 12 },
        ],
        contexts: [],
      },
      expect.any(Function),
    ),
  );
  await flushed(700);
  expect(writes()).toEqual([]);
  readBack(null);
  await flushed(700);
  expect(writes()).toEqual([]);
  state.draft = { ...state.draft, text: 'see this one' };
  hook.rerender();
  await flushed(700);
  expect(writes()).toEqual([
    [
      'PUT',
      '/api/threads/t1/composer-draft',
      JSON.stringify({
        expectedRevision: 7,
        text: 'see this one',
        contentBlocks: [
          { type: 'image', url: '/uploads/a.png' },
          { type: 'file', url: '/uploads/notes.pdf', fileName: 'notes.pdf', mimeType: 'application/pdf', fileSize: 12 },
        ],
      }),
    ],
  ]);
});

it('leaves a saved draft whose images cannot be read back as the server keeps it', async () => {
  vi.mocked(apiFetch).mockResolvedValue(
    Response.json({
      draft: { text: 'see this', contentBlocks: [{ type: 'image', url: '/uploads/a.png' }] },
      revision: 7,
    }),
  );
  const state = { draft: { text: '', images: [], contexts: [] } as ComposerDraft };
  const host: { rerender?: () => void } = {};
  const restore = vi.fn((saved: ComposerDraft) => {
    state.draft = { ...saved, images: [] };
    host.rerender?.();
    return Promise.reject(new Error('image unreadable'));
  });
  const hook = renderHook(() =>
    useServerComposerDraft({ threadId: 't1', enabled: true, ownerMirror: true, draft: state.draft, restore }),
  );
  host.rerender = hook.rerender;
  await waitFor(() => expect(restore).toHaveBeenCalled());
  state.draft = { ...state.draft, text: 'see this one' };
  hook.rerender();
  await flushed(700);
  expect(writes()).toEqual([]);
});

it('keeps images read back for one conversation out of the conversation opened meanwhile', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path, init) =>
    init?.method === 'PUT'
      ? Response.json({ draft: { revision: 9 } })
      : String(path).includes('/t1/')
        ? Response.json({
            draft: { text: 'A', contentBlocks: [{ type: 'image', url: '/uploads/a.png' }] },
            revision: 1,
          })
        : Response.json({ draft: { text: 'B' }, revision: 2 }),
  );
  const state = { draft: { text: '', images: [], contexts: [] } as ComposerDraft, threadId: 't1' };
  const host: { rerender?: () => void } = {};
  let readBack: () => void = () => {};
  const restore = vi.fn((saved: ComposerDraft, current: () => boolean) => {
    // Like the host: words at once, images once they are read back, and only into the conversation that asked.
    state.draft = { ...saved, images: [] };
    host.rerender?.();
    return new Promise<void>((resolve) => {
      const done = () => {
        if (current()) {
          state.draft = { ...state.draft, images: saved.images };
          host.rerender?.();
        }
        resolve();
      };
      if (saved.images.length) readBack = done;
      else done();
    });
  });
  const hook = renderHook(() =>
    useServerComposerDraft({ threadId: state.threadId, enabled: true, ownerMirror: true, draft: state.draft, restore }),
  );
  host.rerender = hook.rerender;
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  state.threadId = 't2';
  hook.rerender();
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
  await flushed();
  readBack();
  await flushed(700);
  expect(state.draft).toEqual({ text: 'B', images: [], contexts: [] });
  expect(writes().filter(([, path, body]) => String(path).includes('/t2/') && String(body).includes('a.png'))).toEqual(
    [],
  );
});

it('leaves a saved image draft as it is when the owner leaves and comes back while its images are still being read', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path, init) =>
    init?.method === 'PUT'
      ? Response.json({ draft: { revision: 9 } })
      : String(path).includes('/t1/')
        ? Response.json({
            draft: { text: 'A', contentBlocks: [{ type: 'image', url: '/uploads/a.png' }] },
            revision: 1,
          })
        : Response.json({ draft: { text: 'B' }, revision: 2 }),
  );
  const state = { draft: { text: '', images: [], contexts: [] } as ComposerDraft, threadId: 't1' };
  const host: { rerender?: () => void } = {};
  // Like the host: words at once; the images of A are never read back during this test.
  const restore = vi.fn((saved: ComposerDraft) => {
    state.draft = { ...saved, images: [] };
    host.rerender?.();
    return saved.images.length ? new Promise<void>(() => {}) : undefined;
  });
  const hook = renderHook(() =>
    useServerComposerDraft({ threadId: state.threadId, enabled: true, ownerMirror: true, draft: state.draft, restore }),
  );
  host.rerender = hook.rerender;
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  state.threadId = 't2';
  hook.rerender();
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
  // Back to A: the input shows A's words again, its images not yet.
  state.threadId = 't1';
  state.draft = { text: 'A', images: [], contexts: [] };
  hook.rerender();
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(3));
  await flushed(700);
  expect(writes().filter(([, path]) => String(path).includes('/t1/'))).toEqual([]);
});

it('keeps saving a newer opening when the image read of an older opening of the same conversation fails late', async () => {
  let aReads = 0;
  vi.mocked(apiFetch).mockImplementation(async (path, init) => {
    if (init?.method === 'PUT') return Response.json({ draft: { revision: 9 } });
    if (!String(path).includes('/t1/')) return Response.json({ draft: { text: 'B' }, revision: 2 });
    aReads += 1;
    // Another tab replaced A's image between the two openings.
    return aReads === 1
      ? Response.json({
          draft: { text: 'A', contentBlocks: [{ type: 'image', url: '/uploads/old.png' }] },
          revision: 1,
        })
      : Response.json({
          draft: { text: 'A', contentBlocks: [{ type: 'image', url: '/uploads/new.png' }] },
          revision: 3,
        });
  });
  const state = { draft: { text: '', images: [], contexts: [] } as ComposerDraft, threadId: 't1' };
  const host: { rerender?: () => void } = {};
  let failOld: () => void = () => {};
  const restore = vi.fn((saved: ComposerDraft) => {
    state.draft = { ...saved, images: [] };
    host.rerender?.();
    if (!saved.images.length) return undefined;
    if (saved.images[0].url === '/uploads/old.png')
      return new Promise<void>((_, reject) => {
        failOld = () => reject(new Error('503'));
      });
    state.draft = saved;
    host.rerender?.();
    return Promise.resolve();
  });
  const hook = renderHook(() =>
    useServerComposerDraft({ threadId: state.threadId, enabled: true, ownerMirror: true, draft: state.draft, restore }),
  );
  host.rerender = hook.rerender;
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  state.threadId = 't2';
  hook.rerender();
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
  state.threadId = 't1';
  state.draft = { text: 'A', images: [], contexts: [] };
  hook.rerender();
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(3));
  await flushed();
  failOld();
  await flushed();
  state.draft = { ...state.draft, text: 'A, continued' };
  hook.rerender();
  await flushed(700);
  const toA = writes().filter(([, path]) => String(path).includes('/t1/'));
  expect(toA).toHaveLength(1);
  expect(JSON.parse(String(toA[0][2]))).toMatchObject({
    expectedRevision: 3,
    text: 'A, continued',
    contentBlocks: [{ type: 'image', url: '/uploads/new.png' }],
  });
});

it('edits made while an earlier write is still resolving its conflict are written after it, over the revision it left', async () => {
  let reads = 0;
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (!init?.method)
      return reads++ === 0
        ? Response.json({ draft: { text: 'base', contentBlocks: [fileA] }, revision: 4 })
        : Response.json({ draft: { text: 'base', contentBlocks: [fileA, fileB] }, revision: 5 });
    const body = JSON.parse(String(init.body)) as { expectedRevision: number };
    if (body.expectedRevision === 4) {
      await settle(1200);
      return Response.json({ code: 'DRAFT_REVISION_MISMATCH', actualRevision: 5 }, { status: 409 });
    }
    return body.expectedRevision === 5
      ? Response.json({ draft: { revision: 6 } })
      : Response.json({ draft: { revision: body.expectedRevision + 1 } });
  });
  const { hook, state } = mount({ text: '', images: [], contexts: [] });
  await waitFor(() => expect(state.draft.images).toEqual([fileA]));
  state.draft = { ...state.draft, text: 'A' };
  hook.rerender();
  await flushed(700);
  // B: more words, and file A removed, while A's write is still waiting on the server.
  state.draft = { ...state.draft, text: 'B', images: [] };
  hook.rerender();
  await flushed(3000);
  expect(writes().map(([, , body]) => JSON.parse(String(body)))).toEqual([
    { expectedRevision: 4, text: 'A', contentBlocks: [fileA] },
    { expectedRevision: 5, text: 'A', contentBlocks: [fileA, fileB] },
    { expectedRevision: 6, text: 'B', contentBlocks: [fileB] },
  ]);
});
