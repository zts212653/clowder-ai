// Demo data for the members page and the profiles page: how each cat runs, what it is good at.
// Everything here is made up. No account, key or configuration on this machine is read.

const MINUTE = 60_000;
const DAY = 24 * 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();

// 本机装了哪些工具，各自有哪些模型
const TOOLS = [
  ['claude', 'Claude Code', 'anthropic', ['opus-5.5', 'sonnet-5', 'haiku-5']],
  ['codex', 'Codex', 'openai', ['gpt-6', 'gpt-6-mini']],
  ['gemini', 'Gemini CLI', 'google', ['gemini-3.8', 'gemini-3.8-flash']],
  ['kimi', 'Kimi', 'kimi', ['kimi-k3', 'kimi-k3-mini']],
  ['opencode', 'OpenCode', 'opencode', ['deepseek-v4', 'glm-5.2', 'multi']],
];
const EFFORTS = ['low', 'medium', 'high'].map((value) => ({ value, label: value }));
function runtimes(at) {
  return TOOLS.map(([id, label, clientId, models]) => ({
    id,
    label,
    clientId,
    installed: true,
    configuredModel: models[0],
    configuredEffort: 'high',
    models,
    defaultsStatus: 'configured_only',
    readiness: { status: 'configured', checkedAt: at - 4 * MINUTE },
  }));
}
function runtimeModels(body) {
  const tool = TOOLS.find((entry) => entry[0] === body?.runtimeId);
  if (!tool) return { status: 'unavailable', models: [] };
  return {
    status: 'configured',
    models: tool[3].map((value) => ({ value, label: value, efforts: EFFORTS })),
    defaultModel: tool[3][0],
    defaultModelLabel: tool[3][0],
    defaultModelStatus: 'reported',
    defaultModelSource: 'tool_config',
    defaultEffort: 'high',
    defaultEffortLabel: 'high',
    defaultEffortSource: 'tool_config',
  };
}

function strategies(now, cats) {
  return cats.map((cat) => ({
    catId: cat.id,
    displayName: cat.displayName,
    clientId: cat.clientId,
    breedId: cat.breedId,
    effective: { strategy: 'compress', thresholds: { warn: 0.8, action: 0.9 } },
    source: 'provider_default',
    revision: `demo-${cat.id}`,
    changedAt: now - 12 * DAY,
    executionStatus: { status: 'active', missingCapabilities: [] },
    hasOverride: false,
    override: null,
  }));
}

// 画像：每只猫擅长什么、派活时要注意什么。[一句话, 擅长, 注意]
const PROFILES = {
  opus: ['把大问题拆开、定好结构，再一口气写完', ['系统设计', '跨文件重构', '把模糊的需求问清楚'], ['批量的机械改动']],
  codex: ['读代码很细，问题说得直接', ['代码审查', '找边界条件', '补测试'], ['从零开始的界面设计']],
  gemini: ['先看整体观感，再抠细节', ['界面方案对比', '配色与排版', '画示意图'], ['长时间的后端排查']],
  kimi: ['写得清楚，验收有耐心', ['说明文档', '按清单验收'], ['改动很大的重构']],
};
// 我对它们说过的话：[猫, 几天前, 内容]
const OBSERVATIONS = [
  ['opus', 2, '方案讲得清楚，但有时一次改太多文件。'],
  ['opus', 9, '遇到拿不准的地方会先来问，这点很好。'],
  ['codex', 4, '审查意见都带行号，照着改很省事。'],
  ['gemini', 6, '给的两个方向差别够大，好挑。'],
];
function dossier(cats) {
  const groups = new Map();
  for (const cat of cats) {
    const [oneLiner, peakCapabilities, antiSignals] = PROFILES[cat.id] ?? [];
    const profile = oneLiner
      ? {
          entityId: cat.id,
          oneLiner,
          l0RosterSummary: `${cat.roleDescription}；${peakCapabilities.join('、')}`,
          routingSignals: { peakCapabilities, antiSignals },
          provenance: { version: 'v3', date: '2026-11-28' },
        }
      : null;
    groups.set(cat.defaultModel, [
      ...(groups.get(cat.defaultModel) ?? []),
      {
        catId: cat.id,
        displayName: cat.displayName,
        nickname: cat.nickname,
        family: cat.breedId,
        runtime: cat.clientId,
        dossier: profile,
      },
    ]);
  }
  const described = cats.filter((cat) => PROFILES[cat.id]).length;
  return {
    modelGroups: [...groups].map(([model, members]) => ({ model, cats: members })),
    meta: { totalCats: cats.length, totalModels: groups.size, dossierCoverage: described / cats.length },
  };
}
function observations(now, owner) {
  const byCat = {};
  OBSERVATIONS.forEach(([catId, days, content], index) => {
    const createdAt = now - days * DAY;
    byCat[catId] = [
      ...(byCat[catId] ?? []),
      {
        id: `obs-${index + 1}`,
        catId,
        content,
        provenance: { type: 'cvo', author: owner, date: iso(createdAt).slice(0, 10) },
        createdAt,
      },
    ];
  });
  return { observations: byCat };
}

// 派活时看到的团队：每只猫现在能不能接活。全部可用，没有偏好规则。
function routing(at, cats, owner) {
  const head = { v: 1, ownerId: owner, observedAt: at, catalogRevision: 'demo-catalog-1' };
  return {
    ...head,
    signalEvents: [],
    preferenceRevisions: [],
    resolution: {
      state: 'fresh',
      snapshot: {
        ...head,
        candidates: cats.map((cat) => ({
          binding: { v: 1, catId: cat.id, providerId: cat.clientId, provenQuotaPools: [] },
          profile: PROFILES[cat.id]
            ? {
                state: 'applied',
                revision: {
                  v: 1,
                  catId: cat.id,
                  modelId: cat.defaultModel,
                  dossierRevision: 'demo-dossier-3',
                  updatedAt: at - 9 * DAY,
                  relevantSignals: PROFILES[cat.id][1].map((summary) => ({
                    kind: 'strength',
                    summary,
                    evidenceRefs: [`dossier:${cat.id}`],
                  })),
                  pendingProposalCount: 0,
                },
              }
            : { state: 'absent' },
          availability: 'available',
          freshness: 'fresh',
          reasons: [],
          matchedPreferences: [],
          effect: 'eligible',
        })),
      },
      inputRevisionRef: 'demo-input-1',
      sourceRefs: { signalEventIds: [], preferenceRevisionIds: [], dossierRevisions: ['demo-dossier-3'] },
    },
  };
}

/** What the members page, a member's own page and the profiles page read: "METHOD /path" → (url, body) => JSON. */
export function pageAnswers(now, cats, owner) {
  let defaultCat = 'opus';
  const config = {
    cats: Object.fromEntries(
      cats.map((cat) => [
        cat.id,
        { displayName: cat.displayName, clientId: cat.clientId, model: cat.defaultModel, mcpSupport: true },
      ]),
    ),
    perCatCapacities: {},
    cli: { codexSandboxMode: 'workspace-write', codexApprovalPolicy: 'on-request' },
    a2a: { enabled: true, maxDepth: 3 },
    memory: { enabled: true, maxKeysPerThread: 200 },
    codexExecution: { model: 'gpt-6', authMode: 'oauth', passModelArg: true },
    governance: { degradationEnabled: true, doneTimeoutMs: 300_000, heartbeatIntervalMs: 30_000 },
    ui: { bubbleDefaults: { thinking: 'collapsed', cliOutput: 'collapsed' } },
  };
  return {
    answers: {
      'GET /api/cat-templates': () => ({
        templates: cats.map((cat) => ({
          id: cat.breedId,
          name: cat.breedDisplayName,
          nickname: cat.nickname,
          avatar: cat.avatar,
          color: cat.color,
          roleDescription: cat.roleDescription,
          personality: '',
        })),
        clientDefaults: {},
      }),
      'GET /api/config': () => ({ config }),
      'GET /api/config/session-strategy': () => ({ cats: strategies(now, cats) }),
      'GET /api/config/default-cat': () => ({ catId: defaultCat, isOverride: true }),
      'PUT /api/config/default-cat': (_url, body) => {
        defaultCat = body.catId;
        return { catId: defaultCat, isOverride: true };
      },
      'POST /api/agent-access/v1/detect': () => ({ readiness: { state: 'ready' }, candidates: runtimes(Date.now()) }),
      'GET /api/cats/native-runtimes': () => ({
        runtimes: runtimes(Date.now()),
        authenticationStatus: 'local_checked',
      }),
      'POST /api/cats/runtime-models': (_url, body) => runtimeModels(body),
      'GET /api/agent-providers': () => ({ libraries: [] }),
      'GET /api/agent-hooks/status': () => ({
        status: 'configured',
        targets: ['Claude Code', 'Codex', 'Gemini CLI'].map((name) => ({
          name,
          status: 'configured',
          reason: '已同步',
        })),
      }),
      'GET /api/tts/voices': () => ({
        voices: cats.slice(0, 3).map((cat, index) => ({
          id: `voice-${cat.id}`,
          label: `${cat.nickname}的声音`,
          familyId: cat.breedId,
          familyName: cat.breedDisplayName,
          sourceCatId: cat.id,
          voiceConfig: {
            voice: ['zh_female_soft', 'zh_male_calm', 'zh_female_bright'][index],
            langCode: 'zh',
            speed: 1,
          },
          available: true,
        })),
      }),
      // 成员的形象还没有绑定作品：只有头像
      'POST /api/works/command': (_url, body) =>
        body?.command?.action === 'list-assets' && body.command.memberAvatarCatId
          ? { items: [], snapshot: 'demo-assets-1' }
          : undefined,
      'GET /api/cats/l0-budget': () => ({
        tokenizer: 'o200k_base',
        profile: 'current-user',
        referenceTokens: 12_000,
        members: cats.map((cat, index) => ({ catId: cat.id, tokens: 6_800 + index * 310 })),
      }),
      'GET /api/routing-context/snapshot': () => routing(Date.now(), cats, owner),
      // 画像
      'GET /api/dossier': () => dossier(cats),
      'GET /api/dossier/observations': () => observations(now, owner),
    },
    patterns: [
      [
        'GET',
        /^\/api\/cats\/([^/]+)\/canon-avatar$/,
        ([, id]) => ({
          avatar: cats.find((cat) => cat.id === id)?.avatar,
          visualAssets: { state: 'unlinked', bindingRevision: 0 },
          history: [],
          candidates: { items: [] },
        }),
      ],
    ],
  };
}
