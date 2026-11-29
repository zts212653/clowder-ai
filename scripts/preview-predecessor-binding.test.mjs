import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { recoveryHash } from './lib/preview-alpha-recovery-evidence.mjs';
import { stop } from './lib/preview-alpha-settlement-test-fixture.mjs';
import { expiredLeaseFixture } from './lib/preview-expired-lease-test-fixture.mjs';
import { bindCommand, bytes, legacyCommand, predecessor } from './lib/preview-predecessor-test-fixture.mjs';
import { previewProcessRecordId } from './lib/preview-process-record-key.mjs';
import { unclaimed } from './lib/preview-unclaimed-test-fixture.mjs';

for (const [mode, fixture] of [
  ['unclaimed', unclaimed],
  ['expired lease', expiredLeaseFixture],
]) {
  for (const status of ['legacy', 'unknown']) {
    test(`named ${mode} refuses a live different cat-cafe checkout with ${status} child proof`, async (t) => {
      const f = fixture(t);
      const otherRoot = join(f.directory, 'another-physical-checkout', 'cat-cafe');
      mkdirSync(otherRoot, { recursive: true });
      const ports = f.lease.coordinates.ports;
      const p = predecessor(f, {
        id: previewProcessRecordId(otherRoot, f.config.port),
        cwd: otherRoot,
        command: [
          'pnpm',
          'alpha:start',
          '--',
          '--instance',
          f.lease.coordinates.instance,
          '--ports',
          Object.values(ports).join(','),
        ],
      });
      if (status === 'legacy') legacyCommand(f, p);
      else bindCommand(f, p, 'unknown');
      f.recovery.readCwds = () => [{ pid: 900000899, cwd: join(otherRoot, 'unlistening-build') }];
      const retained = [f.config.recordPath, ...p.files.filter(existsSync)];
      const before = bytes(retained);
      await assert.rejects(stop(f), /another registered Alpha/);
      assert.deepEqual(bytes(retained), before);
    });
  }

  for (const identityStatus of ['observed', 'unknown']) {
    test(`named ${mode} rejects an unbound ${identityStatus} historical command sidecar`, async (t) => {
      const f = fixture(t);
      const p = predecessor(f);
      f.write(`${p.record.completionPath}.command.json`, { identityStatus, pid: 900000893, processGroupId: 900000894 });
      f.recovery.readCwds = () => [];
      const retained = [f.config.recordPath, ...p.files];
      const before = bytes(retained);
      await assert.rejects(stop(f), /another registered Alpha/);
      assert.deepEqual(bytes(retained), before);
    });
  }

  for (const [label, alter] of [
    [
      'completion nonce',
      (value) => {
        value.completionPath += '.foreign';
      },
    ],
    [
      'supervisor binding',
      (value) => {
        value.supervisorPid++;
      },
    ],
    [
      'missing schema version',
      (value) => {
        delete value.v;
      },
    ],
    [
      'child process group',
      (value) => {
        value.processGroupId++;
      },
    ],
    [
      'recorded launch cwd',
      (value) => {
        value.launchCwd += '.foreign';
      },
    ],
    [
      'recorded command',
      (value) => {
        value.command = ['node', 'other.js'];
      },
    ],
  ]) {
    test(`named ${mode} rejects a rehashed historical command with wrong ${label}`, async (t) => {
      const f = fixture(t);
      const p = predecessor(f);
      const proof = bindCommand(f, p);
      alter(proof.value);
      f.write(proof.path, proof.value);
      proof.completion.commandIdentity.sha256 = recoveryHash(readFileSync(proof.path));
      f.write(p.record.completionPath, proof.completion);
      f.recovery.readCwds = () => [];
      await assert.rejects(stop(f), /another registered Alpha/);
      assert.ok(existsSync(f.config.recordPath));
    });
  }

  test(`named ${mode} rejects historical command hash drift`, async (t) => {
    const f = fixture(t);
    const p = predecessor(f);
    const proof = bindCommand(f, p);
    f.write(proof.path, { ...proof.value, recordedAt: 'different bytes' });
    f.recovery.readCwds = () => [];
    await assert.rejects(stop(f), /another registered Alpha/);
  });

  test(`named ${mode} rejects a binding whose sidecar is absent`, async (t) => {
    const f = fixture(t);
    const p = predecessor(f);
    const proof = bindCommand(f, p);
    legacyCommand(f, p);
    f.write(p.record.completionPath, proof.completion);
    f.recovery.readCwds = () => [];
    await assert.rejects(stop(f), /another registered Alpha/);
  });

  for (const status of ['legacy', 'unknown']) {
    test(`named ${mode} retires past ${status} same-instance older ports with only the shared-main caller alive`, async (t) => {
      const f = fixture(t);
      const ports = { ...f.lease.coordinates.ports, frontend: f.config.port === 14431 ? 14432 : 14431 };
      const p = predecessor(f, {
        id: previewProcessRecordId(f.mainRoot, ports.frontend),
        cwd: f.mainRoot,
        port: ports.frontend,
        command: [
          'pnpm',
          'alpha:start',
          '--',
          '--instance',
          f.lease.coordinates.instance,
          '--ports',
          Object.values(ports).join(','),
        ],
      });
      if (status === 'legacy') legacyCommand(f, p);
      else bindCommand(f, p, 'unknown');
      f.recovery.readCwds = () => [{ pid: process.pid, cwd: f.mainRoot }];
      const foreign = p.files.filter(existsSync);
      const before = bytes(foreign);
      await stop(f);
      assert.equal(existsSync(f.config.recordPath), false);
      assert.deepEqual(bytes(foreign), before);
    });
  }
}
