import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { RichMediaGalleryBlock } from '@cat-cafe/shared';
import type { AgentAdapterLaunchPlan } from '@clowder-ai/agent-contract';
import sharp from 'sharp';
import { publishGeneratedImage } from '../src/domains/cats/services/agents/providers/generated-image-publication.js';
import {
  codexImageOriginEnvelope,
  codexNativeImageOutputs,
} from '../src/domains/collaborative-content/modification/media-publication/codex-native-image-origin.js';
import { createAgentGeneratedImagePort } from '../src/domains/plugin/declared/agent-adapter/agent-generated-image-port.js';

const plan = {
  id: 'image-output',
  action: 'openSession',
  args: [],
  cwd: 'workspace',
  transport: 'stdio',
  executable: {
    source: 'packageNode',
    command: 'fixture.mjs',
    nativeInput: {
      generatedImages: { directory: 'generated_images', provider: 'codex', tool: 'image_gen' },
    },
  },
} satisfies AgentAdapterLaunchPlan;

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'f309-native-image-')));
  directories.push(root);
  const sessionId = 'native-session';
  const codexHome = join(root, 'codex');
  const session = join(codexHome, 'generated_images', sessionId);
  await mkdir(session, { recursive: true });
  const generated = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#48705b' } })
    .png()
    .toBuffer();
  const sourcePath = join(session, 'exec-generated.png');
  await writeFile(sourcePath, generated);
  await writeFile(join(session, 'old-unpublished.png'), 'old native turn');
  const origin = {
    invocationId: 'producing-child',
    envelopes: [
      { direction: 'outbound', envelope: { id: 11, method: 'turn/start', params: { threadId: sessionId } } },
      { direction: 'inbound', envelope: { id: 11, result: { turn: { id: 'native-turn' } } } },
      {
        direction: 'inbound',
        envelope: {
          method: 'item/completed',
          params: {
            threadId: sessionId,
            turnId: 'native-turn',
            item: {
              type: 'imageGeneration',
              id: 'exec-generated',
              status: 'completed',
              savedPath: sourcePath,
              result: generated.toString('base64'),
              failure: null,
            },
          },
        },
      },
    ],
  };
  const options = Object.assign(
    { codexSessionId: sessionId, codexHome, uploadDir: join(root, 'uploads') },
    {
      nativeSource: origin,
    },
  );
  return { options, origin, sourcePath, root };
}

test('the accepted native image output binds its producing child and excludes old session files', async () => {
  const f = await fixture();
  const projected = {
    ...f.origin,
    envelopes: f.origin.envelopes
      .map((entry) => codexImageOriginEnvelope(entry.direction, entry.envelope))
      .filter(Boolean),
  };
  const images = codexNativeImageOutputs(projected, f.options.codexSessionId);
  assert.equal(images.length, 1, 'session discovery cannot attribute an old image to this child');
  assert.deepEqual(images[0]?.origin, {
    provider: 'codex',
    invocationId: 'producing-child',
    sessionId: 'native-session',
    turnId: 'native-turn',
    itemId: 'exec-generated',
    blobDigest: `sha256:${(await import('node:crypto'))
      .createHash('sha256')
      .update(await readFile(f.sourcePath))
      .digest('hex')}`,
  });
});

test('signed publication verifies a managed artifact alias and replays the same proven upload', async () => {
  const f = await fixture();
  const root = join(f.root, 'managed');
  await mkdir(root);
  const alias = join(root, 'generated_images');
  await symlink(
    join(f.options.codexHome, 'generated_images'),
    alias,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const [image] = codexNativeImageOutputs(f.origin, f.options.codexSessionId);
  assert.ok(image);
  const blocks: RichMediaGalleryBlock[] = [];
  const publish = (sharedStateRoot?: string) =>
    createAgentGeneratedImagePort(
      { root, sharedStateRoot, plan },
      image.origin.sessionId,
      {
        invocationId: image.origin.invocationId,
        generatedImageUploadDir: f.options.uploadDir,
        recordNativeGeneratedImage: (block) => blocks.push(block),
      },
      () => {},
    )!;
  const proof = {
    path: join(alias, image.origin.sessionId, 'exec-generated.png'),
    nativeSessionId: image.origin.sessionId,
    turnId: image.origin.turnId,
    itemId: image.origin.itemId,
    digest: image.origin.blobDigest,
  };
  const signal = new AbortController().signal;
  await assert.rejects(publish()(proof, signal));
  await publish(f.root)(proof, signal);
  assert.deepEqual(blocks, []);
  await publish(f.options.codexHome)(proof, signal);
  await publish(f.options.codexHome)(proof, signal);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], blocks[1]);
  await writeFile(f.sourcePath, 'different image');
  await assert.rejects(publish(f.options.codexHome)(proof, signal), /do not match their native generation/);
});

for (const variant of [
  'missing-acceptance',
  'other-turn',
  'other-session',
  'outbound-result',
  'failed-output',
] as const) {
  test(`native ${variant} does not establish image ownership`, async () => {
    const f = await fixture();
    const completion = f.origin.envelopes[2];
    assert.ok(completion?.envelope.params?.item);
    if (variant === 'missing-acceptance') f.origin.envelopes.splice(1, 1);
    if (variant === 'other-turn') completion.envelope.params.turnId = 'old-turn';
    if (variant === 'other-session') completion.envelope.params.threadId = 'other-session';
    if (variant === 'outbound-result') completion.direction = 'outbound';
    if (variant === 'failed-output') completion.envelope.params.item.status = 'failed';
    assert.deepEqual(codexNativeImageOutputs(f.origin, f.options.codexSessionId), []);
  });
}

test('a changed source between native verification and publication leaves no unproven upload', async () => {
  const f = await fixture();
  const [output] = codexNativeImageOutputs(f.origin, 'native-session');
  assert.ok(output);
  const changed = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#be6d47' } })
    .png()
    .toBuffer();
  await writeFile(f.sourcePath, changed);
  await mkdir(f.options.uploadDir);
  await assert.rejects(
    publishGeneratedImage({
      sourcePath: f.sourcePath,
      mimeType: 'image/png',
      publicationKey: 'native-verified-before-source-change',
      provider: 'codex',
      toolName: 'image_gen',
      uploadDir: f.options.uploadDir,
      nativeOrigin: output.origin,
    }),
    /do not match their native generation/,
  );
  assert.deepEqual(await readdir(f.options.uploadDir), []);
});

test('duplicate native completion is one publication, while conflicting path and digest cannot publish', async () => {
  const f = await fixture();
  const completion = f.origin.envelopes[2];
  assert.ok(completion);
  f.origin.envelopes.push(structuredClone(completion));
  assert.equal(codexNativeImageOutputs(f.origin, f.options.codexSessionId).length, 1);
  const conflict = structuredClone(completion);
  assert.ok(conflict.envelope.params?.item);
  conflict.envelope.params.item.savedPath = join(
    f.options.codexHome,
    'generated_images/native-session/old-unpublished.png',
  );
  f.origin.envelopes.push(conflict);
  assert.deepEqual(
    codexNativeImageOutputs(f.origin, f.options.codexSessionId),
    [],
    'conflicting native identity cannot silently pick a file',
  );
});
