/**
 * F333 插件化波次 1 / D3 前置接口反转（切片 T5-B）— 项目源端口（唯一接缝）。
 *
 * `collaborative-content` 曾直接 import `video-studio/project` 的类与类型（17 处）。
 * 现在这些引用只落在本文件：Host 侧持有“项目源”契约，运行期装配由视频域自己的
 * `createVideoProjectComposition` 完成并注入。`project` 迁出为插件后，只需把本文件的
 * re-export 换成插件提供的契约，调用点零改动。
 *
 * 依赖纪律：本文件只允许 type-only re-export，不引入任何运行期实现，
 * 以保证 Host 不因加载端口而加载视频域代码。
 */

export type {
  AuthorizeVideoProjectCat,
  VideoProjectPermission,
  VideoProjectPrincipal,
} from '../../video-studio/project/access.js';
export type { AuthorizeScreeningCatSource } from '../../video-studio/project/screening-types.js';
export type { VideoProjectScreeningService } from '../../video-studio/project/screening-service.js';
export type {
  AuthorizeVideoProjectSelfReviewSource,
  VideoProjectSelfReviewService,
} from '../../video-studio/project/self-review.js';
export type { VideoProjectService } from '../../video-studio/project/service.js';
export type { VideoProjectReadPort, VideoProjectSnapshot } from '../../video-studio/project/types.js';