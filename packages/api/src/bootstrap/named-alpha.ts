import { resolveNamedAlphaRuntimeBoundary } from '../config/alpha-coordinates.js';
import { validateNamedAlphaStorage } from '../config/named-alpha-storage.js';

// Selected literally by the native launcher. Optional preload/npm variables
// cannot suppress admission, and missing coordinates are a refusal, not a mode switch.
try {
  const boundary = await resolveNamedAlphaRuntimeBoundary(process.env);
  if (!boundary) throw new Error('Named Alpha API requires launcher-owned coordinates');
  const storage = validateNamedAlphaStorage(boundary.coordinates, process.env);
  console.info(
    `[named-alpha] API admission ${JSON.stringify({
      pid: process.pid,
      head: boundary.coordinates.targetSha,
      instance: boundary.coordinates.instance,
      ...storage,
    })}`,
  );
} catch (error) {
  console.error('[named-alpha] API admission refused:', error instanceof Error ? error.message : String(error));
  process.exit(78);
}

// Keep admission and production composition in the same process. No store or
// scanner is imported until admission has succeeded.
await import('../index.js');
