import { describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/utils/api-client';
import { listenModeApi, readListenSynthesisEvents } from '../listenModeApi';

vi.mock('@/utils/api-client', () => ({ apiFetch: vi.fn() }));

it('loads optional progress without treating an unread file as an error', async () => {
  const identity = { projectPath: '/repo', relativePath: 'paper.md' };
  const fetch = vi.mocked(apiFetch);
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await expect(listenModeApi.load(identity)).resolves.toBeNull();
  expect(fetch).toHaveBeenCalledWith('/api/tts/listen/document?projectPath=%2Frepo&relativePath=paper.md&optional=1');
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(listenModeApi.load(identity)).rejects.toThrow();
});

describe('readListenSynthesisEvents', () => {
  it('emits the final SSE event even when the stream closes without a trailing blank line', async () => {
    const body = [
      'data: {"type":"chunk","audioBase64":"AAAA","format":"wav","isFinalChunk":true}',
      '',
      'data: {"type":"asset","audioUrl":"/audio/a.wav","assetId":"a.wav","cached":false,"bytes":4}',
    ].join('\n');
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } });

    const events = [];
    for await (const event of readListenSynthesisEvents(response)) events.push(event);

    expect(events.map(({ type }) => type)).toEqual(['chunk', 'asset']);
  });
});
