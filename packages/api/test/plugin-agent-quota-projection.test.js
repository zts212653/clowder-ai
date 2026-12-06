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
