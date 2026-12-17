/**
 * Image Path Extraction
 * Extracts absolute file paths from MessageContent blocks for CLI passthrough.
 */

import { resolve } from 'node:path';
import type { MessageContent } from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { getDefaultUploadDir, resolveInternalRouteUrl } from '../../../../../utils/upload-paths.js';

const log = createModuleLogger('image-paths');

/**
 * Emitted instead of the resolver's own failure. The Host resolver reads a
 * private media ledger, so its messages can carry the ledger location
 * (`ENOENT ... open '<private dir>/blobs/hmr_...'`) or byte-level detail. The
 * code below is the only text that may cross into an emitted error or audit row.
 */
export const IMAGE_ATTACHMENT_UNAVAILABLE = 'image_attachment_unavailable';

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * Extract absolute image file paths from contentBlocks.
 * Converts relative URL paths (/uploads/foo.png) to absolute filesystem paths.
 * @param uploadDir Override for the upload directory (defaults to UPLOAD_DIR env or './uploads')
 */
export function extractImagePaths(contentBlocks: readonly MessageContent[] | undefined, uploadDir?: string): string[] {
  if (!contentBlocks) return [];

  const paths: string[] = [];
  const resolvedUploadDir = getDefaultUploadDir(uploadDir ?? process.env.UPLOAD_DIR);
  for (const block of contentBlocks) {
    if (block.type !== 'image') continue;
    const url = block.url;
    if (url.startsWith('/uploads/')) {
      const filename = url.slice('/uploads/'.length);
      paths.push(resolve(resolvedUploadDir, filename));
    } else if (url.startsWith('/')) {
      paths.push(resolve(url));
    }
  }
  return paths;
}

/**
 * Resolve HMR images only inside a Host-owned cat invocation, through the verified ledger.
 *
 * Fail-closed: a path is returned only after the resolver verified the bytes. When
 * verification throws (blob deleted, bytes rewritten after registration) the failure is
 * rethrown as {@link IMAGE_ATTACHMENT_UNAVAILABLE}, so an unverified path never becomes a
 * trusted path and the private ledger location never reaches the caller's error surface.
 * A reference the ledger cannot resolve yields no path — the image is not delivered, but
 * the caller keeps working on text.
 */
export async function extractTrustedImagePaths(
  contentBlocks: readonly MessageContent[] | undefined,
  uploadDir: string | undefined,
  resolveHmrPath: ((hmrId: string) => Promise<string | undefined>) | undefined,
): Promise<string[]> {
  const paths: string[] = [];
  for (const block of contentBlocks ?? []) {
    if (block.type !== 'image') continue;
    if (block.url.startsWith('hmr:')) {
      if (!/^hmr:hmr_[A-Za-z0-9_-]{32}$/.test(block.url)) {
        log.warn('Dropping malformed HMR image reference');
        continue;
      }
      if (!resolveHmrPath) {
        log.warn({ hmrId: block.url.slice(4) }, 'HMR image reference has no Host resolver; image not delivered');
        continue;
      }
      const hmrId = block.url.slice(4);
      let path: string | undefined;
      try {
        path = await resolveHmrPath(hmrId);
      } catch (err) {
        log.warn({ hmrId, code: errorCodeOf(err) }, 'HMR image failed ledger verification; refusing unverified bytes');
        throw new Error(IMAGE_ATTACHMENT_UNAVAILABLE);
      }
      if (path) paths.push(path);
      else log.warn({ hmrId }, 'HMR image has no ledger record; image not delivered');
    } else {
      paths.push(...extractImagePaths([block], uploadDir));
    }
  }
  return paths;
}

/**
 * F211-REG3 (Layer B): extract workspace-reachable HTTP image URLs from contentBlocks.
 * External runtimes (Antigravity/Bengal) cannot read absolute filesystem imagePaths under
 * cat-cafe-runtime/uploads because the IDE workspace root rejects them ("Path outside
 * workspace root"). An HTTP url served by the API `/uploads/` static route IS reachable, so
 * the carrier can fetch the bytes. Actual in-IDE rendering remains an Antigravity carrier
 * (F061) concern — this only removes the path-reachability blocker.
 */
export function extractImageUrls(contentBlocks: readonly MessageContent[] | undefined): string[] {
  if (!contentBlocks) return [];

  const urls: string[] = [];
  for (const block of contentBlocks) {
    if (block.type !== 'image') continue;
    const url = block.url;
    if (url.startsWith('/uploads/') || url.startsWith('http://') || url.startsWith('https://')) {
      urls.push(resolveInternalRouteUrl(url));
    }
  }
  return urls;
}
