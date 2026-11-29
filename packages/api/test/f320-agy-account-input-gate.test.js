import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';

// 2026-11-25 (PR #7461 R1): the bound-account check runs at init, but the real CLI starts its
// turn as soon as it reads the first user message. The host must not write that message until
// the check passes, or a mismatched or unverifiable login still bills one model request.
let root;
let saved;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'f320-agy-input-gate-')));
  saved = { ...process.env };
  process.env.CAT_CAFE_DATA_DIR = join(root, 'data');
});
afterEach(() => {
  process.env = saved;
  rmSync(root, { recursive: true, force: true });
});

function accountHome(email) {
  const home = join(root, 'account');
  const dir = join(home, '.gemini/antigravity-cli');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, 'antigravity-oauth-token'),
    JSON.stringify({
      auth_method: 'consumer',
      id_token_email: email,
      token: { access_token: 'fake-access', refresh_token: 'fake-refresh', expiry: '2099-01-01T00:00:00Z' },
    }),
    { mode: 0o600 },
  );
  return home;
}

/** A real child process: logs a login (or none) before init, then bills every stdin line. */
function writeCarrier(path, loggedInAs, received) {
  const command = join(root, `agy-carrier-${path}`);
  const login = loggedInAs
    ? `I1125 08:30:03.778308       1 server_oauth.go:226] OAuth: authenticated successfully as ${loggedInAs}\n`
    : 'I1125 08:30:01.028786     895 keyring.go:64] keyringAuth: loaded token\n';
  writeFileSync(
    command,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('AGY CLI version 1.5.17'); process.exit(0); }
const at = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const logFile = at('--log-file');
if (logFile) fs.writeFileSync(logFile, ${JSON.stringify(login)});
const id = 'fixture-conversation';
console.log(JSON.stringify({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), model: at('--model'), agent: at('--agent'), permission_mode: 'request-review', tools: [] } }));
let buffered = '';
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  for (let nl = buffered.indexOf('\\n'); nl >= 0; nl = buffered.indexOf('\\n')) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (!line.trim()) continue;
    fs.appendFileSync(${JSON.stringify(received)}, line + '\\n');
    const result = { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'billed-reply', denied_actions: [], num_turns: 1 } };
    process.stdout.write(JSON.stringify(result) + '\\n', () => process.exit(0));
  }
});
process.stdin.on('end', () => process.exit(0));
`,
    { mode: 0o700 },
  );
  return command;
}

async function invokeRealCarrier(path, loggedInAs) {
  const credentialHome = accountHome('bound@example.invalid');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const received = join(root, 'received.ndjson');
  writeFileSync(received, '');
  const service = new AgyNativeAgentService({
    catId: 'gemini38',
    command: writeCarrier(path, loggedInAs, received),
    profile: {
      enabled: true,
      carrier: 'native',
      profileId: 'member',
      homeRoot: join(root, 'profiles'),
      model: 'gemini-4-argon-high',
      trustedWorkspaces: [workspace],
    },
    l0CompilerFn: async () => '# Identity\nYou are the fixture member.',
    rawArchive: { append: async () => {} },
  });
  const options = {
    invocationId: `inv-${path}`,
    workingDirectory: workspace,
    agyAccount: { storage: 'cli_file', credentialHome },
    ...(path === 'multi-turn' ? { activeRunDispatch: { invocationId: `inv-${path}`, register: () => () => {} } } : {}),
  };
  const stream =
    path === 'continuity'
      ? service.invokeWithContinuityPreflight(
          { settle: async () => ({ prompt: 'Continue.', promptGenerationId: 'fixture-generation' }) },
          options,
        )
      : service.invoke('Continue.', options);
  const messages = [];
  for await (const message of stream) messages.push(message);
  return { messages, lines: readFileSync(received, 'utf8').split('\n').filter(Boolean) };
}

for (const path of ['plain', 'multi-turn', 'continuity']) {
  test(`${path}: a carrier logged into another account never receives the user message`, async () => {
    const { messages, lines } = await invokeRealCarrier(path, 'other@example.invalid');
    const error = messages.find((message) => message.type === 'error');
    assert.equal(error?.errorCode, 'AGY_NATIVE_PREFLIGHT', JSON.stringify(messages));
    assert.match(String(error?.error), /不一致/);
    assert.deepEqual(lines, [], 'no prompt bytes, hence no model request, before the account check passes');
  });

  test(`${path}: a carrier logged into the bound account receives the user message exactly once`, async () => {
    const { messages, lines } = await invokeRealCarrier(path, 'bound@example.invalid');
    assert.equal(messages.at(-1)?.errorCode, undefined, JSON.stringify(messages));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /Continue\./);
  });
}

test('plain: a carrier whose login cannot be read never receives the user message', async () => {
  const { messages, lines } = await invokeRealCarrier('plain', null);
  assert.match(String(messages.find((message) => message.type === 'error')?.error), /无法确认/);
  assert.deepEqual(lines, []);
});
