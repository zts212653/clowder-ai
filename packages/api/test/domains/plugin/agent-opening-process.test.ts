import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmProviderRetired } from '../../../src/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import { createAgentOpeningProcess } from '../../../src/domains/plugin/declared/agent-adapter/launch/agent-opening-process.js';
import type { WindowsJobStopEvidence } from '../../../src/utils/windows-job-owner.js';

const launch = { hostSessionId: 'session', args: ['stdio'] };
const absent = { verdict: 'absent', activeProcesses: 0, reason: 'fixture confirmed' } as const;
const empty = async function* () {};
const child = {
  stdout: empty(),
  stderr: empty(),
  exit: empty(),
  async write() {},
  async endInput() {},
  async terminate() {},
};

test('a pinned open grants one replacement after the same process owner confirms physical absence', async () => {
  const requested = new AbortController();
  const started = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<WindowsJobStopEvidence>();
  let closes = 0;
  let launches = 0;
  const process = {
    ...child,
    terminate: () =>
      confirmProviderRetired(
        {
          async close() {
            closes++;
            started.resolve();
            return closes === 1
              ? { verdict: 'present', activeProcesses: 1, reason: 'first owner active' }
              : retired.promise;
          },
        },
        'fixture',
      ),
  };
  const grant = createAgentOpeningProcess({
    signal: requested.signal,
    mayReplace: () => true,
    async launch(signal) {
      signal.throwIfAborted();
      launches++;
      return process;
    },
  });
  await assert.rejects(grant.ports.replaceProcess!(requested.signal), /exceeds its opening grant/);
  assert.equal(
    await grant.ports.openProcess!({ hostSessionId: 'foreign', args: ['other'] }, requested.signal),
    process,
  );
  const replacing = grant.ports.replaceProcess!(requested.signal);
  await started.promise;
  assert.equal(launches, 1);
  await assert.rejects(grant.ports.openProcess!(launch, requested.signal), /exceeds its opening grant/);
  await assert.rejects(grant.ports.replaceProcess!(requested.signal), /exceeds its opening grant/);
  retired.resolve(absent);
  assert.equal(await replacing, process);
  assert.equal(launches, 2);
  assert.equal(closes, 2);
  grant.seal();
  await assert.rejects(grant.ports.replaceProcess!(requested.signal), { name: 'AbortError' });
});

test('revocation during retirement never launches a replacement', async () => {
  const active = new AbortController();
  const started = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<WindowsJobStopEvidence>();
  let current = true;
  let launches = 0;
  const grant = createAgentOpeningProcess({
    signal: active.signal,
    mayReplace: () => current,
    async launch() {
      launches++;
      return {
        ...child,
        terminate: () =>
          confirmProviderRetired(
            {
              async close() {
                started.resolve();
                return retired.promise;
              },
            },
            'fixture',
          ),
      };
    },
  });
  await grant.ports.openProcess!(launch, active.signal);
  const replacing = grant.ports.replaceProcess!(active.signal);
  await started.promise;
  current = false;
  retired.resolve(absent);
  await assert.rejects(replacing, /lost its opening grant/);
  assert.equal(launches, 1);
});
