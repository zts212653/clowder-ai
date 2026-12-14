import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectAgentAdapterPorts } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';

test('quota terminal observes Host cancellation even when the Worker passes its own signal', async () => {
  const host = new AbortController();
  const worker = new AbortController();
  let captureSignal;
  const ports = projectAgentAdapterPorts(
    { id: 'test-agent', clientId: 'test-agent', carriers: ['cli'], operations: ['quota'] },
    'quota',
    host.signal,
    {
      terminal: {
        async capture(_input, signal) {
          captureSignal = signal;
          return { output: 'fixture', observedAt: 1 };
        },
      },
    },
  );
  await ports.terminal.capture({ submit: '/usage' }, worker.signal);
  assert.equal(captureSignal.aborted, false);
  const reason = new Error('Host caller or deadline cancelled the quota');
  host.abort(reason);
  assert.equal(worker.signal.aborted, false);
  assert.equal(captureSignal.reason, reason);
});

test('an authorized account JSON grant reaches quota only and inherits the Host action lifetime', async () => {
  const host = new AbortController();
  const worker = new AbortController();
  const entry = { id: 'test-agent', clientId: 'test-agent', carriers: ['cli'], operations: ['quota'] };
  const grants = {
    requestJson: async (input, signal) => {
      assert.deepEqual(input, { requestId: 'quota', body: {} });
      host.abort('revoked');
      assert.equal(signal.reason, 'revoked');
      assert.equal(worker.signal.aborted, false);
      return { status: 200 };
    },
    openProcess: async () => assert.fail('quota must not acquire a process'),
  };
  const ports = projectAgentAdapterPorts(entry, 'quota', host.signal, grants);
  assert.deepEqual(Object.keys(ports), ['requestJson']);
  assert.equal((await ports.requestJson({ requestId: 'quota', body: {} }, worker.signal)).status, 200);
  assert.equal(
    projectAgentAdapterPorts(entry, 'startTurn', host.signal, { requestJson: grants.requestJson }),
    undefined,
  );
  assert.equal(projectAgentAdapterPorts(entry, 'catalog', host.signal, { requestJson: grants.requestJson }), undefined);
});
