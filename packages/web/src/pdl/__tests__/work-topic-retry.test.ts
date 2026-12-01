import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { runWorkTopicAction } from '../work-topic-actions';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));
const fetchHost = vi.mocked(apiFetch);
const context = { activeTopicId: 'wtopic_first', refresh: vi.fn(), loadList: vi.fn(), loadDetail: vi.fn() };
const bodyAt = (index: number) => JSON.parse(String(fetchHost.mock.calls[index]?.[1]?.body));
const json = (body: object, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => fetchHost.mockReset());

describe('shared WorkTopic retry contract', () => {
  it('replays a lost response with the original request even after the active topic changes', async () => {
    fetchHost
      .mockRejectedValueOnce(new TypeError('response lost'))
      .mockResolvedValueOnce(json({ id: 'thread-a', projectPath: 'G:/fixtures/first' }, 200))
      .mockResolvedValueOnce(json({ id: 'thread-b', projectPath: 'G:/fixtures/first' }, 201));

    const original = { workTopicId: 'wtopic_first', directoryBindingId: 'binding-a', title: 'first title' };
    const failure = await runWorkTopicAction('wtCreateThread', original, context);
    expect(failure).toMatchObject({ ok: false, retry: { ...original, idempotencyKey: expect.any(String) } });
    original.title = 'edited title';

    const replay = await runWorkTopicAction('wtCreateThread', failure.retry ?? {}, {
      ...context,
      activeTopicId: 'wtopic_other',
    });
    expect(bodyAt(1)).toEqual(bodyAt(0));
    expect(replay).toEqual({ ok: true, details: { threadId: 'thread-a', projectPath: 'G:/fixtures/first' } });

    await runWorkTopicAction('wtCreateThread', original, context);
    expect(bodyAt(2)).toMatchObject({ title: 'edited title' });
    expect(bodyAt(2).idempotencyKey).not.toEqual(bodyAt(0).idempotencyKey);
  });

  it('surfaces the reason for the unavailable selection without creating in another directory', async () => {
    fetchHost.mockResolvedValueOnce(
      json(
        {
          error: 'directory unavailable',
          code: 'DIRECTORY_UNAVAILABLE',
          details: { reason: 'missing', path: 'G:/fixtures/gone' },
        },
        409,
      ),
    );
    const failure = await runWorkTopicAction('wtCreateThread', { directoryBindingId: 'gone' }, context);
    expect(failure).toEqual({
      ok: false,
      code: 'DIRECTORY_UNAVAILABLE',
      message: '目录不存在，请重连或选择其他目录',
      details: { reason: 'missing', path: 'G:/fixtures/gone' },
    });
    expect(fetchHost).toHaveBeenCalledTimes(1);
    expect(bodyAt(0)).toMatchObject({ workTopicId: 'wtopic_first', directoryBindingId: 'gone' });
  });

  it('turns a successful write receipt into a registration-only retry on the original topic and key', async () => {
    const writtenTarget = { relativePath: 'files/report.html', sha256: 'a'.repeat(64), size: 4 };
    fetchHost
      .mockResolvedValueOnce(
        json(
          {
            error: 'registration failed',
            code: 'DELIVERY_REGISTRATION_PENDING',
            details: { writtenTarget },
          },
          503,
        ),
      )
      .mockResolvedValueOnce(json({ delivery: { deliveryId: 'delivery-a' } }, 201));
    const original = {
      workTopicId: 'wtopic_first',
      contentBase64: 'dGVzdA==',
      relativePath: writtenTarget.relativePath,
      title: 'Original',
      mime: 'text/html',
      sourceThreadId: 'thread-a',
      sourceMessageId: 'msg-a',
    };
    const failure = await runWorkTopicAction('wtSaveDelivery', original, context);
    expect(failure).toMatchObject({ ok: false, code: 'DELIVERY_REGISTRATION_PENDING', retry: { writtenTarget } });
    const replay = await runWorkTopicAction('wtSaveDelivery', failure.retry ?? {}, {
      ...context,
      activeTopicId: 'wtopic_other',
    });
    expect(fetchHost.mock.calls[1]?.[0]).toBe('/api/work-topics/wtopic_first/deliveries');
    expect(bodyAt(1)).toEqual({
      writtenTarget,
      idempotencyKey: bodyAt(0).idempotencyKey,
      title: 'Original',
      mime: 'text/html',
      sourceThreadId: 'thread-a',
      sourceMessageId: 'msg-a',
    });
    expect(replay.ok).toBe(true);
  });
});
