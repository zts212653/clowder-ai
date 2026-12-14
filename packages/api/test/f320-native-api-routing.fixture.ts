import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../src/config/account-resolver.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { captureCodexCliAccount } from '../src/config/codex-account-environment.js';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../src/config/codex-account-launch.js';
import { codexExecutionAccountSnapshot } from '../src/config/codex-execution-account.js';
import { writeCredential } from '../src/config/credentials.js';
import { invalidateCliCommand, resolveCliCommand } from '../src/utils/cli-resolve.js';
import { declaredCodexExecFixture } from './helpers/declared-codex-exec.js';
import { installAmbientCodexAccount } from './helpers/f320-auth-environment.js';

const model = 'gpt-5.3-codex';
const instructions = 'F320 fixture role';
const prompt = 'Fixture prompt';

export async function fixtureCodexCliAccount(t: TestContext) {
  installAmbientCodexAccount(t);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'f320-native-api-routing-')));
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  for (const dir of [cwd, bin]) await mkdir(dir);
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + (previous ?? '');
  t.after(async () => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    invalidateCliCommand('codex');
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
  });
  const script = join(bin, 'fixture.js');
  const receipt = join(root, 'launch.json');
  const command = join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  await writeFile(
    script,
    `
    const selected = [
      'OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN','OPENAI_ORGANIZATION','OPENAI_PROJECT',
      'OPENAI_ORG_ID','OPENAI_BASE_URL','F320_MCP_TOKEN','CODEX_HOME','CODEX_SQLITE_HOME'
    ];
    const env = Object.fromEntries(selected.map(key => [key, process.env[key]]));
    process.stdin.resume();
    process.stdin.once('end', () => {
      require('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ env, argv: process.argv.slice(2), cwd: process.cwd() }));
      console.log(JSON.stringify({ chosen: Boolean(env.OPENAI_API_KEY) }));
    });
  `,
  );
  await writeFile(
    command,
    process.platform === 'win32'
      ? '@node "%~dp0\\fixture.js" %*\r\n'
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  invalidateCliCommand('codex');
  assert.equal(await realpath(resolveCliCommand('codex')!), await realpath(command));

  const exec = await declaredCodexExecFixture(t);
  return {
    async run(accountRef: string, apiKey: string, baseUrl: string) {
      writeCatalogAccount(root, accountRef, { authType: 'api_key', clientId: 'openai', baseUrl });
      writeCredential(accountRef, { apiKey }, root);
      const profile = resolveByAccountRef(root, accountRef);
      assert.ok(profile);
      const descriptor = resolveCodexAccountLaunch(profile, { cwd });
      const executionAccount = codexExecutionAccountSnapshot(profile, descriptor);
      const home = resolveCodexApiExecutionHome(descriptor, baseUrl, cwd, {});
      const session = { sessionId: 'fixture-session-' + accountRef, prompt };
      const nativeAccountHome = captureCodexCliAccount({
        descriptor,
        account: profile,
        cwd,
        projectRoot: root,
        model,
        accountEnv: { OPENAI_API_KEY: apiKey },
      });
      const context = {
        cwd,
        model,
        instructions,
        nativeAccountHome,
        roleId: createCatId('codex'),
        executionAccount,
        profileProjectRoot: root,
        toolExecutionPolicy: { mode: 'read_only' },
      };
      await exec.open(session, context);
      const frames = await exec.turn(session, context);
      return { home, frames, receipt: JSON.parse(await readFile(receipt, 'utf8')) };
    },
  };
}
