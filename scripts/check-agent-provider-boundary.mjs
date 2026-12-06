import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const apiSource = 'packages/api/src';
const retiredWorker = 'domains/plugin/agent-access';
const retiredModule =
  /(?:^|\/)(?:Claude(?:Sdk)?AgentService|Claude(?:BgCarrier|InteractivePtyCarrier)Service|CodexAgentService|AgyNativeAgentService|KimiAgentService|OpenCodeAgentService|CatAgentService|PiAgentService|ICodeAgentService)\.[cm]?[jt]sx?$/;

export function findLegacyProviderImports(repoRoot) {
  const source = join(repoRoot, apiSource);
  const retiredEntry = join(source, retiredWorker);
  const violations = existsSync(retiredEntry) ? [`${apiSource}/${retiredWorker}`] : [];
  for (const path of ['packages/agent-access-plugin/package.json', 'packages/api/scripts/f230-pty-smoke.mjs']) {
    if (existsSync(join(repoRoot, path))) violations.push(path);
  }

  const files = [source, join(repoRoot, 'packages/api/scripts')]
    .filter(existsSync)
    .flatMap((root) => readdirSync(root, { withFileTypes: true, recursive: true }))
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name));
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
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
