/**
 * F333 插件化波次 1 / D3-③（切片 T6-B）— Host 侧评测证据契约。
 *
 * `harness-eval` 的 F267 测量侧只需 Program 的少数字段，却曾直接 import
 * `capability-evolution` 的投影/评估契约类型，形成双向循环。这里用共享 schema
 * 派生窄视图，让测量侧只依赖 Host 契约；Program 读取适配器由进化域（F311）提供，
 * 证据验证仍留在 F267。
 *
 * 依赖纪律：本文件只从 `@cat-cafe/shared` 取类型，不引用两个域的任何模块。
 */

import type { EvolutionProgramEventV1, EvolutionProgramStateV1, OwnerTruthRefV1 } from '@cat-cafe/shared';

/** F267 测量侧实际读取的 Program 字段（`objectRef` 含 `version`，来源校验会比较它）。 */
export type EvalEvidenceProgramRef = Readonly<
  Pick<
    EvolutionProgramStateV1['program'],
    'programId' | 'sequence' | 'workspaceId' | 'lifecycle' | 'claimRef' | 'objectRef' | 'valueOwnerRef'
  >
>;

/** F311 提供读取适配器；函数属性声明让生产注入按严格检查。 */
export interface EvalEvidenceProgramReader {
  readonly get: (programId: string) => Promise<EvalEvidenceProgramRef>;
}

type MeasurementConstitutionReboundEvent = Extract<
  EvolutionProgramEventV1,
  { type: 'measurement_constitution_rebound' }
>;

/** 绑定字段直接派生自共享的 `measurement_constitution_rebound` 事件，避免第二份真相源。 */
export type EvalEvidenceConstitutionBinding = Readonly<
  Pick<MeasurementConstitutionReboundEvent, 'sourceRef' | 'measurementCertificateRef' | 'measurementRoleRefs'>
>;

export type EvalEvidenceConstitutionResolution =
  | { readonly status: 'ready'; readonly binding: EvalEvidenceConstitutionBinding }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface EvalEvidenceConstitutionResolver {
  readonly resolveMeasurementConstitution: (input: {
    readonly ownerUserId: string;
    readonly program: EvalEvidenceProgramRef;
    readonly evidenceProofRef: OwnerTruthRefV1;
  }) => Promise<EvalEvidenceConstitutionResolution>;
}
