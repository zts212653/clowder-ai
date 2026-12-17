import { expect, it } from 'vitest';
import { chatModels } from '../chat-models';
import { fixtureData, fixtureUi } from './chat-fixture';

it('keeps Markdown source and its format on reply quotes, composer replies and timeline summaries', () => {
  const data = fixtureData();
  const source = '**引用原文** 和 [链接](https://example.test)';
  data.messages = [
    { ...data.messages[0], content: source },
    {
      ...data.messages[1],
      replyTo: data.messages[0].id,
      replyPreview: { content: source, senderCatId: null },
    },
  ];
  data.reply = { id: data.messages[0].id, content: source, senderCatId: null };
  const models = chatModels(data, fixtureUi());
  expect(models.chatStream.items[1].quote).toMatchObject({ text: source, markdown: true });
  expect(models.chatComposer.input.draft.reply).toMatchObject({ text: source, markdown: true });
  expect(models.chatTicksParts.item(0)).toMatchObject({ excerpt: source, markdown: true });
});
