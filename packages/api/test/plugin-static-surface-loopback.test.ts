import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { startStaticSurfaceServer } from '../src/domains/plugin/external-runtime/static-surface-server.js';

test('the same static editor origin serves and revokes assets on both loopback families', async (t) => {
  const probe = createServer();
  const ipv6Available = await new Promise<boolean>((resolve, reject) => {
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL') resolve(false);
      else reject(error);
    });
    probe.listen(0, '::1', () => probe.close((error) => (error ? reject(error) : resolve(true))));
  });
  if (!ipv6Available) {
    t.skip('IPv6 loopback is unavailable');
    return;
  }

  const rootDir = await mkdtemp(join(tmpdir(), 'clowder-static-loopback-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const html = '<!doctype html><p>Fixture preview</p>';
  await mkdir(join(rootDir, 'renderer'));
  await writeFile(join(rootDir, 'renderer', 'index.html'), html);
  const contribution = {
    type: 'content-preview-provider',
    id: 'preview',
    formats: [{ extension: 'pdf', mediaType: 'application/pdf' }],
    bridgeVersion: '1.0.0',
    surface: {
      entrypoint: 'renderer/index.html',
      integrity: `sha256-${createHash('sha256').update(html).digest('base64')}`,
      sandbox: 'dedicated-origin-iframe',
      navigationPolicy: 'navigation-api-deny',
    },
  } as const;
  const manifest = {
    pluginId: 'dev.clowder.surface-loopback-fixture',
    name: 'Loopback fixture',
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
  let current = true;
  const surface = await startStaticSurfaceServer({
    package: { rootDir, manifest, verifyIntegrity: async () => {}, release: async () => {} },
    contributions: [contribution],
    containment: { kind: 'editor', parentOrigin: 'http://127.0.0.1:9000' },
    isCurrent: async () => current,
  });
  t.after(() => surface.close());
  const origin = new URL(surface.origin);
  const open = (hostname: string) =>
    new Promise<{ status: number | undefined; body: string; cacheControl: string | undefined }>((resolve, reject) => {
      const req = request(
        {
          hostname,
          port: origin.port,
          agent: false,
          path: surface.pathPrefix + contribution.surface.entrypoint,
          headers: { host: origin.host },
        },
        (response) => {
          response.setEncoding('utf8');
          let body = '';
          response.on('data', (chunk: string) => {
            body += chunk;
          });
          response.once('end', () =>
            resolve({ status: response.statusCode, body, cacheControl: response.headers['cache-control'] }),
          );
          response.once('error', reject);
        },
      );
      req.once('error', reject);
      req.end();
    });

  for (const address of ['127.0.0.1', '::1']) {
    assert.deepEqual(await open(address), { status: 200, body: html, cacheControl: 'no-store' });
  }
  current = false;
  for (const address of ['127.0.0.1', '::1']) {
    assert.equal((await open(address)).status, 410);
  }
  await surface.close();
  for (const address of ['127.0.0.1', '::1']) {
    await assert.rejects(open(address), { code: 'ECONNREFUSED' });
  }
});
