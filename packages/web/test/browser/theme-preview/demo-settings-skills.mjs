// Demo data for the skills page and the MCP page (both read the same capability board).
// Everything here is made up. No account, key or configuration on this machine is read.

const HOME = '/Users/demo/code/clowder-ai';
// 技能挂在工具的技能目录下，不是挂在猫身上：给宪宪用就挂 claude，砚砚 codex，烁烁 gemini，墨墨 kimi
const MOUNT_CAT = { claude: 'opus', codex: 'codex', gemini: 'gemini', kimi: 'kimi' };
const MOUNT_POINTS = Object.keys(MOUNT_CAT);

// 技能：[名字, 分类, 挂在哪些工具下, 什么时候用, 一句话说明, SKILL.md 正文]
const SKILLS = [
  [
    'browser-preview',
    '工具',
    ['claude', 'gemini'],
    ['看效果', '看看页面', '浏览器预览'],
    '在工作台内嵌的浏览器里打开本地页面，边改边看效果。',
    [
      '写前端的时候，在工作台右侧的浏览器面板里打开本地页面。',
      '',
      '1. 起好本地服务。',
      '2. 在面板里打开地址。',
      '3. 改一处，看一眼。',
    ],
  ],
  [
    'quality-gate',
    '开发流程',
    ['codex', 'kimi'],
    ['开发完了', '准备 review', '自检'],
    '说“做完了”之前先自检一遍：对照需求、跑测试、留下证据。',
    [
      '说“做完了”之前过一遍：',
      '',
      '- 对照最初的需求，一条一条看有没有做到。',
      '- 跑和这次改动相关的测试，留下结果。',
      '- 写清楚没做的部分和原因。',
    ],
  ],
  [
    'tdd',
    '开发流程',
    ['claude', 'codex'],
    ['写代码', 'TDD', '红绿重构'],
    '先写一个会失败的测试，再写刚好让它通过的代码，最后放心整理。',
    [
      '先红、再绿、后整理。',
      '',
      '1. 写一个会失败的测试，亲眼看它失败。',
      '2. 写刚好让它通过的代码。',
      '3. 趁测试还绿着，把代码整理干净。',
    ],
  ],
];
const skillMounts = (mountPaths) => ({
  mountPaths,
  mounts: Object.fromEntries(MOUNT_POINTS.map((point) => [point, mountPaths.includes(point)])),
  mountHealth: {
    enabledMountPoints: MOUNT_POINTS,
    mountedCount: mountPaths.length,
    requiredCount: mountPaths.length,
    allMounted: true,
  },
});

// MCP：[名字, 从哪来, 开着吗, 给哪些猫用, 怎么启动, 说明, 其它字段]。feishu-docs 是飞书插件带来的，开关由插件管
const SERVERS = [
  [
    'feishu-docs',
    'plugin',
    true,
    ['opus', 'kimi'],
    { transport: 'stdio' },
    '搜索和读取飞书文档、知识库，由飞书插件带来。',
    { pluginId: 'feishu', accessManagedByPlugin: true },
  ],
  [
    'github',
    'external',
    true,
    ['opus', 'codex'],
    {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      // 密钥只回固定的遮盖符号
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: '••••••' },
      envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    },
    '读写 GitHub 上的仓库、议题和合并请求。',
    {},
  ],
  [
    'pencil',
    'external',
    false,
    ['gemini'],
    {
      transport: 'stdio',
      resolver: 'pencil',
      command: '/Applications/Pencil.app/Contents/Resources/mcp-server',
      args: ['--app', 'desktop'],
    },
    '打开和编辑 .pen 设计稿，把画好的界面导出成代码。',
    {},
  ],
];

// 技能页和 MCP 页共用的一张表；条目按名字排，页面用同类里的序号当地址
function capabilityBoard(cats, projectPath) {
  const root = projectPath || HOME;
  const skills = SKILLS.map(([id, category, mountPaths, triggers, description]) => ({
    id,
    type: 'skill',
    source: 'cat-cafe',
    enabled: true,
    globalEnabled: true,
    cats: Object.fromEntries(mountPaths.map((point) => [MOUNT_CAT[point], true])),
    layer: 'L2',
    description,
    triggers,
    category,
    ...skillMounts(mountPaths),
  }));
  const servers = SERVERS.map(([id, source, enabled, users, mcpServer, description, more]) => ({
    id,
    type: 'mcp',
    source,
    enabled,
    globalEnabled: enabled,
    cats: Object.fromEntries(cats.map((cat) => [cat.id, users.includes(cat.id)])),
    mcpServer,
    layer: 'L1',
    blockedCats: cats.map((cat) => cat.id).filter((id) => !users.includes(id)),
    hasOverride: false,
    description,
    ...more,
  }));
  return {
    items: [...skills, ...servers].sort((a, b) => a.id.localeCompare(b.id)),
    catFamilies: cats.map((cat) => ({ id: cat.breedId, name: cat.breedDisplayName, catIds: [cat.id] })),
    projectPath: root,
    knownProjectPaths: root === HOME ? [HOME] : [HOME, root],
    skillHealth: { allMounted: true, registrationConsistent: true, unregistered: [], phantom: [], scanComplete: true },
    allCats: cats.map((cat) => ({ catId: cat.id, displayName: cat.nickname })),
  };
}

function skillList() {
  return {
    skills: SKILLS.map(([name, category, mountPaths, triggers, description]) => ({
      name,
      category,
      trigger: triggers.join('、'),
      description,
      source: 'cat-cafe',
      globalEnabled: true,
      ...skillMounts(mountPaths),
    })),
    summary: {
      total: SKILLS.length,
      allMounted: true,
      registrationConsistent: true,
      registrationIssues: { unregistered: [], phantom: [] },
      mountIssues: [],
    },
    staleness: null,
  };
}

const MOUNT_RULES = {
  version: 1,
  mountPoints: {
    claude: { enabled: true, path: '.claude/skills' },
    codex: { enabled: true, path: '.codex/skills' },
    gemini: { enabled: true, path: '.gemini/skills' },
    kimi: { enabled: true, path: '.kimi-code/skills' },
  },
  customPaths: [],
};

/** What the skills page and the MCP page read: "METHOD /path" → (url, body) => JSON. */
export function pageAnswers(_now, cats) {
  return {
    answers: {
      'GET /api/capabilities': (url) => capabilityBoard(cats, url.searchParams.get('projectPath')),
      'GET /api/skills': () => skillList(),
      'GET /api/mount-rules': (url) =>
        url.searchParams.get('scope') === 'default'
          ? { rules: MOUNT_RULES, projectRoot: HOME, scope: 'default' }
          : { rules: MOUNT_RULES, projectRoot: url.searchParams.get('projectPath') || HOME },
      // 装着的和登记的对得上：没有要处理的差异
      'POST /api/drift/check': (_url, body) => ({
        result: { issues: [], driftHash: `demo-${body?.type ?? 'skill'}-in-sync` },
        projectRoot: body?.projectPath || HOME,
      }),
    },
    patterns: [
      [
        'GET',
        /^\/api\/rules\/skill\/([^/]+)$/,
        ([, name]) => {
          const skill = SKILLS.find(([id]) => id === decodeURIComponent(name));
          if (!skill) return undefined;
          return {
            name: skill[0],
            content: [`# ${skill[0]}`, '', ...skill[5]].join('\n'),
            path: `${HOME}/cat-cafe-skills/${skill[0]}/SKILL.md`,
            consumption: { kind: 'skill-on-demand', label: 'skill 按需加载', detail: '', consumers: [] },
          };
        },
      ],
    ],
  };
}
