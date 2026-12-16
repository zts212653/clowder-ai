import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireProfileTurn } from '../../helpers/native-profile-lease-fixture.js';

test(
  'Windows profile leases retry a failed birth probe and share the next cold start',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'native-profile-birth-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const original = childProcess.execFile;
    let probes = 0;
    const releases = [];
    try {
      childProcess.execFile = function (command, args, options, callback) {
        const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
        if (!script.includes('Get-CimInstance Win32_Process -Filter')) {
          return original.call(this, command, args, options, callback);
        }
        const attempt = ++probes;
        // The first lookup fails. Only the next one can supply a verified identity.
        const row = { pid: process.pid, ppid: process.ppid, startedAt: '2026-01-01T00:00:00.0000000Z' };
        queueMicrotask(() => callback(null, JSON.stringify(attempt === 2 ? row : null), ''));
      };
      syncBuiltinESMExports();
      await assert.rejects(acquireProfileTurn(home, 'unverified'), /verified process birth identity/);
      assert.equal(existsSync(join(home, '.cat-cafe-native-turn.sqlite')), false);
      const results = await Promise.allSettled(
        ['A', 'B'].map((conversationId) => acquireProfileTurn(home, conversationId, { conversationId })),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') releases.push(result.value);
      }
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
      releases.push(await acquireProfileTurn(home, 'cached', { conversationId: 'C' }));
      assert.equal(probes, 2);
    } finally {
      childProcess.execFile = original;
      syncBuiltinESMExports();
      await Promise.all(releases.map((release) => release()));
    }
  },
);
