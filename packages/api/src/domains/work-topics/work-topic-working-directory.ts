import { resolvePersistentProjectPathDetailed } from '../../utils/persistent-project-path.js';
import {
  canUseDefaultThreadWorkspace,
  resolveDefaultThreadWorkspace,
} from '../cats/services/agents/invocation/default-thread-workspace.js';
import type { Thread } from '../cats/services/stores/ports/ThreadStore.js';

type ContextThread = Pick<Thread, 'id' | 'createdBy' | 'projectPath' | 'systemKind' | 'deletedAt' | 'bootcampState'>;

/**
 * Resolve the directory the injected WorkTopic context may name as "current".
 *
 * It mirrors the execution order used by `freezeExecutionWorkspace`: a real
 * stored projectPath first, then the default workspace for the admitted ordinary
 * conversation. A stored sentinel (`default`, `games/...`) is never rendered as
 * if it were a real directory, and an unfreezable case returns `null` so the
 * prompt states the uncertainty instead of inventing a path.
 */
export async function resolveContextWorkingDirectory(userId: string, thread: ContextThread): Promise<string | null> {
  const projectPath = thread.projectPath?.trim();
  if (projectPath && projectPath !== 'default' && !projectPath.startsWith('games/')) {
    const validated = await resolvePersistentProjectPathDetailed(projectPath);
    return validated.ok ? validated.path : null;
  }
  // A bootcamp thread runs in a per-journey workspace that this context read
  // does not own; naming the platform default would be a false claim.
  if (thread.bootcampState) return null;
  if (!canUseDefaultThreadWorkspace(thread, thread.id, userId)) return null;
  const workspace = await resolveDefaultThreadWorkspace();
  return workspace.ok ? workspace.path : null;
}
