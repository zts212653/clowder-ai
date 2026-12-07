// Reproduce PR #2203's four observation points using only synthetic, isolated data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const baseline = '60bd0aadb8e24a455c6b12f33f07b755518c5200';
const output = resolve(process.argv[2] ?? 'collection-rebuild-receipt.json');
const artifacts = join(dirname(output), 'phase-artifacts');
const phaseScript = join(repo, 'packages/api/test/helpers/collection-rebuild-receipt-phase.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'pr2203-four-points-'));
const legacy = join(scratch, 'legacy');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const digest = (buffer) => createHash('sha256').update(buffer).digest('hex');

try {
  mkdirSync(artifacts, { recursive: true });
  mkdirSync(legacy);
  // Baseline and PR use identical package/lock/shared sources. Archive immutable old
  // API source rather than touching the running checkout or creating another worktree.
  assert.equal(
    git(
      'diff',
      '--name-only',
      baseline,
      'HEAD',
      '--',
      'pnpm-lock.yaml',
      'packages/shared',
      'packages/api/package.json',
    ),
    '',
  );
  const archive = execFileSync(
    'git',
    [
      '-C',
      repo,
      'archive',
      baseline,
      'packages/api/src',
      'packages/api/runtime',
      'packages/api/native',
      'scripts',
      'packages/api/package.json',
    ],
    { maxBuffer: 128 * 1024 * 1024 },
  );
  execFileSync('tar', ['-x', '-C', legacy], { input: archive });
  symlinkSync(join(repo, 'packages/api/node_modules'), join(legacy, 'packages/api/node_modules'));
  const reports = {};
  for (const ready of [false, true]) {
    const work = join(scratch, `provider-${ready}`);
    mkdirSync(work);
    const phases = [];
    for (const phase of ['baseline', 'force', 'legacy-reopen']) {
      const out = join(work, `${phase}.json`);
      const home = join(work, 'home');
      mkdirSync(home, { recursive: true });
      const stdout = execFileSync(
        process.execPath,
        [
          '--import',
          join(repo, 'packages/api/node_modules/tsx/dist/loader.mjs'),
          phaseScript,
          JSON.stringify({ repo, legacy, work, ready, phase, out }),
        ],
        {
          cwd: join(repo, 'packages/api'),
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: home,
            CAT_CAFE_DATA_DIR: join(home, '.cat-cafe'),
            CAT_CAFE_DISABLE_SHARED_STATE_PREFLIGHT: '1',
          },
        },
      );
      const raw = readFileSync(out);
      const stem = `provider-${ready}-${phase}`;
      writeFileSync(join(artifacts, `${stem}.json`), raw);
      writeFileSync(join(artifacts, `${stem}.stdout.log`), stdout);
      phases.push({
        phase,
        artifact: `phase-artifacts/${stem}.json`,
        stdout: `phase-artifacts/${stem}.stdout.log`,
        sha256: digest(raw),
        stdoutSha256: digest(Buffer.from(stdout)),
        report: JSON.parse(raw),
      });
    }
    const before = phases[0].report.snapshots.beforeForce;
    const after = phases[1].report.snapshots;
    const reopened = phases[2].report.snapshots.legacyReopen;
    for (const snapshot of [before, after.forceReturned, after.extraVectorRefresh, reopened]) {
      assert.equal(snapshot.schemaVersion, 84);
      assert.deepEqual(snapshot.history, before.history);
      assert.deepEqual(snapshot.firstIndexedAt, before.firstIndexedAt);
    }
    assert.ok(before.coverage.g0.ready && before.coverage.g1.ready);
    assert.equal(after.forceReturned.coverage.g1.ready, false);
    if (!ready) assert.equal(after.forceReturned.status, 'stale');
    assert.ok(after.extraVectorRefresh.coverage.g0.ready && after.extraVectorRefresh.coverage.g1.ready);
    assert.ok(reopened.coverage.g0.ready && reopened.coverage.g1.ready);
    assert.equal(reopened.status, 'active');
    reports[String(ready)] = phases;
  }
  const receipt = {
    generatedAt: new Date().toISOString(),
    candidateHead: git('rev-parse', 'HEAD'),
    candidateTrackedDiffSha256: digest(Buffer.from(git('diff', 'HEAD'))),
    baselineSourceCommit: baseline,
    baselineArchiveSha256: digest(archive),
    legacyRunner: 'tsx over git-archived API source; identical lockfile and shared package',
    corpus: 'two synthetic documents, no production or real-library data',
    extraVectorRefresh:
      'explicit ShadowVectorGenerationBuilder for both generations; status remains untouched until legacy startup recomputes it',
    originalSixQueries: {
      expectedSha256: '58bfa7397f18863d1c870ac3c0fa0cab612ec010209534f277d4ea7e220ed2ab',
      status: 'unavailable',
      scope: 'not reproduced; the two synthetic probes are not the original six-query benchmark',
    },
    providers: reports,
  };
  writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(
    `PASS: provider on/off, four time points, V84/history/first_indexed_at and legacy reopen. Receipt: ${output}`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
