// M071 harness: command threads (You's 「指挥」 title tag) carry a fixed
// "no construction here" line at the very top of every [导航] block, for every
// cat family. Ordinary threads never show it.
import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { canonicalTestMessageInput } from './helpers/message-from-fixtures.js';

const { formatNavigationHeader, isCommandThreadTitle, COMMAND_THREAD_NAV_REMINDER } = await import(
  '../dist/domains/cats/services/agents/routing/navigation-context.js'
);
const { assembleIncrementalContext } = await import('../dist/domains/cats/services/agents/routing/route-helpers.js');
const { createPostCompactContextProjector } = await import(
  '../dist/domains/cats/services/agents/routing/post-compact-context-projector.js'
);
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { DeliveryCursorStore } = await import('../dist/domains/cats/services/stores/ports/DeliveryCursorStore.js');

/** Real titles from the household thread list, 2026-11-23. */
const COMMAND_TITLES = [
  '「指挥」「记忆」家里的记忆系统：四条线和它带出来的事',
  '「指挥」「猫猫星球观感线：光、天、草、树、水」',
  '「指挥」「RSI Infra」RSI 吃瓜群',
  'F309 「指挥」',
  '「记忆系统」 「指挥」',
  'F329「猫猫星球」「指挥」多人创意游戏 脑洞大会',
  'F313「指挥」 P1 审计：爪感差分析 → Approval Proposal → 修复回执闭环',
  '#1291 「指挥」 work assignment 审批形同虚设',
];
const ORDINARY_TITLES = [
  // Execution thread whose title quotes the tag inside a sentence.
  '错题本 M071 的 harness：标题带「指挥」的线程，每轮开场提醒「这里不施工」（记忆主线程派出）',
  '「缓存」续约：吸一口布偶猫（指挥猫的缓存续约机制）',
  'F332「找」入口归一施工线',
];

function innerLines(header) {
  return header.split('\n').filter((line) => line !== '[导航]' && line !== '[/导航]');
}

describe('M071: command-thread reminder in the navigation block', () => {
  test('the reminder says what the command-thread rule says', () => {
    for (const phrase of ['指挥线程', '不开工位', '不写代码', '写代码、审代码', '子线程', '家线程']) {
      assert.ok(COMMAND_THREAD_NAV_REMINDER.includes(phrase), `missing: ${phrase}`);
    }
  });

  // M071 fifth correction (11-27 00:53 PST): You「跟踪某个pr 合入 intake 应该要新建thread」.
  test('the reminder also names single-PR / issue tracking, review, merge and intake', () => {
    for (const phrase of ['PR', 'issue', '跟踪', '审查', '合入', 'intake', '新开执行子线程', '只留派单链接和结果']) {
      assert.ok(COMMAND_THREAD_NAV_REMINDER.includes(phrase), `missing: ${phrase}`);
    }
    assert.ok(!COMMAND_THREAD_NAV_REMINDER.includes('\n'), 'stays a single line');
  });

  // You said 新建thread for single-PR work. An executor's home thread can itself be a
  // command thread (the community-ops Sol's), so that option belongs to code work only.
  // A PR that already has its own execution thread goes back there (You 11-17
  // 「别人thread建立的…退回去就好」, #0001794947952383-002011; #1380 resumed its carrier).
  // The reused thread must not be a command thread: #7232 was opened in the memory main
  // thread and You had it moved out (#0001794947904046-002008).
  test('single PR / issue work resumes a non-command execution thread or opens one, never the home-thread option', () => {
    const prClause = COMMAND_THREAD_NAV_REMINDER.slice(COMMAND_THREAD_NAV_REMINDER.indexOf('单个 PR'));
    const prSentence = prClause.slice(0, prClause.indexOf('。') + 1);
    assert.ok(prSentence.includes('非指挥的执行线程'), prSentence);
    assert.ok(prSentence.includes('续办'), prSentence);
    assert.ok(prSentence.includes('否则新开执行子线程'), prSentence);
    assert.ok(!prSentence.includes('家线程'), prSentence);
    const codeClause = COMMAND_THREAD_NAV_REMINDER.slice(0, COMMAND_THREAD_NAV_REMINDER.indexOf('单个 PR'));
    assert.ok(codeClause.includes('家线程'), 'code work keeps the home-thread option');
  });

  test('command titles are recognised; sentence quotes and ordinary titles are not', () => {
    for (const title of COMMAND_TITLES) assert.equal(isCommandThreadTitle(title), true, title);
    for (const title of ORDINARY_TITLES) assert.equal(isCommandThreadTitle(title), false, title);
    assert.equal(isCommandThreadTitle(undefined), false);
    assert.equal(isCommandThreadTitle(''), false);
  });

  test('command thread: reminder is the first line inside [导航], ahead of the clock', () => {
    const header = formatNavigationHeader(
      { threadTitle: COMMAND_TITLES[0], currentCatId: 'codex61-sol', tasks: [] },
      { nowMs: Date.UTC(2026, 10, 24, 4, 0) },
    );
    const lines = innerLines(header);
    assert.equal(lines[0], COMMAND_THREAD_NAV_REMINDER);
    assert.match(lines[1], /^当前时间:/);
  });

  test('ordinary thread: no reminder anywhere in the block', () => {
    for (const threadTitle of [...ORDINARY_TITLES, undefined]) {
      const header = formatNavigationHeader({ threadTitle, currentCatId: 'opus55', tasks: [] });
      assert.ok(!header.includes(COMMAND_THREAD_NAV_REMINDER), String(threadTitle));
    }
  });
});

function seedOne(messageStore, threadId) {
  messageStore.append(
    canonicalTestMessageInput({
      threadId,
      userId: 'user-1',
      catId: null,
      content: '帮我看看这个 bug',
      mentions: [],
      timestamp: Date.now() - 1_000,
    }),
  );
}

describe('M071: the reminder reaches the assembled per-turn context', () => {
  test('routing passes the thread title through to the navigation block', async () => {
    const messageStore = new MessageStore();
    seedOne(messageStore, 'thread-cmd');
    const deps = {
      services: {},
      invocationDeps: {},
      messageStore,
      deliveryCursorStore: new DeliveryCursorStore(),
    };
    const run = (threadTitle) =>
      assembleIncrementalContext(deps, 'user-1', 'thread-cmd', 'gemini-neon', undefined, 'play', {
        effectiveMaxContextTokens: 500_000,
        ...(threadTitle ? { threadTitle } : {}),
      });

    const command = await run(COMMAND_TITLES[0]);
    assert.equal(innerLines(command.navigationHeader)[0], COMMAND_THREAD_NAV_REMINDER);
    assert.ok(command.contextText.includes(COMMAND_THREAD_NAV_REMINDER));

    const ordinary = await run(ORDINARY_TITLES[0]);
    assert.ok(!ordinary.contextText.includes(COMMAND_THREAD_NAV_REMINDER));
  });

  test('post-compaction re-projection reads the title itself and keeps the reminder', async () => {
    const messageStore = new MessageStore();
    seedOne(messageStore, 'thread-cmd');
    const project = (title) =>
      createPostCompactContextProjector({
        services: {},
        invocationDeps: { threadStore: { get: async (id) => ({ id, title }) } },
        messageStore,
        deliveryCursorStore: new DeliveryCursorStore(),
      })({
        record: { userId: 'user-1', catId: 'opus55', threadId: 'thread-cmd' },
        decision: { contextEpoch: 2, contextMode: 'cold', transition: 'context_compacted' },
      });

    assert.ok((await project(COMMAND_TITLES[3])).contextPacket.includes(COMMAND_THREAD_NAV_REMINDER));
    assert.ok(!(await project(ORDINARY_TITLES[1])).contextPacket.includes(COMMAND_THREAD_NAV_REMINDER));
  });
});
