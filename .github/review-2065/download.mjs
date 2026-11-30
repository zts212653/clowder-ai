import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { HEAD, VERSION, REPOSITORY, validateProducer, validateLegacyAsset } from './contracts.mjs';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_OS, 'Windows');
assert.equal(process.env.GITHUB_REPOSITORY, REPOSITORY);
const runId = process.env.PRODUCER_RUN;
const journey = process.env.JOURNEY;
assert.ok(['legacy', 'fresh', 'accounts'].includes(journey));
assert.match(runId, /^[1-9]\d{0,15}$/);
const root = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'pr2065-legacy-'));
const evidence = path.join(root, 'evidence');
fs.mkdirSync(evidence);
fs.appendFileSync(process.env.GITHUB_ENV, 'CANDIDATE_ROOT=' + root + '\n');
fs.appendFileSync(process.env.GITHUB_ENV, 'CANDIDATE_HEAD=' + HEAD + '\n');
async function gh(endpoint, destination, binary = false) {
  const args = ['api', endpoint, ...(binary ? ['-H', 'Accept: application/octet-stream'] : [])];
  const child = spawn('gh', args, { stdio: ['ignore', 'pipe', 'inherit'], shell: false });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('gh read exited ' + code)));
  });
  await Promise.all([pipeline(child.stdout, fs.createWriteStream(destination, { flags: 'wx' })), done]);
}
async function json(endpoint, name) {
  const destination = path.join(evidence, name + '.json');
  await gh(endpoint, destination);
  return JSON.parse(fs.readFileSync(destination, 'utf8'));
}
async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return 'sha256:' + hash.digest('hex');
}
const base = 'repos/' + REPOSITORY;
const run = await json(base + '/actions/runs/' + runId, 'producer');
const { jobs, total_count: jobCount } = await json(base + '/actions/runs/' + runId + '/jobs?filter=latest&per_page=100', 'jobs');
const { artifacts, total_count: artifactCount } = await json(base + '/actions/runs/' + runId + '/artifacts?per_page=100', 'artifacts');
assert.equal(jobs.length, jobCount);
assert.equal(artifacts.length, artifactCount);
const artifact = validateProducer(run, jobs, artifacts, runId);
const zip = path.join(root, 'candidate-artifact.zip');
await gh(base + '/actions/artifacts/' + artifact.id + '/zip', zip);
assert.equal(await digest(zip), artifact.digest);
let old;
if (journey === 'legacy' || journey === 'accounts') {
  const release = await json(base + '/releases/tags/v0.14.1', 'legacy-release');
  old = validateLegacyAsset(release);
  const oldPath = path.join(root, old.name);
  await gh(base + '/releases/assets/' + old.id, oldPath, true);
  assert.equal(await digest(oldPath), old.digest);
}
const receipt = { observedAt: new Date().toISOString(), producerRun: run.id,
  producerHead: HEAD, producerAttempt: run.run_attempt, version: VERSION,
  artifactId: artifact.id, artifactDigest: artifact.digest, journey, legacyAsset: old?.id ?? null,
  legacyDigest: old?.digest ?? null, verifierHead: process.env.GITHUB_SHA,
  diagnosticNonce: randomUUID(), targetScope: 'isolated Windows runner; synthetic application history' };
fs.writeFileSync(path.join(evidence, 'input-receipt.json'), JSON.stringify(receipt, null, 2));
console.log(JSON.stringify({ root, producerRun: run.id, head: HEAD, inputsVerified: true }));
