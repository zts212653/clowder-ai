// Compile only the test imports of a paired checkout. Production bundles never
// import this directory. Run after building the API and MCP packages.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const input = process.argv[2];
if (!input) throw new Error('Pass the integration source directory of the reviewed plugin checkout.');

function importPath(from, target) {
  const file = relative(dirname(from), target).split(sep).join('/');
  return file.startsWith('.') ? file : './' + file;
}

for (const name of ['api', 'mcp-server']) {
  const source = resolve(input, name);
  const peer = join(root, 'packages', name);
  const output = join(peer, '.tmp', 'integration-tests');
  const files = new Set(readdirSync(source, { recursive: true }).filter((file) => file.endsWith('.ts')));
  if (!files.size) throw new Error('No TypeScript modules in ' + source);

  for (const file of files) {
    const path = join(source, file);
    const out = join(output, file.replace(/\.ts$/, '.mjs'));
    const sourceText = ts.transpileModule(readFileSync(path, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      fileName: path,
    }).outputText;
    const tree = ts.createSourceFile(out, sourceText, ts.ScriptTarget.ES2022, true);
    const rewrites = [];
    function visit(node) {
      const specifier =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
      if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')) {
        const imported = relative(source, resolve(dirname(path), specifier.text));
        if (isAbsolute(imported) || imported === '..' || imported.startsWith('..' + sep)) {
          throw new Error('Import outside the paired source tree in ' + file);
        }
        const local = files.has(imported.replace(/\.js$/, '.ts'));
        const target = local ? join(output, imported.replace(/\.js$/, '.mjs')) : join(peer, 'dist', imported);
        if (!local && !existsSync(target)) throw new Error('Missing built peer ' + target);
        rewrites.push([specifier.getStart(), specifier.getEnd(), JSON.stringify(importPath(out, target))]);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    let code = sourceText;
    for (const [start, end, text] of rewrites.reverse()) code = code.slice(0, start) + text + code.slice(end);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, code);
  }
  console.log(name, files.size, 'paired modules prepared for tests');
}
