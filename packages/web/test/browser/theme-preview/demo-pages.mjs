// Demo answers for the full pages (待办, 记忆, 作品): what the owner's console reads when those pages open.
// 待办：一件要回答的、一件要批准的、一条提到你的
function attention(now, ids) {
  const at = (minutes) => now - minutes * 60_000;
  return [
    {
      decisionRef: 'f306.runtime_interaction:demo-ask',
      summary: '手机上的筛选用哪个？',
      runtimeInteraction: {
        interactionId: 'demo-ask',
        revision: 1,
        requesterCatId: 'gemini',
        createdAt: at(120),
        title: '手机上的筛选用哪个？',
        kind: 'conversation_decision',
        cardRef: { threadId: ids[0], messageId: 'm-design', blockId: 'b-1' },
      },
      linkedNeedsMe: [],
    },
    {
      decisionRef: 'f246.approval:demo-drop',
      summary: '删掉一列旧数据',
      after: 'ALTER TABLE books DROP COLUMN legacy_year;',
      approval: {
        proposalId: 'demo-drop',
        sourceFeatureId: 'F128',
        requesterCatId: 'codex',
        createdAt: at(300),
        resolution: 'open',
        inlineApprovable: true,
        decisionMode: 'approve-reject',
        detail: {},
        navigation: { state: 'anchored', approvalCardRef: { threadId: ids[0], messageId: 'm-reviewed' } },
      },
    },
    {
      decisionRef: 'f246.approval:demo-taste',
      summary: '记住这一条',
      after: '手机上的操作，优先让单手够得到。',
      approval: {
        proposalId: 'demo-taste',
        sourceFeatureId: 'F260',
        requesterCatId: 'opus',
        createdAt: at(1500),
        resolution: 'open',
        inlineApprovable: true,
        decisionMode: 'approve-reject',
        detail: {},
        navigation: { state: 'anchored', approvalCardRef: { threadId: ids[0], messageId: 'm-fixed' } },
      },
    },
    {
      decisionRef: 'mention:demo-doc',
      userMention: {
        threadId: ids[1],
        threadTitle: '导出功能说明文档',
        messageId: 'm-doc-done',
        expectedRevision: 1,
        catId: 'kimi',
        timestamp: at(310),
        content:
          '@你 说明文档写好了，砚砚查过一遍。\n一共 214 行，放在 docs/export.md；导出格式那一节按你上次说的，默认 Markdown。',
      },
    },
  ];
}

// 记忆：五个分面各几条。字段按前端读取时的校验来（版本号是 sha256、人物和事件带分页信息）
function memories(now, ids, owner) {
  const rev = (n) => `sha256:${String(n).padStart(64, '0')}`;
  const taste = (n, title, hits) => ({
    id: `taste-${n}`,
    revision: rev(n),
    title,
    when: '2026-11-20',
    scene: '',
    visibility: 'private',
    quotes: [],
    tags: [],
    takeaway: title,
    status: 'active',
    takeawayCandidate: null,
    dimension: null,
    catId: null,
    recall: { namedDelivery: null, search: { hits, opened: 0, unverified: 0, latest: null } },
  });
  const entity = (n, canonicalName, entityType, summary) => ({
    type: 'entity',
    id: `entity-${n}`,
    canonicalName,
    summary,
    stance: '',
    visibilityScope: 'private',
    updatedAt: new Date(now - n * 86_400_000).toISOString(),
    entityType,
    aliases: [],
    revision: rev(20 + n),
    status: 'active',
    provenanceCount: 1,
  });
  const people = [
    {
      personId: 'person-1',
      displayName: '阿澈',
      status: 'active',
      aliases: [],
      createdAt: now - 40 * 86_400_000,
      updatedAt: now - 86_400_000,
      currentClaimCount: 2,
      activeInteractionCount: 1,
    },
  ];
  const events = [
    {
      eventId: 'event-1',
      ownerUserId: owner,
      revision: rev(40),
      status: 'active',
      type: 'lesson',
      cat: 'opus',
      threadId: ids[4],
      messageId: 'm-popover-fix',
      title: '弹窗作用域的修复合入',
      summary: '11 月 6 日合入，窄条问题不再出现。',
      timestamp: now - 31 * 86_400_000,
      trigger: 'lesson_settle',
      confidence: 'high',
      cognitiveTransition: null,
      relatedHarness: null,
    },
  ];
  return {
    taste: {
      readStatus: 'ready',
      entries: [
        taste(1, '回答先给结论，再给理由。', 14),
        taste(2, '提交信息用中文写。', 31),
        taste(3, '文档用中文写，术语保留英文。', 6),
        taste(4, '手机上的操作，优先让单手够得到。', 2),
      ],
    },
    profile: {
      readStatus: 'ready',
      entries: [
        {
          type: 'profile',
          status: 'active',
          layer: 'primer',
          id: 'profile-1',
          uri: 'profile://owner/primer',
          title: '习惯晚上交代事情，第二天早上看结果。',
          content: '习惯晚上交代事情，第二天早上看结果。',
          revision: rev(10),
          relationshipKey: null,
        },
      ],
    },
    people: {
      readStatus: 'ready',
      entries: people,
      meta: { count: people.length, limit: 20, offset: 0, hasMore: false },
    },
    entities: {
      readStatus: 'ready',
      entries: [
        entity(1, '读书笔记', 'feature', '个人读书记录站，Next.js，部署在自己的机器上。'),
        entity(2, 'legacy_year', 'concept', 'books 表里的一列，已经没有代码在用。'),
      ],
    },
    events: { events, meta: { count: events.length, offset: 0, hasMore: false } },
  };
}

// 作品：各种类型各一两件
function works(now, ids, titles) {
  const at = (minutes) => now - minutes * 60_000;
  const work = (type, name, catId, thread, minutes, more = {}) => ({
    type,
    name,
    catId,
    createdAt: at(minutes),
    sourceMessageId: null,
    threadId: ids[thread],
    threadTitle: titles[thread],
    ref: `${type}:${name}`,
    ...more,
  });
  return [
    work('file', '导出功能说明.md', 'kimi', 1, 300, { mime: 'text/markdown', url: '/uploads/demo/export.md' }),
    work('widget', '手机筛选 · 底部抽屉', 'gemini', 0, 120),
    work('widget', '手机筛选 · 横滑标签', 'gemini', 0, 125),
    work('code', 'app/books/YearFilter.tsx', 'opus', 0, 32),
    work('pr', '读书笔记 #41 年份筛选', 'opus', 0, 12, { ref: 'demo/reading-notes#41' }),
    work('file', '周报 12 月第一周.md', 'kimi', 9, 20000, { mime: 'text/markdown', url: '/uploads/demo/weekly.md' }),
    work('audio', '周报口播.m4a', 'kimi', 9, 20010, { mime: 'audio/mp4', url: '/uploads/demo/weekly.m4a' }),
    work('code', 'scripts/rss.ts', 'glm52', 8, 14600),
  ];
}

const EVIDENCE = {
  backend: 'sqlite',
  healthy: true,
  docs_count: 412,
  vectors_count: 412,
  threads_count: 11,
  edges_count: 96,
};

/** Answers a GET for one of the full pages; undefined when the path is not one of theirs. */
// 定时：五件登记过的事（每天、每周、只跑一次、停着的各一种），再加一件系统自带的
const HOUR = 3_600_000;
const job = (id, label, trigger, cat, hoursAgo, more = {}) => ({
  id,
  profile: 'awareness',
  trigger,
  enabled: true,
  effectiveEnabled: true,
  lastRun: null,
  runStats: { total: 0, delivered: 0, failed: 0, skipped: 0 },
  display: { label, category: 'thread' },
  subjectPreview: null,
  source: 'dynamic',
  dynamicTaskId: id,
  registered: true,
  ...more,
  ...(hoursAgo === null ? {} : { lastRun: ran(id, cat, hoursAgo, more.failed) }),
});
const ran = (id, cat, hoursAgo, failed) => ({
  task_id: id,
  subject_key: `thread:${id}`,
  outcome: failed ? 'RUN_FAILED' : 'RUN_DELIVERED',
  signal_summary: null,
  duration_ms: 42_000,
  started_at: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
  assigned_cat_id: cat,
  error_summary: failed ? '周报要读的笔记目录不在了' : null,
});
const cron = (expression) => ({ type: 'cron', expression, timezone: 'Asia/Shanghai' });
const scheduled = (now) => [
  job('nightly-tests', '夜里把测试跑一遍', cron('0 2 * * *'), 'opus', 9),
  job('deps-check', '依赖升级检查', cron('0 6 * * *'), 'codex', 5),
  job('weekly-notes', '读书笔记周报', cron('0 9 * * 1'), 'kimi', 50, { failed: true }),
  job('quarter-review', '提醒我交季度总结', { type: 'once', fireAt: now + 12 * 24 * HOUR }, 'opus', null),
  job('prune-branches', '清理合过的分支', cron('0 8 1 * *'), 'codex', 150, { effectiveEnabled: false }),
  job('pr-tracking', '盯着开着的 PR', { type: 'interval', ms: 5 * 60_000 }, null, 0.05, {
    source: 'builtin',
    dynamicTaskId: undefined,
  }),
];
export function createDemoPages(now, ids, owner, titles) {
  const pending = attention(now, ids);
  const memory = memories(now, ids, owner);
  const made = works(now, ids, titles);
  const decisions = (url) => {
    const none = url.searchParams.get('mentionPeriod') === 'handled' || Number(url.searchParams.get('offset')) > 0;
    const items = none ? [] : pending;
    return {
      version: 1,
      status: 'available',
      scope: 'owner_all_projects',
      identity: { ownerUserId: owner },
      observedAt: now,
      attentionCount: items.length,
      page: { hasMore: false },
      items,
    };
  };
  const answers = {
    '/api/concierge/work/decisions': decisions,
    '/api/concierge/confirmations': () => ({ confirmations: [] }),
    '/api/concierge/work/mentions/last-handling': () => ({ receipt: null }),
    '/api/memory/taste': () => memory.taste,
    '/api/memory/profile': () => memory.profile,
    '/api/memory/people': () => memory.people,
    '/api/memory/entities': () => memory.entities,
    '/api/memory/events': () => memory.events,
    '/api/memory/catalog': () => ({ collections: [] }),
    '/api/memory/library-feed': () => ({ pending: [] }),
    '/api/memory/maintenance': () => ({ health: {} }),
    '/api/schedule/tasks': () => ({ tasks: scheduled(now) }),
    '/api/evidence/status': () => EVIDENCE,
    '/api/artifacts': () => ({ view: 'works', artifacts: made, complete: true, workLineage: 'resolved' }),
  };
  // One remembered thing, opened from the list: the entry itself, then where it came from.
  const one = (path) => {
    const at = path.match(/^\/api\/memory\/(taste|entities)\/([^/]+)(\/source)?$/);
    if (!at) return undefined;
    const entry = memory[at[1]].entries.find((item) => item.id === decodeURIComponent(at[2]));
    if (!entry) return undefined;
    if (!at[3]) return entry;
    return at[1] === 'taste'
      ? { status: 'ready', title: titles[0], canOpen: true, threadId: ids[0], messageId: 'demo-1' }
      : { status: 'ready', sources: [] };
  };
  return {
    respond: (method, path, url) => (method === 'GET' ? (answers[path] ? answers[path](url) : one(path)) : undefined),
  };
}
