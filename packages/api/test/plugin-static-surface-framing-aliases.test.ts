import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { startStaticSurfaceServer } from '../src/domains/plugin/external-runtime/static-surface-server.js';

const html = '<!doctype html><p>Framing alias fixture</p>';
const contribution = {
  type: 'content-preview-provider',
  id: 'preview',
  formats: [
    { extension: 'pptx', mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  ],
  bridgeVersion: '1.0.0',
  surface: {
    entrypoint: 'renderer/index.html',
    integrity: `sha256-${createHash('sha256').update(html).digest('base64')}`,
    sandbox: 'dedicated-origin-iframe',
    navigationPolicy: 'navigation-api-deny',
  },
} as const;
const manifest = {
  pluginId: 'dev.clowder.framing-alias-fixture',
  name: 'Framing alias fixture',
  version: '0.1.0',
  contractVersion: '0.1.0',
  runtime: { transport: 'builtin' },
  contributions: [contribution],
  features: [
    {
      id: 'preview',
      name: 'Preview',
      resources: [],
      contributions: [{ type: contribution.type, id: contribution.id }],
    },
  ],
} satisfies PluginManifest;

async function surfaceCsp(t, containment: { kind: 'editor'; parentOrigin: string } | { kind: 'desktop-companion' }) {
  const rootDir = await mkdtemp(join(tmpdir(), 'clowder-surface-framing-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  await mkdir(join(rootDir, 'renderer'));
  await writeFile(join(rootDir, 'renderer', 'index.html'), html);
  const surface = await startStaticSurfaceServer({
    package: { rootDir, manifest, verifyIntegrity: async () => {}, release: async () => {} },
    contributions: [contribution],
    containment,
    isCurrent: async () => true,
  });
  t.after(() => surface.close());
  const origin = new URL(surface.origin);
  const response = await new Promise<{ csp: string | undefined }>((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: origin.port,
        agent: false,
        path: surface.pathPrefix + contribution.surface.entrypoint,
        headers: { host: origin.host },
      },
      (res) => {
        res.resume();
        res.once('end', () => resolve({ csp: res.headers['content-security-policy'] as string | undefined }));
        res.once('error', reject);
      },
    );
    req.once('error', reject);
    req.end();
  });
  assert.equal(response.csp !== undefined, true);
  return response.csp as string;
}

function frameAncestors(csp: string) {
  return /frame-ancestors ([^;]+)/u.exec(csp)?.[1].trim();
}

test('a localhost editor origin also allows the 127.0.0.1 page alias', async (t) => {
  const csp = await surfaceCsp(t, { kind: 'editor', parentOrigin: 'http://localhost:3103' });
  assert.equal(
    frameAncestors(csp),
    'http://localhost:3103 http://127.0.0.1:3103',
    'a browser opened via any loopback alias of the frontend port must be able to frame the renderer',
  );
});

test('a 127.0.0.1 editor origin also allows the localhost page alias', async (t) => {
  const csp = await surfaceCsp(t, { kind: 'editor', parentOrigin: 'http://127.0.0.1:3103' });
  assert.equal(frameAncestors(csp), 'http://localhost:3103 http://127.0.0.1:3103');
});

test('a non-loopback editor origin is never widened to localhost aliases', async (t) => {
  const csp = await surfaceCsp(t, { kind: 'editor', parentOrigin: 'https://cafe.example.com' });
  assert.equal(frameAncestors(csp), 'https://cafe.example.com');
});

test('the desktop companion surface still refuses framing', async (t) => {
  const csp = await surfaceCsp(t, { kind: 'desktop-companion' });
  assert.equal(frameAncestors(csp), "'none'");
});
