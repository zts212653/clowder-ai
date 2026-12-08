import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { createAgentAdapterAcpRuntime } from '../../../src/domains/plugin/declared/agent-adapter/agent-adapter-acp-runtime.js';
import { watchAgentSessionFile } from '../../../src/domains/plugin/declared/agent-adapter/agent-acp-terminal-ledger.js';

const ledger = {
  home: { directory: '.agent', overrideEnv: 'AGENT_HOME' },
  sessionsDirectory: 'sessions',
  workspacePrefix: 'wd_',
  sessionPrefix: 'session_',
  path: 'agents/main/wire.jsonl',
  record: { key: 'type', value: 'turn.ended' },
  fields: ['reason', 'error.message', 'error.details.statusCode'],
};
const failure = JSON.stringify({
  type: 'turn.ended', reason: 'failed', error: {
    message: 'Rate limit. Authorization: Bearer fixture-secret-token-will-be-redacted',
    details: { statusCode: 429, trace: 'private trace' },
  },
}) + '\n';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-session-append-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  const home = join(root, 'child-home');
  const path = join(root, ledger.sessionsDirectory,
    ledger.workspacePrefix + basename(cwd) + '_' + createHash('sha256').update(cwd).digest('hex').slice(0, 12),
    'session_exact', ledger.path);
  await mkdir(dirname(path), { recursive: true });
  await mkdir(cwd);
  await mkdir(home);
  return { root, home, cwd, path };
}

test('ACP uses the actual workspace with the child profile and projects only sanitized terminal fields', async (t) => {
  const { root, cwd, path } = await fixture(t);
  const runtime = createAgentAdapterAcpRuntime(async () => ({
    cwd,
    client: {
      spawnContext: { cwd: join(root, 'bootstrap'), env: { AGENT_HOME: root } },
      async newSession() { return { sessionId: 'session_exact' }; },
      async resumeSession(sessionId) { return { sessionId }; },
      async *promptStream() {
        await appendFile(path, failure);
        return 'end_turn';
      },
      agentCapabilities: undefined,
      pid: 0,
      hasPromptFinalResponse: () => true,
      isSafeForSingleFlightReuse: true,
      cancelSession: () => false,
      closeSession: async () => false,
      setSessionConfigOption: async () => undefined,
      close: async () => {},
    },
  }), t.signal);
  assert.equal((await runtime.open({ hostSessionId: 'admitted' }, t.signal)).ok, true);
  const [terminal] = await Array.fromAsync(await runtime.prompt(
    { hostSessionId: 'admitted', prompt: 'hello', declaredLedger: ledger }, t.signal,
  ));
  assert.equal(terminal.kind, 'terminal');
  assert.equal(terminal.terminalLedger?.reason, 'failed');
  assert.equal(terminal.terminalLedger?.['error.details.statusCode'], 429);
  assert.match(String(terminal.terminalLedger?.['error.message']), /Rate limit/);
  assert.doesNotMatch(JSON.stringify(terminal), /fixture-secret|private trace/);
});

test('ACP excludes pre-prompt records regardless of their timestamps', async (t) => {
  const { root, cwd, path } = await fixture(t);
  await writeFile(path, failure);
  const read = await watchAgentSessionFile(ledger, { AGENT_HOME: root }, cwd, 'session_exact', t.signal);
  assert.equal(await read?.(), undefined);
  await appendFile(path, '{"type":"turn.ended","reason":"completed"}\n');
  assert.deepEqual(await read?.(), { reason: 'completed' });
});

test('an ACP process with only a child HOME never uses an ambient account path', async (t) => {
  const { home, root, cwd, path } = await fixture(t);
  const saved = process.env.AGENT_HOME;
  process.env.AGENT_HOME = root;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HOME;
    else process.env.AGENT_HOME = saved;
  });
  const read = await watchAgentSessionFile(ledger, { HOME: home }, cwd, 'session_exact', t.signal);
  await writeFile(path, failure);
  assert.equal(await read?.(), undefined);
});
