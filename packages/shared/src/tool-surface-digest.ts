import { createHash } from 'node:crypto';
import { canonicalJson, type ToolSurfaceBySourceEntry } from './types/tool-surface-telemetry.js';

/**
 * Server-only digest helpers for MCP tool-surface telemetry.
 *
 * Extracted from `types/tool-surface-telemetry.ts` for the same reason
 * `profile-revision.ts` was extracted from `profile-contract.ts`: importing
 * `node:crypto` from the shared root barrel breaks browser bundles. The API
 * imports these through the `@cat-cafe/shared/tool-surface-digest` subpath.
 */

/**
 * sha256 over the canonical JSON of the complete bySource content (entries are
 * order-normalized first). This is the digest persisted in `surfaceDigest`;
 * the unknown provider_sent shape digests the empty surface (`[]`).
 */
export function createToolSurfaceDigest(bySource: readonly ToolSurfaceBySourceEntry[]): `sha256:${string}` {
  const normalized = bySource
    .map((entry) => ({ entry, canonical: canonicalJson(entry) }))
    .sort((left, right) => (left.canonical < right.canonical ? -1 : left.canonical > right.canonical ? 1 : 0))
    .map(({ entry }) => entry);
  return `sha256:${createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex')}`;
}

/** Digest of the empty surface, used for the honest provider_sent-unknown shape. */
export function emptyToolSurfaceDigest(): `sha256:${string}` {
  return createToolSurfaceDigest([]);
}
