import type { CatCafeConfig } from '@cat-cafe/shared';
import { projectRoleCatalog } from '../domains/cats/roles/role-catalog-projection.js';
import { roleConfigurationRevision } from '../domains/cats/roles/write-role.js';
import { saveSpan } from '../utils/member-save-diagnostics.js';
import { readRoleCatalogTemplate, readStoredCatCatalog } from './cat-catalog-store.js';
import { resolveProjectTemplatePath } from './project-template-path.js';

import { type RuntimeCatUpdate, updateRuntimeCat, withRuntimeCatMutationLock } from './runtime-cat-catalog.js';

export class MemberConfigurationConflict extends Error {
  readonly statusCode = 409;
  constructor() {
    super('成员已在其他页面修改。草稿已保留，请重新读取后核对再保存。');
  }
}

export class MemberConfigurationRevisionRequired extends Error {
  readonly statusCode = 428;
  constructor() {
    super('缺少成员保存版本，请重新读取成员配置后再操作。');
  }
}

/** A member-scoped validator read from disk, never from a stale registry cache. */
export function memberConfigurationRevision(projectRoot: string, catId: string): string | undefined {
  const stored = readStoredCatCatalog(projectRoot);
  if (stored === null) return undefined;
  const template = readRoleCatalogTemplate(resolveProjectTemplatePath(projectRoot));
  const { source } = projectRoleCatalog(stored.toString('utf8'), template, true);
  return roleConfigurationRevision(JSON.parse(source) as CatCafeConfig, catId);
}

/** The caller holds the existing catalog mutation lock through its complete mutation. */
export function assertMemberConfigurationRevision(projectRoot: string, catId: string, expected: string | undefined) {
  if (expected === undefined) throw new MemberConfigurationRevisionRequired();
  if (saveSpan('catalog.revision', () => memberConfigurationRevision(projectRoot, catId)) !== expected)
    throw new MemberConfigurationConflict();
}

export function updateMemberWithRevision(
  projectRoot: string,
  catId: string,
  expected: string | undefined,
  patch: RuntimeCatUpdate,
) {
  return withRuntimeCatMutationLock(projectRoot, () => {
    assertMemberConfigurationRevision(projectRoot, catId, expected);
    return saveSpan('catalog.persist', () => updateRuntimeCat(projectRoot, catId, patch));
  });
}
