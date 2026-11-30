import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const HEAD = '0425e3c4407ff3cc895b5e61808f7721a6e59d7e';
export const VERSION = '1.14.0';
export const REPOSITORY = 'zts212653/clowder-ai';
export const LEGACY_DIGEST = 'sha256:e9022222cedb4fa70f772278399a2c2972e1ca6a9c0b3365c0e335289460db45';
export function validateProducer(run, jobs, artifacts, runId) {
  assert.match(String(runId), /^[1-9]\d{0,15}$/);
  assert.equal(String(run.id), String(runId));
  assert.equal(run.repository.full_name, REPOSITORY);
  assert.equal(run.head_sha, HEAD);
  assert.equal(run.path, '.github/workflows/build-windows-desktop.yml');
  assert.equal(run.event, 'workflow_dispatch');
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'success');
  const producers = jobs.filter(j => j.name === 'Windows Installer + Portable');
  assert.equal(producers.length, 1);
  const job = producers[0];
  assert.equal(job.run_id, run.id);
  assert.equal(job.run_attempt, run.run_attempt);
  assert.equal(job.head_sha, HEAD);
  assert.equal(job.status, 'completed');
  assert.equal(job.conclusion, 'success');
  const selected = artifacts.filter(a => a.name === 'windows-installer-' + VERSION);
  assert.equal(selected.length, 1);
  const artifact = selected[0];
  assert.equal(artifact.expired, false);
  assert.equal(artifact.workflow_run.id, run.id);
  assert.equal(artifact.workflow_run.head_sha, HEAD);
  assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/);
  return artifact;
}
export function validateLegacyAsset(release) {
  assert.equal(release.tag_name, 'v0.14.1');
  assert.equal(release.draft, false);
  assert.ok(!release.prerelease);
  const assets = release.assets.filter(a => a.id === 695910932 && a.name === 'ClowderAI-Setup-0.14.1.exe');
  assert.equal(assets.length, 1);
  assert.equal(assets[0].digest, LEGACY_DIGEST);
  return assets[0];
}
export function validateMember(name, count) {
  assert.equal(Number(count), 1);
  assert.equal(name, 'ClowderAI-Setup-' + VERSION + '.exe');
  return true;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv[2], '--member');
  validateMember(process.argv[3], process.argv[4]);
}

export const CONFIGURE_SHA256 = 'f276da6fd931e30aaaaa94142afdbd0aa534b1e5dad6f692277df2099ea95121';
export function verifiedConfigurationSource(bytes) {
  const source = Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'));
  assert.equal(createHash('sha256').update(source).digest('hex'), CONFIGURE_SHA256);
  return source;
}
