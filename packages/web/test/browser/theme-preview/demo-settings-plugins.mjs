// Demo data for the plugins page and the marketplace page.
// Everything here is made up. No account, key or configuration on this machine is read.

const MINUTE = 60_000;
const DAY = 24 * 60 * 60_000;

// 插件列表里的一行。装着的那个开着、连着、在跑；没装的只有名字和可以装的版本。页面默认选中第一行。
const plugin = (pluginId, displayName, description, icon, version, installed, capabilitySummary) => ({
  pluginId,
  pluginInstanceId: installed ? `inst-${pluginId}-demo` : null,
  displayName,
  description,
  icon,
  publisher: 'Clowder 官方',
  source: {
    kind: 'catalog',
    catalogId: `official.${pluginId}`,
    packageName: `@clowder/plugin-${pluginId}`,
    trust: 'official',
  },
  availableVersion: version,
  installedVersion: installed ? version : null,
  packageDigest: installed ? `sha512-demo-${pluginId}-${version}` : null,
  artifact: installed ? 'installed' : 'absent',
  config: installed ? 'ready' : 'incomplete',
  auth: installed ? 'connected' : 'disconnected',
  intent: installed ? 'enabled' : 'disabled',
  live: installed ? 'running' : 'stopped',
  lifecycleRevision: installed ? 12 : null,
  capabilitySummary,
  actions: { install: !installed, setEnabled: installed, uninstall: installed, blockingReasons: [] },
});
const FEISHU_PARTS = [
  { id: 'feishu-docs', kind: 'mcp', name: 'feishu-docs', description: '搜索和读取飞书文档、知识库。' },
  { id: 'feishu-messaging', kind: 'messaging', name: '飞书消息', description: '在群里 @ 猫猫，回复回到同一条消息下。' },
];
const FEISHU = plugin(
  'feishu',
  '飞书',
  '在飞书群里 @ 猫猫，把对话和文档带回工作台。',
  'message-circle',
  '1.4.2',
  true,
  FEISHU_PARTS.map(({ id, kind, name }) => ({ id, kind, name, active: true })),
);
const NOTION = plugin(
  'notion',
  'Notion',
  '把 Notion 里的页面和数据库接进来，猫猫可以查、可以写。',
  'file-text',
  '0.6.0',
  false,
  [{ id: 'notion-pages', kind: 'mcp', name: 'notion-pages', active: false }],
);
// 猫猫球（桌面伴随）：设置里「猫猫球」一页下半读的就是它的配置项
const COMPANION = plugin(
  'official.companion',
  '猫猫球',
  '桌面上的伴随入口：一只待在屏幕角落的猫。',
  'cat',
  '1.2.0',
  true,
  [{ id: 'companion-desktop', kind: 'surface', name: '桌面伴随', active: true }],
);
const catalog = () => ({ status: 'fresh', refreshedAt: Date.now() - 5 * MINUTE });

// 点开飞书：绑了一个群、带来两样能力、四项配置
const field = (key, label, kind, currentValue, more = {}) => ({
  key,
  label,
  kind,
  required: true,
  currentValue,
  sensitive: kind === 'secret',
  ...more,
});
const feishuDetail = (now) => ({
  ...FEISHU,
  bindings: [
    {
      key: 'feishu:oc_demo_product_team',
      threadId: 'thread-demo-feishu',
      threadTitle: '产品小队的飞书群',
      createdAt: now - 6 * DAY,
    },
  ],
  capabilities: FEISHU_PARTS.map((part) => ({ ...part, active: true })),
  contributions: [
    ...FEISHU_PARTS,
    { id: 'feishu-events', kind: 'webhook', name: '事件回调', description: '接收飞书推来的消息事件。' },
  ],
  docsUrl: 'https://example.com/docs/plugins/feishu',
  steps: ['在飞书开放平台创建一个企业自建应用。', '把 App ID 和 App Secret 填到下面。', '把机器人拉进要用的群。'],
  permissions: { label: '谁可以在飞书里叫猫' },
  configFields: [
    field('appId', 'App ID', 'string', 'cli_demo0000000000', { description: '飞书开放平台里这个应用的 App ID。' }),
    // 密钥只回固定的遮盖符号
    field('appSecret', 'App Secret', 'secret', '••••••'),
    field('connectionMode', '接收消息的方式', 'select', 'websocket', {
      default: 'websocket',
      options: [
        { value: 'websocket', label: '长连接' },
        { value: 'webhook', label: '回调地址' },
      ],
    }),
    field('replyInThread', '在话题里回复', 'boolean', 'true', {
      required: false,
      default: true,
      description: '打开后，猫猫的回复会收在原消息的话题里。',
    }),
  ],
});
const companionDetail = () => ({
  ...COMPANION,
  bindings: [],
  capabilities: COMPANION.capabilitySummary,
  contributions: COMPANION.capabilitySummary,
  steps: [],
  configFields: [
    field('skin', '皮肤', 'select', 'xianxian-codex', {
      required: false,
      options: [
        { value: 'yanyan-codex', label: '砚砚 v1' },
        { value: 'xianxian-codex', label: '宪宪 v1' },
      ],
    }),
    field('personaTone', '人设基调', 'string', '话少，有事说事', { required: false }),
    field('dutyCatProfileId', '当前陪伴者', 'string', 'opus', { required: false }),
    field('behaviorEnabled', '猫猫自主活动', 'boolean', 'true', { required: false, default: true }),
    field('proactivePolicy', '主动性策略', 'select', 'quiet-badge', {
      required: false,
      options: [
        { value: 'ambient', label: '仅环境感知' },
        { value: 'quiet-badge', label: '安静徽章' },
      ],
    }),
    field('ballSize', '大小', 'number', '88', { required: false, default: 72 }),
  ],
});
const FEISHU_README = [
  '# 飞书',
  '',
  '在飞书群里 @ 猫猫，消息会进到工作台里对应的对话；猫猫的回复回到同一条消息下。',
  '',
  '## 能做什么',
  '',
  '- 群里 @ 猫猫提问、派活',
  '- 让猫猫搜索和读取飞书文档',
  '- 一个群绑定一个对话，上下文不串',
].join('\n');
const text = (name) => ({ type: 'object', properties: { [name]: { type: 'string' } }, required: [name] });
const FEISHU_TOOLS = [
  ['search_docs', '按关键词搜索飞书文档和知识库。', text('query')],
  ['read_doc', '读取一篇飞书文档的正文。', text('docId')],
].map(([name, description, inputSchema]) => ({ contributionId: 'feishu-docs', name, description, inputSchema }));

// 市场：[编号, 种类, 名字, 哪个生态, 来源, 信任级别, 版本, 发布者, 一句话说明, 怎么装]
// 生态只有 claude / codex / openclaw / antigravity，信任级别只有 official / verified / community，别的值页面会出错
const MARKET = [
  [
    'github',
    'mcp_server',
    'GitHub',
    'claude',
    'npx:@modelcontextprotocol/server-github',
    'official',
    '2026.4.1',
    'Model Context Protocol',
    '读写 GitHub 上的仓库、议题和合并请求。',
    {
      mode: 'direct_mcp',
      mcpEntry: {
        id: 'github',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
        ecosystem: 'claude',
      },
    },
  ],
  [
    'figma-dev',
    'mcp_server',
    'Figma 设计稿',
    'antigravity',
    'antigravity:figma-dev',
    'verified',
    '1.8.0',
    'Figma',
    '读取 Figma 文件里的图层、样式和标注，照着设计稿写界面。',
    {
      mode: 'direct_mcp',
      mcpEntry: {
        id: 'figma-dev',
        transport: 'streamableHttp',
        url: 'https://mcp.example.com/figma',
        ecosystem: 'antigravity',
      },
    },
  ],
  [
    'weekly-report',
    'skill',
    '周报整理',
    'openclaw',
    'clawhub:weekly-report',
    'community',
    '0.3.2',
    '爪爪工坊',
    '把一周的提交和对话整理成一页周报，按项目分段。',
    {
      mode: 'delegated_cli',
      delegatedCommand: 'openclaw skills install weekly-report',
      manualSteps: ['在终端里运行上面的命令。', '回到技能页，确认「周报整理」已经出现。'],
    },
  ],
  [
    'linear-sync',
    'plugin',
    'Linear 任务同步',
    'codex',
    'https://example.com/plugins/linear-sync',
    'verified',
    '2.1.0',
    'Linear',
    '把对话里定下来的事同步成 Linear 任务，状态变了会回写。',
    { mode: 'manual_ui', manualSteps: ['打开 Codex 的插件页。', '搜索「Linear 任务同步」并安装。', '回到这里刷新。'] },
  ],
];
const marketResults = MARKET.map(
  ([
    artifactId,
    artifactKind,
    displayName,
    ecosystem,
    sourceLocator,
    trustLevel,
    versionRef,
    publisherIdentity,
    componentSummary,
    plan,
  ]) => ({
    artifactId,
    artifactKind,
    displayName,
    ecosystem,
    sourceLocator,
    trustLevel,
    componentSummary,
    versionRef,
    publisherIdentity,
    ...(plan.mcpEntry ? { transport: plan.mcpEntry.transport } : {}),
    // 已经装着的那个 MCP
    ...(artifactId === 'github' ? { lifecycle: { installed: true, enabled: true } } : {}),
  }),
);
// 每个生态都要有一条，页面点开条目时按生态找
const MARKET_SOURCES = ['claude', 'codex', 'openclaw', 'antigravity'].map((ecosystem) => ({
  ecosystem,
  sourceKind: ecosystem === 'codex' ? 'provider' : 'catalog',
  availability: 'live',
}));
function marketSearch(url) {
  const words = (url.searchParams.get('q') || '').trim().toLowerCase();
  const picked = (name) => (url.searchParams.get(name) || '').split(',').filter(Boolean);
  const wanted = (name, value) => !picked(name).length || picked(name).includes(value);
  return {
    results: marketResults.filter(
      (item) =>
        `${item.displayName} ${item.componentSummary} ${item.artifactId}`.toLowerCase().includes(words) &&
        wanted('artifactKinds', item.artifactKind) &&
        wanted('ecosystems', item.ecosystem) &&
        wanted('trustLevels', item.trustLevel),
    ),
    sources: MARKET_SOURCES,
  };
}
// 点开一条时页面马上读安装办法，所以随便哪一条都得有一个
function installPlan(body) {
  const row = MARKET.find(([id, , , ecosystem]) => id === body?.artifactId && ecosystem === body?.ecosystem);
  if (!row) return { mode: 'manual_ui', manualSteps: ['在对应工具的界面里搜索并安装。'] };
  return { ...row[9], metadata: { versionRef: row[6], publisherIdentity: row[7] } };
}

// 插件页工具栏里的「插件仓」
const repositories = (at) => ({
  sources: [
    {
      id: '5f1c0a9e2b7d4c3a8e6f1b20',
      url: 'https://example.com/clowder/plugins.git',
      branch: 'main',
      origin: 'official',
      status: 'ready',
      checkedAt: at - 2 * 60 * MINUTE,
      commit: '3f9c2ab71d04',
      pluginCount: 12,
    },
  ],
});

/** What the plugins page and the marketplace page read: "METHOD /path" → (url, body) => JSON. */
export function pageAnswers(now) {
  const installed = { feishu: feishuDetail(now), 'official.companion': companionDetail() };
  const idOf = (match) => decodeURIComponent(match[1]);
  return {
    answers: {
      'GET /api/plugin-manager/plugins': () => ({ plugins: [FEISHU, COMPANION, NOTION], catalog: catalog() }),
      // 插件没有自带的界面
      'GET /api/plugin-manager/pdl': () => ({ fragments: {} }),
      'GET /api/plugin-manager/marketplaces': () => repositories(Date.now()),
      'POST /api/plugin-manager/marketplaces/refresh': () => repositories(Date.now()),
      'GET /api/marketplace/search': (url) => marketSearch(url),
      'POST /api/marketplace/install/plan': (_url, body) => ({ plan: installPlan(body) }),
    },
    patterns: [
      ['GET', /^\/api\/plugin-manager\/pdl\/([^/]+)\/index$/, () => ({ fragment: null })],
      [
        'GET',
        /^\/api\/plugin-manager\/plugins\/_local\/([^/]+)$/,
        (match) => installed[idOf(match)] && { plugin: installed[idOf(match)], catalog: catalog() },
      ],
      [
        'GET',
        /^\/api\/plugin-manager\/plugins\/([^/]+)\/documentation$/,
        (match) => (idOf(match) === 'feishu' ? { readmeMarkdown: FEISHU_README } : {}),
      ],
      [
        'GET',
        /^\/api\/plugin-manager\/plugins\/([^/]+)\/contributions\/tools$/,
        (match) => ({ pluginId: idOf(match), tools: idOf(match) === 'feishu' ? FEISHU_TOOLS : [] }),
      ],
      [
        'GET',
        /^\/api\/plugin-manager\/plugins\/feishu\/permissions$/,
        () => ({
          revision: 3,
          whitelistEnabled: true,
          commandAdminOnly: false,
          adminOpenIds: ['ou_demo_owner'],
          allowedGroups: [{ externalChatId: 'oc_demo_product_team', label: '产品小队', addedAt: now - 6 * DAY }],
        }),
      ],
    ],
  };
}
