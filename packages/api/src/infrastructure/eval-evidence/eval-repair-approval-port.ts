/**
 * F333 插件化波次 1 / D3-③（切片 T6-C）— Host 侧 F266 修复审批契约。
 *
 * `capability-evolution` 曾直接 import `harness-eval/eval-repair-approval-contracts`。
 * 这里只声明**消费侧视图与端口**，F266 的 Zod schema（`EvalLifecycleEvent`）仍是事件的
 * 唯一声明处；`harness-eval` 的投影、事件日志与审批服务保留实现，并在适配器里显式
 * 投影到本视图，由 `index.ts` 注入。
 *
 * 依赖纪律：本文件只从 `@cat-cafe/shared` 取类型，不引用两个域的任何模块。
 */

import type {
  ApprovalLifecycleProjection,
  ApprovalPublication,
  ExactAssetVersionRefV1,
  OwnerTruthRefV1,
} from '@cat-cafe/shared';

/** F266 审批请求快照；同时用于 `snapshot` / `classifyDrift` 的比较输入。 */
export interface EvalRepairApprovalSnapshotView {
  readonly ownerRef: OwnerTruthRefV1;
  readonly ownerAuthorizationRef: OwnerTruthRefV1;
  readonly targetVersionRef: ExactAssetVersionRefV1;
  readonly dispatchRef: OwnerTruthRefV1;
}

/** 声明漂移维度；`dispatchRef` 漂移按 F266 现有规则归入 `owner`。 */
export type EvalRepairDriftKind = 'owner' | 'authorization' | 'target' | undefined;

export interface EvalRepairOwnerLineageView {
  readonly programRef: OwnerTruthRefV1;
  readonly cycleRef: OwnerTruthRefV1;
  readonly interventionRef: OwnerTruthRefV1;
}

/** 进化侧实际读取的提案字段；`proposalId` 供派工与回执定位。 */
export interface EvalRepairProposalView {
  readonly proposalId: string;
  readonly caseActionRef: string;
  readonly verdictId: string;
  readonly requestSnapshot: EvalRepairApprovalSnapshotView;
  readonly ownerLineage?: EvalRepairOwnerLineageView;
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
}

/**
 * 函数属性声明（非方法），让 `index.ts` 的生产注入按严格检查；
 * 无持久化时 `locate` 返回 null，调用方沿用现有 fail-closed 分支。
 */
export interface EvalRepairApprovalPort {
  readonly locate: (proposalId: string) => Promise<EvalRepairApprovalLookup | null>;
  readonly snapshot: (input: EvalRepairApprovalSnapshotView) => EvalRepairApprovalSnapshotView;
  readonly classifyDrift: (
    prior: EvalRepairApprovalSnapshotView,
    current: EvalRepairApprovalSnapshotView,
  ) => EvalRepairDriftKind;
}
