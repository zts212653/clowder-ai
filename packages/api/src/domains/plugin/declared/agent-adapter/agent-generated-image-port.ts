import { realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import type { RichMediaGalleryBlock } from '@cat-cafe/shared';
import type { AgentAdapterLaunchPlan, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { IMAGE_MIME_BY_EXTENSION } from '../../../../utils/image-storage.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { publishGeneratedImage } from '../../../cats/services/agents/providers/generated-image-publication.js';
import { readAgentAssetPaths } from './launch/agent-launch-gatekeeper.js';

export function createAgentGeneratedImagePort(
  source: { root: string; sharedStateRoot?: string; plan: AgentAdapterLaunchPlan } | undefined,
  nativeSessionId: string | undefined,
  context:
    | {
        invocationId: string;
        generatedImageUploadDir?: string;
        recordNativeGeneratedImage?: (block: RichMediaGalleryBlock) => void;
      }
    | undefined,
  assertCurrent: () => void | Promise<void>,
): AgentAdapterNativeRuntime['publishGeneratedImage'] {
  const plan = source?.plan;
  const output = plan?.executable.source === 'packageNode' ? plan.executable.nativeInput?.generatedImages : undefined;
  if (!output || !source || !nativeSessionId || !context?.recordNativeGeneratedImage) return;
  const { root, sharedStateRoot } = source;
  const { provider, tool, directory } = output;
  const { invocationId, generatedImageUploadDir, recordNativeGeneratedImage } = context;
  const published = new Set<string>();
  return async ({ path, digest, nativeSessionId: sessionId, turnId, itemId }, signal) => {
    signal.throwIfAborted();
    if (sessionId !== nativeSessionId || !isAbsolute(path)) return;
    const extension = extname(path);
    const filename = basename(path);
    const mimeType = IMAGE_MIME_BY_EXTENSION[extension.toLowerCase()];
    if (!mimeType || basename(filename, extension) !== itemId || published.has(filename)) return;
    const relative = [directory, nativeSessionId, filename].join('/');
    if (!pathsEqual(path, join(root, relative))) return;
    await assertCurrent();
    if (sharedStateRoot && !pathsEqual(await realpath(join(root, directory)), join(sharedStateRoot, directory))) return;
    const { physicalFile } = await readAgentAssetPaths(
      [{ id: 'physicalFile', path: relative }],
      sharedStateRoot ?? root,
    );
    signal.throwIfAborted();
    const image = await publishGeneratedImage({
      sourcePath: physicalFile,
      mimeType,
      provider,
      toolName: tool,
      publicationKey: `${provider}-${nativeSessionId}-${filename}`,
      uploadDir: generatedImageUploadDir,
      title: `${provider}:${tool}`,
      alt: 'generated image',
      nativeOrigin: { provider, invocationId, sessionId, turnId, itemId, blobDigest: digest as `sha256:${string}` },
    });
    await assertCurrent();
    signal.throwIfAborted();
    published.add(filename);
    recordNativeGeneratedImage(image.richBlock);
  };
}
