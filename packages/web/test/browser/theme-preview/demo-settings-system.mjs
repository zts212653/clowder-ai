// Demo data for the rules page, the watcher page, the system and notification pages, and the appearance page.
// Everything here is made up. No account, key or configuration on this machine is read.

const MINUTE = 60_000;
const DAY = 24 * 60 * 60_000;

// 规则：一份家规（对所有猫），三份只对一只猫说的；一行一条
const HOUSE_RULES = [
  '不删数据库和持久化文件，测试用临时实例。',
  '改代码先开工作区，不直接动主分支。',
  '提交信息用中文写。',
  '拿不准的事先问，不替我做决定。',
];
const PROVIDER_CLIENT = { claude: 'anthropic', codex: 'openai', gemini: 'google' };
const OWN_RULES = {
  claude: [
    'CLAUDE.md',
    [
      '方案先讲取舍，再动手写。',
      '一个文件超过 350 行就提出来怎么拆。',
      '改完自己跑一遍测试，把结果贴给我。',
      '交给别的猫之前，写清楚做到哪一步。',
    ],
  ],
  codex: ['AGENTS.md', ['审查只看这次改动，不顺手重构。', '每条意见带上文件和行号。']],
  gemini: ['GEMINI.md', ['界面先给两个方向让我挑，不直接定稿。']],
};
// 一次对话里，什么时候往提示词里放什么：[编号, 名字, 阶段, 来源种类, 能不能改, 说明]
const SEGMENTS = [
  ['L1', '身份与角色', 'session-init', 'template', true, '这只猫是谁、负责什么'],
  ['L2', '家规', 'session-init', 'template', true, '对所有猫都生效的协作规则'],
  ['S1', '团队名册', 'session-init', 'template', false, '家里有哪些猫、各自擅长什么'],
  ['S2', '当前项目与工作区', 'session-init', 'template', false, '这次对话在哪个项目、哪个目录里'],
  ['D1', '记忆提示', 'per-turn', 'template', true, '和这句话有关的几条记忆'],
  ['D2', '提到你的消息', 'per-turn', 'template', false, '上次发言之后别的猫 @ 你的内容'],
  ['D3', '对话增量', 'per-turn', 'observe-only', false, '上次发言之后别的猫说了什么'],
  ['H1', '会话启动钩子', 'session-init', 'shell-hook', false, '会话启动时运行的脚本'],
  ['H2', '收尾检查钩子', 'per-turn', 'shell-hook', false, '一轮结束前检查有没有没交代的改动'],
];
function rules() {
  const file = (path, lines, kind, label) => ({
    path,
    content: lines.map((line) => `- ${line}`).join('\n'),
    exists: true,
    consumption: { kind, label, detail: '', consumers: [] },
  });
  const template = [
    '# {{nickname}}',
    '',
    '你是 {{breed}}，{{roleDescription}}。',
    '',
    '## 家规',
    '{{houseRules}}',
    '',
    '## 团队',
    '{{roster}}',
  ].join('\n');
  return {
    sharedRules: [file('cat-cafe-skills/refs/shared-rules.md', HOUSE_RULES, 'actual-prompt', '实际进 prompt')],
    providerGuides: Object.entries(OWN_RULES).map(([provider, [path, lines]]) => ({
      provider,
      ...file(path, lines, 'harness-injected', 'harness 注入'),
    })),
    l0Prompts: {
      template: {
        path: 'assets/system-prompts/system-prompt-l0.md',
        content: template,
        exists: true,
        consumption: { kind: 'actual-prompt', label: '实际进 prompt', detail: '', consumers: [] },
      },
      compiledByCat: [],
      customization: {
        templatePath: 'assets/system-prompts/system-prompt-l0.md',
        compileScript: 'scripts/compile-system-prompt-l0.mjs',
        verifyCommand: 'pnpm check:l0',
      },
    },
  };
}
const segments = SEGMENTS.map(([id, name, lifecycleStage, sourceType, allowLocalOverride, userExplanation]) => ({
  id,
  name,
  category: sourceType === 'template' ? 'system-prompt' : sourceType,
  lifecycleStage,
  source: sourceType === 'shell-hook' ? `scripts/hooks/${id.toLowerCase()}.sh` : `assets/prompt-segments/${id}.md`,
  sourceType,
  trigger: 'always',
  purpose: userExplanation,
  userExplanation,
  priority: `${lifecycleStage}:${id.slice(1)}`,
  safetyTier: allowLocalOverride ? 'editable' : 'readonly',
  transparencyTier: 'visible-by-default',
  governanceTier: allowLocalOverride ? 'human-gated' : 'immutable',
  allowLocalOverride,
  disableable: allowLocalOverride,
  consumer: 'system-prompt-builder',
  relatedFeature: null,
}));

// 系统设置里的变量：[名字, 说明, 分组, 默认值, 现在的值（null = 用默认值）, 开关的含义或可选值]
const ON = { defaultOn: true, trueWhen: 'parseBoolEnv' };
const OFF = { defaultOn: false, trueWhen: 'parseBoolEnv' };
const SYSTEM = [
  ['API_SERVER_PORT', 'API 端口', 'network', '3004', null],
  ['API_SERVER_HOST', '监听地址', 'network', '127.0.0.1', null],
  ['FRONTEND_URL', '前端地址', 'network', 'http://localhost:3003', null],
  ['FRONTEND_PORT', '前端端口', 'network', '3003', null],
  ['PREVIEW_GATEWAY_PORT', '预览网关端口', 'network', '4100', null],
  ['PREVIEW_GATEWAY_ENABLED', '在工作台里预览页面', 'network', '1', null, ON],
  ['CORS_ALLOW_PRIVATE_NETWORK', '允许局域网里的设备访问', 'network', 'false', null, OFF],
  ['CAT_CAFE_DATA_DIR', '数据目录', 'storage', '/Users/demo/.clowder', null],
  ['REDIS_URL', 'Redis 地址', 'storage', 'redis://localhost:6379', null],
  ['REDIS_KEY_PREFIX', 'Redis 键前缀', 'storage', 'clowder:', null],
  ['MEMORY_STORE', 'Redis 连不上时改用内存', 'storage', '0', null, OFF],
  ['UPLOAD_DIR', '上传目录', 'storage', '/Users/demo/.clowder/uploads', null],
  ['TRANSCRIPT_DATA_DIR', '会话记录目录', 'storage', '/Users/demo/.clowder/transcripts', null],
  ['MESSAGE_TTL_SECONDS', '消息保留时间（秒，0 = 一直留着）', 'lifecycle', '0', null],
  ['THREAD_TTL_SECONDS', '对话保留时间（秒，0 = 一直留着）', 'lifecycle', '0', null],
  ['TASK_TTL_SECONDS', '任务保留时间（秒）', 'lifecycle', '2592000', null],
  ['LOG_LEVEL', '日志级别', 'runtime', 'info', 'debug', ['debug', 'info', 'warn', 'error']],
  ['CLI_TIMEOUT_MS', '一次调用最长等多久（毫秒）', 'runtime', '1800000', null],
  ['PROJECT_ALLOWED_ROOTS', '猫可以进的目录', 'security', '/Users/demo/code', null],
  ['PROJECT_ALLOWED_ROOTS_APPEND', '另外允许的目录', 'security', '', '/Users/demo/notes'],
  ['PROJECT_DENIED_ROOTS', '猫不能进的目录', 'security', '', '/Users/demo/code/private'],
  ['DEFAULT_OWNER_USER_ID', '所有者', 'security', '', 'owner-proof'],
];
const SYSTEM_GROUPS = {
  network: '网络 & 端口',
  storage: '存储',
  lifecycle: '数据生命周期',
  runtime: '运行与调用',
  security: '安全 & 访问控制',
};
const GROUP_CATEGORY = {
  network: 'server',
  storage: 'storage',
  lifecycle: 'storage',
  runtime: 'cli',
  security: 'server',
};
const systemVariables = SYSTEM.map(([name, description, settingsGroup, defaultValue, currentValue, kind]) => ({
  name,
  description,
  label: description,
  defaultValue,
  category: GROUP_CATEGORY[settingsGroup],
  sensitive: false,
  currentValue,
  runtimeEditable: settingsGroup !== 'network',
  restartRequired: settingsGroup === 'network',
  settingsGroup,
  ...(Array.isArray(kind) ? { allowedValues: kind } : kind ? { booleanSemantics: kind } : {}),
}));
// 环境变量页比系统设置多出来的几项；密钥只说有没有填，不带值
const MORE_VARIABLES = [
  ['VAPID_PUBLIC_KEY', '推送公钥', 'push', true, '••••••••'],
  ['VAPID_SUBJECT', '推送联系方式', 'push', false, 'mailto:owner@example.invalid'],
  ['WHISPER_URL', '语音识别服务地址', 'stt', false, null],
  ['TTS_URL', '语音合成服务地址', 'tts', false, null],
  ['QUOTA_REFRESH_INTERVAL_MS', '多久查一次猫粮（毫秒）', 'quota', false, '300000'],
].map(([name, description, category, sensitive, currentValue]) => ({
  name,
  description,
  defaultValue: '',
  category,
  sensitive,
  currentValue,
  runtimeEditable: true,
}));
const environment = {
  categories: {
    server: '服务器',
    storage: '存储',
    cli: 'CLI',
    push: '推送通知',
    stt: '语音识别 (STT)',
    tts: '语音合成 (TTS)',
    quota: '额度监控',
  },
  variables: [...systemVariables, ...MORE_VARIABLES],
  paths: {
    projectRoot: '/Users/demo/code/clowder-ai',
    homeDir: '/Users/demo',
    dataDirs: {
      auditLogs: '/Users/demo/.clowder/audit-logs',
      runtimeLogs: '/Users/demo/.clowder/logs',
      cliArchive: '/Users/demo/code/clowder-ai/data/cli-raw-archive',
      redisDevSandbox: '/Users/demo/.clowder/redis-dev-sandbox',
      uploads: '/Users/demo/.clowder/uploads',
    },
  },
};

// 规则页点「预览」：这只猫实际拿到的提示词
function compiledPreview(cat) {
  const own = Object.entries(OWN_RULES).find(([provider]) => PROVIDER_CLIENT[provider] === cat.clientId)?.[1][1] ?? [];
  const list = (lines) => lines.map((line) => `- ${line}`).join('\n');
  const systemPrompt = [
    `# ${cat.nickname}`,
    '',
    `你是${cat.breedDisplayName}，${cat.roleDescription}。`,
    '',
    '## 家规',
    list(HOUSE_RULES),
    ...(own.length ? ['', '## 只对你说的', list(own)] : []),
  ].join('\n');
  return {
    catId: cat.id,
    systemPrompt,
    dynamicContext: '## 这一轮\n- 在场的猫：宪宪、砚砚、烁烁\n- 提到你的消息：1 条',
    bootstrapContext: '## 上一次会话\n年份筛选改成了参数绑定，测试 14 条全过；手机上的样式还没定。',
    userInput: '',
    nativePackContext: '',
    isNativeL0: true,
    clientId: cat.clientId,
    staticLength: systemPrompt.length,
    staticLines: systemPrompt.split('\n').length,
    hasPackBlocks: false,
  };
}

// 猫猫球（守望）：砚砚守着选中的对话。只有 Codex 成员能当守望猫，别的成员带着不能当的原因。
function watcher(cats) {
  const capability = (cat) => {
    if (!cat.roster.available) return { supported: false, reason: '此成员当前不可用' };
    if (cat.clientId !== 'openai') return { supported: false, reason: '此运行方式尚不支持有界续用会话' };
    return { supported: true, mechanism: 'native_revert', maxWorkingContextTokens: 30_000, toolPolicy: 'watcher' };
  };
  return {
    config: { enabled: true, scope: 'selected', memberCatId: 'codex', revision: 3, doNotDisturbLabelIds: [] },
    quietLabels: [],
    availableLabels: [],
    rolloutEnabled: true,
    panelDefaults: { enabled: false, members: [{ catId: 'codex' }], maxConcurrentRuns: 6 },
    // 账号页上的两个 Codex 账号
    panelAccounts: [
      { id: 'codex-personal', label: 'Codex 个人号' },
      { id: 'codex-backup', label: 'Codex 备用' },
    ],
    members: cats.map((cat) => ({
      catId: cat.id,
      displayName: `${cat.nickname}（${cat.defaultModel}）`,
      capability: capability(cat),
      panelSupported: cat.clientId === 'openai',
    })),
  };
}

/** What the rules, watcher, system, notification and appearance pages read: "METHOD /path" → (url, body) => JSON. */
export function pageAnswers(now, cats) {
  const watching = watcher(cats);
  return {
    answers: {
      // 规则
      'GET /api/rules': () => rules(),
      'GET /api/prompt-injection/manifest': () => ({
        schemaVersion: '2.0.0',
        segments,
        totalActive: segments.filter((segment) => segment.sourceType === 'template').length,
        totalObserveOnly: 1,
        totalExternal: 2,
      }),
      'GET /api/prompt-injection/compiled-preview': (url) => {
        const cat = cats.find((entry) => entry.id === url.searchParams.get('catId'));
        return cat && compiledPreview(cat);
      },
      // 猫猫球
      'GET /api/watcher/config': () => watching,
      'PUT /api/watcher/config': (_url, body) => {
        const { expectedRevision: _expected, ...changed } = body;
        watching.config = { ...watching.config, ...changed, revision: watching.config.revision + 1 };
        return watching;
      },
      // 系统与通知
      'GET /api/config/env-summary': (url) =>
        url.searchParams.get('surface') === 'system'
          ? { groups: SYSTEM_GROUPS, variables: systemVariables }
          : environment,
      'GET /api/push/status': () => ({
        capability: { enabled: true, vapidPublicKeyConfigured: true, pushServiceConfigured: true },
        subscription: {
          count: 1,
          targets: [{ endpoint: 'push.example.invalid...k3Jd8sQ2mLx0', createdAt: now - 21 * DAY, uaFamily: 'chrome' }],
        },
        delivery: { lastAttemptAt: Date.now() - 42 * MINUTE, lastHttpStatus: 200, lastResult: 'ok', lastError: null },
        errorHints: [],
      }),
      // 外观
      'GET /api/config/chat-background/images': () => ({ images: [] }),
    },
    patterns: [
      [
        'GET',
        /^\/api\/prompt-injection\/segment\/([^/]+)\/content$/,
        ([, id]) => {
          const segment = segments.find((entry) => entry.id === decodeURIComponent(id));
          if (!segment) return undefined;
          const content = `## ${segment.name}\n\n${segment.userExplanation}。`;
          return {
            segmentId: segment.id,
            allowLocalOverride: segment.allowLocalOverride,
            hasOverride: false,
            hasBackup: false,
            content,
            baseContent: content,
            vars: [],
          };
        },
      ],
    ],
  };
}
