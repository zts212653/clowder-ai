// Demo data for the accounts page and the ops page: the accounts, what is left of their quota, the week's usage.
// Everything here is made up. No account, key or configuration on this machine is read.

const MINUTE = 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();

// 账号：三个登录的（Claude、Codex 两个、Gemini）和一把密钥。额度窗口是「已用」的比例，页面显示剩余。
// [id, 名字, client, 5 小时已用 %, 本周已用 %]
const LOGINS = [
  ['claude-personal', 'Claude 个人号', 'anthropic', 38, 20],
  ['codex-personal', 'Codex 个人号', 'openai', 81, 56],
  ['codex-backup', 'Codex 备用', 'openai', 0, 3],
  ['gemini-personal', 'Gemini 个人号', 'google', 12, 9],
];
function accounts(at) {
  const stamp = { createdAt: iso(at - 40 * DAY), updatedAt: iso(at - 2 * DAY) };
  const fiveHourEnds = at + 2 * HOUR + 14 * MINUTE;
  const weekEnds = at + 4 * DAY + 6 * HOUR;
  const windows = (fiveHour, week, prefix, poolId) => [
    { label: `${prefix}5小时使用限额`, usedPercent: fiveHour, poolId, resetsAt: iso(fiveHourEnds) },
    { label: `${prefix}每周使用限额`, usedPercent: week, poolId, resetsAt: iso(weekEnds) },
  ];
  const logins = LOGINS.map(([id, displayName, clientId, fiveHour, week]) => {
    const base = {
      id,
      name: displayName,
      displayName,
      clientId,
      authType: 'oauth',
      kind: 'oauth',
      builtin: false,
      mode: 'subscription',
      models: [],
      hasApiKey: false,
      ...stamp,
    };
    if (clientId === 'anthropic')
      return {
        ...base,
        claude: { kind: 'long_lived_token' },
        claudeTokenStatus: 'saved',
        claudeQuota: {
          samples: {
            'opus-5.5': {
              observedAt: at - 2 * MINUTE,
              windows: {
                five_hour: { utilization: fiveHour / 100, resetsAt: Math.round(fiveHourEnds / 1000) },
                seven_day: { utilization: week / 100, resetsAt: Math.round(weekEnds / 1000) },
              },
            },
          },
        },
      };
    if (clientId === 'google')
      return {
        ...base,
        agy: { storage: 'cli_file', credentialHome: '/Users/demo/.clowder/accounts/gemini-personal' },
        agyLoginStatus: 'ready',
        agyLoginCommand: 'agy login',
        agyQuotaReady: true,
        agyQuota: { observedAt: at - 5 * MINUTE, items: windows(fiveHour, week, 'Gemini · ', 'agy-gemini') },
      };
    const identity = { userId: `user-${id}`, workspaceId: `workspace-${id}`, planType: 'plus' };
    const home = `/Users/demo/.clowder/accounts/${id}`;
    return {
      ...base,
      codex: {
        kind: 'managed',
        layoutVersion: 1,
        credentialHome: `${home}/codex`,
        stateRoot: `${home}/state`,
        sqliteHome: `${home}/sqlite`,
        prepared: true,
        identity,
        status: 'ready',
      },
      quota: {
        owner: { accountRef: id, userId: identity.userId, workspaceId: identity.workspaceId },
        observedAt: at - 3 * MINUTE,
        status: 'ok',
        source: 'codex_official_readonly',
        items: windows(fiveHour, week, '', 'codex-main'),
      },
    };
  });
  const key = {
    id: 'kimi-key',
    name: 'Kimi 密钥',
    displayName: 'Kimi 密钥',
    clientId: 'kimi',
    authType: 'api_key',
    kind: 'api_key',
    builtin: false,
    mode: 'api_key',
    baseUrl: 'https://api.kimi.example/v1',
    models: ['kimi-k3', 'kimi-k3-mini'],
    hasApiKey: true,
    ...stamp,
  };
  return [...logins, key];
}

// 一个工具（Claude / Codex / AGY）下，哪些猫在用哪个账号
const TOOL_CLIENT = { claude: 'anthropic', codex: 'openai', agy: 'google' };
function accountMembers(cats, tool) {
  const members = cats
    .filter((cat) => cat.clientId === TOOL_CLIENT[tool] && cat.accountRef)
    .map((cat) => ({
      id: cat.id,
      name: cat.nickname,
      avatar: cat.avatar,
      breedId: cat.breedId,
      searchText: [cat.displayName, cat.nickname, cat.id].join(' '),
      accountRef: cat.accountRef,
      available: cat.roster.available,
      bindingMode: 'follow',
    }));
  const selection = members.length
    ? { state: 'selected', accountRef: members[0].accountRef, members }
    : { state: 'empty', members };
  return { members, selection };
}

// 往前数第 back 天的日期（UTC），用量接口按 UTC 日分桶
const utcDay = (at, back) => iso(at - back * DAY).slice(0, 10);

// 运营页的额度卡：Claude、Gemini 账号按 clientId 从这里取；Codex 账号用 /api/accounts 里自己的 quota；密钥账号没有窗口
function quota(at) {
  const used = Object.fromEntries(LOGINS.map(([id, , , fiveHour, week]) => [id, [fiveHour, week]]));
  const windows = (id, fiveHourPool, weekPool) => [
    {
      label: '5小时使用限额',
      usedPercent: used[id][0],
      percentKind: 'used',
      poolId: fiveHourPool,
      resetsAt: iso(at + 2 * HOUR + 14 * MINUTE),
    },
    {
      label: '每周使用限额',
      usedPercent: used[id][1],
      percentKind: 'used',
      poolId: weekPool,
      resetsAt: iso(at + 4 * DAY + 6 * HOUR),
    },
  ];
  const checked = iso(at - 2 * MINUTE);
  return {
    claude: {
      platform: 'claude',
      activeBlock: null,
      recentBlocks: [],
      usageItems: windows('claude-personal', 'claude-session', 'claude-weekly-all'),
      lastChecked: checked,
    },
    codex: { platform: 'codex', usageItems: [], lastChecked: null },
    gemini: {
      platform: 'gemini',
      usageItems: windows('gemini-personal', 'agy-gemini', 'agy-gemini'),
      lastChecked: checked,
    },
    kimi: { platform: 'kimi', usageItems: [], lastChecked: null },
    antigravity: { platform: 'antigravity', usageItems: [], lastChecked: null },
    fetchedAt: iso(at),
  };
}

// 最近 7 天每只猫的消耗。每行 = [输入, 输出, 读缓存, 花费(美元), 参与次数]，下标 0 是今天，null 是那天没出场
const USAGE = {
  opus: [
    [1_260_000, 31_400, 6_900_000, 7.86, 9],
    [2_940_000, 71_800, 15_300_000, 18.12, 21],
    [2_310_000, 58_300, 12_100_000, 14.47, 17],
    [1_720_000, 44_900, 9_400_000, 10.93, 13],
    [3_180_000, 79_600, 17_800_000, 19.85, 23],
    [640_000, 15_200, 3_100_000, 3.94, 5],
    [410_000, 9_800, 1_900_000, 2.51, 3],
  ],
  codex: [
    [820_000, 19_600, 5_200_000, 2.31, 7],
    [1_640_000, 38_200, 10_900_000, 4.62, 15],
    [1_210_000, 29_700, 7_800_000, 3.48, 11],
    [930_000, 22_400, 6_100_000, 2.67, 8],
    [1_870_000, 43_500, 12_600_000, 5.29, 16],
    [260_000, 6_100, 1_500_000, 0.74, 2],
    null,
  ],
  gemini: [
    [310_000, 12_800, 700_000, 0.58, 4],
    [540_000, 21_300, 1_200_000, 1.02, 6],
    null,
    [420_000, 17_600, 900_000, 0.81, 5],
    [680_000, 26_900, 1_600_000, 1.29, 8],
    null,
    [150_000, 6_400, 300_000, 0.29, 2],
  ],
  kimi: [
    [120_000, 7_300, 0, 0.11, 3],
    [260_000, 14_800, 0, 0.24, 5],
    [190_000, 10_200, 0, 0.17, 4],
    null,
    [310_000, 16_500, 0, 0.28, 6],
    null,
    null,
  ],
};
// 每天的调用次数：几只猫一起回的一次只算一次，所以比参与次数之和小
const INVOCATIONS = [18, 36, 25, 20, 41, 6, 4];
function usageDaily(at, url) {
  const only = url?.searchParams.get('catId') || '';
  const cents = (value) => Math.round(value * 100) / 100;
  const grandTotal = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, invocations: 0 };
  const daily = INVOCATIONS.map((invocations, back) => {
    const cats = {};
    const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, invocations };
    for (const [catId, days] of Object.entries(USAGE)) {
      if (!days[back] || (only && only !== catId)) continue;
      const [inputTokens, outputTokens, cacheReadTokens, costUsd, participations] = days[back];
      cats[catId] = { inputTokens, outputTokens, cacheReadTokens, costUsd, participations };
      total.inputTokens += inputTokens;
      total.outputTokens += outputTokens;
      total.cacheReadTokens += cacheReadTokens;
      total.costUsd = cents(total.costUsd + costUsd);
    }
    for (const key of Object.keys(grandTotal)) grandTotal[key] = cents(grandTotal[key] + total[key]);
    return { date: utcDay(at, back), cats, total };
  });
  return { period: { from: utcDay(at, 6), to: utcDay(at, 0) }, daily, grandTotal };
}

// 工具调用：[猫, 类别, 工具名, 最近 7 天的次数（下标 0 是今天）]
const TOOL_CALLS = [
  ['opus', 'native', 'Read', [38, 86, 71, 52, 94, 17, 11]],
  ['opus', 'native', 'Bash', [26, 58, 49, 35, 66, 12, 7]],
  ['opus', 'native', 'Edit', [21, 47, 39, 28, 53, 9, 5]],
  ['opus', 'native', 'Grep', [14, 33, 27, 19, 37, 6, 4]],
  ['opus', 'skill', 'tdd', [2, 4, 3, 2, 5, 1, 0]],
  ['opus', 'skill', 'quality-gate', [1, 3, 2, 2, 3, 0, 0]],
  ['opus', 'mcp', 'mcp__github__pull_request_read', [3, 6, 4, 3, 7, 1, 0]],
  ['opus', 'mcp', 'mcp__github__create_pull_request', [1, 2, 1, 1, 2, 0, 0]],
  ['codex', 'native', 'Bash', [23, 51, 38, 27, 57, 8, 0]],
  ['codex', 'native', 'Read', [19, 44, 31, 24, 49, 6, 0]],
  ['codex', 'native', 'Grep', [11, 26, 18, 13, 29, 3, 0]],
  ['codex', 'native', 'Edit', [6, 14, 10, 7, 16, 2, 0]],
  ['codex', 'skill', 'quality-gate', [1, 2, 2, 1, 3, 0, 0]],
  ['codex', 'mcp', 'mcp:github/pull_request_review_write', [2, 5, 3, 2, 6, 0, 0]],
  ['gemini', 'native', 'Read', [9, 16, 0, 12, 21, 0, 4]],
  ['gemini', 'native', 'Grep', [4, 8, 0, 6, 10, 0, 2]],
  ['gemini', 'native', 'Edit', [3, 7, 0, 5, 9, 0, 1]],
  ['gemini', 'native', 'Bash', [2, 5, 0, 3, 6, 0, 1]],
  ['kimi', 'native', 'Read', [5, 11, 8, 0, 13, 0, 0]],
  ['kimi', 'native', 'Edit', [4, 9, 6, 0, 10, 0, 0]],
  ['kimi', 'native', 'Bash', [2, 4, 3, 0, 5, 0, 0]],
  ['kimi', 'skill', 'tdd', [1, 1, 1, 0, 2, 0, 0]],
];
function usageTools(at, url) {
  const only = url.searchParams.get('catId') || '';
  const kind = url.searchParams.get('category') || 'all';
  const span = Number(url.searchParams.get('days') ?? 7);
  const length = span >= 1 && span < 7 ? span : 7;
  const byCategory = { native: 0, mcp: 0, skill: 0 };
  const byCat = {};
  const tools = new Map();
  const days = Array.from({ length }, (_, back) => ({ date: utcDay(at, back), native: 0, mcp: 0, skill: 0 }));
  let totalCalls = 0;
  for (const [catId, category, name, counts] of TOOL_CALLS) {
    if ((only && only !== catId) || (kind !== 'all' && kind !== category)) continue;
    const count = counts.slice(0, length).reduce((sum, value) => sum + value, 0);
    if (!count) continue;
    totalCalls += count;
    byCategory[category] += count;
    byCat[catId] ??= { native: 0, mcp: 0, skill: 0 };
    byCat[catId][category] += count;
    const key = `${category}:${name}`;
    tools.set(key, { name, category, count: (tools.get(key)?.count ?? 0) + count });
    days.forEach((day, back) => {
      day[category] += counts[back];
    });
  }
  return {
    period: { from: utcDay(at, length - 1), to: utcDay(at, 0) },
    summary: { totalCalls, byCategory },
    topTools: [...tools.values()].sort((a, b) => b.count - a.count).slice(0, 20),
    daily: days.filter((day) => day.native + day.mcp + day.skill > 0),
    byCat,
  };
}

/** What the accounts page and the ops page read: "METHOD /path" → (url, body) => JSON. */
export function pageAnswers(now, cats, owner) {
  return {
    answers: {
      'GET /api/accounts': () => ({
        projectPath: '/Users/demo/code/clowder-ai',
        providers: accounts(Date.now()),
        unavailableAccounts: [],
      }),
      'GET /api/accounts/claude/members': () => accountMembers(cats, 'claude'),
      'GET /api/accounts/codex/members': () => accountMembers(cats, 'codex'),
      'GET /api/accounts/agy/members': () => accountMembers(cats, 'agy'),
      // 运营：额度和这周的用量
      'GET /api/quota': () => quota(Date.now()),
      'GET /api/threads/default': () => ({
        id: 'default',
        projectPath: 'default',
        title: null,
        createdBy: owner,
        participants: [],
        lastActiveAt: now,
        createdAt: now - 40 * DAY,
      }),
      'GET /api/usage/daily': (url) => usageDaily(now, url),
      'GET /api/usage/tools': (url) => usageTools(now, url),
    },
  };
}
