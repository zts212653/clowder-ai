// What the demo conversation left behind: its tasks, each member's session, the runs and the review it asked for.
import { createHash } from 'node:crypto';

export const THREAD = 'composer-proof-0';
// One run per reply in the chat, with the same tools the reply shows.
// [reply, cat, minutes since it ended, seconds it ran, tokens in, tokens out, the message that started it,
//  what it said first, tools as [name, input, result]]
const RUNS = [
  [
    'm-plan',
    'opus',
    31,
    154,
    61_200,
    2_140,
    ['m-ask', '读书笔记的列表页加一个按年份筛选，手机上也要好用。'],
    '列表页现在一次把所有书都取回来，在浏览器里排序。年份筛选我打算这样做：',
    [
      ['Read', { file_path: 'app/books/page.tsx' }],
      ['Grep', { pattern: 'legacy_year', path: 'app' }, 'No matches found'],
      ['Edit', { file_path: 'app/api/books/route.ts' }],
      ['Edit', { file_path: 'app/books/YearFilter.tsx' }],
      ['Bash', { command: 'pnpm test books' }, ' Test Files  1 passed (1)\n      Tests  12 passed (12)'],
    ],
  ],
  [
    'm-reviewed',
    'codex',
    19,
    252,
    48_960,
    1_420,
    ['m-review', '@砚砚 看一下这次改动。'],
    '看完了，有一处要改，其余可以合：',
    [
      ['Bash', { command: 'git diff main...HEAD --stat' }, ' 4 files changed, 77 insertions(+), 12 deletions(-)'],
      ['Read', { file_path: 'app/api/books/route.ts' }],
    ],
  ],
  [
    'm-fixed',
    'opus',
    12,
    168,
    92_400,
    1_720,
    ['m-review', '@砚砚 看一下这次改动。'],
    '改成参数绑定了，测试 14 条全过。手机上的样式等烁烁的意见。',
    [
      ['Edit', { file_path: 'app/api/books/route.ts' }],
      ['Bash', { command: 'pnpm test books' }, ' Test Files  1 passed (1)\n      Tests  14 passed (14)'],
    ],
  ],
  [
    'm-design',
    'gemini',
    3,
    125,
    71_000,
    640,
    ['m-mobile', '@烁烁 手机上的筛选你来定。'],
    '我对比了两种：横滑标签和底部抽屉。年份多了以后横滑要滑很久，抽屉一屏能放下十几年，单手也够得到。我倾向抽屉。',
    [],
  ],
];
// [cat, context window, cost so far]
const SESSIONS = [
  ['opus', 200_000, 0.84],
  ['codex', 272_000, 0.31],
  ['gemini', 1_000_000, 0.09],
];

// The tasks made in this conversation; `created` and `updated` are minutes ago.
const TASKS = [
  {
    status: 'done',
    ownerCatId: 'opus',
    createdBy: 'user',
    created: 34,
    updated: 12,
    sourceMessageId: 'm-ask',
    title: '接口加 year 参数，在数据库里筛',
    why: '列表页现在一次把所有书都取回来，在浏览器里排序。',
  },
  {
    status: 'doing',
    ownerCatId: 'gemini',
    createdBy: 'user',
    created: 6,
    updated: 3,
    sourceMessageId: 'm-mobile',
    title: '定下手机上的年份筛选',
    why: '横滑标签在年份多的时候要滑很久，和底部抽屉比一比。',
  },
  {
    status: 'blocked',
    ownerCatId: 'opus',
    createdBy: 'opus',
    created: 12,
    updated: 5,
    sourceMessageId: 'm-fixed',
    title: '合并 #41 年份筛选',
    why: '测试 14 条全过，等手机上的样式定下来再合。',
  },
  {
    status: 'todo',
    ownerCatId: 'codex',
    createdBy: 'codex',
    created: 19,
    updated: 19,
    sourceMessageId: 'm-reviewed',
    title: '删掉 books 表里的 legacy_year 列',
    why: '已经没有代码在用；删表里的列要先得到批准。',
  },
];

export function record(now, owner) {
  const at = (minutes) => now - minutes * 60_000;
  const task = ({ created = 0, updated = 0, ...fields }, index) => ({
    id: `demo-task-${index + 1}`,
    kind: 'work',
    threadId: THREAD,
    subjectKey: null,
    ownerRevision: 0,
    userId: owner,
    ...fields,
    createdAt: at(created),
    updatedAt: at(updated),
  });
  const tasks = TASKS.map(task);
  const runs = RUNS.map(([message, catId, ended, seconds, input, output, , said, tools]) => ({
    invocationId: `${message}-inv`,
    threadId: THREAD,
    sessionId: `demo-session-${catId}`,
    sessionSeq: 1,
    sessionStatus: 'active',
    catId,
    status: 'done',
    startedAt: at(ended) - seconds * 1000,
    endedAt: at(ended),
    durationMs: seconds * 1000,
    eventCount: tools.length * 2 + 2,
    statusEventCount: 0,
    toolUseCount: tools.length,
    toolResultCount: tools.length,
    messageCount: 1,
    errorCount: 0,
    toolNames: [...new Set(tools.map(([name]) => name))],
    keyMessages: [said],
    tokens: { input, output },
  }));
  const sessions = SESSIONS.map(([catId, windowTokens, costUsd]) => {
    const mine = runs.filter((run) => run.catId === catId);
    const { input: usedTokens, output: outputTokens } = mine.at(-1).tokens;
    return {
      id: `demo-session-${catId}`,
      cliSessionId: createHash('sha1')
        .update(catId)
        .digest('hex')
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*/, '$1-$2-$3-$4-$5'),
      threadId: THREAD,
      userId: owner,
      catId,
      seq: 1,
      status: 'active',
      // Each run is one message in and one reply out.
      messageCount: mine.length * 2,
      createdAt: mine[0].startedAt,
      updatedAt: mine.at(-1).endedAt,
      compressionCount: 0,
      contextHealth: { usedTokens, windowTokens, fillRatio: usedTokens / windowTokens, source: 'exact' },
      lastUsage: { inputTokens: usedTokens, outputTokens, cacheReadTokens: Math.round(usedTokens * 0.8), costUsd },
    };
  });
  // A run opened from the list or from a reply's trace: each tool call with its result, then what was said.
  const detail = (sessionId, invocationId) => {
    const summary = runs.find((run) => run.sessionId === sessionId && run.invocationId === invocationId);
    if (!summary) return null;
    const [, , , , , , [messageId, excerpt], said, tools] = RUNS[runs.indexOf(summary)];
    const steps = [
      ...tools.flatMap(([toolName, toolInput, content], index) => {
        const call = { toolName, toolUseId: `${invocationId}-tool-${index + 1}`, toolSource: 'host_cli' };
        return [
          { type: 'tool_use', ...call, toolInput },
          { type: 'tool_result', ...call, toolResultStatus: 'ok', ...(content ? { content } : {}) },
        ];
      }),
      { type: 'text', content: said },
      { type: 'done' },
    ];
    const events = steps.map((event, index) => ({
      v: 1,
      t: Math.round(summary.startedAt + (summary.durationMs * (index + 1)) / steps.length),
      threadId: THREAD,
      catId: summary.catId,
      sessionId,
      invocationId,
      eventNo: index + 1,
      event,
    }));
    const promptInput = {
      status: 'available',
      messages: [{ messageId, status: 'available', author: 'user', excerpt }],
    };
    return { invocationId, events, total: events.length, summary, promptInput };
  };
  const search = (query) => ({
    hits: runs.flatMap((run, index) => {
      const words = JSON.stringify(RUNS[index].slice(6)).toLowerCase();
      const pointer = { eventNo: run.eventCount - 1, invocationId: run.invocationId };
      return words.includes(query.toLowerCase())
        ? [{ sessionId: run.sessionId, kind: 'event', snippet: run.keyMessages[0], pointer }]
        : [];
    }),
  });
  const review = {
    v: 1,
    id: 'demo-review-1',
    target: { kind: 'uncommitted_changes' },
    delivery: 'inline',
    status: 'completed',
    requestedAt: at(24),
    updatedAt: at(19),
    catId: 'codex',
    sessionId: 'demo-session-codex',
    items: [],
    result: { status: 'completed', summary: 'route.ts 第 41 行把 year 直接拼进了查询串，换成参数绑定；其余可以合。' },
  };
  return {
    tasks,
    addTask: ({ threadId, title, why = '', ownerCatId = null, createdBy = 'user' }) => {
      const created = task({ threadId, title, why, ownerCatId, createdBy, status: 'todo' }, tasks.length);
      tasks.push(created);
      return created;
    },
    sessions,
    runs,
    detail,
    search,
    reviews: { reviews: [review], activeReviewIds: [], nativeTargets: [{ catId: 'codex' }] },
  };
}
