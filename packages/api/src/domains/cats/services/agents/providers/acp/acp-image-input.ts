import type { MessageContent } from '@cat-cafe/shared';
import {
  readVerifiedMessageImages,
  VerifiedMessageImageError,
} from '../../../../../../utils/verified-message-image-input.js';
import { AcpImageInputError, requireAcpImageCapability } from './acp-prompt-content.js';
import type { AcpContentBlock, AcpPromptCapabilities } from './types.js';

export async function readAcpImageBlocks(
  content: readonly MessageContent[] | undefined,
  capabilities?: AcpPromptCapabilities,
  signal?: AbortSignal,
  uploadDir?: string,
  resolveTrustedImagePath?: (hmrId: string) => Promise<string | undefined>,
): Promise<readonly AcpContentBlock[]> {
  const images = content?.filter((block) => block.type === 'image') ?? [];
  if (images.length === 0) return [];
  requireAcpImageCapability(capabilities);
  try {
    const verified = await readVerifiedMessageImages(images, signal, uploadDir, resolveTrustedImagePath);
    return Object.freeze(
      verified.map(({ mimeType, bytes }) =>
        Object.freeze({ type: 'image' as const, mimeType, data: bytes.toString('base64') }),
      ),
    );
  } catch (error) {
    if (error instanceof VerifiedMessageImageError) throw new AcpImageInputError(error.code, error.message);
    throw error;
  }
}

export function withAcpImages(text: string, images: readonly AcpContentBlock[]): string | readonly AcpContentBlock[] {
  return images.length === 0 ? text : [{ type: 'text', text }, ...images];
}
