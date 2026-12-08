import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { resolveByAccountRef } from '../src/config/account-resolver.js';
import { writeCatalogAccount } from '../src/config/catalog-accounts.js';
import { resolveCodexAccountLaunch, resolveCodexApiExecutionHome } from '../src/config/codex-account-launch.js';
import { codexExecutionAccountSnapshot, codexGatewayCredentialVersion } from '../src/config/codex-execution-account.js';
import { writeCredential } from '../src/config/credentials.js';
import { grantAgentAdapterCodexExec } from '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-native-grant.js';
import { invalidateCliCommand, resolveCliCommand } from '../src/utils/cli-resolve.js';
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
  const script = join(bin, 'fixture.cjs');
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
      console.log(JSON.stringify({ env, argv: process.argv.slice(2), cwd: process.cwd() }));
    });
  `,
  );
  await writeFile(
    command,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  invalidateCliCommand('codex');
  assert.equal(await realpath(resolveCliCommand('codex')!), await realpath(command));

  return {
    async run(accountRef: string, apiKey: string, baseUrl: string) {
      writeCatalogAccount(root, accountRef, { authType: 'api_key', clientId: 'openai', baseUrl });
      writeCredential(accountRef, { apiKey }, root);
      const profile = resolveByAccountRef(root, accountRef);
      assert.ok(profile);
      const descriptor = resolveCodexAccountLaunch(profile, { cwd });
      const executionAccount = codexExecutionAccountSnapshot(profile, descriptor);
      const home = resolveCodexApiExecutionHome(descriptor, baseUrl, cwd, {});
      const sessionId = 'fixture-session-' + accountRef;
      const activationSignal = new AbortController().signal;
      const request = {
        pluginId: 'official.agent-codex',
        contributionId: 'codex',
        packageDigest: 'fixture-digest',
        pluginInstanceId: 'fixture-instance',
        activationSignal,
        catId: createCatId('codex'),
        hostSession: {
          sessionId,
          instructions,
          model,
          cwd,
          executionAccount,
          hostOptions: {
            invocationId: sessionId,
            executionAccountProjectRoot: root,
            codexAccountLaunch: descriptor,
            codexGatewayCredentialVersion: codexGatewayCredentialVersion(baseUrl, apiKey),
            executionPreferences: {
              clientId: 'openai',
              carrier: 'cli',
              configurationSource: 'managed_account',
              nativeAuthentication: false,
              effort: '',
              model,
            },
            toolExecutionPolicy: { mode: 'read_only' },
          },
        },
      } as const;
      const prepare = grantAgentAdapterCodexExec({ ...request, action: 'openSession' })?.prepare;
      assert.ok(prepare);
      try {
        await prepare({ hostSessionId: sessionId, instructions }, t.signal);
        const run = grantAgentAdapterCodexExec({
          ...request,
          action: 'startTurn',
          hostSession: { ...request.hostSession, prompt },
        })?.run;
        assert.ok(run);
        const native = await run(
          {
            hostSessionId: sessionId,
            args: [
              'exec',
              '--json',
              '-c',
              'developer_instructions=' + JSON.stringify(instructions),
              '--model',
              model,
              '--',
              '-',
            ],
            stdin: prompt,
          },
          t.signal,
        );
        return { home, frames: await Array.fromAsync(native) };
      } finally {
        grantAgentAdapterCodexExec({ ...request, action: 'release' });
      }
    },
  };
}
