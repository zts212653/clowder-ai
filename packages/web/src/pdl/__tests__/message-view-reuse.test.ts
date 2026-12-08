import { describe, expect, it } from 'vitest';
import { chatModels } from '../chat-models';
import { fixtureData, fixtureUi } from './chat-fixture';

describe('message projection reuse', () => {
  it('retains a long settled history while an unrelated source changes', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.messages = Array.from({ length: 300 }, (_, i) => ({
      ...data.messages[0],
      id: `history-${i}`,
      content: 'Unchanged history text. '.repeat(100),
    }));
    const start = performance.now();
    const before = chatModels(data, ui).chatStream.items;
    const firstMs = performance.now() - start;
    const nextStart = performance.now();
    const after = chatModels({ ...data, connected: false }, ui).chatStream.items;
    const reusedMs = performance.now() - nextStart;
    expect(after.every((row, i) => row === before[i])).toBe(true);
    console.info('synthetic settled history', {
      messages: after.length,
      firstMs,
      reusedMs,
      bytes: JSON.stringify(after).length,
      textFields: Object.fromEntries(
        ['md', 'q', 'actsCtx'].map((key) => [
          key,
          after.reduce((size, row) => size + JSON.stringify(row[key as keyof typeof row]).length, 0),
        ]),
      ),
    });
  });

  it('retains settled cards through typing, unrelated pushes and another message streaming', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    const before = chatModels(data, ui).chatStream.items;
    ui.draft!['chat-input'] = '正在输入';
    ui.clock += 30_000;
    const after = chatModels({ ...data, connected: false }, ui).chatStream.items;
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    const next = chatModels(
      { ...data, messages: [data.messages[0], { ...data.messages[1], isStreaming: true, content: 'next chunk' }] },
      ui,
    ).chatStream.items;
    expect(next[0]).toBe(before[0]);
    expect(next[1]).not.toBe(before[1]);
    expect(next[1].md).toBe('next chunk');
  });

  it('updates in-place UI state: selection, execution expansion and speech', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.messages[1] = { ...data.messages[1], thinking: 'thought' };
    const before = chatModels(data, ui).chatStream.items[1];
    ui.multi = true;
    ui.picked['reply-1'] = { text: true, blocks: {} };
    ui.execOpen['reply-1'] = true;
    ui.speaking = 'reply-1';
    const after = chatModels(data, ui).chatStream.items[1];
    expect(after).not.toBe(before);
    expect(after).toMatchObject({ picked: true, sel: { on: true }, meta: { open: true }, actsCtx: { speaking: true } });
    expect(chatModels(data, ui).chatStream.items[1]).toBe(after);
  });

  it('does not keep a quote after its original message is recalled', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    const before = chatModels(data, ui).chatStream.items[1];
    data.messages[0] = {
      ...data.messages[0],
      extra: { recall: { exposure: 'none' } },
    } as (typeof data.messages)[number];
    const after = chatModels(data, ui).chatStream.items[0];
    expect(after.mid).toBe('reply-1');
    expect(after).not.toBe(before);
    expect(after.quote?.text).toBe('');
  });

  it('keeps action indices correct when loading earlier history', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    const before = chatModels(data, ui).chatStream.items;
    data.messages = [{ ...data.messages[0], id: 'older' }, ...data.messages];
    const after = chatModels(data, ui).chatStream.items;
    expect(after[1]).not.toBe(before[0]);
    expect(after[1]).toMatchObject({ i: 1, actsCtx: { i: 1 } });
    expect(after[2]).toMatchObject({ i: 2, actsCtx: { i: 2 } });
  });

  it('does not carry a cached card across conversations or verified output changes', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    const before = chatModels(data, ui).chatStream.items[1];
    data.outputs = { 'reply-1': { content: data.messages[1].content } };
    expect(chatModels(data, ui).chatStream.items[1]).not.toBe(before);
    const here = chatModels(data, ui).chatStream.items[1];
    expect(chatModels({ ...data, threadId: 'other' }, ui).chatStream.items[1]).not.toBe(here);
  });

  it('keeps dynamic source carriers out of the settled-row cache', () => {
    for (const connector of ['hold-ball', 'watcher-panel']) {
      const data = fixtureData(),
        ui = fixtureUi();
      data.messages[1] = { ...data.messages[1], source: { connector, meta: {} } } as (typeof data.messages)[number];
      expect(chatModels(data, ui).chatStream.items[1]).not.toBe(chatModels(data, ui).chatStream.items[1]);
    }
    const data = fixtureData(),
      ui = fixtureUi();
    data.messages[1] = { ...data.messages[1], extra: { messageBundle: {} } } as (typeof data.messages)[number];
    expect(chatModels(data, ui).chatStream.items[1]).not.toBe(chatModels(data, ui).chatStream.items[1]);
  });
});
