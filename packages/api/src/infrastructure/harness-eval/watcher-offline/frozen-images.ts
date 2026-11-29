import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import type { AgentServiceOptions } from '../../../domains/cats/services/types.js';

export interface FrozenWatcherImage {
  path: string;
  sha256: string;
}

function verify(images: readonly FrozenWatcherImage[]): void {
  const seen = new Set<string>();
  for (const image of images) {
    if (
      !/^[a-f0-9]{64}$/u.test(image.sha256) ||
      !isAbsolute(image.path) ||
      !basename(image.path).startsWith(`${image.sha256}.`) ||
      seen.has(image.path) ||
      !lstatSync(image.path).isFile()
    )
      throw new Error('invalid_frozen_image');
    seen.add(image.path);
    if (createHash('sha256').update(readFileSync(image.path)).digest('hex') !== image.sha256)
      throw new Error('frozen_image_digest_mismatch');
  }
}

/** The ordinary provider's trusted local-image path; no URL fetch, conversion or new tool. */
export function frozenWatcherImageOptions(
  images: readonly FrozenWatcherImage[],
): Pick<AgentServiceOptions, 'contentBlocks'> {
  verify(images);
  return { contentBlocks: images.map((image) => ({ type: 'image', url: image.path })) };
}

/** Check the actual launch, then recheck bytes immediately before the native process starts. */
export function verifyWatcherImageLaunch(args: readonly string[], images: readonly FrozenWatcherImage[]): string[] {
  const paths = args.flatMap((arg, index) => (arg === '--image' ? [args[index + 1]] : []));
  if (JSON.stringify(paths) !== JSON.stringify(images.map((image) => image.path)))
    throw new Error('frozen_image_launch_mismatch');
  verify(images);
  return images.map((image) => image.sha256);
}
