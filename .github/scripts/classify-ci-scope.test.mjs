import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyPaths } from './classify-ci-scope.mjs';

const noScope = {
  run_api_build: false,
  run_web_build: false,
  run_public_tests: false,
  run_lint_artifacts: false,
};
const fullScope = {
  run_api_build: true,
  run_web_build: true,
  run_public_tests: true,
  run_lint_artifacts: true,
};
const webScope = { ...noScope, run_web_build: true };
const artifactsScope = { ...noScope, run_lint_artifacts: true };

const pathCases = [
  ['docs/变更 记录.md', noScope],
  ['designs/layout.png', noScope],
  ['README.zh-CN.md', noScope],
  ['AGENTS.md', noScope],
  ['scripts/check-dir-size.sh', noScope],
  ['scripts/check-host-kernel-guards.test.mjs', noScope],
  ['docs/features/F001.md', artifactsScope],
  ['scripts/check-feature-truth.mjs', artifactsScope],
  ['scripts/check-approval-producer-registry.mjs', artifactsScope],
  ['scripts/pre-merge-gate-guard.mjs', fullScope],
  ['scripts/pre-merge-check.sh', fullScope],
  ['scripts/gate-continuity-claim.mjs', fullScope],
  ['scripts/gate-background-decision.mjs', fullScope],
  ['docs/BACKLOG.md', artifactsScope],
  ['packages/web/src/lib/approval-features.ts', { ...webScope, run_lint_artifacts: true }],
  ['packages/web/src/components/ApprovalProvenanceLinks.tsx', { ...webScope, run_lint_artifacts: true }],
  ['docs/audits/codex-system-prompt-v0.130.0.md', fullScope],
  ['docs/audits/cc-system-prompt-v2.1.143.md', fullScope],
  ['docs/videos/shared-assets/cat-stickers/2026-10-11-collaboration/sticker.png', fullScope],
  ['docs/videos/shared-assets/cat-stickers/2026-10-11-collaboration-notes/README.md', noScope],
  ['docs/services-offline-install.html', fullScope],
  ['docs/team/cat-dossier.md', fullScope],
  ['docs/ROADMAP.md', fullScope],
  ['packages/web/src/index.ts', webScope],
  ['packages/web/public/avatars/glm52-copy.png', webScope],
  ['packages/web/public/pdl/themes-next/night.css', webScope],
  ['packages/ui/src/AttachmentPreview.tsx', webScope],
  ['site/index.html', webScope],
  ['packages/web/public/pdl/themes/夜间/深色.css', fullScope],
  ['packages/web/public/f321/stickers/smile.png', fullScope],
  ['packages/web/public/avatars/glm52.png', fullScope],
  ['packages/web/public/avatars/default.png', fullScope],
  ['packages/web/src/components/ChatWorkspaceLink.tsx', fullScope],
  ['packages/web/public/pdl-app/plugins.js', fullScope],
  ['packages/web/src/components/capability-evolution/exploration/exploration-request-text.ts', fullScope],
  ['packages/web/src/components/workspace/trajectory/trajectory-navigation.ts', fullScope],
  ['packages/web/src/components/first-run-quest/quest-ui.ts', fullScope],
  ['packages/web/src/hooks/agent-messages/active-terminal.ts', fullScope],
  ['packages/web/src/hooks/invocation-timeout-reconciliation.ts', fullScope],
  ['packages/web/src/hooks/recall-result-parser.ts', fullScope],
  ['packages/web/src/hooks/useAgentMessages.ts', fullScope],
  ['packages/web/src/hooks/useSocket.ts', fullScope],
  ['docs/features/F063-hub-workspace-explorer.md', fullScope],
  ['docs/features/evidence/sample.json', fullScope],
  ['docs/videos/f311-microduck-roadshow/pipeline/football/README.md', fullScope],
  ['packages/web/src/components/hub-cat-editor.payload.ts', fullScope],
  ['packages/web/src/components/settings/members/member-runtime-draft.ts', fullScope],
  ['packages/web/src/lib/color-defaults.ts', fullScope],
  ['docs/harness-feedback/note.md', fullScope],
  ['docs/plans/2026-10-29-role-agent-refactor/quality-review-samples/fixture.json', fullScope],
  ['packages/api/src/index.ts', fullScope],
  ['packages/mcp-server/src/index.ts', fullScope],
  ['packages/shared/src/index.ts', fullScope],
  ['packages/operator-cli/src/index.ts', fullScope],
  ['packages/collective-client/src/index.ts', fullScope],
  ['packages/new-package/src/index.ts', fullScope],
  ['desktop/src/main.ts', fullScope],
  ['assets/brand-dictionary.yaml', fullScope],
  ['cat-cafe-skills/refs/shared-rules.md', fullScope],
  ['package.json', fullScope],
  ['pnpm-lock.yaml', fullScope],
  ['tsconfig.base.json', fullScope],
  ['.github/workflows/ci.yml', fullScope],
  ['.github/pull_request_template.md', fullScope],
  ['scripts/new-unclassified-task.mjs', fullScope],
  ['future-root/config.yml', fullScope],
  ['UNCLASSIFIED.md', fullScope],
];
for (const [path, expected] of pathCases) {
  test(`classifies ${path}`, () => assert.deepEqual(classifyPaths([path]), expected));
}

test('combines mixed scopes regardless of path order', () => {
  const paths = ['docs/guides/install.md', 'packages/web/src/index.ts', 'docs/features/F001.md'];
  const expected = { ...webScope, run_lint_artifacts: true };
  assert.deepEqual(classifyPaths(paths), expected);
  assert.deepEqual(classifyPaths(paths.toReversed()), expected);
  assert.deepEqual(classifyPaths([...paths, 'packages/api/src/index.ts']), fullScope);
  assert.deepEqual(classifyPaths(['.github/workflows/ci.yml', ...paths]), fullScope);
});

test('empty path lists fall back to the full scope', () => {
  assert.deepEqual(classifyPaths([]), fullScope);
});

test('CLI scopes a real PR diff and fails closed when it cannot scope it', (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'classify-ci-scope-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));

  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=CI Scope Test',
        '-c',
        'user.email=ci-scope@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=.git/no-hooks',
        ...args,
      ],
      { cwd: repository, encoding: 'utf8' },
    ).trim();

  const anchor = 'packages/web/public/avatars/glm52.png';
  git('init', '--quiet', '--template=');
  git('config', 'diff.renames', 'true');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(repository, 'packages/web/public/avatars'), { recursive: true });
  writeFileSync(join(repository, anchor), 'same contents before and after the rename\n');
  git('add', '--', anchor);
  git('commit', '--quiet', '-m', 'base');
  const mergeBase = git('rev-parse', 'HEAD');

  writeFileSync(join(repository, 'new-base-only.json'), '{}\n');
  git('add', '--', 'new-base-only.json');
  git('commit', '--quiet', '-m', 'advance base branch');
  const baseSha = git('rev-parse', 'HEAD');

  git('switch', '--quiet', '--detach', mergeBase);
  mkdirSync(join(repository, 'docs'));
  const doc = 'docs/纯文档 变更.md';
  writeFileSync(join(repository, doc), 'docs-only change\n');
  git('add', '--', doc);
  git('commit', '--quiet', '-m', 'docs-only head');
  const docsSha = git('rev-parse', 'HEAD');

  const script = fileURLToPath(new URL('./classify-ci-scope.mjs', import.meta.url));
  const output = join(repository, 'github-output');
  const assertOutput = (label, event, base, head, expected) => {
    writeFileSync(output, '');
    execFileSync(process.execPath, [script], {
      cwd: repository,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        CI_BASE_SHA: base,
        CI_HEAD_SHA: head,
        GITHUB_OUTPUT: output,
      },
    });
    assert.deepEqual(
      readFileSync(output, 'utf8').trimEnd().split('\n').sort(),
      Object.entries(expected)
        .map(([key, value]) => `${key}=${value}`)
        .sort(),
      label,
    );
  };

  assertOutput('compares from the merge base', 'pull_request', baseSha, docsSha, noScope);
  assertOutput('push ignores the docs-only diff', 'push', baseSha, docsSha, fullScope);
  assertOutput('manual dispatch ignores the docs-only diff', 'workflow_dispatch', baseSha, docsSha, fullScope);
  assertOutput('unknown event ignores the docs-only diff', '', baseSha, docsSha, fullScope);
  assertOutput('missing base SHA', 'pull_request', '', docsSha, fullScope);
  assertOutput('missing head SHA', 'pull_request', baseSha, '', fullScope);
  assertOutput('invalid SHA syntax', 'pull_request', '--version', docsSha, fullScope);
  assertOutput('git fails for a nonexistent SHA', 'pull_request', '0'.repeat(40), docsSha, fullScope);
  assertOutput('git returns an empty diff', 'pull_request', mergeBase, mergeBase, fullScope);

  git('mv', '--', anchor, 'docs/重命名 头像.png');
  git('commit', '--quiet', '-m', 'rename across scopes');
  const renamedSha = git('rev-parse', 'HEAD');
  assertOutput(
    'a detected rename still includes the old high-impact path',
    'pull_request',
    baseSha,
    renamedSha,
    fullScope,
  );
});
