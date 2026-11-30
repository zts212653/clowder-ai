/**
 * F333 插件化波次 1 / D3 前置接口反转（切片 T5-B）— Host 侧项目源契约。
 *
 * `collaborative-content` 只依赖本文件的窄接口：读取、鉴权、回执、保存、描述与自评。
 * 视频域实现按结构满足这些接口，由组合根注入；本文件不 import 任何
 * `video-studio/project` 模块（含类型），`project` 迁出为插件时替换实现即可。
 *
 * 共享数据结构复用 `@cat-cafe/shared`；回执类型仍来自 content-owner（T1 迁出前）。
 */

import type { VideoProjectDocumentV1, VideoProjectScreening, VideoProjectSelfReview } from '@cat-cafe/shared';
import type { ContentSettlementReceiptV1 } from '../../video-studio/content-owner/types.js';

export type ProjectSourceActor =
  | { readonly kind: 'human'; readonly actorId: string }
  | { readonly kind: 'cat'; readonly actorId: string };

/** Authenticated Host caller identity; never parsed from a project/document payload. */
export interface ProjectSourcePrincipal {
  readonly userId: string;
  readonly actor: ProjectSourceActor;
  readonly invocationId?: string;
}

export type ProjectSourcePermission = 'read' | 'write';

export type AuthorizeProjectSourceCat = (input: {
  readonly principal: ProjectSourcePrincipal;
  readonly contentRef: string;
  readonly permission: ProjectSourcePermission;
}) => Promise<void>;

export interface ProjectSourceSnapshot {
  readonly contentRef: string;
  readonly ownerRevision: number;
  readonly blobDigest: `sha256:${string}`;
  readonly document: VideoProjectDocumentV1;
}

export interface ProjectSourceReadPort {
  load(input: {
    readonly principal: ProjectSourcePrincipal;
    readonly contentRef: string;
    readonly ownerRevision?: number;
  }): Promise<ProjectSourceSnapshot>;
  authorize(input: {
    readonly principal: ProjectSourcePrincipal;
    readonly contentRef: string;
    readonly permission: ProjectSourcePermission;
  }): Promise<void>;
  operationReceipt(input: {
    readonly principal: ProjectSourcePrincipal;
    readonly contentRef: string;
    readonly operationId: string;
  }): Promise<ContentSettlementReceiptV1 | undefined>;
}

export interface ProjectSourceSaveInput {
  readonly principal: ProjectSourcePrincipal;
  readonly contentRef: string;
  readonly expectedOwnerRevision: number;
  readonly operationId: string;
  readonly document: unknown;
}

export interface ProjectSourceWritePort extends ProjectSourceReadPort {
  save(input: ProjectSourceSaveInput): Promise<ContentSettlementReceiptV1>;
}

export interface ProjectScreeningPort {
  descriptor(input: {
    readonly principal: ProjectSourcePrincipal;
    readonly contentRef: string;
    readonly screeningId: string;
  }): Promise<{ readonly screening: VideoProjectScreening }>;
}

export interface ProjectSelfReviewInput {
  readonly principal: ProjectSourcePrincipal;
  readonly contentRef: string;
  readonly expectedOwnerRevision: number;
  readonly operationId: string;
  readonly id: string;
  readonly input: VideoProjectSelfReview['input'];
  readonly segmentIds: readonly string[];
  readonly conclusion: VideoProjectSelfReview['conclusion'];
  /** Source evidence the implementation iterates; required so the Host contract cannot under-specify it. */
  readonly refs: readonly string[];
}

export interface ProjectSelfReviewPort {
  /**
   * Declared as a function property (not a method) so production injection is checked
   * with strict parameter contravariance: the Host contract must satisfy everything the
   * video implementation reads (砚砚 review, `refs` under-specification).
   */
  readonly attest: (input: ProjectSelfReviewInput) => Promise<{
    readonly receipt: ContentSettlementReceiptV1;
    readonly selfReview: unknown;
  }>;
}
