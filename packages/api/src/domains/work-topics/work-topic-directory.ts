import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { WorkTopic, WorkTopicDetailResponse, WorkTopicDirectorySpec } from '@cat-cafe/shared';
import { WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import { assertTopicDirectoryTarget } from '../../utils/topic-private-path.js';
import { resolveDefaultThreadWorkspace } from '../cats/services/agents/invocation/default-thread-workspace.js';
import { resolveBindingEffectivePath } from './work-topic-directory-probe.js';
import { WorkTopicError } from './work-topic-errors.js';

export interface WorkTopicWorkspaceRoot {
  readonly ok: boolean;
  readonly path?: string;
  readonly error?: string;
}

export type TopicWorkspaceRootResolver = () => Promise<WorkTopicWorkspaceRoot>;

const TOPIC_ID_PATTERN = /^wtopic_[A-Za-z0-9_-]{1,80}$/;

/** Reuses the Host's existing persistent-workspace validation (root must be writable, outside runtime). */
export async function defaultWorkspaceRoot(): Promise<WorkTopicWorkspaceRoot> {
  const workspace = await resolveDefaultThreadWorkspace();
  return workspace.ok ? { ok: true, path: workspace.path } : { ok: false, error: workspace.error };
}

/**
 * Lazily create `<CAT_CAFE_WORKSPACE_ROOT>/topics/<topicId>/`.
 *
 * The directory is topic-private and is never registered as a global F063
 * linked root — reads/writes go through the topic-scoped file service.
 */
export async function ensureTopicDirectory(
  topic: WorkTopic,
  resolveWorkspaceRoot: TopicWorkspaceRootResolver,
  now: () => number,
): Promise<{ topic: WorkTopic; spec: WorkTopicDirectorySpec }> {
  if (!TOPIC_ID_PATTERN.test(topic.id)) {
    throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'Invalid work topic id');
  }
  const workspace = await resolveWorkspaceRoot();
  if (!workspace.ok || !workspace.path) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.WORKSPACE_UNAVAILABLE,
      workspace.error ?? 'Persistent workspace is not configured',
    );
  }
  const target = join(workspace.path, 'topics', topic.id);
  try {
    await assertTopicDirectoryTarget(target, workspace.path);
  } catch (error) {
    throw new WorkTopicError(
      WORK_TOPIC_ERROR_CODES.INVALID_PATH,
      error instanceof Error ? error.message : 'Topic directory target is unsafe',
    );
  }
  await mkdir(target, { recursive: true });
  const [canonicalTarget, canonicalRoot] = await Promise.all([realpath(target), realpath(workspace.path)]);
  const escaped = relative(canonicalRoot, canonicalTarget);
  if (escaped.startsWith('..') || isAbsolute(escaped)) {
    throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'Topic directory escapes the workspace root');
  }
  // Identity check: the canonical target must be exactly this topic's directory.
  // Inside-workspace redirection (a symlinked `topics/<id>` pointing at an ordinary
  // directory, or a tampered spec) must never become a private-file auth root.
  const expected = join(canonicalRoot, 'topics', topic.id);
  if (canonicalTarget !== expected && canonicalTarget.toLowerCase() !== expected.toLowerCase()) {
    throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'Topic directory does not match the topic id');
  }
  const spec: WorkTopicDirectorySpec = {
    rootKind: 'persistent-workspace',
    relativePath: `topics/${topic.id}`,
    canonicalPath: canonicalTarget,
  };
  if (topic.topicDir?.canonicalPath === canonicalTarget) return { topic, spec };
  return { topic: { ...topic, topicDir: spec, updatedAt: now() }, spec };
}

/** Read-only description for the topic detail view; never creates the directory. */
export async function describeTopicDirectory(
  topic: WorkTopic,
  resolveWorkspaceRoot: TopicWorkspaceRootResolver,
): Promise<WorkTopicDetailResponse['topicDirectory']> {
  const workspace = await resolveWorkspaceRoot();
  if (!workspace.ok || !workspace.path) return { available: false, reason: 'workspace_unavailable' };
  const expected = join(workspace.path, 'topics', topic.id);
  if (!topic.topicDir) return { available: false, path: expected, reason: 'missing' };
  const probe = await resolveBindingEffectivePath({
    bindingId: 'topic-dir',
    topicId: topic.id,
    label: 'topic-dir',
    canonicalPath: topic.topicDir.canonicalPath,
    createdAt: 0,
    updatedAt: 0,
  });
  return probe.ok
    ? { available: true, path: probe.path }
    : { available: false, path: topic.topicDir.canonicalPath, reason: probe.reason };
}
