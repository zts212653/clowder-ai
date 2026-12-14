import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8'));
assert.ok(
  !Object.hasOwn(workflow.on.pull_request, 'paths') && !Object.hasOwn(workflow.on.pull_request, 'paths-ignore'),
  'required public CI must start for every PR, including docs/assets-only changes; workflow-level path filters leave required checks pending',
);
for (const event of ['push', 'pull_request']) {
  assert.deepEqual(
    [...workflow.on[event].branches].sort(),
    ['develop', 'main', 'next'],
    `public CI must cover the stable, integration, and legacy development branches on ${event}`,
  );
}
for (const filename of ['windows-smoke.yml', 'macos-preview-smoke.yml']) {
  const nativeWorkflow = parse(readFileSync(new URL(`../workflows/${filename}`, import.meta.url), 'utf8'));
  assert.deepEqual(
    [...nativeWorkflow.on.pull_request.branches].sort(),
    ['develop', 'main', 'next'],
    `${filename} must validate PRs for all branch roles`,
  );
  assert.ok(
    Object.hasOwn(nativeWorkflow.on, 'workflow_dispatch'),
    `${filename} must support checking the restored next head before ordinary PRs move there`,
  );
}
const lintCheckout = workflow.jobs.lint.steps.find((step) => step.uses === 'actions/checkout@v4');
assert.equal(
  workflow.jobs.lint.env?.CAT_CAFE_GATE_BASE_SHA,
  `\${{ github.event.pull_request.base.sha || (github.event.before != '0000000000000000000000000000000000000000' && github.event.before) || github.sha }}`,
  'lint governance must use the immutable PR/push baseline, with the initial commit only when a branch has no predecessor',
);
assert.equal(
  lintCheckout?.with?.['fetch-depth'],
  0,
  'the lint job runs MCP lineage checks and must fetch complete Git history',
);
const scopeTest = 'node --test .github/scripts/classify-ci-scope.test.mjs';
const { changes, lint, build, test } = workflow.jobs;
assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'), 'public CI must support full manual runs');
assert.ok(
  !Object.hasOwn(workflow.on.push, 'paths') && !Object.hasOwn(workflow.on.push, 'paths-ignore'),
  'a push to any public CI branch must start full CI regardless of paths',
);
assert.ok(changes && !changes.if, 'every public CI run must classify its change scope');
const scopeCheckout = changes.steps.find((step) => step.uses === 'actions/checkout@v4');
const scopeNode = changes.steps.find((step) => step.uses === 'actions/setup-node@v4');
assert.equal(scopeCheckout?.with?.['fetch-depth'], 0, 'classification must have the PR merge base');
assert.equal(String(scopeNode?.with?.['node-version']), '24', 'classification must configure Node 24');
for (const job of [changes, lint]) {
  assert.ok(
    job.steps.some((step) => step.run === scopeTest && !step.if && !step['continue-on-error']),
    'both Lint and changes must run the scope classifier tests',
  );
}
assert.ok(!lint.if && lint.steps.some((step) => step.run === 'pnpm check' && !step.if), 'Lint must remain full');
const scopeStep = changes.steps.find((step) => step.id === 'scope');
assert.equal(scopeStep?.run, 'node .github/scripts/classify-ci-scope.mjs');
assert.ok(!scopeStep.if && !scopeStep['continue-on-error']);
assert.equal(scopeStep.env.CI_BASE_SHA, `\${{ github.event.pull_request.base.sha }}`);
assert.equal(scopeStep.env.CI_HEAD_SHA, `\${{ github.event.pull_request.head.sha }}`);
for (const flag of ['run_api_build', 'run_web_build', 'run_public_tests', 'run_lint_artifacts']) {
  assert.equal(changes.outputs[flag], `\${{ steps.scope.outputs.${flag} }}`);
}
const contractJob = workflow.jobs['public-test-contract'];
assert.ok(!contractJob.needs && !contractJob.if, 'OpenCode behavior must keep its independent public contract job');
const contractScope = contractJob.steps.find((step) => step.id === 'scope');
assert.equal(contractScope?.run, scopeStep.run, 'the independent contract job must run the same classifier');
assert.deepEqual(contractScope.env, scopeStep.env, 'both classifiers must use the same immutable PR endpoints');
assert.equal(contractJob.outputs.run_public_tests, changes.outputs.run_public_tests);

const classifier = readFileSync(new URL('./classify-ci-scope.mjs', import.meta.url), 'utf8');
assert.match(
  classifier,
  /if \(eventName !== 'pull_request'\) return fullScope;/,
  'non-PR events, including push and workflow_dispatch, must return full scope before inspecting the diff',
);

for (const job of [build, test]) {
  assert.ok([job.needs].flat().includes('changes'), `${job.name} must depend on classification`);
  assert.equal(job.if, 'always()', `${job.name} must report even when classification fails`);
  const firstStep = job.steps[0];
  assert.ok(!firstStep.if && !firstStep['continue-on-error'], 'classification failure must block the required check');
  assert.equal(firstStep.env?.CHANGES_RESULT, `\${{ needs.changes.result }}`);
  assert.match(
    firstStep.run,
    /\[\[ "\$CHANGES_RESULT" == 'success' \]\]/,
    `${job.name} must require classification success before any other step`,
  );
}

const publicGate = test.steps.find((step) => step.name === 'Require complete public-test evidence');
assert.ok(publicGate && !publicGate.if && !publicGate['continue-on-error']);
assert.equal(publicGate.env.RUN_PUBLIC_TESTS, `\${{ needs.changes.outputs.run_public_tests }}`);
assert.equal(publicGate.env.RUN_WEB_BUILD, `\${{ needs.changes.outputs.run_web_build }}`);
assert.equal(
  publicGate.env.CONTRACT_PUBLIC_TESTS,
  `\${{ needs.public-test-contract.outputs.run_public_tests }}`,
  'the aggregate must read the independently classified contract scope',
);

const publicFastPath = publicGate.run.match(/if \[\[ "\$RUN_PUBLIC_TESTS" == 'false' \]\]; then\n([\s\S]*?)\bexit 0\b/);
assert.ok(publicFastPath, 'Test (Public) may fast-pass only when its scope is explicitly false');
assert.ok(publicFastPath[1].includes(`[[ "$CONTRACT_RESULT" == 'success' ]]`));
assert.ok(publicFastPath[1].includes(`[[ "$CONTRACT_PUBLIC_TESTS" == 'false' ]]`));
assert.ok(
  publicGate.run
    .slice(publicFastPath.index + publicFastPath[0].length)
    .includes(`[[ "$CONTRACT_PUBLIC_TESTS" == 'true' ]]`),
  'full public CI must require the independent contract job to agree on full scope',
);
for (const result of ['PREPARE_RESULT', 'SHARDED_RESULT', 'SUMMARY_RESULT', 'SERIAL_RESULT']) {
  assert.ok(
    publicFastPath[1].includes(`[[ "$${result}" == 'skipped' ]]`),
    `Test (Public) fast path must prove ${result} was skipped`,
  );
}
assert.match(
  publicFastPath[1],
  /if \[\[ "\$RUN_WEB_BUILD" == 'true' \]\]; then\s+\[\[ "\$WEB_FIRST_RUN_ONBOARDING_RESULT" == 'success' \]\]\s+else\s+\[\[ "\$WEB_FIRST_RUN_ONBOARDING_RESULT" == 'skipped' \]\]\s+fi/,
  'Test (Public) fast path must enforce the expected Web onboarding result',
);

const runtimeJobs = ['public-test-prepare', 'public-test-shards', 'public-test-summary'];
const versions = runtimeJobs.map((jobName) => {
  const setupNode = workflow.jobs[jobName].steps.find((step) => step.uses === 'actions/setup-node@v4');
  assert.ok(setupNode, `${jobName} must configure Node`);
  return String(setupNode.with['node-version']);
});

for (const [index, version] of versions.entries()) {
  assert.match(version, /^\d+\.\d+\.\d+$/, `${runtimeJobs[index]} must pin an exact Node patch version`);
}
assert.equal(new Set(versions).size, 1, 'plan producers and consumers must use the same Node runtime');

const sharedShardStep = workflow.jobs['public-test-shards'].steps.find(
  (step) => step.name === 'Run shared-resource public-test lane',
);
assert.ok(sharedShardStep, 'the shared-resource public-test shard runner step must exist');
const distributableShardStep = workflow.jobs['public-test-shards'].steps.find(
  (step) => step.name === 'Run distributable public-test lane without external network',
);
assert.ok(distributableShardStep, 'the distributable public-test shard runner step must exist');
const summaryStep = workflow.jobs['public-test-summary'].steps.find(
  (step) => step.name === 'Prove complete public-test coverage and summarize timing',
);
assert.ok(summaryStep, 'the public-test summary step must exist');
assert.deepEqual(
  workflow.jobs['public-test-shards'].strategy.matrix.lane,
  [
    'serial-shared',
    'distributable-1',
    'distributable-2',
    'distributable-3',
    'distributable-4',
    'distributable-5',
    'distributable-6',
  ],
  'public-test CI must retain one explicit shared-resource lane and six guarded distributable shards',
);
assert.deepEqual(
  workflow.jobs['public-test-shards'].permissions,
  { contents: 'read' },
  'public-test shard jobs must not receive repository write permission',
);
const checkoutStep = workflow.jobs['public-test-shards'].steps.find((step) => step.uses === 'actions/checkout@v4');
assert.equal(
  checkoutStep?.with?.['persist-credentials'],
  false,
  'public-test shard jobs must not persist repository credentials',
);
for (const shardStep of [sharedShardStep, distributableShardStep]) {
  assert.equal(
    shardStep.env?.DEFAULT_OWNER_USER_ID,
    'default-user',
    'public tests must use a deterministic local owner identity',
  );
  assert.deepEqual(
    Object.keys(shardStep.env ?? {}).sort(),
    ['DEFAULT_OWNER_USER_ID', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME'],
    'public-test shard execution must not receive external service credentials',
  );
}
assert.equal(
  sharedShardStep.if,
  "matrix.lane == 'serial-shared'",
  'the shared-resource lane must retain network access',
);
assert.equal(
  distributableShardStep.if,
  "matrix.lane != 'serial-shared'",
  'only distributable lanes may enter the no-egress network namespace',
);
assert.match(
  distributableShardStep.run,
  /sudo --preserve-env unshare --net/,
  'distributable public tests must execute in a separate network namespace',
);
assert.match(
  distributableShardStep.run,
  /\.github\/scripts\/run-public-test-distributable\.sh/,
  'distributable public tests must enter the checked no-egress launcher',
);
assert.match(
  distributableShardStep.run,
  /runner_path="\$PATH"/,
  'the launcher must receive the runner toolchain path rather than sudo secure_path',
);
assert.match(
  distributableShardStep.run,
  /pnpm_path="\$\(command -v pnpm\)"/,
  'the shard command must use the resolved pnpm executable across the sudo boundary',
);
const distributableLauncher = readFileSync(new URL('./run-public-test-distributable.sh', import.meta.url), 'utf8');
assert.match(
  distributableLauncher,
  /exec \/usr\/bin\/python3 -I .*public-test-namespace-init\.py/,
  'the private PID domain must have a dedicated orphan reaper, not the shard runtime as PID 1',
);
assert.ok(readFileSync(new URL('./public-test-namespace-init.py', import.meta.url), 'utf8'));
for (const [pattern, message] of [
  [/ip link set lo up/, 'the distributable network namespace must retain loopback for local test servers'],
  [/--no-new-privs/, 'the distributable test process must not regain privilege through setuid executables'],
  [/--bounding-set=-all/, 'the distributable test process must have an empty capability bounding set'],
  [/--inh-caps=-all/, 'the distributable test process must have an empty inheritable capability set'],
  [/--ambient-caps=-all/, 'the distributable test process must have an empty ambient capability set'],
  [/NoNewPrivs/, 'the launcher must verify no-new-privileges after dropping root'],
  [/CapInh.*CapPrm.*CapEff.*CapBnd.*CapAmb/s, 'the launcher must verify every capability set is empty'],
  [/command -v sudo[\s\S]*sudo_path.*-n true/, 'the launcher must prove passwordless sudo cannot regain root'],
  [
    /command -v nsenter[\s\S]*nsenter_path.*-t 1 -n true/,
    'the launcher must prove the parent network namespace cannot be entered',
  ],
]) {
  assert.match(distributableLauncher, pattern, message);
}
assert.doesNotMatch(
  summaryStep.run,
  /--max-critical-path-ms\b/,
  'public-test coverage must not fail solely because runner-dependent timing exceeds a target',
);
assert.match(
  summaryStep.run,
  /::warning title=Public test timing::/,
  'public-test timing above the optimization target must remain visible as a warning',
);
assert.match(
  summaryStep.run,
  /GITHUB_STEP_SUMMARY/,
  'public-test timing and runner consumption must remain visible in the job summary',
);
for (const job of ['public-test-shards', 'public-test-summary', 'public-test-serial']) {
  assert.ok(
    Number.isInteger(workflow.jobs[job]['timeout-minutes']) && workflow.jobs[job]['timeout-minutes'] > 0,
    `${job} must retain a bounded job timeout for stuck processes`,
  );
}

process.stdout.write(
  `public-test CI contract OK (Node ${versions[0]}, owner ${distributableShardStep.env.DEFAULT_OWNER_USER_ID})\n`,
);
