import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const legacyProviderPrefix = './domains/cats/services/agents/providers/';
// These existing ACP, L0 and Companion lifecycle imports do not construct a legacy provider.
const remainingProviderSupport = new Set([
  'acp/AcpServiceFactory.js',
  'acp/acp-pool-registry.js',
  'l0-compiler.js',
  'l0-input-capture.js',
  'CodexAppServerLifecycleRegistry.js',
  'CodexRealtimeFeatureConfig.js',
  'CodexAppServerCapabilitySource.js',
]);
const fixturePath = /(?:^|\/)(?:__tests__|test|tests|fixtures|test-fixtures)(?:\/|$)/;

function tree(node) {
  const result = [];
  function visit(child) {
    result.push(child);
    ts.forEachChild(child, visit);
  }
  visit(node);
  return result;
}

function importedPath(node) {
  const path =
    ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments[0]
        : undefined;
  return path && ts.isStringLiteralLike(path) ? path.text : undefined;
}

const file = new URL('../src/index.ts', import.meta.url);
const source = ts.createSourceFile('index.ts', readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const all = tree(source);

function finding(node, reason) {
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `index.ts:${line + 1} ${reason}`;
}

test('production Host composition does not import or construct old execution services', () => {
  const problems = [];
  for (const node of all) {
    const path = importedPath(node);
    if (
      path?.startsWith(legacyProviderPrefix) &&
      !remainingProviderSupport.has(path.slice(legacyProviderPrefix.length))
    ) {
      problems.push(finding(node, `legacy provider import: ${path}`));
    }
    if (path && fixturePath.test(path)) problems.push(finding(node, `production fixture import: ${path}`));
    if (
      ts.isNewExpression(node) &&
      /AgentService$/.test(node.expression.getText(source)) &&
      node.expression.getText(source) !== 'RegisteredSessionAgentService'
    ) {
      problems.push(finding(node, `direct provider construction: ${node.expression.getText(source)}`));
    }
  }

  assert.deepEqual(problems, []);
});

function registrationCallbacks() {
  const sync = all.find(
    (node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'syncAgentRegistry',
  );
  assert.ok(sync?.initializer, 'production agent registration is missing');
  const registrations = tree(sync.initializer);
  const selections = registrations.filter(
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'selectSessionAgentService',
  );
  assert.equal(selections.length, 1, 'all service registration must share the binding gate');
  const [selection] = selections;
  assert.equal(
    selection.arguments.length,
    3,
    'registered service and generic ACP fallback must share the binding gate',
  );
  const [, registered, fallback] = selection.arguments;
  assert.ok(ts.isArrowFunction(fallback) && ts.isBlock(fallback.body), 'expected a scoped ACP fallback');
  return { registrations, registered, fallback };
}

function branchesOnClientId(node, registered) {
  const inRegisteredAdapter = node.pos >= registered.pos && node.end <= registered.end;
  const condition = ts.isSwitchStatement(node)
    ? node.expression
    : !inRegisteredAdapter && ts.isIfStatement(node)
      ? node.expression
      : !inRegisteredAdapter && ts.isConditionalExpression(node)
        ? node.condition
        : undefined;
  return (
    condition &&
    tree(condition).some((part) => (ts.isIdentifier(part) || ts.isStringLiteralLike(part)) && part.text === 'clientId')
  );
}

test('the Host registry keeps service construction on the registered adapter and generic ACP routes', () => {
  const { registrations, registered } = registrationCallbacks();
  const problems = [];
  for (const node of registrations) {
    if (
      ts.isNewExpression(node) &&
      !['Set', 'RegisteredSessionAgentService'].includes(node.expression.getText(source))
    ) {
      problems.push(finding(node, `direct service construction in the registry: ${node.expression.getText(source)}`));
    }
    if (branchesOnClientId(node, registered)) {
      problems.push(finding(node, 'provider-specific clientId dispatch in the Host registry'));
    }
  }
  assert.deepEqual(problems, []);
});

test('the registered-agent fallback accepts only an unbound ACP member', () => {
  const { fallback } = registrationCallbacks();
  const [carrierGuard] = fallback.body.statements;
  assert.ok(
    carrierGuard &&
      ts.isIfStatement(carrierGuard) &&
      ts.isBinaryExpression(carrierGuard.expression) &&
      carrierGuard.expression.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      carrierGuard.expression.left.getText(source) === 'config.carrier' &&
      ts.isStringLiteralLike(carrierGuard.expression.right) &&
      carrierGuard.expression.right.text === 'acp' &&
      tree(carrierGuard.thenStatement).some((node) => ts.isReturnStatement(node) && !node.expression),
    'the fallback must reject other carriers before creating a service',
  );

  const services = tree(fallback.body).filter((node) => ts.isReturnStatement(node) && node.expression);
  assert.equal(services.length, 1, 'only one service may be returned from the generic fallback');
  let service = services[0].expression;
  while (ts.isParenthesizedExpression(service)) service = service.expression;
  if (ts.isBinaryExpression(service) && service.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    assert.equal(service.right.getText(source), 'undefined');
    service = service.left;
  }
  while (ts.isParenthesizedExpression(service) || ts.isAwaitExpression(service)) service = service.expression;
  assert.ok(
    ts.isCallExpression(service) &&
      ts.isIdentifier(service.expression) &&
      service.expression.text === 'createAcpServiceForConfig',
    'only the generic ACP factory may construct an unbound agent',
  );
});

test('common turn orchestration does not load the old OpenCode, Claude SDK or AGY implementation', () => {
  const file = new URL('../src/domains/cats/services/agents/invocation/invoke-single-cat.ts', import.meta.url);
  const invocation = ts.createSourceFile(
    'invoke-single-cat.ts',
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const oldImplementations = /\/(?:OpenCodeAgentService|ClaudeSdkAgentService|AgyNativeAgentService)\.js$/u;
  const imported = tree(invocation).flatMap((node) => importedPath(node) ?? []);
  assert.deepEqual(
    imported.filter((path) => oldImplementations.test(path)),
    [],
  );
});

test('declared ACP providers use the Host transport and model negotiation directly', () => {
  const declared = tree(source).find(
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'declaredAgentSessionProviders',
  );
  assert.ok(declared, 'expected declared ACP registration');
  const factory = tree(declared).find(
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'createAcpServiceForConfig',
  );
  assert.ok(factory, 'expected the shared Host ACP factory');
  const [options] = factory.arguments;
  assert.ok(ts.isObjectLiteralExpression(options));
  const injectedWorkerHooks = options.properties
    .filter(ts.isPropertyAssignment)
    .map((property) => property.name.getText(source))
    .filter((name) => name === 'createClient' || name === 'selectSessionModel');
  assert.deepEqual(injectedWorkerHooks, []);
});
