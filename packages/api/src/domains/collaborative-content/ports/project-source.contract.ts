/**
 * F333 切片 T5-B — 端口可替换性的编译期探针。
 *
 * 这里用一个不引用任何视频类、只具备相同公开方法的普通结构去满足 `ProjectSources`。
 * 一旦端口重新绑定到视频实现类（例如要求私有成员），本文件在 `tsc --noEmit` 下失败。
 * 函数从不被调用；它存在的唯一目的是让编译器替我们守卫这条边界。
 */

import type { ProjectSources } from '../runtime-composition.js';
import type { ProjectScreeningPort, ProjectSelfReviewPort, ProjectSourceWritePort } from './project-source.js';

interface StructuralProjectSources {
  readonly projects: {
    load: () => Promise<never>;
    authorize: () => Promise<void>;
    operationReceipt: () => Promise<never>;
    save: () => Promise<never>;
  };
  readonly screenings: {
    descriptor: () => Promise<never>;
  };
  readonly selfReviews: {
    attest: () => Promise<never>;
  };
}

export function admitStructuralProjectSources(sources: StructuralProjectSources): ProjectSources {
  const projects: ProjectSourceWritePort = sources.projects;
  const screenings: ProjectScreeningPort = sources.screenings;
  const selfReviews: ProjectSelfReviewPort = sources.selfReviews;
  return { projects, screenings, selfReviews };
}
