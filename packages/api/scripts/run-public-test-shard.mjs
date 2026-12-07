import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePublicTestShardPlan } from './plan-public-test-shards.mjs';
import { normalizePublicTestCliArgv } from './public-test-cli-args.mjs';
import { assertPublicTestIsolation, denySanctuaryEndpoints } from './public-test-isolation-preflight.mjs';
import { currentPublicTestProvenance, samePublicTestProvenance } from './public-test-provenance.mjs';
import {
  atomicPublicTestJsonWrite,
  publicTestInvariant as invariant,
  parsePublicTestCliOptions,
} from './public-test-support.mjs';
import { buildPublicTestManifest, resolvePublicTestFiles } from './resolve-public-test-files.mjs';

const OUTPUT_TAIL_BYTES = 16 * 1024;

function tailAppend(previous, chunk) {
  const combined = `${previous}${chunk}`;
  return combined.length > OUTPUT_TAIL_BYTES ? combined.slice(-OUTPUT_TAIL_BYTES) : combined;
}

export function filesForPublicTestLane(plan, lane) {
  validatePublicTestShardPlan(plan, plan.selectedFiles);
  const shard = [plan.sharedSerialLane, ...plan.distributableShards].find((candidate) => candidate.id === lane);
  invariant(shard, `unknown public-test shard lane: ${lane}`);
  return [...shard.files];
}

export function categorizePublicTestFailure({ exitCode, signal, output = '' }) {
  if (exitCode === 0 && !signal) return 'passed';
  if (signal) return 'process_signal';
  if (/EADDRINUSE|address already in use|ECONNREFUSED|Redis|ioredis|REDIS_URL/i.test(output))
    return 'state_or_port_failure';
  if (/ENOMEM|heap out of memory|EMFILE|ENFILE/i.test(output)) return 'resource_exhaustion';
  if (/ERR_MODULE_NOT_FOUND|Cannot find module|MODULE_NOT_FOUND/i.test(output)) return 'dependency_or_build_failure';
  if (/Timed out|timeout/i.test(output)) return 'timeout';
  return 'test_failure';
}

export async function runNodePublicTestFile({
  file,
  packageRoot,
  resourceScope,
  env = process.env,
  isolateHome = false,
  bufferOutput = false,
}) {
  // A verified route table does not prove this loopback is isolated from the
  // host, so the child's REDIS_URL is rewritten to a deny endpoint rather than
  // inherited. See denySanctuaryEndpoints for why that endpoint is port 0.
  const { env: childEnv, redirected } = denySanctuaryEndpoints(env);
  const isolatedHome = isolateHome ? realpathSync(mkdtempSync(join(tmpdir(), 'cat-cafe-shard-home-'))) : undefined;
  if (isolatedHome) {
    childEnv.COREPACK_HOME =
      env.COREPACK_HOME ?? join(env.CAT_CAFE_TEST_REAL_HOME ?? env.HOME ?? homedir(), '.cache', 'node', 'corepack');
    childEnv.HOME = isolatedHome;
    if (process.platform === 'win32') childEnv.USERPROFILE = isolatedHome;
    childEnv.CAT_CAFE_TEST_TEMPLATE_ROOT = join(isolatedHome, 'templates');
  }
  const bufferedChunks = bufferOutput ? [] : undefined;
  const emit = (stream, text) => {
    if (bufferedChunks) bufferedChunks.push([stream, text]);
    else stream.write(text);
  };
  if (redirected.reason === 'sanctuary_endpoint') {
    emit(
      process.stderr,
      `[public-test] REDIS_URL redirected away from the sanctuary: ${redirected.from} -> ${redirected.to}\n`,
    );
  }
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const outputHash = createHash('sha256');
  let outputTail = '';
  try {
    const child = spawn(
      process.execPath,
      [
        '--import',
        resolve(packageRoot, 'scripts/public-test-external-resource-guard.mjs'),
        '--import',
        resolve(packageRoot, 'test/helpers/setup-cat-registry.js'),
        '--test',
        '--test-concurrency=1',
        file,
      ],
      {
        cwd: packageRoot,
        env: { ...childEnv, CAT_CAFE_PUBLIC_TEST_RESOURCE_SCOPE: resourceScope },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const observe = (chunk) => {
      const text = chunk.toString();
      outputHash.update(chunk);
      outputTail = tailAppend(outputTail, text);
      return text;
    };
    child.stdout.on('data', (chunk) => emit(process.stdout, observe(chunk)));
    child.stderr.on('data', (chunk) => emit(process.stderr, observe(chunk)));
    const outcome = await new Promise((resolveOutcome, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, signal) => resolveOutcome({ exitCode, signal }));
    });
    if (bufferedChunks) {
      for (const [stream, text] of bufferedChunks) stream.write(text);
    }
    const finishedAt = new Date().toISOString();
    return {
      file,
      status: outcome.exitCode === 0 && !outcome.signal ? 'passed' : 'failed',
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      durationMs: Date.now() - startedMs,
      startedAt,
      finishedAt,
      outputHash: outputHash.digest('hex'),
      outputTail,
      failureCategory: categorizePublicTestFailure({ ...outcome, output: outputTail }),
    };
  } finally {
    if (isolatedHome) {
      rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

export async function runPublicTestLane({
  plan,
  lane,
  packageRoot,
  manifest,
  executeFile = runNodePublicTestFile,
  isolationProbe = {},
  resolveProvenance = currentPublicTestProvenance,
  concurrency = 1,
}) {
  invariant(Number.isInteger(concurrency) && concurrency >= 1, 'concurrency must be a positive integer');
  validatePublicTestShardPlan(plan, manifest.selectedFiles);
  invariant(
    plan.selectionHash === manifest.selectionHash,
    'plan does not match the current selected public test manifest',
  );
  invariant(
    plan.exclusionRegistryHash === manifest.exclusionRegistryHash,
    'plan does not match the current exclusion registry',
  );
  const provenance = resolveProvenance(packageRoot);
  invariant(
    samePublicTestProvenance(plan.plannerProvenance, provenance),
    'plan provenance does not match the current workspace, lockfile, toolchain, or runner',
  );
  if (plan.timingSource.kind === 'public_test_shard_summary') {
    invariant(
      samePublicTestProvenance(plan.timingSource.provenance, provenance),
      'timing provenance does not match the current workspace, lockfile, toolchain, or runner',
    );
  }
  const files = filesForPublicTestLane(plan, lane);
  const resourceScope = lane === plan.sharedSerialLane.id ? 'shared' : 'distributable';
  invariant(resourceScope !== 'shared' || concurrency === 1, 'shared-resource lane must run serially');
  // Verify the isolation evidence this lane's classification claims, before any
  // test process is spawned. Distributable lanes rest on a kernel network
  // boundary that only target CI provides.
  const { attestation } = assertPublicTestIsolation({ resourceScope, ...isolationProbe });
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  let results;
  if (concurrency === 1) {
    results = [];
    for (const file of files) {
      const result = await executeFile({ file, packageRoot, resourceScope });
      results.push(result);
      if (result.status !== 'passed') break;
    }
  } else {
    const resultsByIndex = new Array(files.length);
    const parallelEntries = [];
    const serialEntries = [];
    for (const [index, file] of files.entries()) {
      if (plan.assignments[file]?.serialInLane) serialEntries.push({ index, file });
      else parallelEntries.push({ index, file });
    }
    let nextParallel = 0;
    let stop = false;
    const workerCount = Math.min(concurrency, parallelEntries.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!stop && nextParallel < parallelEntries.length) {
        const { index, file } = parallelEntries[nextParallel++];
        const call =
          executeFile === runNodePublicTestFile
            ? { file, packageRoot, resourceScope, isolateHome: true, bufferOutput: true }
            : { file, packageRoot, resourceScope };
        const result = await executeFile(call);
        resultsByIndex[index] = result;
        if (result.status !== 'passed') stop = true;
      }
    });
    await Promise.all(workers);
    if (!stop) {
      for (const { index, file } of serialEntries) {
        const call =
          executeFile === runNodePublicTestFile
            ? { file, packageRoot, resourceScope, isolateHome: true, bufferOutput: false }
            : { file, packageRoot, resourceScope };
        const result = await executeFile(call);
        resultsByIndex[index] = result;
        if (result.status !== 'passed') break;
      }
    }
    results = resultsByIndex.filter(Boolean);
  }
  const firstHardFailure = results.find((result) => result.status !== 'passed');
  const finishedAt = new Date().toISOString();
  return {
    schemaVersion: 2,
    kind: 'public_test_shard_run',
    planFingerprint: plan.planFingerprint,
    selectionHash: plan.selectionHash,
    exclusionRegistryHash: plan.exclusionRegistryHash,
    lane,
    plannedFileCount: files.length,
    files: results.map(({ outputTail, ...result }) => result),
    status: firstHardFailure ? 'failed' : 'succeeded',
    startedAt,
    finishedAt,
    elapsedMs: Date.now() - startedMs,
    provenance,
    // Persisted so downstream evidence cannot launder a lane that never proved
    // its kernel boundary into target-grade measurement history.
    isolation: attestation,
    ...(firstHardFailure
      ? {
          firstHardFailure: {
            code: firstHardFailure.failureCategory,
            stage: lane,
            message: `${firstHardFailure.file} failed`,
            nextAction: 'inspect_public_test_shard_artifact',
          },
        }
      : {}),
  };
}

async function main() {
  const options = parsePublicTestCliOptions(normalizePublicTestCliArgv(process.argv.slice(2)));
  if (options.help) {
    process.stdout.write(
      'Usage: node packages/api/scripts/run-public-test-shard.mjs --plan <path> --lane <serial-shared|distributable-N> --report <path> [--concurrency <N>]\n',
    );
    return;
  }
  for (const name of ['plan', 'lane', 'report']) invariant(options[name], `--${name} is required`);
  const concurrency = options.concurrency !== undefined ? Number(options.concurrency) : 1;
  invariant(Number.isInteger(concurrency) && concurrency >= 1, '--concurrency must be a positive integer');
  const packageRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const plan = JSON.parse(await readFile(resolve(options.plan), 'utf8'));
  const manifest = buildPublicTestManifest(await resolvePublicTestFiles({ packageRoot }));
  const report = await runPublicTestLane({ plan, lane: options.lane, packageRoot, manifest, concurrency });
  await atomicPublicTestJsonWrite(options.report, report);
  process.stdout.write(
    `public-test shard ${report.lane}: status=${report.status} files=${report.files.length} elapsed_ms=${report.elapsedMs} plan=${report.planFingerprint}\n`,
  );
  process.exitCode = report.status === 'succeeded' ? 0 : 1;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
