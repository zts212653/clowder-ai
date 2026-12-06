import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const apiSource = 'packages/api/src';
const providers = 'domains/cats/services/agents/providers';
const retiredWorker = 'domains/plugin/agent-access';
const legacyModule =
  /(?:^|\/)(?:Claude(?:Sdk)?AgentService|Claude(?:BgCarrier|InteractivePtyCarrier)Service|CodexAgentService|AgyNativeAgentService|KimiAgentService|OpenCodeAgentService|CatAgentService|PiAgentService|ICodeAgentService)\.[cm]?[jt]sx?$/;

export function findLegacyProviderImports(repoRoot) {
  const source = join(repoRoot, apiSource);
  const providerRoot = join(source, providers);
  const retiredEntry = join(source, retiredWorker);
  const violations = existsSync(retiredEntry) ? [`${apiSource}/${retiredWorker}`] : [];

  // The remaining carriers can share code inside their current directory as
  // they migrate. The rest of the host must enter through the registered adapter.
  const files = readdirSync(source, { withFileTypes: true, recursive: true }).filter(
    (entry) =>
      entry.isFile() &&
      entry.parentPath !== providerRoot &&
      !entry.parentPath.startsWith(providerRoot + sep) &&
      /\.[cm]?[jt]sx?$/.test(entry.name),
  );
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    const contents = readFileSync(path, 'utf8');
    const file = ts.createSourceFile(path, contents, ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isStringLiteralLike(node) && legacyModule.test(node.text)) {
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
