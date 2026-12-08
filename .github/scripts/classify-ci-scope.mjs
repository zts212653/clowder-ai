import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const noScope = {
  run_api_build: false,
  run_web_build: false,
  run_public_tests: false,
  run_lint_artifacts: false,
};
const fullScope = Object.freeze({
  run_api_build: true,
  run_web_build: true,
  run_public_tests: true,
  run_lint_artifacts: true,
});

const rootDocs = new Set([
  'AGENTS.md',
  'CLA.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'DESIGN.md',
  'GEMINI.md',
  'MAINTAINERS.md',
  'README.ja-JP.md',
  'README.md',
  'README.zh-CN.md',
  'SECURITY.md',
  'SETUP.md',
  'SETUP.zh-CN.md',
  'TRADEMARKS.md',
]);

// API code and public tests read these paths outside their own package.
const apiInputPaths = new Set([
  'docs/audits/cc-system-prompt-v2.1.143.md',
  'docs/audits/codex-system-prompt-v0.130.0.md',
  'docs/ROADMAP.md',
  'docs/services-offline-install.html',
  'docs/team/cat-dossier.md',
  'docs/features/F063-hub-workspace-explorer.md',
  'packages/web/src/lib/color-defaults.ts',
  'packages/web/public/avatars/default.png',
  'packages/web/public/avatars/glm52.png',
  'packages/web/public/pdl-app/plugins.js',
  'packages/web/src/components/ChatWorkspaceLink.tsx',
  'packages/web/src/components/capability-evolution/exploration/exploration-request-text.ts',
  'packages/web/src/components/workspace/trajectory/trajectory-navigation.ts',
  'packages/web/src/hooks/agent-messages/active-terminal.ts',
  'packages/web/src/hooks/invocation-timeout-reconciliation.ts',
  'packages/web/src/hooks/recall-result-parser.ts',
  'packages/web/src/hooks/useAgentMessages.ts',
  'packages/web/src/hooks/useSocket.ts',
]);
const apiInputPrefixes = [
  'docs/features/evidence/',
  'docs/videos/f311-microduck-roadshow/pipeline/football/',
  'docs/videos/shared-assets/cat-stickers/2026-10-11-collaboration/',
  'packages/web/src/components/hub-cat-editor.',
  'packages/web/src/components/settings/members/member-',
  'docs/harness-feedback/',
  'docs/plans/2026-10-29-role-agent-refactor/quality-review-samples/',
  'packages/web/public/f321/stickers/',
  'packages/web/public/pdl/themes/',
  'packages/web/src/components/first-run-quest/',
];

const lintArtifactInputs = new Set([
  'docs/BACKLOG.md',
  'packages/web/src/components/ApprovalProvenanceLinks.tsx',
  'packages/web/src/lib/approval-features.ts',
]);

export function classifyPaths(paths) {
  if (paths.length === 0) return fullScope;

  const scope = { ...noScope };
  for (const path of paths) {
    if (apiInputPaths.has(path) || apiInputPrefixes.some((prefix) => path.startsWith(prefix))) {
      return fullScope;
    }

    scope.run_lint_artifacts ||= lintArtifactInputs.has(path);

    if (path.startsWith('docs/features/') || /^scripts\/(?:check-feature-|check-approval-)[^/]*$/.test(path)) {
      scope.run_lint_artifacts = true;
      continue;
    }

    if (
      path.startsWith('docs/') ||
      path.startsWith('designs/') ||
      rootDocs.has(path) ||
      /^scripts\/(?:check-dir-size|check-host-kernel-guards)[^/]*$/.test(path)
    ) {
      continue;
    }

    if (path.startsWith('packages/web/') || path.startsWith('packages/ui/') || path.startsWith('site/')) {
      scope.run_web_build = true;
      continue;
    }

    return fullScope;
  }

  return scope;
}

function classifyEvent({ eventName, baseSha, headSha }) {
  if (eventName !== 'pull_request') return fullScope;
  const sha = /^[0-9a-f]{40}$/i;
  if (!sha.test(baseSha) || !sha.test(headSha)) return fullScope;

  const diff = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', '-z', `${baseSha}...${headSha}`],
    { encoding: 'utf8' },
  );
  if (diff.status !== 0 || !diff.stdout.endsWith('\0')) return fullScope;
  return classifyPaths(diff.stdout.split('\0').slice(0, -1));
}

if (import.meta.main) {
  const scope = classifyEvent({
    eventName: process.env.GITHUB_EVENT_NAME,
    baseSha: process.env.CI_BASE_SHA,
    headSha: process.env.CI_HEAD_SHA,
  });
  const output = Object.entries(scope)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
}
