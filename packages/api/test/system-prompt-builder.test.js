/**
 * SystemPromptBuilder Tests
 * 测试身份注入 prompt 生成
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry } from '@cat-cafe/shared';

const REPO_ROOT_TEMPLATE = resolve(dirname(fileURLToPath(import.meta.url)), '../../..', 'cat-template.json');
const CAT_TEMPLATE_PATH = REPO_ROOT_TEMPLATE;
// 6500→6700→7050: gemini35 + gpt-pro roster growth.
// →7450 (2026-11-03): main had already grown to 7134 after the roster-description intake (#6487),
// plus ~265 for the L0 meta-method words altitude/range/depth/self-efficacy (#6529).
const FULL_RUNTIME_PROMPT_CHAR_BUDGET = 7450;

function assertWithinFullRuntimePromptBudget(prompt) {
  assert.ok(
    prompt.length < FULL_RUNTIME_PROMPT_CHAR_BUDGET,
    `Full runtime prompt is ${prompt.length} chars, expected < ${FULL_RUNTIME_PROMPT_CHAR_BUDGET}`,
  );
}

describe('SystemPromptBuilder', () => {
  // Dynamic import after build
  async function getBuilder() {
    const { buildSystemPrompt } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    return buildSystemPrompt;
  }

  async function withFreshRuntimeRegistry(run) {
    const { loadResolvedCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadResolvedCatConfig(process.env.CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      return await run();
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  }

  test('contains display name for opus', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('布偶猫'));
    assert.ok(prompt.includes('opus'));
  });

  test('contains display name for codex', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('缅因猫'));
    assert.ok(prompt.includes('codex'));
  });

  test('contains display name for gemini', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'gemini',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('暹罗猫'));
    assert.ok(prompt.includes('gemini'));
  });

  test('contains teammate info only for cats in context.teammates', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: ['codex', 'gemini'],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('缅因猫'));
    assert.ok(prompt.includes('暹罗猫'));
    assert.ok(prompt.includes('队友'));
  });

  test('omits dynamic teammate listing when teammates is empty', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    // Dynamic teammate listing absent, but static collaboration guide still present
    assert.ok(!prompt.includes('你的队友'));
    assert.ok(prompt.includes('@队友'));
    // Still mentions co-creator
    assert.ok(prompt.includes('co-creator'));
  });

  test('contains co-creator reference', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('co-creator'));
  });

  test('contains serial chain context when mode is serial', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'codex',
      mode: 'serial',
      chainIndex: 2,
      chainTotal: 3,
      teammates: ['opus', 'gemini'],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('2/3'));
    assert.ok(prompt.includes('被召唤'));
  });

  test('contains independent mode when mode is independent', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('独立回答'));
  });

  test('contains MCP tools when mcpAvailable is true', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    assert.ok(prompt.includes('cat_cafe_post_message'));
    assert.ok(prompt.includes('已安装的 GitHub 插件'));
    assert.equal(prompt.includes('cat_cafe_register_pr_tracking'), false); // mcp-cutover-negative-reference: absence
    assert.ok(prompt.includes('cat_cafe_get_pending_mentions'));
    assert.ok(prompt.includes('cat_cafe_get_thread_context'));
  });

  test('F128: propose_thread description surfaces the projectPath ownership parameter', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    assert.ok(prompt.includes('cat_cafe_propose_thread'), 'propose_thread must be listed');
    // The whole point of the fix is discoverability: a cat proposing a cross-repo child
    // thread must know it can pin projectPath, or the child inherits `default` and cats
    // fall back to the runtime cwd. Pin the param + its cross-repo guidance in the prompt.
    assert.ok(
      prompt.match(/propose_thread[\s\S]*?projectPath/),
      'propose_thread description must document the projectPath parameter',
    );
    assert.ok(
      prompt.match(/projectPath[\s\S]*?(工作目录|跨 ?repo|项目归属)/),
      'projectPath note must explain it controls the child thread working directory / ownership',
    );
  });

  test('F128: propose_thread guidance separates GitHub target repo from child projectPath', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    const proposeSection = prompt.match(/cat_cafe_propose_thread[\s\S]*?(?=\n- cat_cafe_|$)/);
    assert.ok(proposeSection, 'propose_thread description must be present');
    const desc = proposeSection[0];

    assert.match(
      desc,
      /GitHub[\s\S]*opensource-ops/,
      'propose_thread must tell child threads to load opensource-ops skill for GitHub PR/issue work',
    );
    assert.match(
      desc,
      /服务端不再自动注入五问|不写 PR metadata/,
      'propose_thread must state that server no longer auto-injects maintainer questions or writes PR metadata',
    );
    assert.match(desc, /自行 grounding/, 'propose_thread must instruct child workspace to perform its own grounding');
    assert.match(
      desc,
      /projectPath[\s\S]*项目归属/,
      'propose_thread must still document projectPath as the child thread ownership',
    );
  });

  test('F128 Phase AA (AC-AA1): propose_thread reportingMode default is final-only, not none', async () => {
    // Guard test: SystemPromptBuilder's cat-facing propose_thread description must
    // align with the actual DEFAULT_REPORTING_MODE in proposal-enrich-header.ts.
    // Phase AA changed the default from none to final-only. If they drift again,
    // this test catches it at build time rather than in a cross-cut review round.
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    const proposeSection = prompt.match(/cat_cafe_propose_thread[\s\S]*?(?=\n- cat_cafe_|$)/);
    assert.ok(proposeSection, 'propose_thread description must be present');
    const desc = proposeSection[0];
    // final-only must be listed as default
    assert.ok(
      desc.includes('reportingMode=final-only（默认'),
      `propose_thread must document reportingMode=final-only as 默认; got: ${desc.slice(0, 200)}`,
    );
    assert.doesNotMatch(
      desc,
      /(^|[^A-Za-z])mode=final-only/,
      'propose_thread must use the callback schema field reportingMode, not bare mode',
    );
    // none must NOT be labeled as default
    assert.ok(!desc.includes('none（默认'), 'propose_thread must NOT label none as 默认 (Phase AA superseded)');
  });

  test('F128: requester withdrawal is discoverable without conflating user reject', async () => {
    const build = await getBuilder();
    const prompt = build({ catId: 'opus', mode: 'independent', teammates: [], mcpAvailable: true });

    assert.match(prompt, /cat_cafe_withdraw_thread_proposal/);
    assert.match(prompt, /原猫撤回 pending/);
    assert.match(prompt, /非用户 reject/);
  });

  test('F193 AC-B1: MCP_TOOLS_SECTION lists cat_cafe_cross_post_message with routing hint', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    assert.ok(
      prompt.includes('cat_cafe_cross_post_message'),
      'cross_post_message must appear in MCP_TOOLS_SECTION (F193 AC-B1)',
    );
    // Hint must mention targetCats OR line-start @ as routing creds (F193 AC-A4)
    assert.ok(
      prompt.match(/cross_post_message[^\n]*(?:targetCats|行首\s*@)/),
      'cross_post_message description must mention routing creds (targetCats or line-start @)',
    );
    // F193 AC-B1: minimal cognitive path (gpt52 close gate P2 fix)
    assert.ok(
      prompt.match(/list_threads.*cross_post_message.*get_thread_context/),
      'cross_post_message description must include minimal cognitive path: list_threads → cross_post_message → get_thread_context',
    );
    assert.ok(
      prompt.match(/cross_post_message[^\n]*爪感差[^\n]*sourceMessageId[^\n]*(?:F128|propose_thread)/i),
      'cross_post_message quick index must keep paw-feel markers local and fail unresolved ownership to F128',
    );
  });

  test('F193 AC-B1: post_message description signals KD-1 principal-conditioned threadId', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    // post_message description must hint that threadId is agent-key-only
    // (KD-1 边界 — invocation-token caller MUST omit threadId per F193)
    assert.ok(
      prompt.match(/post_message[^\n]*(?:agent-key|KD-1|本\s*thread)/),
      'post_message description must hint at KD-1 boundary (agent-key threadId / 本 thread context)',
    );
  });

  test('omits MCP tools when mcpAvailable is false', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!prompt.includes('cat_cafe_post_message'));
  });

  test('contains anti-impersonation rule', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    // Phase 0 正面化: 不冒充 → 用自己的身份签名 (L0 GOVERNANCE_L0_DIGEST)
    assert.ok(prompt.includes('用自己的身份签名'));
  });

  test('is deterministic (identical inputs produce identical output)', async () => {
    const build = await getBuilder();
    const ctx = {
      catId: 'opus',
      mode: 'serial',
      chainIndex: 1,
      chainTotal: 2,
      teammates: ['codex'],
      mcpAvailable: true,
    };
    const a = build(ctx);
    const b = build(ctx);
    assert.equal(a, b);
  });

  // 改 governance content（Magic Words / shared-rules）时两个 test 都要跑：
  //   - 本文件：char budget（runtime prompt）
  //   - scripts/compile-system-prompt-l0.test.mjs：token budget（L0 compiled markdown）
  test('output size stays under full runtime prompt budget after Magic Words + runtime prompt growth', async () => {
    await withFreshRuntimeRegistry(async () => {
      const build = await getBuilder();
      const prompt = build({
        catId: 'opus',
        mode: 'serial',
        chainIndex: 1,
        chainTotal: 3,
        teammates: ['codex', 'gemini'],
        mcpAvailable: true,
        promptTags: ['critique'],
      });
      assertWithinFullRuntimePromptBudget(prompt);
    });
  });

  test('returns empty string for unknown catId', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'unknown-cat',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.equal(prompt, '');
  });

  test('contains provider label (Anthropic for opus)', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('Anthropic'));
  });

  test('parallel mode produces independent thinking text', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'parallel',
      teammates: ['codex'],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('独立思考'));
    assert.ok(prompt.includes('各自独立'));
    assert.ok(!prompt.includes('被召唤'));
    // Should NOT contain the standalone "独立回答。" from independent mode
    assert.ok(!prompt.includes('当前模式：独立回答。'));
  });

  test('critique promptTag adds critical analysis text', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      promptTags: ['critique'],
    });
    assert.ok(prompt.includes('批判性分析'));
    assert.ok(prompt.includes('挑战假设'));
  });

  test('empty promptTags produces no extra text', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      promptTags: [],
    });
    assert.ok(!prompt.includes('批判性分析'));
  });

  // --- Phase 3.6: honesty rule ---

  test('requires evidence for conclusions and honest incomplete status', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('结论必须基于多源证据'), 'Prompt should require evidence before conclusions');
    assert.ok(prompt.includes('没查完就说还没查完'), 'Prompt should disclose an incomplete investigation');
  });

  test('contains "不要编造" anti-fabrication rule', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(prompt.includes('实事求是'), 'Prompt should enforce evidence-based honesty');
    assert.ok(prompt.includes('还没查完'), 'Prompt should tell cats to say when investigation is incomplete');
  });

  // --- System prompt split tests (buildStaticIdentity / buildInvocationContext) ---

  test('buildStaticIdentity returns identity for known cat', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const identity = buildStaticIdentity('opus');
    assert.ok(identity.includes('布偶猫'), 'Should contain display name');
    assert.ok(identity.includes('Anthropic'), 'Should contain provider');
    assert.ok(identity.includes('## 协作'), 'Should contain collaboration guide');
    // Phase 0 正面化: 不冒充 → 用自己的身份签名 (L0 GOVERNANCE_L0_DIGEST)
    assert.ok(identity.includes('用自己的身份签名'), 'Should contain identity-signature rule (anti-impersonation)');
    assert.ok(identity.includes('不是外包工具'), 'Should contain identity contract from shared-rules (folded into L0)');
  });

  test('buildStaticIdentity returns empty for unknown cat', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    assert.equal(buildStaticIdentity('unknown-cat'), '');
  });

  test('buildStaticIdentity includes workflow triggers', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const opusId = buildStaticIdentity('opus');
    assert.ok(opusId.includes('工作流'), 'Opus should have workflow triggers');
    assert.ok(opusId.includes('先判断要不要独立 review'));
    assert.ok(opusId.includes('只找一只非作者的常规 reviewer'));
    assert.ok(
      opusId.includes('MG provenance override'),
      'Opus workflow should avoid local-reviewer ping after external merge-gate feedback',
    );

    const codexId = buildStaticIdentity('codex');
    assert.ok(codexId.includes('工作流'), 'Codex should have workflow triggers');
    assert.ok(codexId.includes('完成 review → @作者'), 'Codex workflow should notify the author');
    assert.ok(codexId.includes('### 执行纪律'));
    assert.ok(codexId.includes('出口一问'));
    assert.ok(
      codexId.includes('MG provenance override'),
      'Codex workflow should avoid local-reviewer ping after external merge-gate feedback',
    );

    const opencodeId = buildStaticIdentity('opencode');
    assert.ok(opencodeId.includes('工作流'), 'OpenCode should have workflow triggers');
    assert.ok(
      opencodeId.includes('MG provenance override'),
      'OpenCode workflow should avoid local-reviewer ping after external merge-gate feedback',
    );
    assert.ok(opencodeId.includes('### 执行纪律'), 'OpenCode workflow should include execution discipline');
    assert.ok(opencodeId.includes('出口一问'), 'OpenCode workflow should include exit check (出口一问)');
    assert.equal(
      opencodeId.includes('OMOC Sisyphus'),
      false,
      'OpenCode harness guidance (OMOC Sisyphus) belongs in assets/prompt-templates/opencode-harness.md, not breed workflow-triggers.yaml',
    );
    for (const prompt of [opusId, codexId, opencodeId, buildStaticIdentity('gemini25')]) {
      assert.match(prompt, /常规 reviewer（缅因猫、Sonnet、kimi、gemini-carbon 或 gemini-neon）/);
    }
  });

  test('buildStaticIdentity is deterministic', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    assert.equal(buildStaticIdentity('opus'), buildStaticIdentity('opus'));
  });

  // --- F203 Phase C Task 2: buildStaticIdentityPackOnly ---
  // After L0 moves to native system role (--system-prompt-file / -c), the
  // user-message systemPrompt must carry ONLY F129 pack blocks (per-invocation
  // dynamic, external-project-specific) — never the non-pack identity/家规
  // (now compression-immune in the native system prompt). This is the precise
  // de-dup the operator asked for ("接通之后再删重复").

  const PACK_FIXTURE = {
    packName: 'test-pack',
    masksBlock: 'PACK_MASKS_MARKER_§',
    workflowsBlock: 'PACK_WORKFLOWS_MARKER_§',
    guardrailBlock: 'PACK_GUARDRAIL_MARKER_§',
    defaultsBlock: 'PACK_DEFAULTS_MARKER_§',
    worldDriverSummary: 'PACK_WORLD_MARKER_§',
    warnings: [],
  };

  test('buildStaticIdentityPackOnly returns empty for unknown cat', async () => {
    const { buildStaticIdentityPackOnly } = await import(
      '../dist/domains/cats/services/context/SystemPromptBuilder.js'
    );
    assert.equal(buildStaticIdentityPackOnly('unknown-cat', { packBlocks: PACK_FIXTURE }), '');
  });

  test('buildStaticIdentityPackOnly returns empty when no pack blocks', async () => {
    const { buildStaticIdentityPackOnly } = await import(
      '../dist/domains/cats/services/context/SystemPromptBuilder.js'
    );
    assert.equal(buildStaticIdentityPackOnly('opus'), '');
    assert.equal(buildStaticIdentityPackOnly('opus', { packBlocks: null }), '');
  });

  test('buildStaticIdentityPackOnly contains all pack blocks, NO non-pack content', async () => {
    const { buildStaticIdentity, buildStaticIdentityPackOnly } = await import(
      '../dist/domains/cats/services/context/SystemPromptBuilder.js'
    );
    const full = buildStaticIdentity('opus', { packBlocks: PACK_FIXTURE, mcpAvailable: true });
    const packOnly = buildStaticIdentityPackOnly('opus', { packBlocks: PACK_FIXTURE, mcpAvailable: true });

    // sanity: the full identity DOES carry non-pack + pack
    assert.ok(full.includes('布偶猫') && full.includes('## 协作') && full.includes('PACK_MASKS_MARKER_§'));

    // pack-only: all 5 pack blocks present
    for (const b of [
      'PACK_MASKS_MARKER_§',
      'PACK_WORKFLOWS_MARKER_§',
      'PACK_GUARDRAIL_MARKER_§',
      'PACK_DEFAULTS_MARKER_§',
      'PACK_WORLD_MARKER_§',
    ]) {
      assert.ok(packOnly.includes(b), `pack-only must include ${b}`);
    }
    // pack-only: ZERO non-pack anchors (identity / A2A / roster / governance / MCP)
    assert.ok(!packOnly.includes('布偶猫'), 'pack-only must NOT include identity display name');
    assert.ok(!packOnly.includes('## 协作'), 'pack-only must NOT include A2A collaboration section');
    assert.ok(!packOnly.includes('用自己的身份签名'), 'pack-only must NOT include governance digest');
    assert.ok(!packOnly.includes('cat_cafe_search_evidence'), 'pack-only must NOT include MCP section');
    assert.ok(!packOnly.includes('缅因猫'), 'pack-only must NOT include teammate roster');
  });

  test('buildStaticIdentityPackOnly orders blocks masks→workflows→guardrail→defaults→world', async () => {
    const { buildStaticIdentityPackOnly } = await import(
      '../dist/domains/cats/services/context/SystemPromptBuilder.js'
    );
    const p = buildStaticIdentityPackOnly('opus', { packBlocks: PACK_FIXTURE });
    const order = [
      'PACK_MASKS_MARKER_§',
      'PACK_WORKFLOWS_MARKER_§',
      'PACK_GUARDRAIL_MARKER_§',
      'PACK_DEFAULTS_MARKER_§',
      'PACK_WORLD_MARKER_§',
    ].map((m) => p.indexOf(m));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      'pack blocks must appear in fixed order',
    );
  });

  test('buildStaticIdentityPackOnly skips null blocks (partial pack)', async () => {
    const { buildStaticIdentityPackOnly } = await import(
      '../dist/domains/cats/services/context/SystemPromptBuilder.js'
    );
    const partial = { ...PACK_FIXTURE, masksBlock: null, defaultsBlock: null, worldDriverSummary: null };
    const p = buildStaticIdentityPackOnly('opus', { packBlocks: partial });
    assert.ok(p.includes('PACK_WORKFLOWS_MARKER_§') && p.includes('PACK_GUARDRAIL_MARKER_§'));
    assert.ok(!p.includes('PACK_MASKS_MARKER_§') && !p.includes('PACK_WORLD_MARKER_§'));
    assert.ok(!p.includes('布偶猫'), 'still no non-pack');
  });

  test('buildStaticIdentity disambiguates duplicate display names in runtime multi-variant config', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const identity = buildStaticIdentity('opus');
      const mentionLine = identity.split('\n').find((line) => line.startsWith('你可以 @队友: '));
      assert.ok(mentionLine, 'should include teammate @mention line');

      // Use lookahead to only match "@缅因猫" NOT followed by " Spark" (which is a different variant displayName)
      const maineCount = (mentionLine.match(/@缅因猫(?=\s*\/)/g) ?? []).length;
      assert.equal(maineCount, 1, 'default maine mention should appear only once');
      assert.ok(mentionLine.includes('@gpt52'), 'should expose non-default variant handle');
      assert.ok(identity.includes('同族多分身时'), 'should explicitly teach same-breed multi-variant rule');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('buildStaticIdentity duplicate-name hint should not suggest self handle', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const identity = buildStaticIdentity('gpt52');
      assert.ok(identity.includes('唯一句柄'), 'should include duplicate-name hint');
      assert.ok(!identity.includes('如 @gpt52'), 'hint example must not point to self handle');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  // --- F-Ground-3: Teammate roster tests ---

  test('buildStaticIdentity includes teammate roster with strengths', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const identity = buildStaticIdentity('opus');
    assert.ok(identity.includes('## 队友名册'), 'Should have roster section');
    assert.ok(identity.includes('擅长'), 'Should have strengths column header');
    assert.ok(identity.includes('@缅因猫') || identity.includes('@codex'), 'Should list codex mention');
    assert.ok(identity.includes('@暹罗猫') || identity.includes('@gemini'), 'Should list gemini mention');
  });

  test('F127 V-1: buildStaticIdentity includes runtime-created cats in new-session roster', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    try {
      catRegistry.register('runtime-spark', {
        ...originalConfigs.codex,
        displayName: '火花猫',
        nickname: '小火花',
        mentionPatterns: ['@runtime-spark', '@火花猫'],
        defaultModel: 'gpt-5.4-mini',
        roleDescription: '快速执行',
        teamStrengths: '精确点改',
      });

      const identity = buildStaticIdentity('opus');
      assert.match(identity, /## 队友名册/, 'new session identity must include roster');
      assert.match(identity, /火花猫\/小火花/, 'runtime-created cat must be listed');
      assert.match(identity, /@runtime-spark · gpt-5\.4-mini/, 'runtime-created model alias must be visible');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('F208 R2-P2: runtime cat in roster does not trigger KD-9 false-positive warning', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    const warnFn = mock.method(console, 'warn');
    try {
      catRegistry.register('runtime-spark', {
        ...originalConfigs.codex,
        displayName: '火花猫',
        nickname: '小火花',
        mentionPatterns: ['@runtime-spark', '@火花猫'],
        defaultModel: 'gpt-5.4-mini',
        roleDescription: '快速执行',
        teamStrengths: '精确点改',
      });

      buildStaticIdentity('opus');
      // No KD-9 warning should fire for runtime-spark (no dossier entry = expected fallback)
      const kd9Calls = warnFn.mock.calls.filter(
        (c) => typeof c.arguments[0] === 'string' && c.arguments[0].includes('[F208 KD-9]'),
      );
      assert.equal(kd9Calls.length, 0, 'runtime cat must not trigger KD-9 dossier drift warning');
    } finally {
      warnFn.mock.restore();
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('buildStaticIdentity roster excludes self', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const opusRoster = buildStaticIdentity('opus');
    // Self (opus) should not appear in the roster table rows
    // The roster rows start after the header, each begins with "|"
    const rosterSection = opusRoster.split('## 队友名册')[1];
    assert.ok(rosterSection, 'Roster section should exist');
    assert.ok(!rosterSection.includes('| 布偶猫/宪宪'), 'Opus default should not list itself');
  });

  test('roster hydrates an explicit dossier fixture, keeps per-cat pronouns out, and falls back without that installation', async (t) => {
    await withFreshRuntimeRegistry(async () => {
      const { buildTeammateRoster } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
      const { writeDossierFixture } = await import('./helpers/dossier-fixture.js');
      const root = mkdtempSync(join(tmpdir(), 'api-roster-dossier-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      writeDossierFixture(root);
      const roster = buildTeammateRoster('codex', root);
      // M130: pronouns are stated once for the household (family baseline `*`), never per row.
      assert.doesNotMatch(roster, /（戊）/);
      assert.match(roster, /fixture-roster-canary/);
      assert.doesNotMatch(buildTeammateRoster('codex', join(root, 'absent')), /fixture-roster-canary/);
    });
  });

  test('buildTeammateRoster renders dossier family baseline lines above the table and skips blank families', async (t) => {
    await withFreshRuntimeRegistry(async () => {
      const { buildTeammateRoster } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
      const { writeDossierFixture } = await import('./helpers/dossier-fixture.js');
      const { readFileSync, writeFileSync } = await import('node:fs');
      const root = mkdtempSync(join(tmpdir(), 'spb-family-baselines-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      writeDossierFixture(root);
      const baselineRoster = buildTeammateRoster('codex', root);
      const dossierPath = join(root, 'docs/team/cat-dossier.md');
      writeFileSync(
        dossierPath,
        `${readFileSync(dossierPath, 'utf8')}
\`\`\`yaml
# structured-family-baselines
families:
  - id: "ragdoll"
    label: "布偶猫"
    baseline: "占位：布偶猫家族底色"
  - id: "siamese"
    label: "暹罗猫"
    baseline: ""
\`\`\`
`,
      );
      const nextRoster = buildTeammateRoster('codex', root);
      assert.ok(
        baselineRoster?.startsWith('## 队友名册\n| 猫猫 | @mention · 当前模型 | 擅长 | 注意 |'),
        'empty family baselines must keep heading-to-table bytes unchanged',
      );
      assert.ok(
        nextRoster?.includes(
          '## 队友名册\n- 布偶猫：占位：布偶猫家族底色\n\n| 猫猫 | @mention · 当前模型 | 擅长 | 注意 |',
        ),
        'configured family baseline list must be separated from the GFM table by a blank line',
      );
      assert.doesNotMatch(nextRoster ?? '', /^- 暹罗猫：/m);
      const tableHeader = '| 猫猫 | @mention · 当前模型 | 擅长 | 注意 |';
      assert.equal(
        nextRoster?.slice(nextRoster.indexOf(tableHeader)),
        baselineRoster?.slice(baselineRoster.indexOf(tableHeader)),
      );
    });
  });

  test('buildStaticIdentity roster uses teamStrengths from config', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const identity = buildStaticIdentity('opus');
      // gpt52 keeps teamStrengths and has no explicit caution override in current config.
      assert.ok(identity.includes('架构思考'), 'Should include gpt52 teamStrengths');
      assert.ok(identity.includes('| 缅因猫/砚砚（GPT-5.4） |') || identity.includes('| 缅因猫/砚砚 |'));
      // gemini has caution about no coding
      assert.ok(identity.includes('禁止写代码'), 'Should include gemini caution');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('buildStaticIdentity roster: Sonnet does not inherit Opus cost caution (R1 null override)', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const identity = buildStaticIdentity('codex');
      const rosterSection = identity.split('## 队友名册')[1];
      assert.ok(rosterSection, 'Roster section should exist');
      // Find the Sonnet row
      const sonnetRow = rosterSection.split('\n').find((line) => line.includes('Sonnet'));
      assert.ok(sonnetRow, 'Should have a Sonnet row');
      // null still masks the breed caution; Sonnet's own dossier may supply its routing note.
      assert.ok(!sonnetRow.includes('额度消耗大'), 'Sonnet should not inherit Opus cost caution');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('buildStaticIdentity roster size with full runtime config stays under 4700 chars after Magic Words growth', async () => {
    await withFreshRuntimeRegistry(async () => {
      const { buildSystemPrompt } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
      const prompt = buildSystemPrompt({
        catId: 'opus',
        mode: 'serial',
        chainIndex: 1,
        chainTotal: 3,
        teammates: ['codex', 'gemini'],
        mcpAvailable: true,
        promptTags: ['critique'],
      });
      assertWithinFullRuntimePromptBudget(prompt);
    });
  });

  test('F167 Phase R: terminal cross-thread hint closes the chain instead of asking for ACK', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
      threadId: 'thread-target',
      crossThreadReplyHint: {
        sourceThreadId: 'thread-source',
        senderCatId: 'codex',
        coordination: { id: 'coord-test', phase: 'terminal', hop: 2 },
      },
    });
    assert.ok(ctx.includes('coord-test'));
    assert.ok(ctx.includes('terminal Release'));
    assert.ok(ctx.includes('不要发送“收到/谢谢” ACK'));
    assert.ok(ctx.includes('继续原任务'));
    const { getCoCreatorConfig } = await import('../dist/config/cat-config-loader.js');
    assert.ok(ctx.includes(`无需 ${getCoCreatorConfig().mentionPatterns[0]}`));
    assert.ok(!ctx.includes('回复请用 cross_post_message'));
  });

  test('buildInvocationContext returns teammates when present', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'serial',
      chainIndex: 1,
      chainTotal: 2,
      teammates: ['codex'],
      mcpAvailable: false,
    });
    assert.ok(ctx.includes('你的队友'), 'Should list teammates');
    assert.ok(ctx.includes('缅因猫'), 'Should mention codex by display name');
    assert.ok(ctx.includes('1/2'), 'Should show chain position');
  });

  test('F193 AC-B2: buildInvocationContext renders crossThreadReplyHint when present', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
      threadId: 'thread-target',
      crossThreadReplyHint: {
        sourceThreadId: 'thread_source_full_id_12345',
        senderCatId: 'codex',
      },
    });
    // Full sourceThreadId (NOT truncated to 8 chars)
    assert.ok(
      ctx.includes('thread_source_full_id_12345'),
      'reply hint must include FULL source thread id (not truncated)',
    );
    // Sender cat handle
    assert.ok(ctx.includes('codex'), 'reply hint must include sender catId');
    // Tool name guidance
    assert.ok(ctx.includes('cross_post_message'), 'reply hint must direct user to cross_post_message tool');
  });

  test('F193 AC-B2 boundary: buildInvocationContext omits reply hint when not provided', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    // No reply hint section when crossThreadReplyHint absent (e.g. agent-key path,
    // same-thread post, no trigger message — see KD-1 boundary).
    assert.ok(
      !ctx.match(/cross_post_message\([^)]*threadId/),
      'no reply hint section when crossThreadReplyHint absent',
    );
  });

  test('buildInvocationContext omits teammate listing when empty', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!ctx.includes('你的队友'), 'Should not list teammates');
    assert.ok(ctx.includes('独立回答'), 'Should indicate independent mode');
  });

  test('buildInvocationContext injects A2A exit check when enabled (non-parallel)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    // F064 球权模型: A2A 出口检查 → A2A 球权检查
    assert.ok(ctx.includes('A2A 球权检查'), 'Should include A2A ball-ownership check hint');
    assert.ok(ctx.includes('句中无效'), 'Should teach inline @ is invalid for routing');
  });

  test('buildInvocationContext omits repeated A2A long anchors when native L0 is injected', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
      nativeL0Injected: true,
    });
    assert.ok(!ctx.includes('A2A 球权检查'), 'native L0 already carries A2A ball-ownership rules');
    assert.ok(!ctx.includes('下一棒传球决策树'), 'native L0 already carries the full baton decision tree');
    assert.ok(ctx.includes('当前模式：独立回答'), 'dynamic invocation mode should still be injected');
    assert.ok(ctx.includes('你的队友'), 'dynamic teammate context should still be injected');
  });

  test('F167-F AC-F1: teammate roster surfaces resolved model per cat (handle/model 解绑)', async () => {
    // KD-21: handle = identity constant; model = runtime-resolved metadata.
    // Sender must see {@mention} + defaultModel aligned —防止"云端 codex (bot)"
    // 被投射成本地 @codex / @gpt52 的 cargo-cult 盲区 (opus-47 事故)。
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      const prompt = buildStaticIdentity('opus');
      // Cloud Codex P2 fix: don't hardcode model strings — production resolves
      // via getCatModel (env CAT_{CATID}_MODEL → registry → defaults), so a legitimate
      // env override would make hardcoded assertions fail. Assert structural presence
      // instead: "@mention · <something>" adjacency for each roster row.
      assert.match(prompt, /@codex\s*·\s*\S+/, 'codex row must show "@codex · <model>" adjacency');
      assert.match(prompt, /@gpt52\s*·\s*\S+/, 'gpt52 row must show "@gpt52 · <model>" adjacency');
      assert.match(prompt, /@gemini\s*·\s*\S+/, 'gemini row must show "@gemini · <model>" adjacency');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('F167-E: teammate roster surfaces restrictions (硬限制) for teammates with them', async () => {
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      const prompt = buildStaticIdentity('opus');
      assert.match(prompt, /队友名册/, 'must include 队友名册 section');
      assert.match(prompt, /禁止写代码/, 'teammate roster must surface gemini restrictions');
      assert.match(prompt, /硬限制/, 'restrictions must carry a visible marker distinct from narrative caution');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('F167-E: cat sees its own restrictions in self identity (self-awareness)', async () => {
    // gemini's own prompt must include its hard restrictions so it can
    // recognize illegitimate @-mentions and push back, without relying on harness gate.
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      const prompt = buildStaticIdentity('gemini');
      assert.match(prompt, /你的硬限制/, 'gemini own prompt must declare its restrictions');
      assert.match(prompt, /禁止写代码/, 'gemini own prompt must name the 禁止写代码 ban');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('F167-E: cat without restrictions has NO self-restrictions block', async () => {
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      const prompt = buildStaticIdentity('opus');
      // opus has no restrictions → 自我介绍里不应该出现 "你的硬限制"
      assert.doesNotMatch(prompt, /你的硬限制/, 'opus own prompt must not declare restrictions it does not have');
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('F167-E: teammate roster omits restrictions marker for teammates without them', async () => {
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      const prompt = buildStaticIdentity('opus');
      const rosterLines = prompt.split('\n').filter((l) => l.trim().startsWith('|'));
      const geminiLine = rosterLines.find((l) => /@gemini|@烁烁|@暹罗/.test(l));
      const codexLine = rosterLines.find((l) => /@codex/.test(l));
      assert.ok(geminiLine && /硬限制/.test(geminiLine), `gemini row must include 硬限制; got: ${geminiLine}`);
      assert.ok(
        codexLine && !/硬限制/.test(codexLine),
        `codex row (no restrictions) must NOT include 硬限制; got: ${codexLine}`,
      );
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('teammate roster keeps a variant cat nickname next to its variant label', async () => {
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }
      const prompt = buildStaticIdentity('opus');
      const rosterLines = prompt.split('\n').filter((l) => l.trim().startsWith('|'));
      const glmLine = rosterLines.find((l) => l.includes('@glm52'));
      assert.match(glmLine ?? '', /^\| 狸花猫 GLM-5\.2\/小狸花 \|/, `got: ${glmLine}`);
      const sonnetLine = rosterLines.find((l) => l.includes('@sonnet'));
      assert.match(sonnetLine ?? '', /^\| 布偶猫 Sonnet\/宪宪 \|/, `family row is self here; got: ${sonnetLine}`);
      const geminiVariantLine = rosterLines.find((l) => l.includes('@gemini38'));
      assert.match(geminiVariantLine ?? '', /^\| 暹罗猫 Gemini 3\.8 Flash \|/, `got: ${geminiVariantLine}`);
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  test('F167-F AC-F10: AGENTS.md / CLAUDE.md have no hardcoded "@x = model-y" bindings', async () => {
    // KD-21 invariant: handle/model must stay decoupled in static docs. If someone
    // re-introduces "@codex（model=gpt-5.3-codex）" style hardcoding, this test traps it.
    const fs = await import('node:fs');
    const { readFileSync } = fs;
    const path = await import('node:path');
    const { dirname: dirFn, join } = path;
    const { fileURLToPath: fromUrl } = await import('node:url');
    const here = dirFn(fromUrl(import.meta.url));
    const repoRoot = resolve(here, '../../..');
    const readFlat = (name) => readFileSync(join(repoRoot, name), 'utf8');
    for (const fname of ['AGENTS.md', 'CLAUDE.md']) {
      const text = readFlat(fname);
      // KD-21 regression guard (cloud Codex round-4 broadening): detect ANY
      // static `@handle ... model=X` binding regardless of quoting style, model
      // family, or handle charset. Covers:
      //   - `@codex (model=`gpt-5.5`)`  — backticked
      //   - `@codex (model=gpt-5.5)`    — unquoted (round-4 gap)
      //   - `@codex (model="foo")`      — double-quoted
      //   - `@opus-45` / `@缅因猫`      — non-\w handles
      // @handle = `@` + non-whitespace/comma/open-paren chars.
      // model value = any non-whitespace (accepts quoted + unquoted).
      assert.doesNotMatch(
        text,
        /@[^\s,(（]+[^\n]{0,30}model=\S+/i,
        `${fname} must not hardcode "@xxx (model=anything)" — use runtime catalog truth source`,
      );
    }
  });

  test('F167-F AC-F7/F8: A2A section has inline-@ bad examples (URL / list / quote) and pre-send self-check', async () => {
    // KD-22: @ 行首 rule is protocol constant but model forgets in narrative context
    // (URL prefix "+@reviewer:", list bullet "- @cat:", quote "> @cat said..."等).
    // prompt 首轮教学要给具体视觉反例 + 发前自检问。
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('opus');
    // Existing 反例 "行中 @sonnet" 要保留，新增 URL / 列表 / quote 反例。
    assert.match(
      prompt,
      /URL|列表|quote|引用|前缀/i,
      'must show URL / list / quote / 前缀 scenarios as inline-@ traps',
    );
    // 发前自检问
    assert.match(
      prompt,
      /发前自检|我的 @.*都在行首|发出前扫/,
      'must include a pre-send self-check question about inline @',
    );
  });

  test('F167-F AC-F6: trailing anchor lists 外部 identity as hold_ball scenarios (not @-eligible)', async () => {
    // KD-21: external identities (GitHub bot / CI / webhook) are NOT in roster.
    // Trailing anchor option 2 (hold_ball) must name these explicitly so the
    // model doesn't cargo-cult-project "云端 codex" onto local @codex / @gpt52.
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    // Hold_ball row must explicitly name external identities to prevent cargo-cult to @local-proxy.
    assert.match(
      ctx,
      /云端\s*codex|GitHub\s*(?:bot|Actions|review)|PR\s*check|CI/i,
      'trailing anchor hold_ball line must list 云端 codex / GitHub bot / CI as examples',
    );
    // And should warn not to @ local proxy for external identity.
    assert.match(
      ctx,
      /外部\s*identity|外部条件|不在\s*roster|不可\s*@/,
      'must state that external identities are not in roster / not @-eligible',
    );
  });

  test('F167-D2: trailing anchor uses decision-tree ordering (not flat three-choice)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    // Decision-tree structure: ask "who can do next?" first, then numbered answers.
    assert.match(ctx, /(先问|谁能).*下一步|下一棒/, 'trailing anchor must ask "who can do next" first');
    // 1. another cat can do
    assert.match(ctx, /1\..*另一只猫.*@句柄/s, 'option 1 = another cat via @handle');
    // 2. external condition
    assert.match(ctx, /2\..*外部条件|hold_ball/, 'option 2 = external wait via hold_ball');
    // 3. only co-creator (three hard conditions)
    assert.match(ctx, /3\..*co-creator|@co-creator|@co-creator/, 'option 3 = co-creator reserved for hard conditions');
  });

  test('F167-L AC-L2: trailing anchor option 2 distinguishes polling (2a) vs event-driven (2b) modes', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    assert.match(ctx, /2a.*轮询|2a.*poll/i, 'option 2a = polling mode for no-callback scenarios');
    assert.match(ctx, /2b.*事件驱动|2b.*event/i, 'option 2b = event-driven mode when callback covers');
    assert.match(ctx, /KD-27/, 'must reference KD-27 decision');
    // P1 regression guard: option 2 top-level must say "等外部条件" not "调用 hold_ball"
    assert.match(
      ctx,
      /2\.\s*等外部条件/m,
      'option 2 top-level starts with "等外部条件" (regression: old format had "调用 hold_ball")',
    );
    assert.match(ctx, /2a.*hold_ball|2a.*cat_cafe_hold_ball/i, 'only 2a mentions calling hold_ball');
    assert.match(ctx, /2b.*不调用|2b.*不续约|2b.*禁止.*hold_ball/i, '2b explicitly forbids hold_ball');
    // R3 regression: closing line must not equate "选项 2" with "(hold_ball)"
    assert.doesNotMatch(
      ctx,
      /选项\s*2\s*（hold_ball）|选项\s*2\s*\(hold_ball\)/i,
      'closing line must not equate option 2 with hold_ball',
    );
  });

  test('F167-D2: trailing anchor names the three hard conditions for @co-creator', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    assert.match(ctx, /不可逆/, 'hard condition 1: irreversible operation');
    assert.match(ctx, /愿景|feat|VISION/, 'hard condition 2: vision-level decision');
    assert.match(ctx, /僵局|冲突/, 'hard condition 3: cross-cat deadlock');
  });

  test('F167-D2: trailing anchor warns against 反问式 ping (soft @co-creator)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    // Must call out the anti-pattern and show "要不要/吗？" pattern
    assert.match(ctx, /反问式|软性|要不要|吗？/, 'must warn about soft @ / reflexive ping');
  });

  test('buildInvocationContext does not inject A2A exit check in parallel mode', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'parallel',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    assert.ok(!ctx.includes('A2A 球权检查'), 'Parallel mode should not encourage @mention chaining');
  });

  // F167 L2 AC-A6: parallel 模式明确告知 @句柄 无路由语义
  test('buildInvocationContext injects parallel-mode no-mention hint in parallel mode', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'parallel',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    assert.ok(ctx.includes('并行模式'), 'parallel mode prompt should mention 并行模式');
    assert.ok(ctx.includes('无路由语义'), 'parallel mode should say @句柄 无路由语义');
  });

  test('buildInvocationContext does NOT inject parallel-mode no-mention hint in serial/independent mode', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
    });
    assert.ok(!ctx.includes('无路由语义'), 'non-parallel mode should not inject parallel hint');
  });

  test('buildInvocationContext injects mention routing feedback when provided', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: false,
      a2aEnabled: true,
      mentionRoutingFeedback: {
        sourceTimestamp: Date.now(),
        items: [{ targetCatId: 'opus', reason: 'no_action' }],
      },
    });
    assert.ok(ctx.includes('[路由提醒]'), 'Should include routing feedback banner');
    assert.ok(ctx.includes('@opus'), 'Should mention the target cat');
  });

  test('void hold feedback is a factual wait reconciliation rather than a self-mention routing instruction', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: true,
      mentionRoutingFeedback: { sourceTimestamp: Date.now(), items: [{ targetCatId: 'codex', reason: 'void_hold' }] },
    });
    assert.match(ctx, /等待对账/);
    assert.doesNotMatch(ctx, /上次你提到了.*@codex/);
    assert.doesNotMatch(ctx, /请.*hold_ball/);
  });

  test('an owner ask without a mention is reported as mailbox delivery plus the decision funnel', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: ['opus'],
      mcpAvailable: true,
      mentionRoutingFeedback: {
        sourceTimestamp: Date.now(),
        items: [{ targetCatId: 'codex', reason: 'owner_ask_unaddressed' }],
      },
    });
    assert.match(ctx, /小信箱/);
    assert.match(ctx, /决策漏斗/);
    assert.doesNotMatch(ctx, /上次你提到了.*@codex/);
  });

  test('buildInvocationContext does not contain static identity or MCP tools', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    // Static identity content should NOT be in invocation context
    assert.ok(!ctx.includes('Anthropic'), 'Should not contain provider');
    assert.ok(!ctx.includes('## 协作'), 'Should not contain collaboration guide');
    // MCP tools moved to static identity (session-level, not per-message)
    assert.ok(!ctx.includes('cat_cafe_post_message'), 'MCP tools should be in static identity, not invocation context');
    // co-creator reference also moved to static identity
    assert.ok(!ctx.includes('co-creator是真人用户'), 'co-creator reference should be in static identity');
  });

  test('buildStaticIdentity includes MCP tools when mcpAvailable', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const identity = buildStaticIdentity('opus', { mcpAvailable: true });
    assert.ok(identity.includes('cat_cafe_post_message'), 'Should contain MCP tools when mcpAvailable');
    assert.ok(identity.includes('cat_cafe_get_thread_context'), 'Should contain thread context tool');
  });

  test('buildStaticIdentity omits MCP tools when mcpAvailable is false', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const identity = buildStaticIdentity('opus');
    assert.ok(!identity.includes('cat_cafe_post_message'), 'Should not contain MCP tools without mcpAvailable');
  });

  test('buildStaticIdentity does NOT include mcpCallbackInstructions (non-Claude stays per-message)', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    // Non-Claude cats use per-message injection for HTTP callback instructions
    // because their systemPrompt lives in session history and may be lost on compression.
    // Only Claude's MCP_TOOLS_SECTION goes in staticIdentity (survives compression via --append-system-prompt).
    const identity = buildStaticIdentity('codex');
    assert.ok(!identity.includes('cat_cafe_post_message'), 'Codex should not have MCP tools in static identity');
    assert.ok(!identity.includes('HTTP 回调'), 'Codex should not have callback instructions in static identity');
  });

  test('buildStaticIdentity includes co-creator reference', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const identity = buildStaticIdentity('opus');
    assert.ok(identity.includes('co-creator'), 'Should contain co-creator reference in static identity');
  });

  test('buildStaticIdentity includes configured co-creator name and mention handles', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const identity = buildStaticIdentity('opus');
    // Config resolution: cat-template.json (base) + .cat-cafe/cat-catalog.json (overlay).
    // Template has coCreator.name="You", catalog may override to deployment-specific name.
    // Test structural invariants that hold regardless of deployment config:
    assert.ok(identity.includes('co-creator'), 'Should include co-creator (always in operator line)');
    assert.ok(identity.includes('行首'), 'Should teach line-start rule for owner mentions');
    // operator line: "{name}（co-creator/operator）…行首写 `@handle` / `@handle2`。"
    assert.ok(/重要决策由.+拍板/.test(identity), 'Should include decision authority line');
    assert.ok(
      /行首写\s+`@\S+`/.test(identity),
      'operator line should contain backtick-wrapped mention handle after 行首写',
    );
  });

  test('buildSystemPrompt does not inject legacy reviewer recommendations', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: true,
    });
    assert.ok(!prompt.includes('## 你当前的 Reviewers'), 'Reviewer choice belongs to risk routing and dossier');
  });

  test('invocation builder never describes historical participant activity as recent speech', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'serial',
      chainIndex: 1,
      chainTotal: 2,
      teammates: ['opus'],
      mcpAvailable: false,
      // Legacy callers may still carry this obsolete field; it has no prompt consumer.
      activeParticipants: [{ catId: 'opus', lastMessageAt: Date.now() - 3 * 86400000, messageCount: 1 }],
    });
    assert.doesNotMatch(ctx, /最近发言/);
  });

  test('buildSystemPrompt size with all runtime identity sections stays under full runtime prompt budget after Magic Words + runtime prompt growth', async () => {
    await withFreshRuntimeRegistry(async () => {
      const build = await getBuilder();
      const prompt = build({
        catId: 'opus',
        mode: 'serial',
        chainIndex: 1,
        chainTotal: 3,
        teammates: ['codex', 'gemini'],
        mcpAvailable: true,
        promptTags: ['critique'],
        activeParticipants: [
          { catId: 'codex', lastMessageAt: Date.now(), messageCount: 5 },
          { catId: 'opus', lastMessageAt: Date.now() - 1000, messageCount: 3 },
        ],
      });
      assertWithinFullRuntimePromptBudget(prompt);
    });
  });

  // --- F042: pinned identity constant + direct-message reply target ---

  test('buildInvocationContext includes pinned Identity line with handle + model', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.match(ctx, /^Identity:/m);
    assert.ok(ctx.includes('@codex'));
    assert.ok(ctx.includes('model='), 'Identity line should include model=');
  });

  test('buildInvocationContext Identity line uses resolved runtime model override', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');

    const prev = process.env.CAT_CODEX_MODEL;
    process.env.CAT_CODEX_MODEL = 'gpt-5.9-codex-test';
    try {
      const ctx = buildInvocationContext({
        catId: 'codex',
        mode: 'independent',
        teammates: [],
        mcpAvailable: false,
      });
      assert.ok(
        ctx.includes('model=gpt-5.9-codex-test'),
        'Identity line should use runtime-resolved model from env override',
      );
    } finally {
      if (prev === undefined) {
        delete process.env.CAT_CODEX_MODEL;
      } else {
        process.env.CAT_CODEX_MODEL = prev;
      }
    }
  });

  test('buildInvocationContext includes Direct message reply target + sender model (F167 anti-spoofing)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      directMessageFrom: 'opus',
    });
    assert.match(ctx, /^Direct message from 布偶猫\(opus\)/m);
    assert.ok(ctx.includes('reply to 布偶猫(opus)'));
    assert.ok(!ctx.includes('Direct message from @opus'));
    // F167 anti-spoofing: handoff must carry sender model marker explicitly
    assert.ok(ctx.includes('[model='), 'handoff must include sender model marker');
  });

  // F167 P2 (cloud review 2026-04-18): sender model must also honor runtime env override,
  // not just static config. Asymmetric resolution (self=runtime, other=static) weakens
  // identity disambiguation when the sender's model is overridden at runtime.
  test('buildInvocationContext handoff sender model respects CAT_<ID>_MODEL env override', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');

    const prev = process.env.CAT_OPUS_MODEL;
    process.env.CAT_OPUS_MODEL = 'claude-opus-runtime-override';
    try {
      const ctx = buildInvocationContext({
        catId: 'codex',
        mode: 'independent',
        teammates: [],
        mcpAvailable: false,
        directMessageFrom: 'opus',
      });
      assert.ok(
        ctx.includes('[model=claude-opus-runtime-override]'),
        'sender [model=...] must use runtime-resolved model, not static defaultModel',
      );
    } finally {
      if (prev === undefined) {
        delete process.env.CAT_OPUS_MODEL;
      } else {
        process.env.CAT_OPUS_MODEL = prev;
      }
    }
  });

  test('buildInvocationContext supports runtime variant cat IDs (gpt52)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const ctx = buildInvocationContext({
        catId: 'gpt52',
        mode: 'independent',
        teammates: [],
        mcpAvailable: false,
        directMessageFrom: 'codex',
      });
      assert.match(ctx, /^Identity:/m);
      assert.ok(ctx.includes('@gpt52'));
      assert.match(ctx, /^Direct message from 缅因猫\(codex\)/m);
      assert.ok(ctx.includes('reply to 缅因猫(codex)'));
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  // F167 identity anti-spoofing: same-breed variant handoff must disambiguate model
  // (Uses opus-45 which is in cat-template.json. Equivalent logic applies to opus-47.)
  test('buildInvocationContext injects same-breed anti-spoofing line when opus-45 receives from opus', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const ctx = buildInvocationContext({
        catId: 'opus-45',
        mode: 'independent',
        teammates: [],
        mcpAvailable: false,
        directMessageFrom: 'opus',
      });
      // variant label embedded in self-identity (handle-free label path now carries it)
      assert.match(ctx, /^Identity:.*opus-45/m);
      // same-breed sender shows up with model marker (anti-spoofing: explicit model differentiation)
      assert.ok(ctx.includes('model=claude-opus-4-6'), 'sender model must be claude-opus-4-6');
      // anti-spoofing notice must fire (same displayName 布偶猫, different catId)
      assert.ok(
        ctx.includes('同族分身') || ctx.includes('不是你'),
        'same-breed handoff must inject anti-spoofing notice',
      );
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  // F167: cross-breed handoff should NOT inject anti-spoofing (false positive guard)
  test('buildInvocationContext does NOT inject anti-spoofing for cross-breed handoff', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      directMessageFrom: 'codex',
    });
    // model marker present (useful context)
    assert.ok(ctx.includes('model='), 'handoff should carry model marker');
    // but no anti-spoofing line — different breed = no identity confusion
    assert.ok(!ctx.includes('同族分身'), 'cross-breed handoff must NOT inject 同族分身 notice');
  });

  // F167: variant label appears in handle-free label for peers with variantLabel
  test('formatHandleFreeLabel includes variantLabel (via ping-pong warning path)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');

    const originalConfigs = catRegistry.getAllConfigs();
    catRegistry.reset();
    try {
      const runtimeConfigs = toAllCatConfigs(loadCatConfig(CAT_TEMPLATE_PATH));
      for (const [id, config] of Object.entries(runtimeConfigs)) {
        catRegistry.register(id, config);
      }

      const ctx = buildInvocationContext({
        catId: 'opus',
        mode: 'serial',
        chainIndex: 2,
        chainTotal: 3,
        teammates: [],
        mcpAvailable: false,
        pingPongWarning: { pairedWith: 'opus-45', count: 2 },
      });
      // variant label must show in ping-pong paired-with label
      assert.ok(
        ctx.includes('Opus 4.5'),
        'ping-pong warning must include variantLabel (Opus 4.5) to disambiguate from other opus variants',
      );
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  // --- F042: Thread routingPolicy hint tests ---

  test('buildInvocationContext injects routing policy summary line when present', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      routingPolicy: {
        v: 1,
        scopes: {
          review: { avoidCats: ['opus'], reason: 'budget' },
          architecture: { preferCats: ['opus'] },
        },
      },
    });
    assert.match(ctx, /Routing:.*review.*avoid.*@opus(?!-)/, 'Should include review avoid @opus');
    assert.match(ctx, /Routing:.*architecture.*prefer.*@opus(?!-)/, 'Should include architecture prefer @opus');
  });

  test('buildInvocationContext sanitizes routing reason and tolerates malformed lists', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      routingPolicy: {
        v: 1,
        scopes: {
          review: {
            avoidCats: 'opus',
            preferCats: { bad: true },
            reason: 'budget\ninject',
          },
        },
      },
    });
    assert.ok(ctx.includes('Routing: review'), 'Should still render routing line');
    assert.ok(ctx.includes('(budget inject)'), 'Should sanitize newline in reason');
    assert.ok(!ctx.includes('budget\ninject'), 'Should not allow multiline reason injection');
  });

  // --- F073 P4: SOP stage hint injection ---

  test('buildInvocationContext injects SOP stage hint when sopStageHint provided', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      sopStageHint: {
        stage: 'impl',
        suggestedSkill: 'tdd',
        suggestedSkillSource: 'override',
        featureId: 'F073',
      },
    });
    assert.ok(ctx.includes('SOP'), 'Should contain SOP label');
    assert.ok(ctx.includes('impl'), 'Should contain current stage');
    assert.ok(ctx.includes('tdd'), 'Should contain suggested skill');
    assert.ok(ctx.includes('override'), 'Should contain suggested skill source');
    assert.ok(ctx.includes('F073'), 'Should contain feature ID');
  });

  test('guide prompt emits offered transition only for a brand-new guide match', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-guide',
      guideCandidate: {
        id: 'add-member',
        name: '添加成员',
        estimatedTime: '3min',
        status: 'offered',
        isNewOffer: true,
      },
    });

    assert.ok(ctx.includes('Guide Matched'), 'new match should emit offer card instructions');
    assert.ok(ctx.includes('status="offered"'), 'new match should persist offered transition exactly once');
  });

  test('guide prompt does not re-send offered transition after the guide is already offered', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-guide',
      guideCandidate: {
        id: 'add-member',
        name: '添加成员',
        estimatedTime: '3min',
        status: 'offered',
        isNewOffer: false,
      },
    });

    assert.ok(ctx.includes('Guide Pending'), 'existing offered guide should become a stable pending reminder');
    assert.ok(!ctx.includes('status="offered"'), 'existing offered guide must not re-send offered transition');
    assert.ok(!ctx.includes('cat_cafe_create_rich_block'), 'existing offered guide must not repeat the offer card');
  });

  test('guide preview from offered state advances to awaiting_choice once', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-guide',
      guideCandidate: {
        id: 'add-member',
        name: '添加成员',
        estimatedTime: '3min',
        status: 'offered',
        userSelection: '步骤概览',
      },
    });

    assert.ok(ctx.includes('Guide Selection'), 'preview branch should still activate from offered state');
    assert.ok(
      ctx.includes('status="awaiting_choice"'),
      'first preview should advance the guide to awaiting_choice before resolving steps',
    );
  });

  test('guide preview from awaiting_choice does not re-send awaiting_choice transition', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-guide',
      guideCandidate: {
        id: 'add-member',
        name: '添加成员',
        estimatedTime: '3min',
        status: 'awaiting_choice',
        userSelection: '步骤概览',
      },
    });

    assert.ok(ctx.includes('Guide Selection'), 'preview branch should remain available after awaiting_choice');
    assert.ok(ctx.includes('步骤概览回复用户'), 'repeated preview should still present inline step tips');
    assert.ok(
      !ctx.includes('status="awaiting_choice"'),
      'repeated preview must not emit an awaiting_choice -> awaiting_choice self-transition',
    );
  });

  test('buildInvocationContext omits SOP hint when sopStageHint absent', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!ctx.includes('SOP:'), 'Should not contain SOP line when no hint');
  });

  test('buildInvocationContext SOP hint includes definition-sourced skill', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      sopStageHint: {
        stage: 'impl',
        suggestedSkill: 'writing-plans',
        suggestedSkillSource: 'definition',
        featureId: 'F080',
      },
    });
    assert.ok(ctx.includes('SOP'), 'Should contain SOP label');
    assert.ok(ctx.includes('impl'), 'Should contain stage');
    assert.ok(ctx.includes('writing-plans'), 'Should contain definition skill');
    assert.ok(ctx.includes('definition'), 'Should contain source');
    assert.ok(ctx.includes('F080'), 'Should contain feature ID');
  });

  test('buildSystemPrompt size stays under full runtime prompt budget with SOP hint', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'serial',
      chainIndex: 1,
      chainTotal: 3,
      teammates: ['codex', 'gemini'],
      mcpAvailable: true,
      promptTags: ['critique'],
      activeParticipants: [{ catId: 'codex', lastMessageAt: Date.now(), messageCount: 5 }],
      sopStageHint: {
        stage: 'quality_gate',
        suggestedSkill: 'quality-gate',
        featureId: 'F073',
      },
    });
    assertWithinFullRuntimePromptBudget(prompt);
  });

  // --- F092: Voice Mode prompt injection ---

  test('buildInvocationContext includes voice mode instructions when voiceMode=true', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      voiceMode: true,
    });
    assert.ok(ctx.includes('Voice Mode ON'), 'Should include voice mode header');
    assert.ok(ctx.includes('audio rich block'), 'Should mention audio rich block');
  });

  test('buildInvocationContext omits voice mode instructions when voiceMode absent', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!ctx.includes('Voice Mode ON'), 'Should not include voice mode header');
  });

  test('buildSystemPrompt size stays under full runtime prompt budget with voice mode + SOP hint', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'serial',
      chainIndex: 1,
      chainTotal: 3,
      teammates: ['codex', 'gemini'],
      mcpAvailable: true,
      promptTags: ['critique'],
      activeParticipants: [{ catId: 'codex', lastMessageAt: Date.now(), messageCount: 5 }],
      sopStageHint: {
        stage: 'quality_gate',
        suggestedSkill: 'quality-gate',
        featureId: 'F073',
      },
      voiceMode: true,
    });
    assertWithinFullRuntimePromptBudget(prompt);
  });

  test('buildInvocationContext injects bootcamp mode when bootcampState provided', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      bootcampState: {
        v: 1,
        phase: 'phase-2-env-check',
        leadCat: 'opus',
        startedAt: Date.now(),
      },
    });
    assert.ok(ctx.includes('Bootcamp Mode'), 'Should include bootcamp header');
    assert.ok(ctx.includes('phase-2-env-check'), 'Should include current phase');
    assert.ok(ctx.includes('leadCat=opus'), 'Should include lead cat');
    assert.ok(ctx.includes('bootcamp-guide'), 'Should reference skill');
  });

  test('buildInvocationContext injects threadId in bootcamp mode', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread_abc123',
      bootcampState: {
        v: 1,
        phase: 'phase-1-intro',
        startedAt: Date.now(),
      },
    });
    assert.ok(ctx.includes('thread=thread_abc123'), 'Should include threadId in bootcamp line');
  });

  test('buildInvocationContext omits bootcamp when bootcampState absent', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const ctx = buildInvocationContext({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!ctx.includes('Bootcamp Mode'), 'Should not include bootcamp header');
  });

  test('maine-coon prompt uses risk-based review and a separate creative draft', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('codex');
    assert.ok(prompt.includes('先判断要不要独立 review'));
    assert.ok(prompt.includes('一只非作者的常规 reviewer'));
    assert.ok(prompt.includes('动手前先请「创作位」出稿'));
    assert.ok(prompt.includes('做完不再请他逐轮复审'));
    assert.ok(prompt.includes('写进 feature doc 或 Task，不叫醒 owner'));
    assert.ok(!prompt.includes('修完 bug/feature → @布偶猫 请 review'));
  });

  // --- 回归测试：maine-coon prompt 必须包含 A2A 执行纪律 ---

  test('maine-coon prompt keeps execution discipline without blanket silence', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!prompt.includes('静默执行'), 'work must not suppress human-facing progress');
    assert.ok(prompt.includes('声明 = 执行'), 'progress statements must still be backed by action');
    // F064 球权模型: 空气传球 警告并入 "A2A 球权检查" invocation context（矛盾 push back 语义）
    assert.ok(prompt.includes('push back'), 'maine-coon prompt must include push back (phantom handoff guard)');
    assert.ok(prompt.includes('出口一问'), 'maine-coon prompt must include 出口一问');
  });

  test('maine-coon prompt separates A2A routing from human-facing progress', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const codexId = buildStaticIdentity('codex');
    assert.ok(codexId.includes('跨猫路由只在需要对方行动或状态迁移时发送'));
    const sourceRules = readFileSync(
      resolve(dirname(CAT_TEMPLATE_PATH), 'cat-cafe-skills/refs/shared-rules.md'),
      'utf8',
    );
    const progressBoundary = sourceRules.match(/人或队友发起任务，进度都对人可见/)?.[0];
    assert.ok(progressBoundary, 'the source must declare the human progress boundary');
    assert.ok(codexId.includes(progressBoundary));
    assert.ok(codexId.includes('先用本轮正文说明要做什么，再调用工具'));
    assert.ok(codexId.includes('工作中更新关键发现、阻碍与下一步'));
    assert.ok(codexId.includes('进度说明无需 @ 或唤醒队友'));
    assert.ok(!codexId.includes('只发状态迁移消息'));
    assert.ok(codexId.includes('serial/handoff 场景且需要对方行动 → @ 对应猫'));
  });

  test('non-native buildSystemPrompt preserves external wait rule in parallel and non-a2a independent turns', async () => {
    const build = await getBuilder();
    const expectedWaitRule = '等外部条件走 `cat_cafe_hold_ball(...)` 或结构化回调，不把云端 / GitHub bot 投射成本地猫';
    const parallelPrompt = build({
      catId: 'codex',
      mode: 'parallel',
      teammates: ['opus'],
      mcpAvailable: true,
    });
    assert.ok(
      parallelPrompt.includes(expectedWaitRule),
      'non-native parallel turn skips D21 and must keep the external wait rule via S9',
    );
    const nonA2aIndependentPrompt = build({
      catId: 'opus',
      mode: 'independent',
      a2aEnabled: false,
      teammates: ['codex'],
      mcpAvailable: true,
    });
    assert.ok(
      nonA2aIndependentPrompt.includes(expectedWaitRule),
      'non-native independent + a2aEnabled:false turn skips D21 and must keep the external wait rule via S9',
    );
  });

  test('maine-coon and golden-chinchilla preserve notify-before-execute and artifact-in-code discipline', async () => {
    const build = await getBuilder();
    const mainePrompt = build({
      catId: 'codex',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(
      mainePrompt.includes('若识别到角色不匹配或方向有问题，先通知对方再执行（Rule 0）'),
      'maine-coon must preserve notify-before-execute ordering',
    );
    assert.ok(mainePrompt.includes('中间产物留在代码里'), 'maine-coon must preserve artifact-in-code discipline');
    assert.ok(
      !mainePrompt.includes('进度按共享约定区分'),
      'maine-coon should not duplicate the §3 progress-boundary clause',
    );

    const goldenPrompt = build({
      catId: 'opencode',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(
      goldenPrompt.includes('若识别到角色不匹配或方向有问题，先通知对方再执行（Rule 0）'),
      'golden-chinchilla must preserve notify-before-execute ordering',
    );
  });

  // ─── F129 Pack Block Injection ──────────────────────────────────────

  test('F129: buildStaticIdentity injects all pack blocks', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('opus', {
      mcpAvailable: false,
      packBlocks: {
        packName: 'test-pack',
        guardrailBlock: '## [Pack: test-pack] 硬约束\n- Never trade without risk disclosure',
        defaultsBlock: '## [Pack: test-pack] 默认行为\n- Use formal financial terminology',
        masksBlock: '## [Pack: test-pack] 角色叠加\n- Role: Quantitative Analyst',
        workflowsBlock: '## [Pack: test-pack] 工作流\n- Trigger: /research',
        worldDriverSummary: '## [Pack: test-pack] 世界引擎（只读摘要）\nResolver: hybrid',
      },
    });

    assert.ok(prompt.includes('硬约束'), 'Should inject guardrail block');
    assert.ok(prompt.includes('默认行为'), 'Should inject defaults block');
    assert.ok(prompt.includes('角色叠加'), 'Should inject masks block');
    assert.ok(prompt.includes('工作流'), 'Should inject workflows block');
    assert.ok(prompt.includes('世界引擎'), 'Should inject world driver summary');
  });

  test('F129: pack masks appear after identity, before governance', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('opus', {
      packBlocks: {
        packName: 'test-pack',
        masksBlock: '## PACK_MASK_MARKER',
        guardrailBlock: '## PACK_GUARD_MARKER',
        defaultsBlock: null,
        workflowsBlock: null,
        worldDriverSummary: null,
      },
    });

    const maskPos = prompt.indexOf('PACK_MASK_MARKER');
    const guardPos = prompt.indexOf('PACK_GUARD_MARKER');
    const identityPos = prompt.indexOf('布偶猫');

    assert.ok(maskPos > identityPos, 'Masks should appear after identity');
    assert.ok(guardPos > maskPos, 'Guardrails should appear after masks');
  });

  test('F129: pack guardrails appear after core governance', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('opus', {
      packBlocks: {
        packName: 'test-pack',
        guardrailBlock: '## PACK_GUARD_MARKER',
        defaultsBlock: '## PACK_DEFAULT_MARKER',
        masksBlock: null,
        workflowsBlock: null,
        worldDriverSummary: null,
      },
    });

    const guardPos = prompt.indexOf('PACK_GUARD_MARKER');
    const defaultPos = prompt.indexOf('PACK_DEFAULT_MARKER');
    // Core governance (L0 家规) must come before pack guardrails
    const coreGovPos = prompt.indexOf('家规');

    assert.ok(coreGovPos > -1, 'Core governance (家规) should exist in prompt');
    assert.ok(guardPos > coreGovPos, 'Pack guardrails must come AFTER core governance (KD-9)');
    assert.ok(defaultPos > guardPos, 'Pack defaults must come after pack guardrails');
  });

  test('F129: buildSystemPrompt passes packBlocks through', async () => {
    const { buildSystemPrompt } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildSystemPrompt({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      packBlocks: {
        packName: 'quant-cats',
        guardrailBlock: '## [Pack: quant-cats] 硬约束\n- Risk disclosure required',
        defaultsBlock: '## [Pack: quant-cats] 默认行为\n- Financial terminology',
        masksBlock: '## [Pack: quant-cats] 角色叠加\n- Quantitative Analyst',
        workflowsBlock: null,
        worldDriverSummary: null,
      },
    });

    assert.ok(prompt.includes('硬约束'), 'buildSystemPrompt should include guardrail block');
    assert.ok(prompt.includes('角色叠加'), 'buildSystemPrompt should include masks block');
    assert.ok(prompt.includes('默认行为'), 'buildSystemPrompt should include defaults block');
  });

  test('F129: null/undefined packBlocks produce no pack sections', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const withNull = buildStaticIdentity('opus', { packBlocks: null });
    const withUndef = buildStaticIdentity('opus', {});

    assert.ok(!withNull.includes('角色叠加'), 'null packBlocks should not inject masks');
    assert.ok(!withNull.includes('硬约束'), 'null packBlocks should not inject guardrails');
    assert.ok(!withUndef.includes('角色叠加'), 'undefined packBlocks should not inject masks');
    assert.ok(!withUndef.includes('硬约束'), 'undefined packBlocks should not inject guardrails');
  });

  test('F129: partial packBlocks only inject present fields', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('opus', {
      packBlocks: {
        packName: 'partial-pack',
        guardrailBlock: '## ONLY_GUARDRAILS_HERE',
        defaultsBlock: null,
        masksBlock: null,
        workflowsBlock: null,
        worldDriverSummary: null,
      },
    });

    assert.ok(prompt.includes('ONLY_GUARDRAILS_HERE'), 'Should inject the one present block');
    assert.ok(!prompt.includes('角色叠加'), 'Should not inject null masks');
    assert.ok(!prompt.includes('默认行为'), 'Should not inject null defaults');
  });

  // ── Drift guard: magic words in shared-rules.md ↔ GOVERNANCE_L0_DIGEST ──
  test('GOVERNANCE_L0_DIGEST contains all magic words from shared-rules.md', async () => {
    const { readFileSync } = await import('node:fs');
    const rulesPath = resolve(import.meta.dirname, '../../../cat-cafe-skills/refs/shared-rules.md');
    const rulesText = readFileSync(rulesPath, 'utf8');
    const magicWordPattern = /\|.*?「(.+?)」/g;
    const rulesMagicWords = [...rulesText.matchAll(magicWordPattern)].map((m) => m[1]);
    assert.ok(
      rulesMagicWords.length > 0,
      'Expected current magic-word definitions in shared-rules.md before checking every compiled entry',
    );
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    for (const word of rulesMagicWords) {
      assert.ok(prompt.includes(`「${word}」`), `Missing magic word 「${word}」 in GOVERNANCE_L0_DIGEST`);
    }
  });

  // ── Drift guard: shared-rules.md ↔ GOVERNANCE_L0_DIGEST ──────
  test('GOVERNANCE_L0_DIGEST stays in sync with shared-rules.md world-view headings', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { createHash } = await import('node:crypto');

    const rulesPath = resolve(import.meta.dirname, '../../../cat-cafe-skills/refs/shared-rules.md');
    const rulesText = readFileSync(rulesPath, 'utf8');
    const built = JSON.parse(
      readFileSync(new URL('../dist/domains/cats/services/context/governance-build.json', import.meta.url), 'utf8'),
    );
    const sha256 = (text) => createHash('sha256').update(text).digest('hex');
    assert.equal(built.schemaVersion, 1);
    assert.equal(built.source, 'cat-cafe-skills/refs/shared-rules.md');
    assert.equal(built.sourceSha256, sha256(rulesText), 'governance source changed after build; rebuild the API');
    const { getGovernanceDigest } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = getGovernanceDigest();
    assert.equal(built.compiledSha256, sha256(prompt), 'runtime governance differs from its build projection');
    const headings = [...rulesText.matchAll(/^###\s+([PW]\d)\.\s+(.+)$/gm)];
    assert.equal(headings.length, 13);
    for (const [, key, text] of headings) {
      assert.ok(
        prompt.includes(
          `- **${key}** ${text
            .replace(/\*\*|`/g, '')
            .replace(/\s+/g, ' ')
            .trim()}`,
        ),
      );
    }
  });

  // ── F182 Phase B: Roster invisibility guard ─────────────────────────────────────────────────
  // AC-B1: disabled cat must NOT appear in buildTeammateRoster output (OQ-3 方案C)
  // AC-B2: disabled cat catId/mention must NOT appear in buildStaticIdentity any section
  // AC-B3: NOT changing buildTeammateRoster logic — only adding guard tests

  test('F182 B1: disabled cat (antigravity) does not appear in teammate roster section', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const prompt = buildStaticIdentity('opus');
    // antigravity should not appear in the roster table (| ... | ... |)
    // The roster table rows contain catId or mentionPatterns
    // Whether or not roster section exists, antigravity must not appear
    assert.ok(!prompt.includes('antigravity'), 'disabled cat "antigravity" must not appear in static identity prompt');
  });

  test('F182 B2: disabled cat mention patterns do not appear in any prompt section', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    // Check for opus as subject (antigravity is not opus, so would appear as teammate if not filtered)
    const prompt = buildStaticIdentity('opus');
    // antigravity has mentionPatterns like @antigravity, @孟加拉猫
    assert.ok(!prompt.includes('@antigravity'), 'disabled cat @antigravity mention must not appear');
    // catId should not appear
    assert.ok(!prompt.includes('antigravity'), 'disabled cat catId "antigravity" must not appear in any section');
  });

  test('F182 B1+B2: disabled cat does not appear in buildSystemPrompt output', async () => {
    const build = await getBuilder();
    const prompt = build({
      catId: 'opus',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
    });
    assert.ok(!prompt.includes('antigravity'), 'disabled cat must not appear in full system prompt');
  });

  test('F182 B3: available cats still appear in roster (regression guard)', async () => {
    const { buildStaticIdentity } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    // codex is available — should appear in opus's roster
    const prompt = buildStaticIdentity('opus');
    assert.ok(prompt.includes('codex'), 'available cat @codex must appear in roster');
  });

  // F229: ConciergePromptSection guard tests
  test('F229: buildInvocationContext injects concierge duty section when threadKind=concierge', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const context = {
      catId: 'sonnet',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-concierge-1',
      threadKind: 'concierge',
      conciergeConfig: {
        enabled: true,
        skin: 'ragdoll-v1',
        displayName: '猫猫球',
        personaTone: '温暖、简短、不啰嗦',
        dutyCatProfileId: 'gemini35',
        proactivePolicy: 'quiet-badge',
        muted: false,
      },
    };
    const result = buildInvocationContext(context);
    assert.ok(result.includes('前台岗位'), 'should contain concierge duty marker');
    assert.ok(result.includes('猫猫球'), 'should inject displayName');
    assert.ok(result.includes('温暖、简短、不啰嗦'), 'should inject personaTone');
    assert.ok(result.includes('anchor-first'), 'should contain anchor-first directive');
    assert.ok(result.includes('search_evidence'), 'should list allowed tool search_evidence in whitelist');
  });

  test('F229: buildInvocationContext does NOT inject concierge section for normal thread', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const context = {
      catId: 'sonnet',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-normal-1',
      // no threadKind / no conciergeConfig
    };
    const result = buildInvocationContext(context);
    assert.ok(!result.includes('前台岗位'), 'should NOT inject concierge section for normal thread');
  });

  test('F229: buildInvocationContext includes tool whitelist in concierge section', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const result = buildInvocationContext({
      catId: 'sonnet',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-concierge-2',
      threadKind: 'concierge',
      conciergeConfig: {
        enabled: true,
        skin: 'ragdoll-v1',
        displayName: 'Desk Cat',
        personaTone: 'brief',
        dutyCatProfileId: 'gemini35',
        proactivePolicy: 'quiet-badge',
        muted: false,
      },
    });
    // Verify whitelist mentions from the岗位 section
    assert.ok(result.includes('search_evidence'), 'whitelist should include the find entry');
    assert.equal(result.includes('graph_resolve'), false, 'whitelist no longer lists the retired graph tool');
    assert.ok(result.includes('feat_index'), 'whitelist should include feat_index');
    assert.ok(result.includes('teleport'), 'whitelist should include teleport');
    // Verify escalation protocol is mentioned
    assert.ok(
      result.includes('转接') || result.includes('escalation') || result.includes('escalate'),
      'should include escalation protocol',
    );
  });

  // KD-17: marker-based instructions replace old Rule #3 (actions array output)
  // BUG-UX-12: prompt teaches only [跳过去 R] (teleport). [原地看 R] removed — all
  // concierge actions are semantically thread jumps, no inline peek.
  test('F229 KD-17: concierge prompt has [跳过去 R] marker, no [原地看 R] (BUG-UX-12)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const result = buildInvocationContext({
      catId: 'sonnet',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-concierge-kd17',
      threadKind: 'concierge',
      conciergeConfig: {
        enabled: true,
        skin: 'ragdoll-v1',
        displayName: '猫猫球',
        personaTone: '温暖、简短',
        dutyCatProfileId: 'gemini35',
        proactivePolicy: 'quiet-badge',
        muted: false,
      },
    });

    // [跳过去 R] marker instruction must be present (only navigation verb)
    assert.ok(result.includes('[跳过去 R'), 'should contain [跳过去 R] marker instruction');
    // BUG-UX-12: [原地看 R] removed from prompt — no longer a taught verb
    assert.ok(!result.includes('[原地看 R'), 'should NOT contain [原地看 R] — peek removed (BUG-UX-12)');

    // Old Rule #3 (actions array literal) must be gone
    assert.ok(!result.includes('{ actions: [{ action:'), 'old Rule #3 actions array literal must be removed');

    // Must NOT instruct model to output structured actions payload
    assert.ok(!result.includes('anchor-first 答案必须附 teleport+peek 双动作卡'), 'old Rule #3 text must be removed');
  });

  // F229 Bug 1: Triage boundary criterion — duty cat must know when NOT to triage
  test('F229: concierge prompt contains triage boundary criterion (direct-answer vs triage judgment)', async () => {
    const { buildInvocationContext } = await import('../dist/domains/cats/services/context/SystemPromptBuilder.js');
    const result = buildInvocationContext({
      catId: 'sonnet',
      mode: 'independent',
      teammates: [],
      mcpAvailable: false,
      threadId: 'thread-concierge-boundary',
      threadKind: 'concierge',
      conciergeConfig: {
        enabled: true,
        skin: 'ragdoll-v1',
        displayName: '猫猫球',
        personaTone: '温暖、简短',
        dutyCatProfileId: 'gemini35',
        proactivePolicy: 'quiet-badge',
        muted: false,
      },
    });

    // Must have the boundary judgment criterion
    assert.ok(result.includes('直接回答'), 'should contain direct-answer path');
    assert.ok(result.includes('走分诊'), 'should contain triage path');
    assert.ok(
      result.includes('跨出当前对话'),
      'should contain the core criterion: "does this need to leave the current conversation?"',
    );

    // Must explicitly list direct-answer cases (no triage-plan)
    assert.ok(result.includes('不生成 triage-plan'), 'should explicitly say no triage-plan for direct answers');

    // Must NOT have the old overly-broad trigger
    assert.ok(
      !result.includes('用户描述需求时，你要先理解意图，生成一个可确认的分诊计划'),
      'old broad triage trigger must be removed',
    );

    // Investigate intent must be scoped to async search, not "查功能状态"
    assert.ok(result.includes('当场答不了的异步搜索'), 'investigate intent should be scoped to async search');
    assert.ok(!result.includes('查资料/记忆/功能状态'), 'old broad investigate description must be removed');
  });
});
