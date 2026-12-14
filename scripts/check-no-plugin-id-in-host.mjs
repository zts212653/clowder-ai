import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { resolveBaseCommit } from './check-dir-size.mjs';

const manifestPath = 'packages/api/src/domains/plugin/bundled-agent-archive-inputs.json';
const sourceRoots = ['packages/api/src', 'packages/shared/src', 'packages/web/src', 'packages/web/public/pdl-app'];
const sourceFile = /\.[cm]?[jt]sx?$/;
const exception = /^\s*\/\/ host-agent-id-exception: #[1-9]\d* expires (\d{4}-\d{2}-\d{2})\s*$/;
const neutralAdapterDirectory = 'packages/api/src/domains/plugin/declared/agent-adapter/';
const neutralAdapterVendor = /\b(codex|claude|kimi|agy|opencode|deepseek|dsh)\b/gi;

export function isProductionSource(path) {
  return sourceFile.test(path) && !/(?:^|\/)__(?:tests|fixtures)__\/|\.(?:test|spec)\.[^.]+$/.test(path);
}

export function agentNames({ packages }) {
  const plugins = new Set();
  const clients = new Set();
  for (const { manifest, adapterDeclaration } of packages) {
    plugins.add(manifest.pluginId);
    for (const adapter of adapterDeclaration.adapters ?? []) {
      clients.add(adapter.clientId);
      clients.add(adapter.id);
      for (const ref of adapter.legacyRefs ?? []) plugins.add(ref.replace(/^plugin:/, '').split('/')[0]);
    }
  }
  return { plugins, clients };
}

function isClientField(node) {
  return (
    (ts.isIdentifier(node) && /^(clientId|provider|providerId)$/.test(node.text)) ||
    (ts.isPropertyAccessExpression(node) && /^(clientId|provider|providerId)$/.test(node.name.text))
  );
}

function clientBranchValues(node, file) {
  if (ts.isBinaryExpression(node) && ['==', '===', '!=', '!=='].includes(node.operatorToken.getText(file))) {
    if (isClientField(node.left)) return [node.right];
    if (isClientField(node.right)) return [node.left];
  }
  if (ts.isCaseClause(node) && isClientField(node.parent.parent.expression)) return [node.expression];
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'includes' &&
    ts.isArrayLiteralExpression(node.expression.expression) &&
    node.arguments.some(isClientField)
  ) {
    return node.expression.expression.elements;
  }
  return [];
}

export function findAgentNames(path, contents, { plugins, clients }, date) {
  const lines = contents.split(/\r?\n/);
  const exemptions = new Map();
  const issues = [];
  lines.forEach((line, index) => {
    if (!line.trimStart().startsWith('// host-agent-id-exception:')) return;
    const expires = exception.exec(line)?.[1];
    if (!expires || !Number.isFinite(Date.parse(expires)) || new Date(expires).toISOString().slice(0, 10) !== expires) {
      issues.push(`${path}:${index + 1} invalid exception (expected issue and YYYY-MM-DD expiry)`);
    } else if (expires <= date) {
      issues.push(`${path}:${index + 1} expired exception (${expires})`);
    } else {
      exemptions.set(index + 2, false);
    }
  });

  const findings = [];
  const addFinding = (line, key) => {
    if (exemptions.has(line)) exemptions.set(line, true);
    else findings.push({ line, key });
  };
  if ([...plugins, ...clients].some((name) => contents.includes(name))) {
    const file = ts.createSourceFile(path, contents, ts.ScriptTarget.Latest, true);
    function add(node, kind, value) {
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      addFinding(line, `${kind} ${value}`);
    }
    function visit(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        const id = node.text.replace(/^plugin:/, '').split('/')[0];
        if (plugins.has(id)) add(node, 'plugin ID', id);
      }
      clientBranchValues(node, file)
        .filter((value) => ts.isStringLiteralLike(value) && clients.has(value.text))
        .forEach((value) => {
          add(node, 'client branch', value.text);
        });
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  if (path.replaceAll('\\', '/').startsWith(neutralAdapterDirectory)) {
    lines.forEach((line, index) => {
      for (const match of line.matchAll(neutralAdapterVendor))
        addFinding(index + 1, `vendor keyword ${match[0].toLowerCase()}`);
    });
  }
  for (const [line, used] of exemptions) {
    if (!used) issues.push(`${path}:${line - 1} unused exception`);
  }
  return { findings, issues };
}

export function newAgentNames(path, current, previous) {
  const counts = new Map();
  for (const { key } of previous.findings) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [
    ...current.issues,
    ...current.findings.flatMap(({ line, key }) => {
      const remaining = counts.get(key) ?? 0;
      if (!remaining) return [`${path}:${line} ${key}`];
      counts.set(key, remaining - 1);
      return [];
    }),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 });
  const { baseCommit, error } = resolveBaseCommit(root, process.env.CAT_CAFE_GATE_BASE_SHA?.trim() || undefined);
  if (error) throw new Error(error);
  const strict = process.argv.includes('--strict');
  const date = new Date().toISOString().slice(0, 10);
  const names = agentNames(JSON.parse(readFileSync(join(root, manifestPath), 'utf8')));
  const readNames = (file, contents) => findAgentNames(file, contents, names, date);
  const baselineFiles = new Set(
    baseCommit && !strict ? git('ls-tree', '-rz', '--name-only', baseCommit, '--', ...sourceRoots).split('\0') : [],
  );
  for (const file of new Set(
    git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...sourceRoots).split('\0'),
  )) {
    if (!isProductionSource(file)) continue;
    let contents;
    try {
      contents = readFileSync(join(root, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const current = readNames(file, contents);
    const previous =
      current.findings.length && baselineFiles.has(file)
        ? readNames(file, git('show', `${baseCommit}:${file}`))
        : { findings: [] };
    for (const issue of newAgentNames(file, current, previous)) {
      console.error(`[host-agent-id] ${issue}`);
      process.exitCode = 1;
    }
  }
}
