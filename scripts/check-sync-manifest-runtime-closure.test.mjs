import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import ts from 'typescript';
import YAML from 'yaml';
import { resolvePublicTestFiles } from '../packages/api/scripts/resolve-public-test-files.mjs';
import { rootCheckChain } from './lib/root-check-chain.mjs';
import { isCoveredByPublicExport, loadPublicExportCoverage } from './lib/sync-public-export-coverage.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MANIFEST_PATH = resolve(ROOT, 'sync-manifest.yaml');
const SYNC_SCRIPT_PATH = resolve(ROOT, 'scripts/sync-to-opensource.sh');
const isHomeRepo = existsSync(MANIFEST_PATH);

function readSanitizedTextExtensions(syncScript) {
  const match = syncScript.match(/^SANITIZED_TEXT_EXTENSIONS=\(([^)]*)\)/m);
  assert.ok(match, 'sync-to-opensource.sh must declare SANITIZED_TEXT_EXTENSIONS');
  return match[1].trim().split(/\s+/).filter(Boolean);
}

// Read the blocking pattern out of the script rather than restating it: a second copy drifts, and
// the literal home-machine token in it is itself rewritten by the sanitizer on export.
function readBlockingScanPattern(syncScript) {
  const match = syncScript.match(/BLOCK_RESULTS=\$\(grep -rEn '([^']+)'/);
  assert.ok(match, 'sync-to-opensource.sh must define the Step 4 blocking grep');
  return match[1];
}

function toRepoPath(absolutePath) {
  return relative(ROOT, absolutePath).split(sep).join('/');
}

function resolveLocalImport(importer, specifier) {
  const base = normalize(resolve(dirname(resolve(ROOT, importer)), specifier));
  const candidates = extname(base)
    ? [base]
    : [base, `${base}.mjs`, `${base}.js`, `${base}.json`, join(base, 'index.mjs'), join(base, 'index.js')];
  return candidates.find((candidate) => existsSync(candidate)) ?? base;
}

function collectRelativeImports(source, filename = 'exported-script.mjs') {
  const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, false);
  const specifiers = new Set();

  function visit(node) {
    const moduleSpecifier =
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
        ? node.moduleSpecifier
        : ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
          ? node.arguments[0]
          : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
            ? node.argument.literal
            : undefined;
    if (moduleSpecifier && ts.isStringLiteralLike(moduleSpecifier) && moduleSpecifier.text.startsWith('.')) {
      specifiers.add(moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return [...specifiers];
}

describe('outbound sync runtime closure', { skip: !isHomeRepo && 'sync manifest is home-repo-only' }, () => {
  const manifest = isHomeRepo ? YAML.parse(readFileSync(MANIFEST_PATH, 'utf8')) : {};
  const managedRoots = new Set(manifest.managed_roots ?? []);
  const managedFiles = new Set(manifest.managed_files ?? []);
  const managedScripts = new Set(manifest.managed_scripts ?? []);
  const excluded = new Set(manifest.excluded ?? []);

  function isExported(repoPath) {
    if (managedFiles.has(repoPath) || managedScripts.has(repoPath)) return true;
    return [...managedRoots].some((root) => repoPath === root || repoPath.startsWith(`${root}/`));
  }

  it('exports the nested Biome configuration scope helper required by public pre-commit', () => {
    const helper = 'scripts/biome-nested-config-scope.mjs';
    const hook = readFileSync(resolve(ROOT, '.githooks/pre-commit'), 'utf8');
    assert.ok(hook.includes(helper), 'bind the real pre-commit companion dependency');
    assert.ok(managedScripts.has(helper), `${helper} must accompany the exported pre-commit hook`);
    assert.ok(existsSync(resolve(ROOT, helper)), `${helper} must exist in the frozen source`);
    assert.ok(!excluded.has(helper), `${helper} must not be excluded from the public tree`);
  });

  it('exports every pnpm dependency patch required by frozen installation as an exact file', () => {
    const packageJson = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    const coverage = loadPublicExportCoverage(ROOT);
    assert.ok(!managedRoots.has('patches'), 'dependency patches must not expose the whole patches directory');
    for (const [dependency, path] of Object.entries(packageJson.pnpm?.patchedDependencies ?? {})) {
      assert.equal(typeof path, 'string', `${dependency} must name its patch file`);
      assert.ok(existsSync(resolve(ROOT, path)), `${dependency} patch is missing: ${path}`);
      assert.ok(managedFiles.has(path), `${dependency} patch needs an exact managed_files entry: ${path}`);
      assert.ok(isCoveredByPublicExport(path, coverage), `${dependency} patch is omitted by public export: ${path}`);
    }
  });

  it('keeps source-only docs sync assertions with their private home-script inputs', () => {
    const coverage = loadPublicExportCoverage(ROOT);
    for (const path of ['scripts/check-sync-docs-runtime-assets.test.mjs', 'scripts/home-package-scripts.mjs']) {
      assert.ok(!isCoveredByPublicExport(path, coverage), `${path} is a private sync input`);
    }
  });

  it('owns the revision template and its Git archive attributes in the source-only manifest', () => {
    for (const path of ['.cat-cafe-runtime-revision', '.gitattributes']) {
      assert.ok(managedFiles.has(path), `${path} must be exported`);
      assert.ok(!excluded.has(path), `${path} must not be excluded`);
    }
  });

  it('exports the manual desktop acceptance entry and its checked-in support files', () => {
    const supportFiles = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '.github/desktop-acceptance'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.ok(supportFiles.length > 0, 'desktop acceptance support must exist');
    const requiredPaths = [
      '.github/workflows/verify-desktop-candidate.yml',
      'scripts/vendor-stylesheet-checkout.test.mjs',
      ...supportFiles,
    ];
    const coverage = loadPublicExportCoverage(ROOT);
    const missing = requiredPaths.filter((path) => !isCoveredByPublicExport(path, coverage));
    assert.deepEqual(missing, [], `Desktop acceptance export omits: ${missing.join(', ')}`);
  });

  it('preserves templates during repository sync so a public archive binds its own commit', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'sync-archive-identity-'));
    const revisionPath = '.cat-cafe-runtime-revision';
    const git = (cwd, ...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commitFixture = (directory, name) => {
      git(directory, 'init', '-b', 'main');
      git(directory, 'config', 'user.name', 'Archive Identity Test');
      git(directory, 'config', 'user.email', 'archive-identity@test.invalid');
      git(directory, 'add', '.');
      git(directory, 'commit', '-m', name);
      return git(directory, 'rev-parse', 'HEAD');
    };
    try {
      const source = join(fixture, 'source');
      const exported = join(fixture, 'exported');
      mkdirSync(source);
      mkdirSync(exported);
      for (const path of [revisionPath, '.gitattributes']) {
        writeFileSync(join(source, path), readFileSync(join(ROOT, path)));
      }
      const sourceHead = commitFixture(source, 'source archive identity');
      // Execute the real writer; assertions describe the two-repository identity contract.
      const command = readFileSync(SYNC_SCRIPT_PATH, 'utf8').match(
        /^ {2}git -C "\$SOURCE_SYNC_DIR" archive [^\n]+/m,
      )?.[0];
      assert.ok(command, 'canonical writer must provide the clean-tree export command');
      execFileSync('bash', ['-euo', 'pipefail', '-c', command], {
        env: { ...process.env, SOURCE_SYNC_DIR: source, STAGING_DIR: exported },
        stdio: 'pipe',
      });
      assert.equal(
        readFileSync(join(exported, revisionPath), 'utf8'),
        readFileSync(join(source, revisionPath), 'utf8'),
      );
      const publicHead = commitFixture(exported, 'public archive identity');
      assert.notEqual(publicHead, sourceHead, 'fixture must distinguish the two repositories');
      const archive = execFileSync('git', ['archive', '--format=tar', 'HEAD'], { cwd: exported });
      const revision = execFileSync('tar', ['-xOf', '-', revisionPath], { input: archive, encoding: 'utf8' }).trim();
      assert.equal(revision, publicHead, 'public distribution identity must come from its own Git commit');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('claims ownership of the public release notes template', () => {
    // Regression guard for clowder-ai#1370: this template existed in both source and
    // clowder-ai main, but was absent from every manifest list — neither exported nor
    // protected. A full sync therefore shipped an export that did not contain it,
    // silently deleting a public release asset from the open-source repo.
    // It must stay explicitly owned: exported (source-owned) OR target-owned, never
    // unclaimed.
    const template = '.github/release-notes-template.md';
    const targetOwned = new Set(manifest.target_owned_files ?? []);

    assert.ok(
      isExported(template) || targetOwned.has(template),
      `${template} must be explicitly owned by the manifest (exported or target-owned), otherwise full sync deletes it from the public repo`,
    );

    // Current decision: source-owned + sanitized on export (target is the public brand
    // variant of the source file). If this is ever flipped to target-owned, drop the
    // assertions below together with the managed_files entry — but never leave it in
    // neither list.
    assert.ok(managedFiles.has(template), `${template} must be listed in managed_files`);
    assert.ok(!targetOwned.has(template), `${template} is source-owned and must not also be target-owned`);
    assert.ok(!excluded.has(template), `${template} must not be excluded from export`);
  });

  it('exports the portable opensource-ops skill without leaking the home playbook', () => {
    const privateSkill = 'cat-cafe-skills/opensource-ops/SKILL.md';
    const portableSource = 'cat-cafe-skills/opensource-ops/SKILL.opensource.md';
    const transform = (manifest.transforms ?? []).find((entry) => entry.target === privateSkill);
    const syncScript = readFileSync(SYNC_SCRIPT_PATH, 'utf8');
    const privateText = readFileSync(resolve(ROOT, privateSkill), 'utf8');
    const portableText = readFileSync(resolve(ROOT, portableSource), 'utf8');
    const featureText = readFileSync(resolve(ROOT, 'docs/features/F116-opensource-ops.md'), 'utf8');
    const capabilityTips = JSON.parse(
      readFileSync(resolve(ROOT, 'packages/web/src/lib/capability-tips.seed.json'), 'utf8'),
    );
    const communityWorkflowTip = capabilityTips.find((tip) => tip.id === 'workflow-community-decision-queue');

    assert.ok(
      !excluded.has('cat-cafe-skills/opensource-ops/'),
      'the whole directory exclusion would delete the public skill',
    );
    assert.ok(excluded.has(privateSkill), 'the home playbook must remain excluded from direct export');
    assert.ok(excluded.has(portableSource), 'the transform source must not leak under its source filename');
    for (const path of [
      'cat-cafe-skills/refs/opensource-ops-community-census.md',
      'cat-cafe-skills/refs/opensource-ops-incidents.md',
      'scripts/community-census.mjs',
      'scripts/lib/community-census-github.mjs',
      'scripts/lib/community-census-report.mjs',
      'docs/ops/2026-09-05-community-census.raw.json.gz',
      'docs/ops/2026-09-05-community-census.json',
      'docs/ops/2026-09-05-community-census.md',
    ]) {
      assert.ok(
        excluded.has(path) || !isExported(path),
        `${path} is internal operator evidence/tooling, not public product content`,
      );
    }
    assert.deepEqual(
      { type: transform?.type, source: transform?.source },
      { type: 'generate', source: portableSource },
      'the public path must be generated from the reviewed portable source',
    );
    assert.match(
      syncScript,
      /SKILL\.opensource\.md"[\s\S]*SKILL\.md"/,
      'the sync runtime must materialize the portable target',
    );
    assert.match(privateText, /Repo Inbox 守门红线/, 'home must retain its deployment-specific maintainer playbook');
    assert.match(portableText, /Server 不替你猜/, 'portable source must own the child-side grounding contract');
    assert.doesNotMatch(portableText, /Repo Inbox 守门红线/, 'portable source must not expose the home-only playbook');
    for (const tip of capabilityTips) {
      for (const field of ['sourceRef', 'structureSource', 'bodySource']) {
        const reference = tip?.[field];
        if (reference?.path !== privateSkill) continue;
        assert.ok(
          portableText.includes(reference.anchor),
          `${tip.id}.${field} anchor must survive the opensource-ops public transform: ${reference.anchor}`,
        );
      }
    }
    assert.deepEqual(communityWorkflowTip?.structureSource, {
      path: 'docs/features/F116-opensource-ops.md',
      anchor: '场景 B: Inbound PR（社区 PR 评估 + 合入 + 吸收）',
    });
    assert.deepEqual(communityWorkflowTip?.bodySource, {
      path: privateSkill,
      anchor: '五问',
    });
    assert.match(featureText, /场景 B: Inbound PR（社区 PR 评估 \+ 合入 \+ 吸收）/u);
    assert.match(privateText, /五问/u);
    assert.match(portableText, /五问/u);
  });

  it('exported opensource-ops registry does not advertise the private community census', () => {
    const registryPath = 'cat-cafe-skills/manifest.yaml';
    assert.equal(manifest.transforms.find((entry) => entry.target === registryPath)?.type, 'sanitize');
    const exportRoot = mkdtempSync(join(tmpdir(), 'community-registry-export-'));
    try {
      const target = join(exportRoot, registryPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(resolve(ROOT, registryPath)));
      execFileSync('perl', ['-pi', resolve(ROOT, 'scripts/_sanitize-rules.pl'), target], {
        env: { ...process.env, CAT_CAFE_SANITIZE_ROOT: exportRoot },
      });
      const skill = YAML.parse(readFileSync(target, 'utf8')).skills['opensource-ops'];
      assert.ok(skill, 'portable maintainer grounding must remain discoverable');
      assert.doesNotMatch(JSON.stringify(skill), /census|社区积压盘点/i);
    } finally {
      rmSync(exportRoot, { recursive: true, force: true });
    }
  });

  // Home-only governance regressions run in the existing check:env-ports lane.
  const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');

  it('child-owned grounding is consistent with the actual F128 tool contract', () => {
    const skill = read('cat-cafe-skills/opensource-ops/SKILL.md');
    const tools = read('packages/mcp-server/src/tools/callback-tools.ts');
    assert.ok(/does NOT infer external PR identity, author role, maintainer policy, or auto-inject/.test(tools));
    assert.doesNotMatch(skill, /服务端都会把[\s\S]{0,100}五问/);
    assert.match(skill, /子 thread[^。]*加载/);
  });

  it('patch classification never grants third-party merge authority absent operator evidence', () => {
    const skill = read('cat-cafe-skills/opensource-ops/SKILL.md');
    const inbound = read('cat-cafe-skills/refs/opensource-ops-inbound-pr.md');
    const executor = read('scripts/clowder-merge-execution.mjs');
    assert.match(executor, /authorization-ref/);
    assert.match(skill, /operator 已明确授予纯 bug 修复的条件合入权限/);
    assert.match(inbound, /--authorization-ref/);
    assert.match(inbound, /--authorization-subject/);
    assert.match(inbound, /--authorization-scope pull_request/);
    for (const doc of [skill, inbound]) {
      assert.doesNotMatch(doc, /Patch[^\n]*(?:自主 merge|自主\s*\/)|条件同时满足才可自主 merge/);
      // Standing operator authority still needs scope and evidence; Patch is not its source.
      const normalized = doc.replace(/\s+/g, ' ');
      assert.match(normalized, /不涉及前端改造[、和]\s*(?:猫猫使用方式或)?用户旅程改变/);
      assert.match(normalized, /独立(?:审查)?\s+APPROVE/);
      assert.match(normalized, /适用(?:技术)?门禁/);
      assert.match(normalized, /(?:无需再|不再)逐单请求/);
      assert.match(normalized, /由 operator 判断/);
      assert.match(normalized, /混合 PR.{0,100}不能/);
      assert.match(doc, /已(?:有|获)[^。\n]*授权/);
    }
  });

  it('an open branch is coordination, not proof of a failed public sync candidate', () => {
    const skill = read('cat-cafe-skills/opensource-ops/SKILL.md');
    assert.match(skill, /open PR[^。\n]*overlap\/rebase[^。\n]*不[^。\n]*full-sync/);
    assert.match(skill, /已落[^。\n]*public delta[^。\n]*candidate[^。\n]*operator/);
  });

  it('keeps public technical-narrative skills independent of the home-only study note', () => {
    const homeMethod = 'docs/study/2026-08-29-technical-narrative-proof-loop-meta-method.md';
    const techWriting = readFileSync(resolve(ROOT, 'cat-cafe-skills/tech-writing/SKILL.md'), 'utf8');
    const conceptDemo = readFileSync(resolve(ROOT, 'cat-cafe-skills/concept-demo-design/SKILL.md'), 'utf8');
    const surfaceTest = readFileSync(resolve(ROOT, 'scripts/check-skill-first-party-surfaces.test.mjs'), 'utf8');

    assert.ok(existsSync(resolve(ROOT, homeMethod)), 'home retains the deep research note as source lineage');
    assert.ok(!isExported(homeMethod), 'the internal research note must not become a public runtime dependency');
    assert.doesNotMatch(
      techWriting,
      /\.\.\/\.\.\/docs\/study\/2026-08-29-technical-narrative-proof-loop-meta-method\.md/u,
    );
    assert.match(techWriting, /本节[^。\n]*7P × 5E/u);
    assert.doesNotMatch(
      conceptDemo,
      /\.\.\/\.\.\/docs\/study\/2026-08-29-technical-narrative-proof-loop-meta-method\.md/u,
    );
    assert.match(conceptDemo, /\.\.\/tech-writing\/SKILL\.md#技术叙事的证据剖面/u);
    assert.match(surfaceTest, /existsSync\(TECHNICAL_NARRATIVE_METHOD_URL\)/u);
  });

  it('keeps public pre-merge tests independent of the home-only prepared-artifact optimizer', () => {
    const preparedArtifactScript = 'scripts/gate-prepared-artifacts.mjs';
    const preMergeTest = readFileSync(resolve(ROOT, 'scripts/pre-merge-check.test.mjs'), 'utf8');

    assert.ok(!isExported(preparedArtifactScript), 'the prepared-artifact optimizer remains home-only');
    assert.match(
      preMergeTest,
      /skip:\s*!existsSync\(PREPARED_ARTIFACT_SCRIPT\)[^\n]*home-only prepared-artifact support is absent from public export/u,
    );
    assert.equal(
      [...preMergeTest.matchAll(/PREPARED_ARTIFACT_TEST_OPTIONS/g)].length,
      5,
      'the option declaration and all four source-only prepared-artifact tests must stay bound together',
    );
  });

  it('keeps public pre-merge tests independent of the home-only gate control plane', () => {
    const terminalReceiptScript = 'scripts/gate-terminal-receipt.mjs';
    const preMergeTest = readFileSync(resolve(ROOT, 'scripts/pre-merge-check.test.mjs'), 'utf8');

    assert.ok(!isExported(terminalReceiptScript), 'the terminal-receipt writer remains home-only');
    assert.match(
      preMergeTest,
      /skip:\s*[\s\S]*?!existsSync\(GATE_TERMINAL_RECEIPT_SCRIPT\)[\s\S]*?home-only route and terminal-receipt control plane is absent from public export/u,
    );

    const sourceFile = ts.createSourceFile(
      'pre-merge-check.test.mjs',
      preMergeTest,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    const optionReferences = [];
    const boundTestReferences = [];
    const declarationReferences = [];

    function visit(node) {
      if (ts.isIdentifier(node) && node.text === 'SOURCE_GATE_CONTROL_TEST_OPTIONS') {
        optionReferences.push(node);
        if (ts.isVariableDeclaration(node.parent) && node.parent.name === node) {
          declarationReferences.push(node);
        } else if (
          ts.isCallExpression(node.parent) &&
          ts.isIdentifier(node.parent.expression) &&
          node.parent.expression.text === 'it' &&
          node.parent.arguments[1] === node
        ) {
          boundTestReferences.push(node);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    assert.equal(declarationReferences.length, 1, 'the public-skip options must have one declaration');
    assert.ok(boundTestReferences.length > 0, 'at least one source-only gate-control test must use the options');
    assert.equal(
      optionReferences.length,
      declarationReferences.length + boundTestReferences.length,
      'every public-skip options reference must be either its declaration or an it() options argument',
    );
  });

  it('protects community-contributed assets from sync deletion', () => {
    // Regression guard for clowder-ai#1370 (F251 Layer 1, 2026-08-18): these paths were
    // introduced into the open-source repo by community PRs (bug reports, feature specs,
    // review notes, eval bundles, community-only tests). The matching source directories
    // are `excluded` (internal docs are not published), so the export never contains them.
    // Without an explicit target-owned claim, a full sync treats them as "should delete"
    // and wipes community-authored work — the clowder-ai#290 incident shape.
    //
    // These must stay target-owned. They must NOT be exported: that would either publish
    // internal documents or create an export obligation the source cannot honour.
    // Two groups, because target_owned_files is enforced by backup → sync → restore:
    // it protects a path even when that path sits inside a managed_root.
    //
    // Group A — internal-doc directories that are `excluded` on the source side. These
    // must additionally never be exported, or we would publish internal documents.
    const communityDocs = ['docs/bug-report/', 'review-notes/', 'feature-specs/', 'docs/plans/'];
    // Group B — community evaluation evidence whose public verdicts have already diverged
    // from their post-intake source copies. Keep the public evidence intact and do not
    // accidentally turn these exact artifacts into a broader export obligation.
    const communityEvidence = [
      'docs/harness-feedback/bundles/2026-06-30-eval-a2a-no-data-telemetry-gap-build/',
      'docs/harness-feedback/bundles/2026-06-30-eval-friction-c1-empty-window-after-singleton/',
      'docs/harness-feedback/verdicts/2026-06-30-eval-a2a-no-data-telemetry-gap-build.md',
      'docs/harness-feedback/verdicts/2026-06-30-eval-friction-c1-empty-window-after-singleton.md',
    ];
    // Group C — community-only files living inside an exported root (packages/api).
    // isExported() is rule-based, so it reports true for anything under a managed_root;
    // the real protection here is backup/restore, so only ownership is asserted.
    const communityFiles = [
      'packages/api/test/dual-path-strict-equality.test.js',
      'packages/api/test/opencode-model-id-ci-contract.test.js',
      'packages/api/test/redis-task-progress-store.test.js',
    ];
    const targetOwned = new Set(manifest.target_owned_files ?? []);

    for (const path of [...communityDocs, ...communityEvidence, ...communityFiles]) {
      assert.ok(
        targetOwned.has(path),
        `${path} carries community-contributed content and must be target-owned, otherwise full sync deletes it`,
      );
    }
    for (const path of [...communityDocs, ...communityEvidence]) {
      assert.ok(!isExported(path), `${path} is target-owned evidence and must not be exported`);
    }

    // clowder-ai#1075 also authored this one-time migration script, but the source repo
    // explicitly absorbed the exact blob in intake commit 42e97cdf. Intake transfers
    // source ownership: exporting it prevents deletion without freezing future source
    // corrections behind a target-owned claim.
    const absorbedScript = 'scripts/generate-hook-manifests.mjs';
    assert.ok(managedScripts.has(absorbedScript), `${absorbedScript} must remain in managed_scripts after intake`);
    assert.ok(isExported(absorbedScript), `${absorbedScript} must be exported from the source truth`);
    assert.ok(!targetOwned.has(absorbedScript), `${absorbedScript} must not be both source-owned and target-owned`);
    assert.ok(!excluded.has(absorbedScript), `${absorbedScript} must not be excluded from export`);
  });

  it('keeps the public-test CI workflow and its launcher fixtures in one ownership lane', () => {
    // clowder-ai#1483 moved public-test isolation into a launcher script that
    // ci.yml invokes and that check-public-test-ci-contract.mjs reads. All three
    // are one unit: ci.yml is target-owned (KD-4), so its fixtures must be too.
    // Registering only some of them is the release-notes-template.md failure mode
    // — rsync --delete silently removes the unregistered file on the next full
    // sync, and the public CI loses the kernel boundary it advertises. The home
    // repo cannot read ci.yml to discover these fixtures, so the pairing is
    // asserted directly.
    const targetOwned = new Set(manifest.target_owned_files ?? []);
    const workflow = '.github/workflows/ci.yml';
    const launcherFixtures = [
      '.github/scripts/check-public-test-ci-contract.mjs',
      '.github/scripts/run-public-test-distributable.sh',
      '.github/scripts/public-test-namespace-init.py',
      '.github/scripts/public-test-namespace-init.test.py',
    ];
    assert.ok(targetOwned.has(workflow), `${workflow} must stay target-owned per F308 KD-4`);
    for (const fixture of launcherFixtures) {
      assert.ok(
        targetOwned.has(fixture),
        `${fixture} is a fixture of ${workflow} and must share its target-owned lane, ` +
          'otherwise a full sync deletes it from the public repository',
      );
      assert.ok(
        !managedFiles.has(fixture),
        `${fixture} must not also be source-exported; one owner per surviving surface`,
      );
    }
  });

  it('owns the public site and target companions absorbed from clowder-ai#1405', () => {
    // clowder-ai#1405 introduced the public website as a community contribution.
    // A full sync uses rsync --delete, so every surviving surface needs one explicit
    // owner: source-managed assets are exported from Clowder AI, while deployment and
    // public-document companions are backed up and restored from the target repo.
    const targetOwned = new Set(manifest.target_owned_files ?? []);
    const sourceOwned = [
      ['managed root', 'site', managedRoots],
      ['managed script', 'scripts/build-site-css.mjs', managedScripts],
      ['managed file', 'tailwind.site.config.js', managedFiles],
    ];
    const publicCompanions = [
      '.github/workflows/deploy-pages.yml',
      'docs/architecture/a2a-protocol.md',
      'docs/architecture/overview.md',
      'docs/architecture/plugin-architecture.md',
      'docs/configuration/environment.md',
      'docs/configuration/startup.md',
      'docs/faq.md',
      'docs/architecture/a2a-protocol.zh-CN.md',
      'docs/architecture/overview.zh-CN.md',
      'docs/architecture/plugin-architecture.zh-CN.md',
      'docs/configuration/environment.zh-CN.md',
      'docs/configuration/startup.zh-CN.md',
      'docs/faq.zh-CN.md',
    ];

    for (const [kind, path, ownerSet] of sourceOwned) {
      assert.ok(ownerSet.has(path), `${path} must remain a ${kind} after clowder-ai#1405 intake`);
      assert.ok(isExported(path), `${path} must be exported from the source truth`);
      assert.ok(!targetOwned.has(path), `${path} must not be both source-owned and target-owned`);
      assert.ok(!excluded.has(path), `${path} must not be excluded from export`);
    }
    const gitignore = readFileSync(resolve(ROOT, '.gitignore'), 'utf8');
    assert.match(
      gitignore,
      /^!site\/assets\/guides\/\*\.mp4$/m,
      'community-authored walkthrough videos must remain trackable inside the source-owned site',
    );

    for (const path of publicCompanions) {
      assert.ok(
        targetOwned.has(path),
        `${path} is a public-repository companion from clowder-ai#1405 and must survive full sync`,
      );
    }
  });

  it('protects target-local environment configuration from sync deletion', () => {
    // Production dry-run evidence on 2026-08-24 showed that root `.env.local` is
    // ignored by Git and absent from the source export, so rsync --delete would
    // remove it before a public runtime could be started. The sync contract must
    // carry this deployment-owned file through the same backup → sync → restore
    // path as every other target-owned artifact.
    const localEnvironment = '.env.local';
    const targetOwned = new Set(manifest.target_owned_files ?? []);

    assert.ok(
      targetOwned.has(localEnvironment),
      `${localEnvironment} is deployment-owned and must be backed up and restored across full sync`,
    );
    assert.ok(!isExported(localEnvironment), `${localEnvironment} must never be exported from source`);
  });

  it('preserves the generated public MCP baseline without transferring bootstrap authority', () => {
    const targetOwned = new Set(manifest.target_owned_files ?? []);
    const baseline = 'packages/mcp-server/governance/mcp-surface-baseline.json';
    const attestation = 'packages/mcp-server/governance/mcp-surface-bootstrap-attestation.json';

    assert.ok(isExported(baseline), 'a new public target must receive the source baseline before projection');
    assert.ok(targetOwned.has(baseline), 'an established public target must retain its reviewed projected baseline');
    assert.ok(isExported(attestation), 'the source attestation must remain exported');
    assert.ok(!targetOwned.has(attestation), 'public sync must never preserve a target-authored bootstrap attestation');
  });

  it('preserves target-owned file metadata across backup and restore', () => {
    const syncScript = readFileSync(SYNC_SCRIPT_PATH, 'utf8');
    const backupFunction = syncScript.match(/backup_target_owned_items\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    const restoreFunction = syncScript.match(/restore_target_owned_items\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';

    assert.match(backupFunction, /cp -pR /, 'target-owned directories must retain timestamps during backup');
    assert.match(backupFunction, /cp -p /, 'target-owned files must retain timestamps during backup');
    assert.match(restoreFunction, /cp -pR /, 'target-owned directories must retain timestamps during restore');
    assert.match(restoreFunction, /cp -p /, 'target-owned files must retain timestamps during restore');
  });

  it('checks the real public closure despite unrelated Git output exceeding 16 MiB', () => {
    // Run the actual consumer in a tiny Git repo. Keeping this fixture below ROOT
    // lets its copied checker resolve this worktree's TypeScript/YAML dependencies.
    const fixtureParent = resolve(ROOT, '.cat-cafe/tmp');
    mkdirSync(fixtureParent, { recursive: true });
    const fixture = mkdtempSync(join(fixtureParent, 'public-closure-git-'));
    const write = (path, source) => {
      mkdirSync(dirname(resolve(fixture, path)), { recursive: true });
      writeFileSync(resolve(fixture, path), source);
    };
    const checker = 'scripts/check-sync-manifest-runtime-closure.test.mjs';
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const run = () => {
      const result = spawnSync(
        process.execPath,
        ['--test', '--test-reporter=tap', '--test-name-pattern=exports static relative dependencies', checker],
        { cwd: fixture, env: childEnv, encoding: 'utf8', timeout: 30_000 },
      );
      assert.ifError(result.error);
      return { status: result.status, output: result.stdout + result.stderr };
    };
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: fixture });
      for (const path of [
        checker,
        'scripts/lib/root-check-chain.mjs',
        'scripts/lib/sync-public-export-coverage.mjs',
        'packages/api/scripts/resolve-public-test-files.mjs',
      ]) {
        write(path, readFileSync(resolve(ROOT, path), 'utf8'));
      }
      write('packages/api/config/public-test-exclusions.json', '{"version":2,"entries":[]}');
      write(
        'sync-manifest.yaml',
        [
          'managed_roots:',
          '  - public runtime',
          '  - packages/api',
          '  - packages/web',
          'managed_files:',
          '  - config [本地]*.mjs',
          '  - not-a-node-carrier',
          'managed_scripts:',
          '  - scripts/guarded-bin/gh',
          'excluded:',
          '  - private/',
          '  - packages/api/source-tests/',
          'transforms:',
          '  - type: copy',
          '    source: private/template.mjs',
          '    target: generated.mjs',
          '',
        ].join('\n'),
      );
      write('scripts/sync-to-opensource.sh', 'cp "$STAGING_DIR/private/template.mjs" "$FILTERED_DIR/generated.mjs"\n');
      write('private/dependency.mjs', 'export {};\n');
      const importers = [
        ['public runtime/tracked ignored.mjs', "import '../private/dependency.mjs';\n"],
        ['public runtime/中文 空格\n入口.mjs', "import '../private/dependency.mjs';\n"],
        ['packages/api/test/选中 未跟踪.test.js', "import '../../../private/dependency.mjs';\n"],
        ['config [本地]*.mjs', "import './private/dependency.mjs';\n"],
        ['generated.mjs', "import './private/dependency.mjs';\n"],
        ['scripts/guarded-bin/gh', "#!/usr/bin/env node\nimport '../../private/dependency.mjs';\n"],
      ];
      for (const [path] of importers) write(path, 'export {};\n');
      execFileSync('git', ['add', '--', importers[0][0]], { cwd: fixture });
      write('.gitignore', 'public runtime/tracked ignored.mjs\npublic runtime/ignored.mjs\n');
      write('public runtime/ignored.mjs', "import '../private/dependency.mjs';\n");
      write('packages/api/source-tests/home.js', "import '../../../private/dependency.mjs';\n");
      write('packages/web/test/home.test.js', "import '../../../private/dependency.mjs';\n");
      write('not-a-node-carrier', "import './private/dependency.mjs';\n");

      // Empty real, untracked cache files produce >16 MiB of NUL-delimited Git
      // paths without allocating that much file content or touching home caches.
      const cache = join('unrelated-cache', ...Array(3).fill('c'.repeat(180)));
      const leaf = (index) => `cache-${String(index).padStart(5, '0')}-${'x'.repeat(200)}`;
      const cacheFileCount = 24_000;
      assert.ok(Buffer.byteLength(`${join(cache, leaf(0))}\0`) * cacheFileCount > 16 * 1024 * 1024);
      mkdirSync(resolve(fixture, cache), { recursive: true });
      for (let index = 0; index < cacheFileCount; index += 1) {
        writeFileSync(resolve(fixture, cache, leaf(index)), '');
      }

      const baseline = run();
      assert.equal(baseline.status, 0, baseline.output);
      assert.match(baseline.output, /exports static relative dependencies/, baseline.output);
      assert.match(baseline.output, /# pass 1\b/, baseline.output);
      for (const [path, source] of importers) {
        write(path, source);
        const missing = run();
        assert.notEqual(missing.status, 0, `${path} must be checked even before git add:\n${missing.output}`);
        assert.match(missing.output, /sync-manifest omits direct runtime dependencies/);
        assert.match(missing.output, /-> private\/dependency\.mjs/);
        write(path, 'export {};\n');
      }
      write('sync-manifest.yaml', '{}\n');
      const emptyExport = run();
      assert.equal(emptyExport.status, 0, emptyExport.output);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('exports the public worktree test inputs and Windows occupancy probe resources', () => {
    const { scripts } = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    const tests = scripts['check:worktree-reaper'].split(/\s+/).filter((arg) => arg.endsWith('.test.mjs'));
    assert.ok(tests.length > 0, 'check:worktree-reaper must exercise worktree tests');
    const coverage = loadPublicExportCoverage(ROOT);
    for (const path of [
      ...tests,
      'scripts/lib/worktree-windows-occupancy.ps1',
      'scripts/lib/worktree-windows-probe.cs',
    ]) {
      assert.ok(
        existsSync(resolve(ROOT, path)) && isCoveredByPublicExport(path, coverage),
        `missing public worktree input: ${path}`,
      );
    }
  });

  it('exports static relative dependencies of public runtime, build configuration and selected tests', async () => {
    const coverage = loadPublicExportCoverage(ROOT);
    const { selectedFiles } = await resolvePublicTestFiles();
    const selectedPublicTests = new Set(selectedFiles.map((path) => `packages/api/${path}`));
    // Apply the export domain before buffering Git output. Literal pathspecs
    // preserve filenames containing spaces, Unicode or Git wildcard characters.
    const exportPathspecs = [
      ...new Set([...coverage.prefixes, ...coverage.exact, ...coverage.materializedTransformExact]),
    ].map((path) => `:(top,literal)${path}`);
    const files =
      exportPathspecs.length === 0
        ? []
        : execFileSync(
            'git',
            [
              '-c',
              'core.fsmonitor=false',
              'ls-files',
              '--cached',
              '--others',
              '--exclude-standard',
              '-z',
              '--',
              ...exportPathspecs,
            ],
            {
              cwd: ROOT,
              encoding: 'utf8',
              maxBuffer: 16 * 1024 * 1024,
            },
          ).split('\0');
    const missing = [];

    for (const importer of new Set(files)) {
      if (!isCoveredByPublicExport(importer, coverage)) continue;
      const codeExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/.test(importer);
      if (!codeExtension && extname(importer)) continue;
      // The public API resolver deliberately excludes home-only provider/OS
      // fixtures. Browser journeys are another home-gate resource contract,
      // not public API inputs. Never make their private dependencies public
      // just to satisfy a wider filename scan. Runtime/config modules and
      // explicitly exported scripts remain covered regardless of package.
      if (
        /(?:^|\/)(?:test|tests|__tests__)\//.test(importer) &&
        !selectedPublicTests.has(importer) &&
        !managedScripts.has(importer)
      )
        continue;
      const importerPath = resolve(ROOT, importer);
      if (!existsSync(importerPath) || !statSync(importerPath).isFile()) continue;

      const source = readFileSync(importerPath, 'utf8');
      // Executable Node carriers such as guarded-bin/gh have no extension.
      if (!codeExtension && !/^#![^\r\n]*\bnode(?:\s|$)/.test(source)) continue;
      for (const specifier of collectRelativeImports(source, importer)) {
        const dependency = resolveLocalImport(importer, specifier);
        const dependencyPath = toRepoPath(dependency);
        assert.ok(
          !dependencyPath.startsWith('../'),
          `${importer} imports local module outside the repository: ${specifier}`,
        );
        if (!isCoveredByPublicExport(dependencyPath, coverage)) missing.push(`${importer} -> ${dependencyPath}`);
      }
    }

    assert.deepEqual(
      [...new Set(missing)].sort(),
      [],
      `sync-manifest omits direct runtime dependencies:\n${[...new Set(missing)].sort().join('\n')}`,
    );
  });

  it('exports shellcheck-declared local dependencies of public shell scripts', () => {
    const missing = [];
    for (const importer of managedScripts) {
      if (!importer.endsWith('.sh')) continue;
      const source = readFileSync(resolve(ROOT, importer), 'utf8');
      for (const [, dependency] of source.matchAll(/^# shellcheck source=(scripts\/[^\s]+)$/gm)) {
        assert.ok(existsSync(resolve(ROOT, dependency)), `${importer} declares missing source ${dependency}`);
        if (!isExported(dependency) || excluded.has(dependency)) missing.push(`${importer} -> ${dependency}`);
      }
    }
    assert.deepEqual(missing, [], `sync-manifest omits sourced shell dependencies:\n${missing.join('\n')}`);
  });

  it('exports the managed-stop consumer exercised by the public API producer contract', () => {
    const dependency = 'scripts/lib/gate-execution-managed-stop.mjs';
    assert.ok(isExported(dependency), `${dependency} must accompany its public producer test`);
    assert.ok(!excluded.has(dependency), `${dependency} must not be excluded`);
  });

  it('exports every direct local import of a selected public API test', async () => {
    const { selectedFiles } = await resolvePublicTestFiles();
    const missing = [];

    for (const publicTest of selectedFiles) {
      const importer = `packages/api/${publicTest}`;
      const source = readFileSync(resolve(ROOT, importer), 'utf8');
      for (const specifier of collectRelativeImports(source)) {
        const dependency = resolveLocalImport(importer, specifier);
        const dependencyPath = toRepoPath(dependency);
        assert.ok(
          !dependencyPath.startsWith('../'),
          `${importer} imports local module outside the repository: ${specifier}`,
        );
        if (!isExported(dependencyPath)) missing.push(`${importer} -> ${dependencyPath}`);
      }
    }

    assert.deepEqual(
      [...new Set(missing)].sort(),
      [],
      `sync-manifest omits direct public-test dependencies:\n${[...new Set(missing)].sort().join('\n')}`,
    );
  });

  it('exports the shell helper sourced by the public sync-skills CLI', () => {
    const cli = 'scripts/sync-skills.sh';
    const helper = 'scripts/lib/sync-skills-helpers.sh';
    const source = readFileSync(resolve(ROOT, cli), 'utf8');

    assert.ok(managedScripts.has(cli), `${cli} must remain exported`);
    assert.match(
      source,
      /source "\$SCRIPT_DIR\/lib\/sync-skills-helpers\.sh"/,
      `${cli} must bind the helper path exercised by this closure contract`,
    );
    assert.ok(
      managedScripts.has(helper),
      `${helper} must be exported with ${cli}, otherwise the public CLI exits before parsing its arguments`,
    );
  });

  it('exports the project post-compact hook exercised by the public F296 contract', () => {
    const contract = 'packages/api/test/f296-b3b3-post-compact-hook.test.js';
    const hook = '.claude/hooks/f24-post-compact-bootstrap.sh';
    const source = readFileSync(resolve(ROOT, contract), 'utf8');

    assert.match(
      source,
      /join\(REPO_ROOT, '\.claude\/hooks\/f24-post-compact-bootstrap\.sh'\)/,
      `${contract} must stay bound to the real project hook`,
    );
    assert.ok(
      managedFiles.has(hook),
      `${hook} must be exported with ${contract}, otherwise the public suite cannot exercise the cold-packet boundary`,
    );
    assert.ok(!excluded.has(hook), `${hook} must not be excluded from the public filtered tree`);
  });

  it('exports the packaged managed compaction carrier as source-owned runtime data', () => {
    const planSource = readFileSync(
      resolve(ROOT, 'packages/api/src/domains/cats/services/agents/providers/claude-compaction-launch-plan.ts'),
      'utf8',
    );
    const carrierName = planSource.match(/const CARRIER_SCRIPT_NAME = '([^']+)'/);
    assert.ok(carrierName, 'the launch plan must declare its packaged carrier asset');
    const carrierPath = `.claude/hooks/${carrierName[1]}`;
    const desktop = JSON.parse(readFileSync(resolve(ROOT, 'desktop/package.json'), 'utf8'));
    assert.ok(
      desktop.build.extraResources.some((resource) => resource.from === `../${carrierPath}`),
      'the runtime carrier must be the asset shipped by desktop packaging',
    );
    assert.ok(managedFiles.has(carrierPath), `${carrierPath} must survive the next source-owned full sync`);
    assert.ok(!excluded.has(carrierPath), `${carrierPath} must not be excluded`);
    assert.ok(!(manifest.target_owned_files ?? []).includes(carrierPath), 'the absorbed carrier is source-owned');
  });

  it('exports every project hook exercised by the public credential-file HTTP contract', () => {
    const contract = 'packages/api/test/f333-cli-hook-credentials.test.js';
    const source = readFileSync(resolve(ROOT, contract), 'utf8');
    const importedHooks = collectRelativeImports(source, contract)
      .filter((specifier) => specifier.includes('/.claude/hooks/'))
      .map((specifier) => toRepoPath(resolveLocalImport(contract, specifier)));
    const runtimeHooks = new Set();
    const file = ts.createSourceFile(contract, source, ts.ScriptTarget.Latest, true);
    function wrapperNames(call, filename) {
      assert.ok(ts.isIdentifier(filename), `${contract} must use its declared wrapper iteration`);
      let loop = call.parent;
      while (loop && !ts.isForOfStatement(loop)) loop = loop.parent;
      assert.ok(loop && ts.isArrayLiteralExpression(loop.expression), `${contract} must enumerate its wrappers`);
      assert.ok(ts.isVariableDeclarationList(loop.initializer));
      assert.equal(loop.initializer.declarations[0].name.getText(file), filename.text);
      return loop.expression.elements.map((wrapper) => {
        assert.ok(ts.isStringLiteralLike(wrapper) && wrapper.text.endsWith('.sh'));
        return wrapper.text;
      });
    }
    function visit(node) {
      ts.forEachChild(node, visit);
      if (!ts.isCallExpression(node) || node.expression.getText(file) !== 'resolve') return;
      const [directory, filename] = node.arguments;
      if (!directory || !ts.isStringLiteralLike(directory) || !directory.text.startsWith('../../.claude/hooks')) return;
      for (const wrapper of filename ? wrapperNames(node, filename) : ['']) {
        runtimeHooks.add(toRepoPath(resolve(ROOT, 'packages/api', directory.text, wrapper)));
      }
    }
    visit(file);

    assert.ok(runtimeHooks.size >= 4, `${contract} must exercise the Node carrier and its three real shell wrappers`);
    for (const hook of new Set([...importedHooks, ...runtimeHooks])) {
      assert.ok(
        managedFiles.has(hook),
        `${hook} must be exported with ${contract}, otherwise test:public reads a missing runtime asset`,
      );
      assert.ok(!excluded.has(hook), `${hook} must not be excluded from the public filtered tree`);
    }
  });

  it('keeps explicitly managed .claude assets reachable through the final exclusion pass', () => {
    const managedPaths = [...managedFiles, ...managedScripts];
    const excludedDirectories = [...excluded].filter((entry) => entry.endsWith('/'));
    const shadowedManagedPaths = managedPaths.flatMap((managedPath) =>
      excludedDirectories
        .filter((excludedDirectory) => managedPath.startsWith(excludedDirectory))
        .map((excludedDirectory) => `${excludedDirectory} -> ${managedPath}`),
    );

    assert.deepEqual(
      shadowedManagedPaths,
      [],
      `directory exclusions must not shadow explicit managed paths:\n${shadowedManagedPaths.join('\n')}`,
    );

    const trackedClaudePaths = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', ROOT, 'ls-files', '.claude'], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
    const exportedClaudePaths = trackedClaudePaths.filter((repoPath) => isExported(repoPath)).sort();
    const expectedClaudePaths = [
      '.claude/hooks/f236-anchor-posttool.mjs',
      '.claude/hooks/f24-compaction.mjs',
      '.claude/hooks/f24-post-compact-bootstrap.sh',
      '.claude/hooks/f24-pre-compact.sh',
      '.claude/hooks/sop-stage-bookmark.sh',
      '.claude/hooks/user-level/README.md',
      '.claude/hooks/user-level/claude-settings.template.json',
      '.claude/hooks/user-level/session-start-recall.sh',
      '.claude/hooks/user-level/session-stop-check.sh',
    ];

    assert.deepEqual(
      exportedClaudePaths,
      expectedClaudePaths,
      'the positive manifest allowlist must export the public hook closure without exposing unrelated .claude content',
    );
  });

  it('exports the Alpha runner closure exercised by the public F296 contracts', () => {
    const contracts = [
      'packages/api/test/f296-b4c-alpha-uat-runner.test.js',
      'packages/api/test/f296-b4c-alpha-uat-runner-guards.test.js',
    ];
    const runner = 'scripts/f296-alpha-uat.mjs';
    const contractHelper = 'scripts/lib/f296-alpha-uat-contract.mjs';
    const journeyHelper = 'scripts/lib/f296-alpha-uat-journeys.mjs';

    for (const contract of contracts) {
      const source = readFileSync(resolve(ROOT, contract), 'utf8');
      assert.match(
        source,
        /from '\.\.\/\.\.\/\.\.\/scripts\/f296-alpha-uat\.mjs'/,
        `${contract} must stay bound to the real Alpha runner`,
      );
    }

    assert.match(
      readFileSync(resolve(ROOT, runner), 'utf8'),
      /from '\.\/lib\/f296-alpha-uat-contract\.mjs'/,
      `${runner} must stay bound to its runtime contract`,
    );
    assert.match(
      readFileSync(resolve(ROOT, runner), 'utf8'),
      /from '\.\/lib\/f296-alpha-uat-journeys\.mjs'/,
      `${runner} must stay bound to its journey helpers`,
    );
    for (const path of [runner, contractHelper, journeyHelper]) {
      assert.ok(
        managedScripts.has(path),
        `${path} must be exported with the public F296 contracts, otherwise the public suite fails before UAT guards run`,
      );
      assert.ok(!excluded.has(path), `${path} must not be excluded from the public filtered tree`);
    }
  });

  it('exports the prompt-hook manifests scanned by PipelinePromptBuilder', () => {
    const builder = readFileSync(
      resolve(ROOT, 'packages/api/src/domains/prompt-hooks/PipelinePromptBuilder.ts'),
      'utf8',
    );
    assert.match(builder, /join\(root, 'assets', 'prompt-hooks'\)/, 'test must bind the real runtime scan path');
    assert.ok(
      managedRoots.has('assets/prompt-hooks'),
      'sync-manifest must export assets/prompt-hooks because the public runtime scans it',
    );
  });

  it('exports the embedding policy probe executed by the public API regression test', () => {
    const bridge = 'packages/api/test/embed-runtime-policy.test.js';
    const policyTest = readFileSync(resolve(ROOT, bridge), 'utf8');
    assert.match(policyTest, /['"]discover['"]/, 'public bridge must discover the Python policy suite');
    assert.match(policyTest, /['"]test_embed_\*\.py['"]/, 'public bridge must retain the embedding test scope');
    const probes = readdirSync(resolve(ROOT, 'scripts/services')).filter((name) => /^test_embed_.*\.py$/.test(name));
    assert.ok(probes.length > 0, 'the public discovery scope must contain actual probes');
    for (const path of [
      'scripts/services/embed-api.py',
      'scripts/services/embed_runtime_policy.py',
      'scripts/services/embed_process_footprint.py',
      ...probes.map((name) => `scripts/services/${name}`),
    ]) {
      assert.ok(managedScripts.has(path), `${path} must accompany the public embedding service and discovery suite`);
      assert.ok(!excluded.has(path), `${path} must not be excluded from the filtered tree`);
    }
    assert.match(
      readFileSync(resolve(ROOT, 'scripts/services/test_embed_runtime_policy.py'), 'utf8'),
      /from embed_runtime_policy import/,
      'policy probe must bind its sibling runtime module',
    );
    assert.match(
      readFileSync(resolve(ROOT, 'scripts/services/embed_runtime_policy.py'), 'utf8'),
      /from embed_process_footprint import read_process_footprint_bytes/,
      'runtime policy must bind the exported native reader',
    );
    const filtered = mkdtempSync(join(tmpdir(), 'public-embedding-policy-'));
    const coverage = loadPublicExportCoverage(ROOT);
    try {
      for (const path of [bridge, ...managedScripts].filter(
        (path) => path === bridge || (path.startsWith('scripts/services/') && path.endsWith('.py')),
      )) {
        if (!isCoveredByPublicExport(path, coverage)) continue;
        mkdirSync(dirname(resolve(filtered, path)), { recursive: true });
        copyFileSync(resolve(ROOT, path), resolve(filtered, path));
      }
      execFileSync(process.execPath, ['--test', resolve(filtered, bridge)], {
        cwd: filtered,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        stdio: 'pipe',
        timeout: 20_000,
      });
    } finally {
      rmSync(filtered, { recursive: true, force: true });
    }
  });

  it('does not make the public review guard depend on the home-only inbound playbook', () => {
    const guard = readFileSync(resolve(ROOT, 'scripts/check-external-review-closure.mjs'), 'utf8');
    const inboundRef = 'cat-cafe-skills/refs/opensource-ops-inbound-pr.md';

    assert.ok(existsSync(resolve(ROOT, inboundRef)), 'the home repository must retain its inbound maintainer playbook');
    assert.ok(excluded.has(inboundRef), 'the private maintainer playbook must remain excluded from public export');
    assert.match(
      guard,
      /inboundPrReference:\s*readIfPresent\('cat-cafe-skills\/refs\/opensource-ops-inbound-pr\.md'\)/,
      'the exported checker must skip only the absent home-only continuity surface',
    );

    for (const consumer of [
      'scripts/check-skill-first-party-surfaces.test.mjs',
      'scripts/clowder-merge-execution.test.mjs',
    ]) {
      const source = readFileSync(resolve(ROOT, consumer), 'utf8');
      assert.match(
        source,
        /skip:\s*!existsSync\(INBOUND_RUNBOOK_URL\)/,
        `${consumer} must skip the home-only assertion publicly`,
      );
    }

    assert.match(
      readFileSync(resolve(ROOT, 'scripts/services/whisper-dispatch.test.mjs'), 'utf8'),
      /skip:\s*!existsSync\(SYNC_MANIFEST\)/,
      'the exported ASR suite must skip only its source-owned manifest assertion publicly',
    );

    const publicReads = [...guard.matchAll(/\bread\('([^']+)'\)/g)]
      .map((match) => match[1])
      .filter((path) => path !== inboundRef);
    assert.deepEqual(
      publicReads.filter((path) => !isExported(path)),
      [],
      'every other literal file read by the public review guard must be in the export closure',
    );
  });

  it('keeps private prompt and Claude-wrapper assertions strict at home and scoped publicly', () => {
    for (const [consumer, privateRef] of [
      ['packages/api/test/f254-freshness-instruction-surface.test.js', 'cat-cafe-skills/refs/l0-staging-content.md'],
      [
        'packages/api/test/f306-native-effect-target-guard-git-context.test.js',
        '.claude/hooks/runtime-sanctuary-guard.sh',
      ],
      [
        'packages/api/test/f306-native-effect-target-guard-unknown-allow.test.js',
        '.claude/hooks/runtime-sanctuary-guard.sh',
      ],
    ]) {
      assert.ok(existsSync(resolve(ROOT, privateRef)), `${privateRef} must exist in the source tree`);
      assert.ok(!isExported(privateRef) || excluded.has(privateRef), `${privateRef} must stay private`);
      const source = readFileSync(resolve(ROOT, consumer), 'utf8');
      assert.match(
        source,
        /!existsSync[^\n]*sync-manifest\.yaml/,
        `${consumer} must not silently skip a missing source file`,
      );
      assert.match(source, /skip:/, `${consumer} must isolate its private assertion`);
      assert.ok(isExported(consumer) && !excluded.has(consumer), `${consumer} must keep public assertions runnable`);
    }
    const providerTest = readFileSync(
      resolve(ROOT, 'packages/api/test/f306-native-effect-target-guard-git-context.test.js'),
      'utf8',
    );
    assert.match(providerTest, /skip: provider === 'claude' && publicWithoutClaudeWrapper/);
  });

  it('keeps public magic-word tests on exported governance, independent of private staging', () => {
    const stagingRef = 'cat-cafe-skills/refs/l0-staging-content.md';
    const sharedRulesRef = 'cat-cafe-skills/refs/shared-rules.md';
    const magicWordTest = readFileSync(
      resolve(ROOT, 'packages/api/test/harness-eval/task-outcome-magic-word-detector.test.js'),
      'utf8',
    );
    const eventsRouteTest = readFileSync(resolve(ROOT, 'packages/api/test/events-route.test.js'), 'utf8');

    assert.ok(excluded.has(stagingRef), 'raw L0 staging content must remain private in public exports');
    assert.ok(
      isExported(sharedRulesRef) && !excluded.has(sharedRulesRef),
      'the current shared-governance definitions must remain in the public export closure',
    );
    assert.match(
      readFileSync(resolve(ROOT, sharedRulesRef), 'utf8'),
      /^\|\s*「四象限／unknown-first」\s*\|/m,
      '四象限 and its alias now belong to exported shared governance, not private staging',
    );
    assert.match(
      magicWordTest,
      /skip:\s*!existsSync\(STAGING_CONTENT_URL\)/,
      'the full home-governance parity assertion must skip when private L0 staging content is absent',
    );
    assert.doesNotMatch(
      eventsRouteTest,
      /hasSourceStagingContent|l0-staging-content\.md/,
      'the meanings endpoint assertions must run unchanged when private staging is absent',
    );
  });

  // F238 boundary closure (2026-08-31): the sanitizer used to prune the whole `site/` tree so the
  // public website could keep its deliberate "Clowder AI" origin story. That also disabled personal
  // info, home-path, and port scrubbing for every site file. The brand exemption now lives in
  // _sanitize-rules.pl (site-scoped, product-name only), so the export pass must sanitize site/
  // like any other managed root.
  it('sanitizes the exported site/ tree instead of pruning it', () => {
    const syncScript = readFileSync(resolve(ROOT, 'scripts/sync-to-opensource.sh'), 'utf8');
    assert.ok(
      !syncScript.includes('-path "$FILTERED_DIR/site" -prune'),
      'site/ must not be pruned out of the outbound sanitizer; the brand exemption belongs in _sanitize-rules.pl',
    );
  });

  // Stylesheets ship to the public repository like any other source file. They were on neither the
  // sanitizer extension list nor the security-scan include list, so internal role vocabulary
  // already reached clowder-ai through packages/web/src/app/*.css.
  //
  // Reviewer P1 (@codex-terra, PR #4153): keeping two hand-maintained lists is what produced the
  // gap in the first place — the sanitizer rewrote .cjs/.ps1/.py/.bat/.iss that the scan could not
  // see, and _sanitize-rules.pl has no secret-key redaction, so those types had no net at all.
  // Both passes must derive from one declared list.
  it('derives the sanitizer pass and the security scan from one text-type list', () => {
    const syncScript = readFileSync(SYNC_SCRIPT_PATH, 'utf8');
    const declared = readSanitizedTextExtensions(syncScript);
    for (const ext of ['md', 'ts', 'js', 'cjs', 'mjs', 'json', 'sh', 'ps1', 'py', 'bat', 'iss', 'html', 'svg', 'css']) {
      assert.ok(declared.includes(ext), `SANITIZED_TEXT_EXTENSIONS must declare ${ext} (got: ${declared.join(',')})`);
    }
    assert.match(
      syncScript,
      /for ext in "\$\{SANITIZED_TEXT_EXTENSIONS\[@\]\}"; do\n\s+if \[ \$\{#FIND_SANITIZED_EXPR\[@\]\} -gt 0 \]/,
      'the sanitizer find expression must be built from SANITIZED_TEXT_EXTENSIONS',
    );
    assert.match(
      syncScript,
      /SCAN_INCLUDES=""\nfor ext in "\$\{SANITIZED_TEXT_EXTENSIONS\[@\]\}"; do/,
      'SCAN_INCLUDES must be built from SANITIZED_TEXT_EXTENSIONS, not a second hand-kept list',
    );
    assert.doesNotMatch(
      syncScript,
      /^SCAN_INCLUDES='.*--include/m,
      'a literal SCAN_INCLUDES list reintroduces the drift this guard exists to prevent',
    );
  });

  // Exercise the secret scanner and retained privacy grep separately. Both must
  // see every sanitized type; the content scanner additionally covers binary/unlisted paths.
  it('blocks secret and private-path sentinels in every sanitized text type', () => {
    const syncScript = readFileSync(SYNC_SCRIPT_PATH, 'utf8');
    const includes = readSanitizedTextExtensions(syncScript).map((ext) => `--include=*.${ext}`);
    const fixtureDir = mkdtempSync(join(tmpdir(), 'scan-includes-'));
    try {
      const sentinels = ['cjs', 'ps1', 'py', 'bat', 'iss', 'html', 'mjs', 'css'];
      const secret = ['ghp', '_', 'V'.repeat(36)].join('');
      for (const ext of sentinels) {
        writeFileSync(join(fixtureDir, `sentinel.${ext}`), `const key = "${secret}";\n`, 'utf8');
      }
      const block = syncScript.slice(syncScript.indexOf('# 4b-BLOCK:'), syncScript.indexOf('# Separate you check'));
      assert.match(block, /secret-content-files\.mjs/, 'Step 4 must invoke the shared content scanner');
      const output = execFileSync('bash', ['-c', `${block}\nprintf '\\nSCAN_FAILED=%s\\n' "$SCAN_FAILED"`], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SOURCE_SYNC_DIR: ROOT,
          FILTERED_DIR: fixtureDir,
          SCAN_INCLUDES: includes.join(' '),
          RED: '',
          NC: '',
        },
      });
      assert.match(output, /SCAN_FAILED=true/);
      assert.ok(!output.includes(secret));
      for (const ext of sentinels) {
        assert.ok(output.includes(`sentinel.${ext}`), `content scanner must see *.${ext}`);
        writeFileSync(join(fixtureDir, `sentinel.${ext}`), 'const home = "/home/user/project";\n', 'utf8');
      }
      const matched = execFileSync('grep', ['-rEl', readBlockingScanPattern(syncScript), fixtureDir, ...includes], {
        encoding: 'utf8',
      });
      for (const ext of sentinels) {
        assert.ok(matched.includes(`sentinel.${ext}`), `Step 4 scan filters must see *.${ext} (got: ${matched})`);
      }
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  // The canonical public site is the one at the export root. Anchoring the exemption to the root
  // the caller declares keeps a nested lookalike (packages/site/, docs/site/) from inheriting the
  // brand pass-through, and an undeclared root falls back to full sanitization.
  it('declares the export root when running the sanitizer', () => {
    const syncScript = readFileSync(SYNC_SCRIPT_PATH, 'utf8');
    assert.match(
      syncScript,
      /CAT_CAFE_SANITIZE_ROOT="\$FILTERED_DIR" xargs -0 perl -pi "\$SANITIZER"/,
      'the outbound sanitizer pass must declare its export root',
    );
  });

  // A guard nobody runs does not exist: both outbound boundary suites were unwired from every
  // pnpm entry point, so sanitizer rule changes shipped without a red light.
  it('runs the outbound boundary guards from a pnpm entry point', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    const guardScript = pkg.scripts['check:outbound-sanitizer'];
    assert.ok(guardScript, 'package.json must expose check:outbound-sanitizer');
    assert.ok(
      guardScript.includes('scripts/sanitize-rules-regression.test.mjs'),
      'the sanitizer regression suite must run in that entry point',
    );
    assert.ok(
      guardScript.includes('scripts/boundary-roundtrip.test.mjs'),
      'the boundary round-trip suite must run in that entry point',
    );
    assert.ok(
      rootCheckChain(pkg.scripts).includes('check:outbound-sanitizer'),
      'pnpm check must invoke check:outbound-sanitizer',
    );
  });

  it('stages tracked paths losslessly before applying the manifest', () => {
    const syncScript = readFileSync(resolve(ROOT, 'scripts/sync-to-opensource.sh'), 'utf8');
    assert.match(
      syncScript,
      /git -C "\$SOURCE_DIR" ls-files -z --cached --others --exclude-standard \| while IFS= read -r -d '' f/,
      'working-tree export must use NUL-delimited git paths so Unicode hook directories are not skipped',
    );
  });
});
