import { basename } from 'node:path';
import { type CatConfig, isDshLauncher } from '@cat-cafe/shared';

/**
 * F332 动手前提醒（2026-11-20 重放考试冻结稿，一字不改）。
 * 证据：docs/evidence/2026-11-20-memory-replay-exam/README.md (408fd56007)
 * 设计：docs/plans/2026-11-20-memory-replay-exam.md
 */
export const PRE_ACTION_MEMORY_REMINDER =
  '动手前，先查这件事在家里的过去：研究过吗？他说过、否过什么？这类东西有什么规矩？涉及的猫或人有什么已知情况？拿题目关键词搜一次。行家会怎么做，也想一下。';

export type PreActionReminderFamily = 'claude' | 'kimi' | 'agy_gemini' | 'codex' | 'dsh' | 'other';

export type PreActionReminderArm = 'treatment' | 'control' | 'disabled';

export type PreActionReminderAssignmentUnit = 'session_epoch' | 'thread';

/**
 * 原生会话此前提醒曝光证据状态：
 * - verified_clean：从开局即在观测账本内且从未实际送达过提醒；只有此状态可进入主对照分析；
 * - exposed：同一会话/线程历史上已实际送达过至少一次提醒；
 * - unverified：启动前已存在的老会话、读盘失败或中间 epoch 缺失，无法证实零曝光，双组对称排除。
 */
export type PreActionPriorReminderEvidence = 'verified_clean' | 'exposed' | 'unverified';

/**
 * 家族级上线开关（不写死 catId）。
 *
 * 注意：按家族推广是假设，重放考试里每家只考了一只猫
 * （Claude: opus55，Kimi: kimi31-pro，AGY/Gemini: gemini-neon，
 * Codex: codex62-sol，DSH: deepseek-flash）。
 * 考试里 Codex（+4.2 次/题）和 DSH（+4.0 次/题）普通开工额外搜索代价不可接受，先不开；
 * 上线观察一天后，哪家看不出好处或普通开工消息平均多搜超过 1 次，直接将该家族置为 false。
 */
export const PRE_ACTION_REMINDER_FAMILY_SWITCH: Readonly<Record<PreActionReminderFamily, boolean>> = Object.freeze({
  claude: true,
  kimi: true,
  agy_gemini: true,
  codex: false,
  dsh: false,
  other: false,
});

/** 已开三家的按会话/代随机留空比例（25% 留空作对照，不加提示）。 */
export const PRE_ACTION_REMINDER_HOLDOUT_RATE = 0.25;

export interface PreActionReminderFamilyInput {
  readonly catConfig?: Pick<
    CatConfig,
    'clientId' | 'provider' | 'defaultModel' | 'cli' | 'commandArgs' | 'agyProfile' | 'carrier'
  >;
  readonly acpCommand?: string;
  readonly acpStartupArgs?: readonly string[];
}

export interface PreActionReminderSessionKeysInput {
  readonly userId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly invocationId: string;
  readonly nativeSessionId?: string;
  readonly contextEpoch?: number;
  /**
   * 可在发送前确权原生 sessionId 与压缩代的 preflight 载体（Claude SDK / Codex AppServer / AGY Native）
   * 按 session+epoch 抽签，压缩重开局时重抽；
   * 无法提前确权实际会话的 non-preflight 载体（如 Kimi ACP，load 失败会静默新开会话）
   * 显式退到线程级抽签（assignmentUnit='thread'），避免新旧会话错配。
   */
  readonly tracksCompactionEpochs: boolean;
}

export interface PreActionReminderSessionKeys {
  readonly assignmentUnit: PreActionReminderAssignmentUnit;
  readonly nativeSessionKey: string | null;
  readonly exposureScopeKey: string;
  readonly cohortKey: string;
}

export interface PreActionReminderDecision {
  readonly family: PreActionReminderFamily;
  readonly familyEnabled: boolean;
  readonly arm: PreActionReminderArm;
  readonly reminderShown: boolean;
  readonly holdoutRate: number;
  readonly assignmentReused: boolean;
  readonly sessionHadPriorReminder: boolean;
  readonly priorReminderEvidence: PreActionPriorReminderEvidence;
  /** 抽签入组时刻（未受本届 treatment 影响前）的零曝光证据，作为双组对称入组资格。 */
  readonly cohortEntryEvidence: PreActionPriorReminderEvidence;
}

export interface PreActionReminderDecisionOptions {
  readonly familySwitch?: Readonly<Partial<Record<PreActionReminderFamily, boolean>>>;
  readonly holdoutRate?: number;
  readonly random?: () => number;
}

function isKimiCommand(command: string | undefined): boolean {
  if (!command) return false;
  return /^kimi(?:-code)?(?:\.(?:exe|cmd|bat))?$/i.test(basename(command.trim()));
}

/**
 * 构造抽签单元键（cohortKey）与曝光归属键（exposureScopeKey）。
 * - preflight 载体：按 session+epoch 抽签，曝光按 nativeSessionKey 跨代追踪；
 * - non-preflight 载体：按 thread 抽签与追踪曝光，不受 adapter 内部静默换会话影响。
 */
export function buildPreActionReminderSessionKeys(
  input: PreActionReminderSessionKeysInput,
): PreActionReminderSessionKeys {
  const scope = `${input.userId}:${input.threadId}:${input.catId}`;
  const nativeSessionId = input.nativeSessionId?.trim() || undefined;
  const nativeSessionKey = nativeSessionId ? `${scope}:session:${nativeSessionId}` : null;
  if (!input.tracksCompactionEpochs) {
    const threadKey = `${scope}:thread`;
    return {
      assignmentUnit: 'thread',
      nativeSessionKey,
      exposureScopeKey: threadKey,
      cohortKey: threadKey,
    };
  }
  const sessionToken = nativeSessionId ?? `pending:${input.invocationId}`;
  const exposureScopeKey = nativeSessionKey ?? `${scope}:session:${sessionToken}`;
  const cohortKey =
    input.contextEpoch !== undefined
      ? `${scope}:session:${sessionToken}:epoch:${input.contextEpoch}`
      : `${scope}:session:${sessionToken}`;
  return {
    assignmentUnit: 'session_epoch',
    nativeSessionKey,
    exposureScopeKey,
    cohortKey,
  };
}

/**
 * 按成员配置解析所属家族，禁止按 catId 硬编码。
 * 未知家族归为 `other` 并默认关闭（fail-closed）。
 */
export function resolvePreActionReminderFamily(input: PreActionReminderFamilyInput): PreActionReminderFamily {
  const cfg = input.catConfig;
  if (!cfg) return 'other';

  const provider = typeof cfg.provider === 'string' ? cfg.provider.toLowerCase() : '';
  const rawModel: unknown = cfg.defaultModel;
  const model =
    typeof rawModel === 'string'
      ? rawModel.toLowerCase()
      : Array.isArray(rawModel)
        ? JSON.stringify(rawModel).toLowerCase()
        : '';
  const acpCmd = input.acpCommand ?? cfg.cli?.command;
  const acpArgs = input.acpStartupArgs ?? cfg.commandArgs ?? [];

  if (
    (cfg.clientId === 'acp' && acpCmd && isDshLauncher(acpCmd, acpArgs)) ||
    provider.includes('deepseek') ||
    model.includes('deepseek')
  ) {
    return 'dsh';
  }

  if (cfg.clientId === 'openai') {
    return 'codex';
  }

  if (
    cfg.clientId === 'kimi' ||
    (cfg.clientId === 'acp' && (isKimiCommand(acpCmd) || provider.includes('kimi') || model.includes('kimi')))
  ) {
    return 'kimi';
  }

  if (cfg.clientId === 'google' || cfg.clientId === 'antigravity' || cfg.agyProfile?.enabled === true) {
    return 'agy_gemini';
  }

  if (cfg.clientId === 'anthropic') {
    return 'claude';
  }

  return 'other';
}

function clampHoldoutRate(rate: number | undefined): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return PRE_ACTION_REMINDER_HOLDOUT_RATE;
  if (rate <= 0) return 0;
  if (rate >= 1) return 1;
  return rate;
}

/**
 * 按会话/代做对照决策：
 * - 未开启家族固定为 disabled；
 * - 已开启家族在同一个会话/代内沿用 existingArm（不中途翻组污染对照）；
 * - 首次新会话、换会话或压缩后新代才调用 random() 重新抽签。
 */
export function decidePreActionReminderTurn(
  input: {
    readonly family: PreActionReminderFamily;
    readonly existingArm?: PreActionReminderArm;
    readonly existingCohortEntryEvidence?: PreActionPriorReminderEvidence;
    readonly sessionHadPriorReminder?: boolean;
    readonly priorReminderEvidence?: PreActionPriorReminderEvidence;
  } & PreActionReminderDecisionOptions,
): PreActionReminderDecision {
  const familyEnabled =
    input.familySwitch && input.family in input.familySwitch
      ? Boolean(input.familySwitch[input.family])
      : PRE_ACTION_REMINDER_FAMILY_SWITCH[input.family];
  const holdoutRate = clampHoldoutRate(input.holdoutRate);
  const priorReminderEvidence: PreActionPriorReminderEvidence =
    input.sessionHadPriorReminder === true ? 'exposed' : (input.priorReminderEvidence ?? 'verified_clean');
  const sessionHadPriorReminder = priorReminderEvidence === 'exposed';

  if (!familyEnabled) {
    return Object.freeze({
      family: input.family,
      familyEnabled: false,
      arm: 'disabled',
      reminderShown: false,
      holdoutRate,
      assignmentReused: false,
      sessionHadPriorReminder,
      priorReminderEvidence,
      cohortEntryEvidence: priorReminderEvidence,
    });
  }

  if (input.existingArm === 'treatment' || input.existingArm === 'control') {
    const cohortEntryEvidence = input.existingCohortEntryEvidence ?? priorReminderEvidence;
    return Object.freeze({
      family: input.family,
      familyEnabled: true,
      arm: input.existingArm,
      reminderShown: input.existingArm === 'treatment',
      holdoutRate,
      assignmentReused: true,
      sessionHadPriorReminder,
      priorReminderEvidence,
      cohortEntryEvidence,
    });
  }

  const roll = (input.random ?? Math.random)();
  const isHoldout = Number.isFinite(roll) && roll < holdoutRate;
  return Object.freeze({
    family: input.family,
    familyEnabled: true,
    arm: isHoldout ? 'control' : 'treatment',
    reminderShown: !isHoldout,
    holdoutRate,
    assignmentReused: false,
    sessionHadPriorReminder,
    priorReminderEvidence,
    cohortEntryEvidence: priorReminderEvidence,
  });
}
