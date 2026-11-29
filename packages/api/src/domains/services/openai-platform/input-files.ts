import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  readBoundedPayload,
  readSecretPayload,
  SECRET_PAYLOAD_MAX_BYTES,
} from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { resolveAccountStoreTopology } from '../../../config/account-store-topology.js';
import { type ImageLocator, scanJsonWithVerifiedImages, scanParsedWithVerifiedImages } from './json-image-scan.js';
import type { PlatformProvider } from './request-contract.js';
import { assertCredentialsAbsent, assertPatternFree } from './secret-admission.js';
import { verifiedVeoImagesInEnvelope } from './veo-image-role.js';

export interface PlatformInputOptions {
  projectRoot: string;
  fileRoot: string;
  credentials: readonly string[];
  /** The resolved account's provider. The sender sets it; the request file pre-read has no account yet. */
  provider?: PlatformProvider;
}
export function assertNoRequestCredential(
  content: string | Uint8Array,
  credentials: readonly string[],
  field = 'request',
): void {
  assertCredentialsAbsent(content, credentials);
  assertPatternFree(content, field);
}

/** The caller selects the input directory; realpath and the shared payload reader own file admission. */
export function createPlatformInputReader(options: PlatformInputOptions) {
  const topology = resolveAccountStoreTopology(options.projectRoot);
  const credentialFiles = [topology.primaryRoot, topology.legacyRoot].flatMap((root) =>
    root
      ? ['credentials.json', 'provider-profiles.secrets.local.json'].map((name) => resolve(root, '.cat-cafe', name))
      : [],
  );
  const credentialSources = { files: credentialFiles, directories: [] };
  const fileRoot = realpathSync(options.fileRoot);
  let total = 0;
  const count = (content: string | Uint8Array) => {
    total += Buffer.byteLength(content);
    if (total > 128 * 1024 * 1024) throw new Error('Platform request exceeds input limit');
  };
  const accept = (content: string | Uint8Array) => {
    count(content);
    assertNoRequestCredential(content, options.credentials);
  };
  /** The file's real path, once it is inside the selected root and not a credential store. */
  const admit = (path: string): string => {
    const resolved = realpathSync(resolve(fileRoot, path));
    const child = relative(fileRoot, resolved);
    if (child === '..' || child.startsWith('../') || child.startsWith('..\\') || isAbsolute(child))
      throw new Error('Platform input file escapes the selected file root');
    if (/(?:^|[\\/])\.cat-cafe[\\/](?:credentials\.json|provider-profiles\.secrets\.local\.json)$/i.test(resolved))
      throw new Error('Platform input cannot be a credential store');
    return resolved;
  };
  return {
    accept,
    /** The JSON text about to be sent: exact credentials everywhere, patterns on the text or, for verified images, their bytes. */
    acceptJson(body: string, locate?: ImageLocator) {
      // Stated here because a verified image is not scanned as part of the text, which is where the limit also bites.
      if (Buffer.byteLength(body) > SECRET_PAYLOAD_MAX_BYTES) throw new Error('secret_payload_size_limit');
      count(body);
      assertCredentialsAbsent(body, options.credentials);
      if (!locate || !scanJsonWithVerifiedImages(body, locate, options.credentials, 'request.body'))
        assertPatternFree(body, 'request.body');
    },
    read(path: string): Buffer {
      const content = readSecretPayload(admit(path), fileRoot, credentialSources);
      accept(content);
      return content;
    },
    /**
     * The request file itself. One bounded read of one descriptor, then the same role check the sender applies, so a
     * Veo image is judged by its decoded bytes here too. Returns the parsed envelope the sender will serialize.
     */
    readRequest(path: string): unknown {
      const bytes = readBoundedPayload(admit(path), fileRoot, credentialSources);
      count(bytes);
      assertCredentialsAbsent(bytes, options.credentials);
      let envelope: unknown;
      try {
        envelope = JSON.parse(bytes.toString('utf8'));
      } catch (error) {
        assertPatternFree(bytes, 'request file');
        throw error;
      }
      if (!scanParsedWithVerifiedImages(envelope, verifiedVeoImagesInEnvelope, options.credentials, ''))
        assertPatternFree(bytes, 'request file');
      return envelope;
    },
  };
}
