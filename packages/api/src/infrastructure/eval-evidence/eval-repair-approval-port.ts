/**
 * F333 插件化波次 1 / D3-③（切片 T6-C）— Host 侧 F266 修复审批契约。
 *
 * `capability-evolution` 曾直接 import `harness-eval/eval-repair-approval-contracts`。
 * 这里持有**跨域类型唯一声明**与消费侧端口；F266 的 Zod schema（`EvalLifecycleEvent`）
 * 仍是事件的唯一声明处，投影、事件日志与审批服务保留实现，由适配器投影到本视图并在
 * `index.ts` 注入。
 *
 * 依赖纪律：本文件只从 `@cat-cafe/shared` 取类型，不引用两个域的任何模块。
 */

import type {
  ApprovalLifecycleProjection,
  ApprovalPublication,
  EvalRepairDecisionExplanationV1,
  ExactAssetVersionRefV1,
  OwnerTruthRefV1,
} from '@cat-cafe/shared';
import { exactAssetVersionRefV1Schema, ownerTruthRefV1Schema, refIdentity } from '@cat-cafe/shared';

/** F266 审批请求快照；同时是 `snapshot` / `classifyDrift` 的比较输入。 */
export interface EvalRepairApprovalSnapshot {
  readonly ownerRef: OwnerTruthRefV1;
  readonly ownerAuthorizationRef: OwnerTruthRefV1;
  readonly targetVersionRef: ExactAssetVersionRefV1;
  readonly dispatchRef: OwnerTruthRefV1;
}

export type EvalRepairOwnerBlockReason =
  | 'owner_unresolved'
  | 'owner_ambiguous'
  | 'owner_authorization_missing'
  | 'owner_authorization_unreadable'
  | 'owner_authorization_expired'
  | 'owner_authorization_target_mismatch'
  | 'target_version_mismatch';

export type EvalRepairOwnerResolution =
  | ({ status: 'resolved' } & EvalRepairApprovalSnapshot)
  | { status: 'blocked'; reason: EvalRepairOwnerBlockReason; blockerRef: OwnerTruthRefV1 };

export interface EvalRepairOwnerLineage {
  readonly programRef: OwnerTruthRefV1;
  readonly cycleRef: OwnerTruthRefV1;
  readonly interventionRef: OwnerTruthRefV1;
}

export interface EvalRepairCaseAction {
  caseId: string;
  verdictId: string;
  domainId: string;
  findingKey: string;
  analysisDisposition: 'repair' | 'no_repair' | 'observe' | 'insufficient';
  approvalRequirement:
    | { kind: 'required'; reason: 'repair' | 'accept_no_change' | 'extend_budget' | 'change_scope' | 'change_owner' }
    | { kind: 'not_required' };
  findingArtifactRef: string;
  repairTarget: { featureId: string; componentId?: string; version: string };
  expectedChange: string;
  costAndRollback: string;
  withdrawalCondition: string;
  decisionExplanation?: EvalRepairDecisionExplanationV1;
  supersedesProposalId?: string;
}

export interface EvalRepairAuthenticatedPrincipal {
  invocationId: string;
  userId: string;
  catId: string;
  threadId: string;
  originMessageId: string;
}

export interface CanonicalRepairDispatchInput extends EvalRepairApprovalSnapshot {
  dispatchId: string;
  caseRef: OwnerTruthRefV1;
  proposalRef: OwnerTruthRefV1;
  approvalRef: OwnerTruthRefV1;
}

export interface CanonicalRepairDispatchReceipt {
  taskRef: OwnerTruthRefV1;
  leaseRef: OwnerTruthRefV1;
  custodyReceiptRef: OwnerTruthRefV1;
}

/**
 * The canonical repair owner is the atomic authorization boundary. It must compare the
 * supplied opaque refs with its current owner/target truth in the same transaction that
 * upserts custody. A stale result proves zero Task/lease side effects for this stable
 * dispatchId.
 */
export type CanonicalRepairDispatchOutcome =
  | { status: 'materialized'; receipt: CanonicalRepairDispatchReceipt }
  | {
      status: 'stale';
      currentSnapshot: EvalRepairApprovalSnapshot;
      rejectionRef: OwnerTruthRefV1;
    }
  | {
      status: 'blocked';
      reason: EvalRepairOwnerBlockReason;
      blockerRef: OwnerTruthRefV1;
    };

/** 进化侧实际读取的提案字段；`proposalId` 供派工与回执定位。 */
export interface EvalRepairProposalView {
  readonly proposalId: string;
  readonly caseActionRef: string;
  readonly verdictId: string;
  readonly requestSnapshot: EvalRepairApprovalSnapshot;
  readonly ownerLineage?: EvalRepairOwnerLineage;
}

/** 只暴露回执校验读取的三个引用；`expectedSequence` 留在 F266 的写入围栏。 */
export interface EvalRepairMaterializationView {
  readonly taskRef: OwnerTruthRefV1;
  readonly leaseRef: OwnerTruthRefV1;
  readonly custodyReceiptRef: OwnerTruthRefV1;
}

export interface EvalRepairApprovalLookup {
  readonly caseId: string;
  readonly expectedSequence: number;
  readonly proposal: EvalRepairProposalView;
  readonly lifecycle: ApprovalLifecycleProjection;
  readonly publication: ApprovalPublication;
  readonly approvalRef?: OwnerTruthRefV1;
  readonly decidedAt?: string;
  readonly supersededByCaseActionRef?: string;
  readonly materialization?: EvalRepairMaterializationView;
  readonly materializationAttempt?: {
    readonly dispatchId: string;
    readonly dispatchSnapshot: EvalRepairApprovalSnapshot;
  };
}

/** 漂移维度；`dispatchRef` 漂移按 F266 现有规则归入 `owner`。 */
export type EvalRepairDriftKind = 'owner' | 'authorization' | 'target' | undefined;

/** Validates and freezes one approval request snapshot; single implementation for both domains. */
export function snapshot(input: EvalRepairApprovalSnapshot): EvalRepairApprovalSnapshot {
  return {
    ownerRef: ownerTruthRefV1Schema.parse(input.ownerRef),
    ownerAuthorizationRef: ownerTruthRefV1Schema.parse(input.ownerAuthorizationRef),
    targetVersionRef: exactAssetVersionRefV1Schema.parse(input.targetVersionRef),
    dispatchRef: ownerTruthRefV1Schema.parse(input.dispatchRef),
  };
}

/** dispatchRef drift classifies as owner, matching the F266 rule. */
export function classifyDrift(
  prior: EvalRepairApprovalSnapshot,
  current: EvalRepairApprovalSnapshot,
): EvalRepairDriftKind {
  if (refIdentity(prior.ownerRef) !== refIdentity(current.ownerRef)) return 'owner';
  if (refIdentity(prior.ownerAuthorizationRef) !== refIdentity(current.ownerAuthorizationRef)) return 'authorization';
  if (refIdentity(prior.targetVersionRef) !== refIdentity(current.targetVersionRef)) return 'target';
  if (refIdentity(prior.dispatchRef) !== refIdentity(current.dispatchRef)) return 'owner';
  return undefined;
}

/**
 * 函数属性声明（非方法），让 `index.ts` 的生产注入按严格检查；
 * 无持久化时 `locate` 返回 null，调用方沿用现有 fail-closed 分支。
 */
export interface EvalRepairApprovalPort {
  readonly locate: (proposalId: string) => Promise<EvalRepairApprovalLookup | null>;
  readonly snapshot: (input: EvalRepairApprovalSnapshot) => EvalRepairApprovalSnapshot;
  readonly classifyDrift: (
    prior: EvalRepairApprovalSnapshot,
    current: EvalRepairApprovalSnapshot,
  ) => EvalRepairDriftKind;
}
