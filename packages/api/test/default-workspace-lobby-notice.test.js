import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultWorkspaceNotice } from '../dist/domains/cats/services/agents/invocation/execution-workspace.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';

test('shared lobby workspace notices stay neutral and have a stable live ID per owner and input', () => {
  const messageStore = new MessageStore();
  const threadId = 'default';
  const workingDirectory = 'G:/workspace';
  const owners = ['lobby-a', 'lobby-b'];
  const ids = owners.map((userId) => {
    const source = messageStore.append({
      from: { kind: 'user', userId },
      userId,
      threadId,
      content: '@all',
      mentions: [],
      timestamp: 1,
    });
    const input = { userId, threadId, workingDirectory, sourceMessageId: source.id };
    const first = JSON.parse(defaultWorkspaceNotice(input).content).notice;
    const second = JSON.parse(defaultWorkspaceNotice(input).content).notice;
    assert.equal(first.id, second.id);
    assert.equal(first.content, '本次使用默认工作区。');
    const legacy = defaultWorkspaceNotice({ userId, threadId, workingDirectory });
    assert.equal(legacy.content, first.content);
    assert.equal(
      messageStore.getByThread(threadId, 100, userId).some((message) => message.from?.kind === 'system'),
      false,
    );
    return first.id;
  });
  assert.notEqual(ids[0], ids[1]);
});
