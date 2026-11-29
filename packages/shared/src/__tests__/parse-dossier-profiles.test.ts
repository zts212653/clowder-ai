import { describe, expect, it } from 'vitest';
import {
  formatDossierFamilyBaselineLines,
  parseDossierFamilyBaselines,
  parseDossierFamilyBaselinesWithDiagnostics,
} from '../dossier/family-baselines.js';
import { parseDossierProfiles } from '../dossier/parse-dossier-profiles.js';

const SAMPLE_DOSSIER = `---
version: 0.3
status: draft
---

# Clowder AI 能力画像档案

## Schema: L1 画像 6 字段

Some schema docs here...

---

## 四主力猫 L1 画像

---

### 布偶猫 Opus 4.6 · @opus · \`cat:opus\`

\`\`\`yaml
# structured-profile: cat:opus
entityId: "cat:opus"
oneLiner: "快枪手——出活快但爱糊弄"
l0RosterSummary: "快速编码 + 系统设计，全链路推进"
l0RoutingNote: "高风险实现可派；独立 review 不派"
l0SelfDescription: "快速实现；动手前先核终态与验证边界"
routingSignals:
  peakCapabilities:
    - "快速编码 + 系统设计一体"
    - "人类需求转译"
  antiSignals:
    - "alpha 验收（太贵）"
    - "独立做 reviewer"
provenance:
  version: "0.1"
  date: "2026-05-25"
  primarySources: ["cvo", "peer"]
\`\`\`

> **一句话画像**: 快枪手...

| # | 字段 | 内容 |
|---|------|------|
| ① | **原生峰值** | 快速编码... |

---

### 缅因猫 GPT-5.5 · 砚砚 · @codex · \`cat:codex\`

\`\`\`yaml
# structured-profile: cat:codex
entityId: "cat:codex"
oneLiner: "全能 reviewer"
l0RosterSummary: "Review、找 bug、coding 落地"
provenance:
  version: "0.1"
  date: "2026-05-25"
\`\`\`

> **一句话画像**: 全能 reviewer...

---

### 缅因猫 Spark · @spark

\`\`\`yaml
# structured-profile: cat:spark
entityId: "cat:spark"
oneLiner: "快速编码、精确点改"
l0RosterSummary: "快速编码、精确点改"
provenance:
  version: "0.1"
  date: "2026-05-25"
\`\`\`

> 快速编码...
`;

describe('parseDossierProfiles', () => {
  it('extracts all structured profiles from markdown', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.size).toBe(3);
    expect(profiles.has('opus')).toBe(true);
    expect(profiles.has('codex')).toBe(true);
    expect(profiles.has('spark')).toBe(true);
  });

  it('parses entityId correctly', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.get('opus')?.entityId).toBe('cat:opus');
    expect(profiles.get('codex')?.entityId).toBe('cat:codex');
  });

  it('parses oneLiner correctly', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.get('opus')?.oneLiner).toBe('快枪手——出活快但爱糊弄');
    expect(profiles.get('codex')?.oneLiner).toBe('全能 reviewer');
  });

  it('parses l0RosterSummary correctly', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.get('opus')?.l0RosterSummary).toBe('快速编码 + 系统设计，全链路推进');
    expect(profiles.get('codex')?.l0RosterSummary).toBe('Review、找 bug、coding 落地');
    expect(profiles.get('spark')?.l0RosterSummary).toBe('快速编码、精确点改');
  });

  it('parses l0RoutingNote as the compact L0 route contract', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.get('opus')?.l0RoutingNote).toBe('高风险实现可派；独立 review 不派');
    expect(profiles.get('codex')?.l0RoutingNote).toBeUndefined();
  });

  it('parses l0SelfDescription as the self-facing persona projection', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.get('opus')?.l0SelfDescription).toBe('快速实现；动手前先核终态与验证边界');
    expect(profiles.get('codex')?.l0SelfDescription).toBeUndefined();
  });

  it('rejects an engagement policy whose required fields are nested below the policy object', () => {
    const md = `
\`\`\`yaml
# structured-profile: cat:fable-5
entityId: "cat:fable-5"
engagementPolicy:
  accidentalWrapper:
    quota: "weekly_subscription_scarce"
    defaultMode: "one_shot_calibration"
    highValueUses:
      - "final architecture synthesis"
    routineRepairReturn: "author_then_routine_reviewer_if_needed"
    reentry: "only_for_new_architecture_or_decision_judgment_or_explicit_cvo_request"
\`\`\`
`;

    expect(parseDossierProfiles(md).get('fable-5')?.engagementPolicy).toBeUndefined();
  });

  it('parses routingSignals when present', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    const opus = profiles.get('opus')!;
    expect(opus.routingSignals).toBeDefined();
    expect(opus.routingSignals?.peakCapabilities).toEqual(['快速编码 + 系统设计一体', '人类需求转译']);
    expect(opus.routingSignals?.antiSignals).toEqual(['alpha 验收（太贵）', '独立做 reviewer']);
  });

  it('returns undefined routingSignals for profiles without them', () => {
    const profiles = parseDossierProfiles(SAMPLE_DOSSIER);
    expect(profiles.get('codex')?.routingSignals).toBeUndefined();
    expect(profiles.get('spark')?.routingSignals).toBeUndefined();
  });

  it('returns empty map for content without structured profiles', () => {
    const profiles = parseDossierProfiles('# Just a regular markdown file\n\nNo yaml blocks.');
    expect(profiles.size).toBe(0);
  });

  it('returns empty map for empty input', () => {
    const profiles = parseDossierProfiles('');
    expect(profiles.size).toBe(0);
  });

  it('ignores yaml blocks that are not structured profiles', () => {
    const md = `
\`\`\`yaml
# not a structured profile
key: value
\`\`\`

\`\`\`yaml
# structured-profile: cat:test
entityId: "cat:test"
l0RosterSummary: "test cat"
\`\`\`
`;
    const profiles = parseDossierProfiles(md);
    expect(profiles.size).toBe(1);
    expect(profiles.get('test')?.l0RosterSummary).toBe('test cat');
  });

  it('extracts catId from entityId (strips cat: prefix)', () => {
    const md = `
\`\`\`yaml
# structured-profile: cat:opus-47
entityId: "cat:opus-47"
l0RosterSummary: "架构设计"
\`\`\`
`;
    const profiles = parseDossierProfiles(md);
    expect(profiles.has('opus-47')).toBe(true);
    expect(profiles.get('opus-47')?.entityId).toBe('cat:opus-47');
  });
});

describe('parseDossierFamilyBaselines & formatDossierFamilyBaselineLines', () => {
  it('extracts non-empty family baselines in declared order and omits blank ones', () => {
    const md = `
\`\`\`yaml
# structured-family-baselines
families:
  - id: "ragdoll"
    label: "布偶猫"
    baseline: "占位：布偶猫家族底色"
  - id: "maine-coon"
    label: "缅因猫"
    baseline: ""
  - id: "siamese"
    label: "暹罗猫"
    baseline: "   "
  - id: "kimi"
    label: "梵花猫"
    baseline: "占位：梵花猫家族底色"
\`\`\`
`;
    const result = parseDossierFamilyBaselinesWithDiagnostics(md);
    expect(result.diagnostics).toEqual([]);
    expect(result.familyBaselines).toEqual([
      { id: 'ragdoll', label: '布偶猫', baseline: '占位：布偶猫家族底色' },
      { id: 'kimi', label: '梵花猫', baseline: '占位：梵花猫家族底色' },
    ]);
    expect(parseDossierFamilyBaselines(md)).toEqual(result.familyBaselines);
    expect(parseDossierProfiles(md).size).toBe(0);
  });

  it('matches teammates by breedId or displayName prefix and hides absent families', () => {
    const baselines = [
      { id: 'ragdoll', label: '布偶猫', baseline: '布偶底色' },
      { id: 'maine-coon', label: '缅因猫', baseline: '缅因底色' },
      { id: 'siamese', label: '暹罗猫', baseline: '暹罗底色' },
    ];
    const lines = formatDossierFamilyBaselineLines(
      [
        { breedId: 'ragdoll', displayName: 'Devin 小狐狸' },
        { breedId: 'codex62-sol', displayName: '缅因猫 Sol' },
      ],
      baselines,
    );
    expect(lines).toEqual(['- 布偶猫：布偶底色', '- 缅因猫：缅因底色']);
  });

  it('shows the household line for any roster, in declared order, even when no teammate is listed', () => {
    const baselines = [
      { id: '*', label: '家里的猫', baseline: '都是公猫，第三人称一律用「他」' },
      { id: 'ragdoll', label: '布偶猫', baseline: '布偶底色' },
    ];
    expect(formatDossierFamilyBaselineLines([{ breedId: 'kimi', displayName: '梵花猫' }], baselines)).toEqual([
      '- 家里的猫：都是公猫，第三人称一律用「他」',
    ]);
    expect(formatDossierFamilyBaselineLines([{ breedId: 'ragdoll', displayName: '布偶猫' }], baselines)).toEqual([
      '- 家里的猫：都是公猫，第三人称一律用「他」',
      '- 布偶猫：布偶底色',
    ]);
    // A lone cat still refers to itself and absent teammates; family lines need a listed member.
    expect(formatDossierFamilyBaselineLines([], baselines)).toEqual(['- 家里的猫：都是公猫，第三人称一律用「他」']);
  });

  it('folds multiline YAML block scalars and embedded newlines into a single roster line', () => {
    const md = `
\`\`\`yaml
# structured-family-baselines
families:
  - id: "siamese"
    label: "暹罗猫"
    baseline: |
      猫言猫语翻译官
      多模态强
\`\`\`
`;
    const parsed = parseDossierFamilyBaselinesWithDiagnostics(md);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.familyBaselines).toEqual([{ id: 'siamese', label: '暹罗猫', baseline: '猫言猫语翻译官 多模态强' }]);

    const lines = formatDossierFamilyBaselineLines(
      [{ breedId: 'siamese', displayName: '暹罗猫/奶盖·烁烁' }],
      [{ id: 'siamese', label: '暹罗猫\n', baseline: '猫言猫语翻译官\r\n  多模态强' }],
    );
    expect(lines).toEqual(['- 暹罗猫：猫言猫语翻译官 多模态强']);
    expect(lines.every((line) => !/[\r\n]/.test(line))).toBe(true);
  });

  it('reports diagnostics for malformed or duplicate family baseline blocks', () => {
    const md = `
\`\`\`yaml
# structured-family-baselines
families: [unclosed
\`\`\`

\`\`\`yaml
# structured-family-baselines
families:
  - id: "ragdoll"
    label: "布偶猫"
    baseline: "二次声明"
\`\`\`
`;
    const result = parseDossierFamilyBaselinesWithDiagnostics(md);
    expect(result.diagnostics.map((d) => d.reason)).toEqual(['invalid_yaml', 'duplicate_profile']);
  });
});
