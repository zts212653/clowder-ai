// Demo data for the voice page and the signals page.
// Everything here is made up. No account, key or configuration on this machine is read.

const MINUTE = 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();

// 语音页：三个本机语音服务。一个在跑，一个装了没开，一个没装。
function voiceServices() {
  const model = (name, size, description, isDefault = false) => ({
    name,
    size,
    autoDownload: true,
    description,
    ...(isDefault ? { isDefault } : {}),
  });
  const service = (id, name, description, port, features, envVars, state, prerequisites) => ({
    id,
    name,
    description,
    category: 'voice',
    features,
    envVars,
    endpointEnvVars: envVars,
    defaultEndpoint: `http://localhost:${port}`,
    healthPath: '/health',
    endpoint: `http://localhost:${port}`,
    configured: true,
    error: null,
    installable: true,
    port,
    prerequisites,
    ...state,
  });
  return [
    service(
      'whisper-stt',
      '语音识别',
      '本机语音转文字',
      9876,
      ['voice-input', 'connector-stt'],
      ['WHISPER_URL', 'NEXT_PUBLIC_WHISPER_URL'],
      {
        status: 'healthy',
        httpStatus: 200,
        installed: true,
        enabled: true,
        selectedModel: 'mlx-community/Qwen3-ASR-1.7B-8bit',
      },
      {
        runtime: 'python3.10+',
        packages: ['mlx-whisper', 'fastapi', 'uvicorn'],
        models: [
          model('mlx-community/Qwen3-ASR-1.7B-8bit', '~2.5GB', '中文识别更准（推荐）'),
          model('mlx-community/whisper-large-v3-turbo', '~1.5GB', '速度快', true),
          model('mlx-community/whisper-small-mlx', '~500MB', '省内存'),
        ],
        estimatedMinutes: 5,
      },
    ),
    service(
      'mlx-tts',
      '语音合成',
      '本机文字转语音',
      9879,
      ['voice-output', 'voice-companion'],
      ['TTS_URL'],
      {
        status: 'not_configured',
        httpStatus: null,
        installed: true,
        enabled: false,
        selectedModel: 'mlx-community/Kokoro-82M-bf16',
      },
      {
        runtime: 'python3.10+',
        packages: ['mlx-audio', 'fastapi', 'uvicorn'],
        models: [model('mlx-community/Kokoro-82M-bf16', '~160MB', '轻量的本机语音合成', true)],
        estimatedMinutes: 3,
      },
    ),
    service(
      'llm-postprocess',
      '听写润色',
      '把听写结果改通顺的本机模型',
      9878,
      ['voice-postprocess'],
      ['NEXT_PUBLIC_LLM_POSTPROCESS_URL'],
      { status: 'not_configured', httpStatus: null, installed: false, enabled: false },
      {
        runtime: 'python3.10+',
        packages: ['mlx-vlm', 'fastapi', 'uvicorn', 'pydantic'],
        models: [
          model('mlx-community/Qwen2.5-7B-Instruct-4bit', '~4GB', '轻量润色模型', true),
          model('mlx-community/Qwen2.5-14B-Instruct-4bit', '~8GB', '更稳的润色模型'),
        ],
        estimatedMinutes: 30,
      },
    ),
  ];
}
function serviceLogs(at, id) {
  const clock = (minutesAgo) => iso(at - minutesAgo * MINUTE).slice(11, 19);
  const lines = {
    'whisper-stt': [
      `${clock(184)} 载入模型 mlx-community/Qwen3-ASR-1.7B-8bit`,
      `${clock(183)} 监听 127.0.0.1:9876`,
      `${clock(41)} 转写 6.2 秒音频，用时 0.48 秒`,
      `${clock(12)} 转写 3.9 秒音频，用时 0.31 秒`,
    ],
    'mlx-tts': [`${clock(1500)} 收到停止信号，已退出`],
  };
  return { serviceId: id, lines: lines[id] ?? [] };
}

// 信号页：四个来源、四篇文章（三篇在收件箱、一篇已收藏）、一条学习记录
function signalDesk(at) {
  const sources = [
    {
      id: 'model-changelog',
      name: '模型更新日志',
      url: 'https://changelog.example/models',
      tier: 1,
      category: 'official',
      enabled: true,
      fetch: { method: 'rss' },
      schedule: { frequency: 'daily' },
    },
    {
      id: 'paper-digest',
      name: '论文速递',
      url: 'https://papers.example/digest',
      tier: 1,
      category: 'papers',
      enabled: true,
      fetch: { method: 'api' },
      schedule: { frequency: 'daily' },
    },
    {
      id: 'agent-weekly',
      name: '智能体工程周报',
      url: 'https://weekly.example/agents',
      tier: 2,
      category: 'engineering',
      enabled: true,
      fetch: { method: 'rss' },
      schedule: { frequency: 'weekly' },
    },
    {
      id: 'dev-forum',
      name: '开发者论坛热帖',
      url: 'https://forum.example/hot',
      tier: 3,
      category: 'community',
      enabled: false,
      fetch: { method: 'webpage', selector: 'article' },
      schedule: { frequency: 'manual' },
    },
  ];
  // [id, 来源, 档位, 几小时前发布, 状态, 标题, 摘要, 标签, 其它字段]
  const articles = [
    [
      'sig-demo-1',
      'model-changelog',
      1,
      3,
      'inbox',
      '长上下文调用降价：超过 20 万 token 的部分按半价计',
      '新的计价从下月一日起生效，缓存命中的部分不变。对一次读完整个仓库的用法影响最大。',
      ['定价', '长上下文'],
      {},
    ],
    [
      'sig-demo-2',
      'agent-weekly',
      2,
      26,
      'inbox',
      '给编码智能体写验收测试：先让它失败，再放手',
      '把“做完了”换成一条能跑的检查。文中对比了三种写法，失败用例先行的返工最少。',
      ['测试', '工作流'],
      { studyCount: 1, lastStudiedAt: iso(at - 20 * HOUR) },
    ],
    [
      'sig-demo-3',
      'paper-digest',
      1,
      50,
      'inbox',
      '多个智能体互相检视能少返工多少：一组对照实验',
      '同一批任务分别由单个智能体和“一写一审”完成，后者的缺陷漏出率低了约四成，耗时多一成半。',
      ['多智能体', '代码检视'],
      {},
    ],
    [
      'sig-demo-4',
      'agent-weekly',
      2,
      98,
      'starred',
      '长会话为什么越聊越慢：上下文压缩的四种做法',
      '按时间截断、按主题摘要、外置笔记、分叉会话，各自丢掉什么、保住什么。',
      ['上下文', '会话'],
      { note: '外置笔记那一节可以对照我们的记忆页。' },
    ],
  ].map(([id, source, tier, hours, status, title, summary, tags, extra]) => ({
    id,
    url: `${sources.find((entry) => entry.id === source).url}/${id}`,
    title,
    source,
    tier,
    publishedAt: iso(at - hours * HOUR),
    fetchedAt: iso(at - (hours - 1) * HOUR),
    status,
    tags,
    summary,
    filePath: `/Users/demo/.clowder/signals/library/${source}/${id}.md`,
    ...extra,
  }));
  const tally = (pick) => {
    const counts = {};
    for (const article of articles) counts[pick(article)] = (counts[pick(article)] ?? 0) + 1;
    return counts;
  };
  const fetchedSince = (ms) => articles.filter((article) => Date.parse(article.fetchedAt) >= at - ms).length;
  const stats = {
    todayCount: fetchedSince(DAY),
    weekCount: fetchedSince(7 * DAY),
    unreadCount: articles.filter((article) => article.status === 'inbox').length,
    byTier: tally((article) => String(article.tier)),
    bySource: tally((article) => article.source),
  };
  const studied = articles[1];
  const noteAt = studied.lastStudiedAt;
  const meta = {
    articleId: studied.id,
    threads: [],
    artifacts: [
      {
        id: 'note-demo-1',
        kind: 'note',
        createdAt: noteAt,
        createdBy: 'opus',
        state: 'ready',
        filePath: 'notes/note-demo-1.md',
      },
    ],
    collections: [],
    lastStudiedAt: noteAt,
  };
  const entries = [
    {
      articleId: studied.id,
      articleTitle: studied.title,
      source: studied.source,
      lastStudiedAt: noteAt,
      artifacts: [{ id: 'note-demo-1', kind: 'note', state: 'ready', createdAt: noteAt }],
      threads: [],
    },
  ];
  const pick = (url, defaultStatus) => {
    const status = url.searchParams.get('status') ?? defaultStatus;
    const source = url.searchParams.get('source');
    const tier = Number(url.searchParams.get('tier')) || 0;
    const words = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    return articles
      .filter((article) => status === 'all' || article.status === status)
      .filter((article) => !source || article.source === source)
      .filter((article) => !tier || article.tier === tier)
      .filter(
        (article) =>
          !words || `${article.title} ${article.summary} ${article.tags.join(' ')}`.toLowerCase().includes(words),
      )
      .slice(0, Number(url.searchParams.get('limit')) || 20);
  };
  const found = (id) => articles.find((article) => article.id === id);
  return {
    sources: () => ({ sources }),
    stats: () => stats,
    inbox: (url) => ({ items: pick(url, 'inbox') }),
    search: (url) => {
      const items = pick(url, 'all');
      return { total: items.length, items };
    },
    timeline: () => ({ entries, days: 7 }),
    collections: () => ({ collections: [] }),
    article: (id) =>
      found(id) && {
        article: { ...found(id), content: `${found(id).summary}\n\n（演示数据：这里是正文。）`, enriched: true },
      },
    study: (id) =>
      found(id) && { meta: id === studied.id ? meta : { articleId: id, threads: [], artifacts: [], collections: [] } },
    note: () => ({ content: '三种写法里，失败用例先行最省返工：先有一条会红的检查，再让猫去把它变绿。' }),
  };
}

/** What the voice page and the signals page read: "METHOD /path" → (url, body) => JSON. */
export function pageAnswers(now) {
  const signals = signalDesk(now);
  return {
    answers: {
      // 语音
      'GET /api/services': () => ({ services: voiceServices() }),
      // 信号
      'GET /api/signals/sources': () => signals.sources(),
      'GET /api/signals/stats': () => signals.stats(),
      'GET /api/signals/inbox': (url) => signals.inbox(url),
      'GET /api/signals/search': (url) => signals.search(url),
      'GET /api/signals/timeline': () => signals.timeline(),
      'GET /api/signals/collections': () => signals.collections(),
    },
    patterns: [
      ['GET', /^\/api\/services\/([^/]+)\/logs$/, ([, id]) => serviceLogs(now, id)],
      ['GET', /^\/api\/signals\/articles\/([^/]+)$/, ([, id]) => signals.article(id)],
      ['GET', /^\/api\/signals\/articles\/([^/]+)\/study$/, ([, id]) => signals.study(id)],
      ['GET', /^\/api\/signals\/articles\/[^/]+\/notes\/[^/]+$/, () => signals.note()],
    ],
  };
}
