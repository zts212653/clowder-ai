import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import {
  extractTextFromParts,
  transformA2ATaskToMessages,
} from '../dist/domains/cats/services/agents/providers/a2a-event-transform.js';

import { setupBundledA2AMember } from './helpers/bundled-a2a-member-fixture.js';

const TEST_CAT_ID = createCatId('test-a2a');

// ─── Event Transform Tests ───────────────────────────────────

describe('A2A event transform', () => {
  it('extractTextFromParts extracts text parts', () => {
    const parts = [
      { type: 'text', text: 'Hello' },
      { type: 'file', file: { name: 'doc.pdf', mimeType: 'application/pdf' } },
      { type: 'text', text: 'World' },
    ];
    assert.equal(extractTextFromParts(parts), 'Hello\nWorld');
  });

  it('extractTextFromParts handles empty array', () => {
    assert.equal(extractTextFromParts([]), '');
  });

  it('transforms completed task with text artifact', () => {
    const task = {
      id: 'task-1',
      status: 'completed',
      artifacts: [{ parts: [{ type: 'text', text: 'Result text' }] }],
    };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs.length, 2); // text + done
    assert.equal(msgs[0].type, 'text');
    assert.equal(msgs[0].content, 'Result text');
    assert.equal(msgs[1].type, 'done');
  });

  it('transforms completed task with file artifact', () => {
    const task = {
      id: 'task-1',
      status: 'completed',
      artifacts: [{ parts: [{ type: 'file', file: { name: 'photo.jpg', mimeType: 'image/jpeg' } }] }],
    };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs.length, 2); // file ref + done
    assert.ok(msgs[0].content.includes('photo.jpg'));
  });

  it('transforms completed task using history fallback', () => {
    const task = {
      id: 'task-1',
      status: 'completed',
      artifacts: [],
      history: [
        { role: 'user', parts: [{ type: 'text', text: 'question' }] },
        { role: 'agent', parts: [{ type: 'text', text: 'answer from history' }] },
      ],
    };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs[0].content, 'answer from history');
  });

  it('transforms failed task', () => {
    const task = { id: 'task-1', status: 'failed' };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].type, 'error');
    assert.equal(msgs[0].error, 'A2A task failed');
  });

  it('transforms input-required task', () => {
    const task = { id: 'task-1', status: 'input-required' };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs[0].type, 'system_info');
  });

  it('returns empty for submitted/working tasks', () => {
    assert.equal(transformA2ATaskToMessages({ id: 't', status: 'submitted' }, TEST_CAT_ID).length, 0);
    assert.equal(transformA2ATaskToMessages({ id: 't', status: 'working' }, TEST_CAT_ID).length, 0);
  });
});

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

  it('cancels at native launch admission before an HTTP request or dispatch record', async (t) => {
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
    assert.equal(workerStarts, 1);
    assert.equal(requests, 0);
    assert.deepEqual(dispatched, []);
    assert.ok(!messages.some(({ providerOutcome }) => providerOutcome === 'completed'));
  });

  it('does not enter the Worker or reach HTTP when the signal is already aborted', async (t) => {
    const controller = new AbortController();
    let requests = 0;
    let launchAdmissions = 0;
    const workerActions = [];
    const dispatched = [];
    const { service, projectRoot } = await setupBundledA2AMember(t, {
      observeWorker(action) {
        if (action === 'startTurn') workerActions.push(action);
      },
      async fetchFn() {
        requests++;
        return new Response(null, { status: 500 });
      },
    });
    controller.abort('user_cancel');
    const messages = await Array.fromAsync(
      service.invoke('already canceled', {
        hostSessionId: 'a2a-preaborted',
        invocationId: 'a2a-preaborted',
        workingDirectory: projectRoot,
        signal: controller.signal,
        async beforeProviderLaunch() {
          launchAdmissions++;
        },
        onRemoteExecutionDispatched: (execution) => dispatched.push(execution),
      }),
    );
    assert.equal(launchAdmissions, 0);
    assert.equal(requests, 0);
    assert.deepEqual(workerActions, []);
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

describe('A2A status normalization', () => {
  it('handles SCREAMING_SNAKE_CASE status from wire format', () => {
    const task = {
      id: 'task-1',
      status: 'TASK_STATE_COMPLETED',
      artifacts: [{ parts: [{ type: 'text', text: 'result' }] }],
    };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs[0].type, 'text');
    assert.equal(msgs[1].type, 'done');
  });

  it('handles TASK_STATE_FAILED', () => {
    const task = { id: 'task-1', status: 'TASK_STATE_FAILED' };
    const msgs = transformA2ATaskToMessages(task, TEST_CAT_ID);
    assert.equal(msgs[0].type, 'error');
  });
});
