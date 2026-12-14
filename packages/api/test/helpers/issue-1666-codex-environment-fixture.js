import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { resolveByAccountRef } from '../../dist/config/account-resolver.js';
import { readCatalogAccounts, writeCatalogAccount } from '../../dist/config/catalog-accounts.js';
import { resolveCodexAccountLaunch } from '../../dist/config/codex-account-launch.js';
import {
  codexExecutionAccountSnapshot,
  codexGatewayCredentialVersion,
} from '../../dist/config/codex-execution-account.js';
import { writeCredential } from '../../dist/config/credentials.js';
import { invalidateCliCommand, resolveCliCommand } from '../../dist/utils/cli-resolve.js';
import { ALTERNATIVE_CODEX_AUTH_INPUTS, installAmbientCodexAccount } from './f320-auth-environment.js';

export const nativeId = '11111111-1111-4111-8111-111111111111';
const apiKey = 'selected-synthetic-codex-key';
const proxy = 'http://selected.fixture.invalid:3128';
const accountEnv = {
  HTTP_PROXY: proxy,
  http_proxy: 'http://lower.fixture.invalid:3128',
  HtTp_PrOxY: 'http://mixed.fixture.invalid:3128',
  Https_PrOxY: 'http://mixed-https.fixture.invalid:3128',
  ALL_PrOxY: 'http://mixed-all.fixture.invalid:3128',
  all_proxy: 'http://lower-all.fixture.invalid:3128',
  NO_PROXY: 'account.fixture',
  no_proxy: 'lower-exception.fixture',
  No_PrOxY: 'MiXeD-Exception.fixture,ACCOUNT.FIXTURE',
};
export const baseUrl = 'http://127.0.0.1:9/v1';
export const httpsBaseUrl = 'https://gateway.fixture.invalid/v1';
export const model = 'gpt-5.3-codex';
export const instructions = 'Fixture instructions';
export const prompt = 'Fixture prompt used only by the synthetic process';
export const callbackEnv = {
  HTTP_PROXY: 'http://callback.fixture.invalid:3128',
  NO_PROXY: 'callback.fixture',
  OPENAI_API_KEY: 'callback-key-fixture',
  CAT_CAFE_CALLBACK_TOKEN: 'callback-token-fixture',
  CAT_CAFE_API_URL: 'http://127.0.0.1:9',
};
const envKeys = [
  ...ALTERNATIVE_CODEX_AUTH_INPUTS,
  ...Object.keys(callbackEnv),
  'HTTPS_PROXY',
  'ALL_PROXY',
  'CODEX_HOME',
  'CODEX_SQLITE_HOME',
  'CLOWDER_CODEX_V2_GATEWAY_KEY',
  'F320_MCP_TOKEN',
  'RUST_LOG',
];

export async function environmentFixture(t) {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  installAmbientCodexAccount(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-1666-')));
  const work = join(root, 'work');
  const fixture = join(root, 'fixture.js');
  const receipt = join(root, 'launches.ndjson');
  const command = join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const old = process.env.PATH;
  process.env.PATH = root + delimiter + (old ?? '');
  await mkdir(work);
  const cwd = await realpath(work);
  await writeFile(
    fixture,
    [
      "const fs = require('node:fs');",
      "const input = require('node:readline');",
      `const nativeId = ${JSON.stringify(nativeId)};`,
      `const receipt = ${JSON.stringify(receipt)};`,
      `const env = Object.fromEntries(${JSON.stringify(envKeys)}.map(key => [key, process.env[key]]));`,
      'const argv = process.argv.slice(2);',
      'const send = value => console.log(JSON.stringify(value));',
      "fs.appendFileSync(receipt, JSON.stringify({ env, argv }) + '\\n');",
      "if (argv[0] === 'app-server') {",
      '  const reader = input.createInterface({ input: process.stdin });',
      "  reader.on('line', line => {",
      '    const { id, method, params } = JSON.parse(line);',
      '    if (id === undefined) return;',
      '    const reply = result => send({ id, result });',
      "    if (method === 'initialize') reply({ userAgent: 'clowder-ai/0.173.0 (fixture)' });",
      "    else if (method === 'config/read') reply({ config: { model_provider: 'clowder_gateway', mcp_servers: {} } });",
      "    else if (method === 'thread/start' || method === 'thread/resume') {",
      "      if (method === 'thread/resume' && params.threadId !== nativeId) throw new Error('wrong fixture thread');",
      "      fs.appendFileSync(receipt, JSON.stringify({ method, params }) + '\\n');",
      '      reply({ thread: { id: nativeId, modelProvider: "clowder_gateway" } });',
      "    } else if (method === 'turn/start') {",
      "      fs.appendFileSync(receipt, JSON.stringify({ method }) + '\\n');",
      "      reply({ turn: { id: 'fixture-turn', status: 'inProgress' } });",
      "      send({ method: 'turn/completed', params: { threadId: nativeId, turn: { id: 'fixture-turn', status: 'completed' } } });",
      "    } else send({ id, error: { code: -32601, message: 'unexpected fixture request' } });",
      '  });',
      '} else {',
      '  process.stdin.resume();',
      "  process.stdin.once('end', () => {",
      "    send({ type: 'thread.started', thread_id: nativeId });",
      "    send({ type: 'turn.started' });",
      "    send({ type: 'turn.completed' });",
      '  });',
      '}',
    ].join('\n'),
  );
  await writeFile(
    command,
    process.platform === 'win32'
      ? '@node "%~dp0\\fixture.js" %*\r\n'
      : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
    { mode: 0o700 },
  );
  invalidateCliCommand('codex');
  assert.equal(await realpath(resolveCliCommand('codex')), await realpath(command));
  t.after(async () => {
    if (old === undefined) delete process.env.PATH;
    else process.env.PATH = old;
    invalidateCliCommand('codex');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, cwd, fixture, receipt };
}

export function installSelectedAccount(f, endpoint, envVars = accountEnv) {
  const accountRef = 'issue1666-synthetic-api-key';
  writeCatalogAccount(f.root, accountRef, {
    authType: 'api_key',
    clientId: 'openai',
    ...(endpoint ? { baseUrl: endpoint } : {}),
    envVars: { ...envVars, CAT_CAFE_CALLBACK_TOKEN: 'unapproved-account-token' },
  });
  writeCredential(accountRef, { apiKey }, f.root);
  const profile = resolveByAccountRef(f.root, accountRef);
  assert.ok(profile);
  const descriptor = resolveCodexAccountLaunch(profile, { cwd: f.cwd });
  const executionAccount = codexExecutionAccountSnapshot(profile, descriptor);
  return {
    accountRef,
    profile,
    descriptor,
    executionAccount,
    credentialVersion: endpoint && codexGatewayCredentialVersion(endpoint, apiKey),
  };
}

export function changeSelectedProxy(f, account) {
  const current = readCatalogAccounts(f.root)[account.accountRef];
  writeCatalogAccount(f.root, account.accountRef, {
    ...current,
    envVars: { ...current.envVars, HTTP_PROXY: 'http://changed.fixture.invalid:3128' },
  });
  const profile = resolveByAccountRef(f.root, account.accountRef);
  assert.equal(profile.envVars.HTTP_PROXY, 'http://changed.fixture.invalid:3128');
  assert.equal(resolveCodexAccountLaunch(profile, { cwd: f.cwd }).accountRevision, account.descriptor.accountRevision);
  assert.equal(codexGatewayCredentialVersion(profile.baseUrl, profile.apiKey), account.credentialVersion);
}

export async function readReceipts(f) {
  return (await readFile(f.receipt, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

export function assertIsolatedChild(env, appServer) {
  for (const key of ALTERNATIVE_CODEX_AUTH_INPUTS) assert.equal(env[key], undefined, key);
  assert.equal(env.OPENAI_API_KEY, appServer ? undefined : apiKey);
  assert.equal(env.CLOWDER_CODEX_V2_GATEWAY_KEY, appServer ? apiKey : undefined);
  assert.equal(env.F320_MCP_TOKEN, undefined);
  assert.equal(env.CAT_CAFE_CALLBACK_TOKEN, undefined);
  assert.equal(env.CAT_CAFE_API_URL, undefined);
  const fixtureRoot = realpathSync.native(process.env.CAT_CAFE_DATA_DIR);
  const details = JSON.stringify({ launchedHome: env.CODEX_HOME, fixtureRoot });
  assert.ok(isAbsolute(env.CODEX_HOME), details);
  const fromRoot = relative(fixtureRoot, realpathSync.native(env.CODEX_HOME));
  assert.ok(fromRoot && !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`), details);
  assert.equal(env.CODEX_SQLITE_HOME, env.CODEX_HOME);
}

export function assertSelectedProxy(env) {
  assert.equal(env.HTTP_PROXY, proxy, 'selected account proxy must reach the child');
  assert.equal(env.HTTPS_PROXY, 'http://mixed-https.fixture.invalid:3128');
  assert.equal(env.ALL_PROXY, 'http://lower-all.fixture.invalid:3128');
  assert.deepEqual(
    new Set(env.NO_PROXY?.split(',')),
    new Set(['account.fixture', 'lower-exception.fixture', 'mixed-exception.fixture', 'localhost', '127.0.0.1', '::1']),
  );
}
