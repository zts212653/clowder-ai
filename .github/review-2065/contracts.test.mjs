import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { HEAD, VERSION, validateProducer, validateLegacyAsset, validateMember } from './contracts.mjs';

function fixture() {
  const run = { id: 46366623617, head_sha: HEAD, event: 'workflow_dispatch',
    path: '.github/workflows/build-windows-desktop.yml', status: 'completed', conclusion: 'success',
    repository: { full_name: 'zts212653/clowder-ai' }, run_attempt: 1 };
  const job = { name: 'Windows Installer + Portable', run_id: run.id, run_attempt: 1,
    head_sha: HEAD, status: 'completed', conclusion: 'success' };
  const artifact = { id: 123, name: 'windows-installer-' + VERSION, expired: false,
    digest: 'sha256:' + 'a'.repeat(64), workflow_run: { id: run.id, head_sha: HEAD } };
  return { run, jobs: [job], artifacts: [artifact] };
}
test('accepts the exact standalone producer, not a claimed release producer', () => {
  const v = fixture();
  assert.equal(validateProducer(v.run, v.jobs, v.artifacts, v.run.id).id, 123);
  v.run.path = '.github/workflows/release-desktop.yml';
  assert.throws(() => validateProducer(v.run, v.jobs, v.artifacts, v.run.id));
});
test('wrong source, producer attempt and failed job cannot certify installer bytes', () => {
  for (const mutate of [
    v => { v.run.head_sha = 'b'.repeat(40); },
    v => { v.jobs[0].run_attempt = 2; },
    v => { v.jobs[0].conclusion = 'failure'; },
    v => { v.run.repository.full_name = 'different/repository'; },
  ]) {
    const v = fixture(); mutate(v);
    assert.throws(() => validateProducer(v.run, v.jobs, v.artifacts, v.run.id));
  }
});
test('expired, duplicate and wrong-source artifacts are rejected before download', () => {
  for (const mutate of [
    v => { v.artifacts[0].expired = true; },
    v => { v.artifacts.push({ ...v.artifacts[0], id: 124 }); },
    v => { v.artifacts[0].workflow_run.head_sha = 'c'.repeat(40); },
  ]) {
    const v = fixture(); mutate(v);
    assert.throws(() => validateProducer(v.run, v.jobs, v.artifacts, v.run.id));
  }
});
test('legacy installer is pinned to the published release asset and digest', () => {
  const asset = { id: 695910932, name: 'ClowderAI-Setup-0.14.1.exe',
    digest: 'sha256:e9022222cedb4fa70f772278399a2c2972e1ca6a9c0b3365c0e335289460db45' };
  assert.equal(validateLegacyAsset({ tag_name: 'v0.14.1', draft: false, assets: [asset] }).id, asset.id);
  assert.throws(() => validateLegacyAsset({ tag_name: 'v0.14.1', draft: false,
    assets: [{ ...asset, digest: 'sha256:' + 'd'.repeat(64) }] }));
});
test('single-file artifact extraction rejects traversal and additional payloads', () => {
  assert.equal(validateMember('ClowderAI-Setup-' + VERSION + '.exe', 1), true);
  for (const name of ['../x.exe', '/x.exe', 'C:\\x.exe', 'folder/x.exe'])
    assert.throws(() => validateMember(name, 1));
  assert.throws(() => validateMember('ClowderAI-Setup-' + VERSION + '.exe', 2));
});

test('the reviewed configuration component survives Windows checkout newline conversion', async () => {
  const { verifiedConfigurationSource } = await import('./contracts.mjs');
  const source = fs.readFileSync(new URL('../../desktop/scripts/configure-desktop-instance.ps1', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const expected = Buffer.from(source);
  assert.deepEqual(verifiedConfigurationSource(expected), expected);
  assert.deepEqual(verifiedConfigurationSource(Buffer.from(source.replace(/\n/g, '\r\n'))), expected);
  assert.throws(() => verifiedConfigurationSource(Buffer.from(source.replace('ExpectedExternalOwner', 'ChangedExternalOwner'))));
});
