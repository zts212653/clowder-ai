const CACHE_TTL_MS = 30_000;
const CACHE_LIMIT = 2_048;

type WorkspaceLinkResolution = { locator: { worktreeId: string; path: string }; mime: string; physicalPath: string };

const resolutions = new Map<string, { expiresAt: number; value: Promise<WorkspaceLinkResolution | undefined> }>();
let generation = 0;

export function workspaceLinkArtifactGeneration(): number {
  return generation;
}

export function invalidateWorkspaceLinkArtifactCache(): void {
  generation += 1;
  resolutions.clear();
}

export function resolveWorkspaceLinkArtifactCached(
  key: string,
  resolve: () => Promise<WorkspaceLinkResolution>,
  isConfirmedMissing: (error: unknown) => boolean,
): Promise<WorkspaceLinkResolution | undefined> {
  const now = Date.now();
  const cached = resolutions.get(key);
  if (cached && cached.expiresAt > now) {
    resolutions.delete(key);
    resolutions.set(key, cached);
    return cached.value;
  }
  if (cached) resolutions.delete(key);
  const oldest = resolutions.keys().next();
  if (resolutions.size >= CACHE_LIMIT && !oldest.done) resolutions.delete(oldest.value);

  const value = resolve().catch((error: unknown) => {
    if (isConfirmedMissing(error)) return undefined;
    if (resolutions.get(key)?.value === value) resolutions.delete(key);
    throw error;
  });
  resolutions.set(key, { expiresAt: now + CACHE_TTL_MS, value });
  return value;
}
