import type { ImageLocator, Pointer, VerifiedImage } from './json-image-scan.js';
import { decodeCompletePng } from './png-container.js';
import { newDecodeBudget } from './png-image-data.js';
import type { PlatformProvider } from './request-contract.js';

// The one coordinate where a Veo input image travels: Vertex publisher model veo-*, long-running predict.
const COORDINATE =
  /^\/v1(?:beta1)?\/(?:projects\/[^/:]+\/locations\/[^/:]+\/)?publishers\/google\/models\/veo-[^/:]+:predictLongRunning$/u;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isVeoCoordinate(method: unknown, path: unknown): boolean {
  return method === 'POST' && typeof path === 'string' && COORDINATE.test(path.split('?', 1)[0] ?? '');
}

/**
 * `instances[n].image.bytesBase64Encoded` holding strict Base64 of a complete PNG. That field and nothing else:
 * not the sibling metadata, not lastFrame or reference images, not any other field that happens to hold Base64.
 */
export function verifiedVeoImages(body: unknown, base: Pointer = []): VerifiedImage[] {
  const instances = isObject(body) ? body.instances : undefined;
  if (!Array.isArray(instances)) return [];
  // One budget for the whole body: an image that would overspend it is simply not verified and gets the text scan.
  const budget = newDecodeBudget();
  return instances.flatMap((instance, index) => {
    const image = isObject(instance) ? instance.image : undefined;
    const encoded = isObject(image) ? image.bytesBase64Encoded : undefined;
    const bytes = typeof encoded === 'string' ? decodeCompletePng(encoded, budget) : null;
    return bytes ? [{ pointer: [...base, 'instances', index, 'image', 'bytesBase64Encoded'], bytes }] : [];
  });
}

/** The sender's role check: the resolved account is Google, and the request names the Veo coordinate. */
export function veoImageLocator(
  provider: PlatformProvider | undefined,
  method: string,
  path: string,
): ImageLocator | undefined {
  return provider === 'google' && isVeoCoordinate(method, path) ? (body) => verifiedVeoImages(body) : undefined;
}

/**
 * The same check for a whole request file read before any account is resolved, so the provider is not known yet.
 * It only decides how the file is pre-scanned; the sender repeats the check with the resolved account.
 */
export function verifiedVeoImagesInEnvelope(envelope: unknown): VerifiedImage[] {
  const request = isObject(envelope) ? envelope.request : undefined;
  return isObject(request) && isVeoCoordinate(request.method, request.path)
    ? verifiedVeoImages(request.body, ['request', 'body'])
    : [];
}
