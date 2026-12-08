import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setupBundledA2AMember } from '../helpers/bundled-a2a-member-fixture.js';

describe('official A2A terminal responses', () => {
  it('fails non-completed tasks, HTTP failures, invalid responses and offline calls', async (t) => {
    const results = new Map([
      ['submitted', ['a2a_task_failed', /submitted/]],
      ['working', ['a2a_task_failed', /working/]],
      ['canceled', ['a2a_task_failed', /canceled/]],
      ['input-required', ['a2a_task_failed', /input-required/]],
      ['TASK_STATE_WORKING', ['a2a_task_failed', /working/]],
      ['TASK_STATE_FAILED', ['a2a_task_failed', /task failed/]],
      ['http', ['a2a_http_error', /500/]],
      ['rpc', ['a2a_rpc_error', /Invalid request/]],
      ['unrelated', ['a2a_rpc_error', /different task/]],
      ['network', ['a2a_connection_error', /connection error/]],
    ]);
    const { service, projectRoot } = await setupBundledA2AMember(t, {
      async fetchFn(_url, options) {
        const body = JSON.parse(options.body);
        const kind = body.params.message.parts[0].text;
        if (kind === 'http') return new Response(null, { status: 500, statusText: 'Internal Server Error' });
        if (kind === 'rpc') return Response.json({ id: body.id, error: { code: -32600, message: 'Invalid request' } });
        if (kind === 'unrelated')
          return Response.json({ id: 'unrelated-rpc-response', result: { status: 'completed' } });
        if (kind === 'network') throw new Error('ECONNREFUSED');
        return Response.json({ id: body.id, result: { status: kind } });
      },
    });
    for (const [kind, [errorCode, message]] of results) {
      const messages = await Array.fromAsync(
        service.invoke(kind, { hostSessionId: kind, invocationId: kind, workingDirectory: projectRoot }),
      );
      const failure = messages.find(({ type }) => type === 'error');
      assert.equal(failure?.errorCode, errorCode, kind);
      assert.match(failure.error, message);
      const terminal = messages.at(-1);
      assert.equal(terminal.type, 'done', kind);
      assert.equal(terminal.providerOutcome, 'failed', kind);
    }
  });

  it('honours pre-launch cancellation with no HTTP request or dispatch record', async (t) => {
    const controller = new AbortController();
    let requests = 0;
    let launchAdmissions = 0;
    let workerStarts = 0;
    const dispatched = [];
    const { service, projectRoot } = await setupBundledA2AMember(t, {
      observeWorker(action) {
        if (action === 'startTurn') workerStarts++;
      },
      async fetchFn() {
        requests++;
        return new Response(null, { status: 500 });
      },
    });
    const messages = await Array.fromAsync(
      service.invoke('cancel before dispatch', {
        hostSessionId: 'a2a-prelaunch',
        invocationId: 'a2a-prelaunch',
        workingDirectory: projectRoot,
        signal: controller.signal,
        async beforeProviderLaunch() {
          launchAdmissions++;
          controller.abort('user_cancel');
        },
        onRemoteExecutionDispatched: (execution) => dispatched.push(execution),
      }),
    );
    assert.equal(launchAdmissions, 1);
    assert.equal(controller.signal.aborted, true);
    assert.equal(workerStarts, 0);
    assert.equal(requests, 0);
    assert.deepEqual(dispatched, []);
    assert.ok(!messages.some(({ providerOutcome }) => providerOutcome === 'completed'));
  });

  it('lets an admitted HTTP response finish when no member deadline is set', async (t) => {
    const { service, projectRoot } = await setupBundledA2AMember(t, {
      async fetchFn(_url, init) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        init.signal.throwIfAborted();
        const { id } = JSON.parse(init.body);
        return Response.json({
          id,
          result: {
            status: 'completed',
            artifacts: [{ parts: [{ type: 'text', text: 'slow success' }] }],
          },
        });
      },
    });
    const messages = await Array.fromAsync(
      service.invoke('slow work', {
        hostSessionId: 'slow-a2a-role',
        invocationId: 'slow-a2a-turn',
        workingDirectory: projectRoot,
      }),
    );
    assert.ok(messages.some(({ type, content }) => type === 'text' && content === 'slow success'));
    assert.equal(messages.at(-1).providerOutcome, 'completed');
  });
});
