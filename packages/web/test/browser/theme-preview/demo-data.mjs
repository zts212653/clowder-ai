// Demo data for looking at a theme: the chat-proof HTTP fixture with a believable household laid over it.
// Everything here is made up. No account, agent or stored conversation is read.
import { createChatProofApi } from '../fixtures/f322-chat-real-page-data.mjs';
import { createDemoPages } from './demo-pages.mjs';
import { createDemoSettings } from './demo-settings.mjs';
import { createDemoWorkspace } from './demo-workspace.mjs';

const OWNER = 'owner-proof';
// How each cat runs: [client, access mode, account, model]. The members and accounts settings pages read these.
const RUNS = {
  opus: ['anthropic', 'cli', 'claude-personal', 'opus-5.5'],
  codex: ['openai', 'app_server', 'codex-personal', 'gpt-6'],
  gemini: ['google', 'cli', 'gemini-personal', 'gemini-3.8'],
  kimi: ['kimi', 'cli', 'kimi-key', 'kimi-k3'],
  dsh: ['opencode', 'cli', '', 'deepseek-v4'],
  glm52: ['opencode', 'cli', '', 'glm-5.2'],
  antigravity: ['antigravity', 'cli', '', 'gemini-3.5-pro'],
  opencode: ['opencode', 'cli', '', 'multi'],
};
const cat = (id, nickname, breedId, breedDisplayName, avatar, primary, roleDescription) => {
  const [clientId, carrier, accountRef, defaultModel] = RUNS[id];
  return {
    id,
    name: breedDisplayName,
    displayName: breedDisplayName,
    nickname,
    breedId,
    breedDisplayName,
    carrier,
    clientId,
    ...(accountRef ? { accountRef, configurationSource: 'managed_account' } : { configurationSource: 'native_tool' }),
    avatar,
    color: { primary, secondary: '#eeeeee' },
    mentionPatterns: [`@${nickname}`, `@${id}`],
    defaultModel,
    isDefaultResponder: id === 'opus',
    roleDescription,
    personality: '',
    roster: { family: breedId, available: id !== 'kimi', roles: [], lead: id === 'opus', evaluation: '' },
  };
};
export const cats = [
  cat('opus', '宪宪', 'ragdoll', '布偶猫', '/avatars/opus.png', '#9B7EBD', '主架构师和核心开发者'),
  cat('codex', '砚砚', 'maine-coon', '缅因猫', '/avatars/codex.png', '#5B8C5A', '代码审查专家'),
  cat('gemini', '烁烁', 'siamese', '暹罗猫', '/avatars/gemini.png', '#5B9BD5', '视觉设计师和创意顾问'),
  cat('kimi', '墨墨', 'moonshot', '梵花猫', '/avatars/kimi.png', '#4B5563', '编码、文档与任务验收'),
  cat('dsh', '鲸鲸', 'dsh', '小鲸鱼', '/avatars/family/dsh.png', '#3B7EA1', '推理与交叉验证'),
  cat('glm52', '小狸花', 'dragon-li', '狸花猫', '/avatars/glm52.png', '#D4A76A', '中文实证'),
  cat('antigravity', '斑斑', 'bengal', '孟加拉猫', '/avatars/antigravity.png', '#D4853A', '图片生成与浏览器自动化'),
  cat('opencode', '金哥', 'golden-chinchilla', '金渐层', '/avatars/opencode.png', '#C8A951', '开源多模型编码'),
];

const NOTES = '/Users/demo/code/reading-notes';
const CLOWDER = '/Users/demo/code/clowder-ai';
const SITE = '/Users/demo/code/personal-site';
// [title, project, participants, minutes since active, presence, unread, mentioned]
const rows = [
  ['年份筛选', NOTES, ['opus', 'codex', 'gemini'], 2, 'working', 0, false],
  ['导出功能说明文档', NOTES, ['kimi', 'codex'], 300, 'done', 2, true],
  ['依赖升级到小版本', NOTES, ['opus'], 1500, 'idle', 0, false],
  ['搜索结果高亮', NOTES, ['opus', 'gemini'], 4300, 'idle', 0, false],
  ['主题弹窗塌成窄条', CLOWDER, ['opus', 'codex'], 40, 'idle', 0, false],
  ['新对话页的发送按钮', CLOWDER, ['gemini', 'opus'], 2900, 'idle', 0, false],
  ['Windows 下启动超时', CLOWDER, ['codex', 'dsh'], 7300, 'idle', 0, false],
  ['首页改成一栏', SITE, ['gemini'], 10200, 'idle', 0, false],
  ['RSS 输出', SITE, ['glm52'], 14600, 'idle', 0, false],
  ['帮我想想周报怎么写', null, ['kimi'], 20000, 'idle', 0, false],
  ['Docker 和虚拟机的区别', null, ['dsh'], 30000, 'idle', 0, false],
];

function history(now) {
  const at = (minutes) => now - minutes * 60_000;
  const human = (id, minutes, content, to) => ({
    from: { kind: 'user', userId: OWNER },
    id,
    catId: null,
    content,
    timestamp: at(minutes),
    lifecycle: {
      kind: 'input',
      orderKey: `${at(minutes)}:${id}`,
      dispatchRefs: to.map((targetId) => ({
        targetId,
        phase: 'settled',
        dispatchedAt: at(minutes) + 400,
        inputRead: { status: 'read', at: at(minutes) + 900 },
      })),
    },
  });
  const said = (id, catId, minutes, input, content, extra = {}) => ({
    from: { kind: 'agent', catId },
    id,
    type: 'assistant',
    catId,
    origin: 'stream',
    content,
    timestamp: at(minutes),
    ...extra,
    lifecycle: {
      kind: 'response',
      orderKey: `${at(minutes) - 1000}:${id}`,
      invocationId: `${id}-inv`,
      targetId: catId,
      inputEntryIds: [`${input}-entry`],
      inputMessageIds: [input],
      status: 'completed',
      startedAt: at(minutes) - 60_000,
      completedAt: at(minutes),
    },
  });
  const tool = (id, label, detail, minutes) => ({
    id,
    type: 'tool_use',
    label,
    detail: JSON.stringify(detail),
    timestamp: at(minutes),
  });
  return [
    human('m-ask', 34, '读书笔记的列表页加一个按年份筛选，手机上也要好用。', ['opus']),
    said(
      'm-plan',
      'opus',
      31,
      'm-ask',
      [
        '列表页现在一次把所有书都取回来，在浏览器里排序。年份筛选我打算这样做：',
        '',
        '1. 接口加 `year` 参数，在数据库里筛，不再全量取回',
        '2. 桌面端在标题右边放一排年份，点一下切换',
        '3. 手机上位置不够，先做成横向滑动；烁烁看完再定要不要换',
        '',
        '`books` 表里有一列 `legacy_year` 已经没有代码在用，这次不动它。',
      ].join('\n'),
      {
        toolEvents: [
          tool('t1', 'Read', { file_path: 'app/books/page.tsx' }, 33),
          tool('t2', 'Grep', { pattern: 'legacy_year', path: 'app' }, 33),
          tool('t3', 'Edit', { file_path: 'app/api/books/route.ts' }, 32),
          tool('t4', 'Edit', { file_path: 'app/books/YearFilter.tsx' }, 32),
          tool('t5', 'Bash', { command: 'pnpm test books' }, 31),
        ],
      },
    ),
    human('m-review', 24, '@砚砚 看一下这次改动。', ['codex']),
    said(
      'm-reviewed',
      'codex',
      19,
      'm-review',
      [
        '看完了，有一处要改，其余可以合：',
        '',
        '- `route.ts` 第 41 行把 `year` 直接拼进了查询串。换成参数绑定，否则可以注入。',
        '- 年份为空时回落到「全部」，这个行为有测试覆盖，没问题。',
        '',
        '```ts',
        "const rows = await db.all('SELECT * FROM books WHERE year = ?', [year]);",
        '```',
      ].join('\n'),
      {
        toolEvents: [
          tool('t6', 'Bash', { command: 'git diff main...HEAD --stat' }, 22),
          tool('t7', 'Read', { file_path: 'app/api/books/route.ts' }, 21),
        ],
      },
    ),
    said('m-fixed', 'opus', 12, 'm-review', '改成参数绑定了，测试 14 条全过。手机上的样式等烁烁的意见。', {
      toolEvents: [
        tool('t8', 'Edit', { file_path: 'app/api/books/route.ts' }, 14),
        tool('t9', 'Bash', { command: 'pnpm test books' }, 13),
      ],
    }),
    human('m-mobile', 6, '@烁烁 手机上的筛选你来定。', ['gemini']),
    said(
      'm-design',
      'gemini',
      3,
      'm-mobile',
      '我对比了两种：横滑标签和底部抽屉。年份多了以后横滑要滑很久，抽屉一屏能放下十几年，单手也够得到。我倾向抽屉。',
    ),
  ];
}

export function createDemoApi(
  now = Date.now(),
  pagesOf = createDemoPages,
  settingsOf = createDemoSettings,
  workspaceOf = createDemoWorkspace,
) {
  const fixture = createChatProofApi(now, false, true);
  rows.forEach(([title, projectPath, participants, minutes, status, unreadCount, hasUserMention], index) => {
    Object.assign(fixture.threads[index], {
      title,
      projectPath: projectPath ?? 'default',
      participants,
      pinned: false,
      createdAt: now - (minutes + 600) * 60_000,
      lastActiveAt: now - minutes * 60_000,
      unreadCount,
      hasUserMention,
      presence:
        status === 'working'
          ? { status, cats: ['gemini'], activeSince: now - 3 * 60_000 }
          : status === 'done'
            ? { status, cats: [participants[0]] }
            : { status: 'idle' },
    });
  });
  fixture.preferences.groups = [];
  fixture.preferences.open = {};
  const messages = history(now);
  const reply = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const ids = fixture.threads.map((thread) => thread.id);
  const pages = pagesOf(
    now,
    ids,
    OWNER,
    rows.map((row) => row[0]),
  );
  const settings = settingsOf(now, cats, OWNER);
  const workspace = workspaceOf(now, cats, OWNER);
  function respond(request, url) {
    const method = request.method();
    const path = url.pathname;
    if (path === '/api/cats') return reply({ cats });
    const page = pages.respond(method, path, url);
    if (page) return reply(page);
    const setting = settings.respond(method, path, url, request.postData() ? request.postDataJSON() : null);
    if (setting) return reply(setting);
    const work = workspace.respond(method, path, url, request.postData() ? request.postDataJSON() : null);
    if (work) return reply(work);
    if (path === '/api/config/cat-order') return reply({ catOrder: cats.map((entry) => entry.id) });
    if (path === '/api/routing/preview' && method === 'POST')
      return reply({ targetCats: ['opus'], reason: { kind: 'recent_replier' } });
    if (path === '/api/messages' && method === 'GET')
      return reply({ messages: url.searchParams.get('threadId') === ids[0] ? messages : [], hasMore: false });
    const scoped = path.match(/^\/api\/threads\/([^/]+)\/(artifacts|queue|active-pane)$/);
    if (scoped && method === 'GET') {
      if (scoped[2] === 'artifacts')
        return reply({ view: 'works', artifacts: [], total: 0, complete: true, workLineage: 'resolved' });
      if (scoped[2] === 'queue') return reply({ queue: [], activeInvocations: [] });
      return reply({ active: false });
    }
    return fixture.respond(request, url);
  }
  return { respond, threads: fixture.threads };
}
