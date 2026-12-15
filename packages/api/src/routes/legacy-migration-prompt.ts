/**
 * Host-side kickoff context for the legacy data migration assistant.
 *
 * The skill directory on disk is the single source of truth, but not every
 * member client mounts `cat-cafe-skills/` (for example CodeAgent reads
 * `~/.cac`). The Host therefore injects the full SKILL.md procedure, this
 * machine's legacy source id and summary, and the Host API coordinates into
 * the first context of the migration thread. No client-side skill discovery
 * is required.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LegacyMigrationPromptSource {
  id: string;
  epoch: number;
  roleCount?: number;
  threadCount?: number;
  lastModifiedAt?: number | null;
  roles?: Array<{ legacyId: string; name?: string; legacyModel?: string; recommendedModel?: string }>;
  threadTitles?: string[];
}

export interface BuildLegacyMigrationKickoffPromptOptions {
  skillText: string;
  source: LegacyMigrationPromptSource;
  apiBaseUrl: string;
  ownerUserId: string;
  activeEpoch: number;
  activeEpochRoot?: string;
  now?: number;
}

function resolveSkillCandidates(): string[] {
  const candidates: string[] = [];
  const envRoot = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  if (envRoot) candidates.push(join(envRoot, 'cat-cafe-skills', 'legacy-data-migration', 'SKILL.md'));
  // Walk up from this module (src/routes or dist/routes) to the monorepo root.
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 7; depth += 1) {
    candidates.push(join(dir, 'cat-cafe-skills', 'legacy-data-migration', 'SKILL.md'));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(resolve(process.cwd(), 'cat-cafe-skills', 'legacy-data-migration', 'SKILL.md'));
  return candidates;
}

/** Read the packaged SKILL.md verbatim. Returns null when it cannot be located. */
export function loadLegacyMigrationSkillText(): string | null {
  for (const candidate of resolveSkillCandidates()) {
    try {
      if (!existsSync(candidate)) continue;
      const text = readFileSync(candidate, 'utf8').trim();
      if (text) return text;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function formatSourceSummary(source: LegacyMigrationPromptSource): string {
  const lines = [
    `- sourceId: \`${source.id}\``,
    `- 旧代际: Epoch v${source.epoch}`,
    `- 旧角色数: ${source.roleCount ?? source.roles?.length ?? 0}`,
    `- 旧会话数: ${source.threadCount ?? source.threadTitles?.length ?? 0}`,
  ];
  if (typeof source.lastModifiedAt === 'number' && source.lastModifiedAt > 0) {
    lines.push(`- 最后修改时间: ${new Date(source.lastModifiedAt).toISOString()}`);
  }
  if (source.roles?.length) {
    lines.push('- 旧角色与模型映射预览:');
    for (const role of source.roles.slice(0, 20)) {
      const mapping =
        role.legacyModel && role.recommendedModel && role.legacyModel !== role.recommendedModel
          ? `${role.legacyModel} → ${role.recommendedModel}`
          : (role.recommendedModel ?? role.legacyModel ?? '未识别');
      lines.push(`  - \`${role.legacyId}\` ${role.name ?? ''}（${mapping}）`);
    }
  }
  if (source.threadTitles?.length) {
    lines.push('- 旧会话标题预览:');
    for (const title of source.threadTitles.slice(0, 10)) lines.push(`  - ${title}`);
  }
  return lines.join('\n');
}

export function buildLegacyMigrationKickoffPrompt(options: BuildLegacyMigrationKickoffPromptOptions): string {
  const { skillText, source, apiBaseUrl, ownerUserId, activeEpoch, activeEpochRoot } = options;
  const base = apiBaseUrl.replace(/\/+$/, '');
  return [
    '你正在协助用户把旧版封存数据迁入当前全新的数据空间（Epoch v' + activeEpoch + '）。',
    '旧版目录始终只读封存，任何情况下都不得写入、改名或删除旧目录里的文件；只允许通过下方 Host 迁移接口做受控导入。',
    '',
    '## 本次迁移上下文（由 Host 直接注入，无需客户端 Skill 目录发现）',
    formatSourceSummary(source),
    `- 当前数据空间: Epoch v${activeEpoch}${activeEpochRoot ? `（${activeEpochRoot}）` : ''}`,
    `- Host API 基址: ${base}`,
    `- 本机 owner 身份: \`${ownerUserId}\``,
    `- API 鉴权: 当前会话已带 owner 会话。若在本机终端用 curl 调用，请带请求头 \`X-Cat-Cafe-User: ${ownerUserId}\`（仅本机 loopback 有效）且不要伪造 Origin。`,
    `- 常用入口: GET \`${base}/api/legacy-migration/sources\`；POST \`${base}/api/legacy-migration/scan\`；POST \`${base}/api/legacy-migration/import-bundle\`；GET \`${base}/api/legacy-migration/jobs/:jobId\`；POST \`${base}/api/legacy-migration/dismiss\`。`,
    '',
    '## 必须遵循的操作规程（cat-cafe-skills/legacy-data-migration/SKILL.md 完整正文）',
    '',
    skillText,
    '',
    '## 第一轮请直接这样做',
    `1. 先调用 POST ${base}/api/legacy-migration/scan，body 为 {"sourceId":"${source.id}"}，读取旧角色（含模型映射建议、已废弃字段清洗）与旧会话清单（含损坏记录诊断）。`,
    `2. 用简洁中文向用户汇报：发现了哪些旧角色、哪些模型已下线需要替换成什么、有哪些旧会话、哪些损坏记录会被跳过。`,
    '3. 与用户确认角色模型映射和要迁回的会话范围（可先试迁 1 条会话），不要未经确认就批量导入。',
    `4. 按 SKILL.md 的 LegacyImportBundle 契约调用 POST ${base}/api/legacy-migration/import-bundle，汇报 imported / skipped / duplicates / skippedItems。`,
    '5. 不要修改旧目录，不要触碰旧 Redis，不要重复导入；重复调用同一 legacyId 会幂等跳过。',
  ].join('\n');
}
