import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { EditorBridgeService } from '../src/domains/collaborative-content/editor-bridge/service.js';
import { EditorSessionService } from '../src/domains/collaborative-content/editor-session-service.js';
import { EditorSessionStore } from '../src/domains/collaborative-content/editor-session-store.js';
import { CollaborativePatchService } from '../src/domains/collaborative-content/patch-service.js';
import { OfficeProviderBindingStore } from '../src/domains/collaborative-content/provider-binding-store.js';
import { ProjectContentOwnerService } from '../src/domains/video-studio/content-owner/service.js';
import { registerCollaborativeContentRoutes } from '../src/routes/collaborative-content-routes.js';

test('lease rotation rejects the old bearer and allows authenticated recovery only for the unchanged document', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'f309-session-feature-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const owner = new ProjectContentOwnerService({ dataDir });
  const bindings = new OfficeProviderBindingStore({ dataDir });
  await owner.importContent({
    contentRef: 'doc:one',
    bytes: Buffer.from('docx'),
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    operationId: 'import',
    actor: { kind: 'human', actorId: 'owner' },
  });
  await bindings.bind({
    contentRef: 'doc:one',
    providerId: 'docx',
    installationInstanceId: 'instance',
    providerVersion: '0.1.0-alpha.0',
    expectedBindingRevision: 0,
  });
  const surfaceIntegrity = `sha256-${'a'.repeat(43)}=`;
  let lifecycleRevision = 3;
  let beforeResolve: (() => Promise<void>) | undefined;
  let executionLeaseDigest = `sha256:${'1'.repeat(64)}`;
  const sessions = new EditorSessionService({
    dataDir,
    owner,
    bindings,
    authority: {
      resolve: async () => {
        await beforeResolve?.();
        return {
          providerId: 'docx',
          installationInstanceId: 'instance',
          providerVersion: '0.1.0-alpha.0',
          packageDigest: 'sha512-package',
          lifecycleRevision,
          activationState: 'enabled',
          runtimeState: 'healthy',
          surfaceIntegrity,
          executionLeaseDigest,
        };
      },
      run: async (_expected, work) => work(),
    },
  });
  const app = Fastify();
  t.after(() => app.close());
  registerCollaborativeContentRoutes(app, {
    ownerUserId: 'owner',
    sessions,
    bridge: new EditorBridgeService({ sessions, owner, patches: new CollaborativePatchService({ sessions, owner }) }),
    surfaces: {
      resolve: async (session) => ({
        v: 1,
        providerId: session.providerId,
        installationInstanceId: session.installationInstanceId,
        providerVersion: session.providerVersion,
        packageDigest: session.packageDigest,
        lifecycleRevision: session.lifecycleRevision,
        surfaceIntegrity: session.surfaceIntegrity,
        kind: 'f202-content-editor-surface-admission',
        activationState: 'enabled',
        runtimeState: 'healthy',
        rendererOrigin: 'http://editor.localhost:4100',
        entrypointPath: '/packages/test/assets/index.html',
        bridgeVersion: '1.0.0',
        sandbox: 'dedicated-origin-iframe',
        navigationPolicy: 'navigation-api-deny',
        framingPolicy: { kind: 'csp-frame-ancestors', parentOrigin: 'http://localhost:3100' },
      }),
    },
  });
  const principal = { kind: 'human', subjectId: 'owner' } as const;
  const issued = await sessions.issue({ contentRef: 'doc:one', principal });
  await sessions.activate({ sessionToken: issued.sessionToken, surfaceIntegrity });
  const save = (sessionToken: string, expectedOwnerRevision: number) =>
    app.inject({
      method: 'POST',
      url: '/api/collaborative-content/editor-bridge',
      headers: { 'x-cat-cafe-user': 'owner' },
      payload: {
        v: 1,
        sessionToken,
        operation: 'content.settle',
        payload: {
          operationId: `save-marker-${expectedOwnerRevision}`,
          expectedOwnerRevision,
          bytesBase64: Buffer.from(`docx-qa-marker-${expectedOwnerRevision}`).toString('base64'),
        },
      },
    });
  assert.equal((await save(issued.sessionToken, issued.ownerRevision)).statusCode, 200);
  const recoverOwnerRevision = issued.ownerRevision + 1;
  executionLeaseDigest = `sha256:${'2'.repeat(64)}`;
  const failed = await save(issued.sessionToken, recoverOwnerRevision);
  assert.equal(failed.statusCode, 409);
  assert.equal(failed.json().error.code, 'authority_changed');
  const resume = (payload: object, user = 'owner') =>
    app.inject({
      method: 'POST',
      url: `/api/collaborative-content/editor-sessions/${encodeURIComponent(issued.sessionRef)}/resume`,
      headers: { 'x-cat-cafe-user': user },
      payload,
    });
  assert.equal((await resume({})).json().error.code, 'session_revoked');
  const recovery = {
    recovery: { expectedOwnerRevision: recoverOwnerRevision, previousSessionToken: issued.sessionToken },
  };
  const stale = await resume({ recovery: { ...recovery.recovery, expectedOwnerRevision: issued.ownerRevision } });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, 'owner_revision_conflict');
  assert.equal((await resume(recovery, 'another')).statusCode, 403);
  lifecycleRevision = 4;
  assert.equal((await resume(recovery)).json().error.code, 'authority_changed');
  lifecycleRevision = 3;
  // An old request reads the record after the new bearer has been installed.
  const get = EditorSessionStore.prototype.get;
  const reading = Promise.withResolvers<void>();
  const finishReading = Promise.withResolvers<void>();
  let holdRead = true;
  t.mock.method(EditorSessionStore.prototype, 'get', async function (this: EditorSessionStore, ref: string) {
    if (holdRead && ref === issued.sessionRef) {
      holdRead = false;
      reading.resolve();
      await finishReading.promise;
    }
    return get.call(this, ref);
  });
  const staleRequest = assert.rejects(sessions.authorize(issued.sessionToken), { code: 'SESSION_REVOKED' });
  await reading.promise;
  const lostReply = await resume(recovery).finally(() => finishReading.resolve());
  assert.equal(lostReply.statusCode, 200, lostReply.body);
  await staleRequest;
  t.mock.restoreAll();
  const lostToken = lostReply.json<{ sessionToken: string }>().sessionToken;
  assert.equal((await sessions.authorize(lostToken)).ownerRevision, recoverOwnerRevision);
  const whileLost = await save(issued.sessionToken, recoverOwnerRevision);
  assert.equal(whileLost.statusCode, 404);
  assert.equal(whileLost.json().error.code, 'session_not_found');
  const unrelated = await resume({
    recovery: { ...recovery.recovery, previousSessionToken: `editor_${'x'.repeat(40)}` },
  });
  assert.equal(unrelated.json().error.code, 'session_revoked');
  const resumed = await resume(recovery);
  assert.equal(resumed.statusCode, 200, resumed.body);
  const recovered = resumed.json<{ sessionToken: string }>().sessionToken;
  assert.notEqual(recovered, lostToken);
  await assert.rejects(sessions.authorize(issued.sessionToken), { code: 'SESSION_NOT_FOUND' });
  const saved = await save(recovered, recoverOwnerRevision);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().value.ownerRevision, recoverOwnerRevision + 1);
  const reopened = await sessions.issue({ contentRef: 'doc:one', principal });
  await sessions.activate({ sessionToken: reopened.sessionToken, surfaceIntegrity });
  const loaded = await owner.load('doc:one');
  assert.equal(reopened.ownerRevision, recoverOwnerRevision + 1);
  assert.equal(loaded.bytes.toString(), `docx-qa-marker-${recoverOwnerRevision}`);
  await sessions.closeRef({ sessionRef: issued.sessionRef, principal });
  assert.equal((await resume(recovery)).json().error.code, 'session_closed');

  const resolving = Promise.withResolvers<void>();
  const resumeLookup = Promise.withResolvers<void>();
  beforeResolve = async () => {
    resolving.resolve();
    await resumeLookup.promise;
  };
  executionLeaseDigest = `sha256:${'3'.repeat(64)}`;
  const oldRequest = assert.rejects(sessions.authorize(reopened.sessionToken), { code: 'AUTHORITY_CHANGED' });
  await resolving.promise;
  try {
    await sessions.closeRef({ sessionRef: reopened.sessionRef, principal });
  } finally {
    resumeLookup.resolve();
  }
  await oldRequest;
  await assert.rejects(
    sessions.prepareResume({
      sessionRef: reopened.sessionRef,
      principal,
      recovery: { expectedOwnerRevision: reopened.ownerRevision, previousSessionToken: reopened.sessionToken },
    }),
    { code: 'SESSION_CLOSED' },
  );
});
