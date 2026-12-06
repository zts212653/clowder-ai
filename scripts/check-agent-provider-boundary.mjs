import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const apiSource = 'packages/api/src';
const nativeSource = `${apiSource}/domains/plugin/declared/agent-adapter-native/`;
// Carry the existing launch compatibility code through the cutover. New agent ports belong in
// the protocol-neutral adapter layer. Remove entries as the compatibility code moves out.
const existingNativeLaunchModules = new Set([
  'agent-adapter-acp-client-helpers.ts',
  'agent-adapter-acp-runtime.ts',
  'agent-adapter-agy-acp-grant.ts',
  'agent-adapter-agy-acp-workspace.ts',
  'agent-adapter-agy-native-grant.ts',
  'agent-adapter-agy-resident-launcher.ts',
  'agent-adapter-agy-saved-launch.ts',
  'agent-adapter-agy-saved-recovery.ts',
  'agent-adapter-kimi-acp-grant.ts',
  'agent-adapter-kimi-native-grant.ts',
  'agent-adapter-kimi-standard-acp-grant.ts',
  'agent-adapter-native-grant.ts',
  'agent-adapter-native-process.ts',
  'agent-adapter-opencode-acp-grant.ts',
  'agent-adapter-opencode-run-json-transport.ts',
  'agent-adapter-platform-process.ts',
  'claude/agent-adapter-claude-catalog-settings.ts',
  'claude/agent-adapter-claude-executable.ts',
  'claude/agent-adapter-claude-native-acl.ts',
  'claude/agent-adapter-claude-native-grant.ts',
  'claude/agent-adapter-claude-native-profile-transport.ts',
  'claude/agent-adapter-claude-native-profile.ts',
  'claude/agent-adapter-claude-print-account.ts',
  'claude/agent-adapter-claude-sdk-transport.ts',
  'claude/agent-adapter-claude-v2-import.ts',
  'claude/agent-adapter-claude-v2-process.ts',
  'codex/agent-adapter-codex-app-server-observation.ts',
  'codex/agent-adapter-codex-app-server-transport.ts',
  'codex/agent-adapter-codex-cli-context.ts',
  'codex/agent-adapter-codex-native-grant.ts',
  'codex/agent-adapter-codex-v2-f322.ts',
  'codex/agent-adapter-codex-v2-import.ts',
  'codex/agent-adapter-codex-v2-live-launch.ts',
  'codex/agent-adapter-codex-v2-oauth.ts',
  'codex/agent-adapter-codex-v2-ordinary.ts',
  'codex/agent-adapter-codex-v2-process.ts',
  'codex/agent-adapter-codex-v2-watcher-launch.ts',
  'codex/agent-adapter-codex-v2-watcher-port.ts',
  'codex/codex-v2-legacy-node-repl-consent.ts',
  'codex/codex-v2-ordinary-approved-inventory.ts',
  'codex/codex-v2-ordinary-legacy-node-repl.ts',
  'codex/codex-v2-ordinary-mcp.ts',
  'codex/codex-workspace-read-server.ts',
  'declared-catalog-reader.ts',
  'dsh/agent-adapter-dsh-acp-client.ts',
  'dsh/agent-adapter-dsh-cli-grant.ts',
  'dsh/agent-adapter-dsh-native-grant.ts',
  'kimi-adapter-account.ts',
  'kimi-workspace-mcp.ts',
  'kimi-workspace-write.ts',
  'kimi/kimi-effort.ts',
  'opencode-run-json-execution.ts',
  'opencode-run-json-role.ts',
  'unified-session-grant.ts',
  'verified-agent-archive.ts',
  'verified-native-session-behavior.ts',
]);
const retiredWorker = 'domains/plugin/agent-access';
const retiredModule = new RegExp(
  String.raw`(?:^|/)(?:${[
    'Claude(?:Sdk)?AgentService|Claude(?:BgCarrier|InteractivePtyCarrier)Service',
    'CodexAgentService|AgyNativeAgentService|KimiAgentService|OpenCodeAgentService',
    'CatAgentService|PiAgentService|ICodeAgentService|agy-native-invocation|dsh-member-(?:invocation|launch|plugin)',
    'claude-(?:sdk-(?:launch|query)|scoped-native)',
    'CodexAppServerHost(?:Pool|Attachment|Connections|Lease|Retirement)|CodexUnixWebSocketSession|CodexSessionHostAcquisition',
    'codex-app-server-(?:control-options|host-(?:metrics|pool-deps)|pool-registry)|codex-host-auth-identity',
    'acp-permission-policy',
  ].join('|')})\.[cm]?[jt]sx?$`,
);

export function findLegacyProviderImports(repoRoot) {
  const source = join(repoRoot, apiSource);
  const retiredEntry = join(source, retiredWorker);
  const violations = existsSync(retiredEntry) ? [`${apiSource}/${retiredWorker}`] : [];
  for (const path of [
    'packages/agent-access-plugin/package.json',
    'packages/api/scripts/f230-pty-smoke.mjs',
    `${apiSource}/domains/cats/services/agents/providers/pty`,
  ]) {
    if (existsSync(join(repoRoot, path))) violations.push(path);
  }

  const files = [source, join(repoRoot, 'packages/api/scripts')]
    .filter(existsSync)
    .flatMap((root) => readdirSync(root, { withFileTypes: true, recursive: true }))
    .filter((entry) => entry.isFile());
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    const repoPath = relative(repoRoot, path).split(sep).join('/');
    if (
      repoPath.toLowerCase().startsWith(nativeSource) &&
      !existingNativeLaunchModules.has(repoPath.slice(nativeSource.length))
    ) {
      violations.push(`${repoPath} adds native launch compatibility code`);
    }
    if (!/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    if (retiredModule.test(entry.name)) violations.push(relative(repoRoot, path));
    const contents = readFileSync(path, 'utf8');
    const file = ts.createSourceFile(path, contents, ts.ScriptTarget.Latest);
    function visit(node) {
      if (
        ts.isStringLiteralLike(node) &&
        (/^@clowder-ai\/agent-access(?:\/|$)/.test(node.text) || retiredModule.test(node.text))
      ) {
        violations.push(`${relative(repoRoot, path)} references ${node.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const violation of findLegacyProviderImports(fileURLToPath(new URL('..', import.meta.url)))) {
    console.error(`[agent-provider-boundary] ${violation}`);
    process.exitCode = 1;
  }
}
