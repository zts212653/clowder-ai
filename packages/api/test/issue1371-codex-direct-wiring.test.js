import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { launchPlatformAgentAdapterProcess } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { getCliExecutionExit } from '../dist/utils/CliExecutionObservation.js';
import { readWindowsJobLinkSnapshot } from '../dist/utils/windows-job-execution-links.js';
import { createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';

test(
  'Windows Codex App Server exposes its process exit only to the exact invocation owner',
  { skip: process.platform !== 'win32', timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'issue1371-codex-app-server-'));
    const fixture = join(directory, 'fixture-app-server.cjs');
    const owner = {
      executionId: randomUUID(),
      invocationId: randomUUID(),
      threadId: randomUUID(),
      userId: 'fixture-user',
      catId: 'codex-sol',
    };
    let scope;
    t.after(async () => {
      if (scope && !(await scope.close())) return;
      scope?.clearEvidence();
      await rm(directory, { recursive: true, force: true });
    });
    await writeFile(
      fixture,
      [
        "const input = require('node:readline').createInterface({ input: process.stdin });",
        "const send = (record) => process.stdout.write(JSON.stringify(record) + '\\n');",
        "input.on('line', (line) => {",
        '  const { method, id } = JSON.parse(line);',
        "  if (method === 'initialize') send({ id, result: { userAgent: 'fixture', fixturePid: process.pid } });",
        "  else if (method === 'thread/start') send({ id, result: { thread: { id: 'fixture-thread' } } });",
        "  else if (method === 'turn/start') {",
        "    send({ id, result: { turn: { id: 'fixture-turn', status: 'inProgress' } } });",
        "    send({ method: 'turn/completed', params: { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } } });",
        "  } else send({ id, error: { code: -32601, message: 'Unexpected fixture RPC' } });",
        '});',
      ].join('\n'),
    );

    scope = await createWindowsProviderHostScope({ dataDir: directory, execution: owner });
    assert.deepEqual(scope.execution, owner);
    const host = await scope.take();
    const links = await readWindowsJobLinkSnapshot([host.job.jobName], directory);
    assert.deepEqual(
      links.byJob.get(host.job.jobName).links.map((link) => link.execution),
      [owner],
    );
    assert.deepEqual(links.jobsLinkedTo(owner.invocationId), [host.job.jobName]);
    assert.deepEqual(links.jobsLinkedTo('other-invocation'), []);

    const carrier = launchPlatformAgentAdapterProcess(host, {
      command: process.execPath,
      args: [fixture],
      cwd: directory,
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        HOME: directory,
        USERPROFILE: directory,
        CODEX_HOME: directory,
        TEMP: directory,
        TMP: directory,
        TMPDIR: directory,
      },
    });
    const messages = createInterface({ input: carrier.stdout });
    const receive = messages[Symbol.asyncIterator]();
    async function nextMessage() {
      const reply = await receive.next();
      assert.equal(reply.done, false, 'the real App Server child must answer over stdio');
      return JSON.parse(reply.value);
    }
    async function rpc(id, method, params = {}) {
      await carrier.write(`${JSON.stringify({ id, method, params })}\n`);
      const response = await nextMessage();
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    }
    const hello = await rpc(1, 'initialize');
    assert.equal(hello.userAgent, 'fixture');
    assert.ok(Number.isSafeInteger(hello.fixturePid) && hello.fixturePid > 1);
    assert.notEqual(hello.fixturePid, process.pid);
    assert.notEqual(hello.fixturePid, host.job.apiPid);
    const { thread } = await rpc(2, 'thread/start');
    const { turn } = await rpc(3, 'turn/start', { threadId: thread.id });
    assert.deepEqual(await nextMessage(), {
      method: 'turn/completed',
      params: { threadId: thread.id, turn: { id: turn.id, status: 'completed' } },
    });
    assert.equal(getCliExecutionExit(owner), undefined, 'a responding process has no exit to report');

    await carrier.endInput();
    assert.deepEqual(await Array.fromAsync(carrier.exit), [{ code: 0, signal: null }]);
    assert.equal(await scope.close(), true, 'the owned provider tree must actually stop');
    assert.equal(getCliExecutionExit({ ...owner, executionId: 'other-parent' }), undefined);
    assert.ok(getCliExecutionExit(owner)?.exitedAt, 'the App Server carrier must publish exit for the exact owner');
  },
);
