import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { waitForNativeReady } from './native-team-startup-ready.mjs';

const archiveHeaderBytes = 128;
// One active segment, four archives, and four extra header probes at the writer's defaults.
const launchLogByteBudget = 5 * 32 * 1024 * 1024 + 4 * archiveHeaderBytes;

async function matchesSegmentId(handle, { name, id }, size, reserve) {
  if (!id) return true;
  const headerBytes = Math.min(archiveHeaderBytes, size);
  reserve(headerBytes, name);
  const buffer = Buffer.alloc(headerBytes);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  const header = /^\[[^\]\r\n]{24}\] \[desktop\] Managed desktop\.log segment ([0-9a-f-]{36})\n/.exec(
    buffer.toString('utf8', 0, bytesRead),
  );
  return header?.[1] === id;
}

async function readLaunchEvents(logRoot, startedAt) {
  const entries = (await fs.readdir(logRoot, { withFileTypes: true })).filter((entry) => entry.isFile());
  const archives = entries
    .flatMap(({ name }) => {
      const match = /^desktop\.log\.([1-9]\d{0,14})\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.log$/.exec(name);
      return match ? [{ name, sequence: Number(match[1]), id: match[2] }] : [];
    })
    .sort((a, b) => a.sequence - b.sequence);
  const logs = entries.some((entry) => entry.name === 'desktop.log')
    ? [...archives, { name: 'desktop.log' }]
    : archives;
  const prefix = '[api-startup-read-ahead] ';
  const events = [];
  let remaining = launchLogByteBudget;
  const reserve = (bytes, name) => {
    assert.ok(
      bytes <= remaining,
      `Startup log read budget exceeded before ${name} (${launchLogByteBudget} bytes total)`,
    );
    remaining -= bytes;
  };
  for (const log of logs) {
    const { name } = log;
    const handle = await fs.open(path.join(logRoot, name), 'r');
    try {
      const { mtimeMs, size } = await handle.stat();
      if (mtimeMs < startedAt || size === 0) continue;
      if (!(await matchesSegmentId(handle, log, size, reserve))) continue;
      // Preserve the exactly-once check by rejecting over-budget logs instead of silently clipping them.
      reserve(size, name);
      const lines = createInterface({
        input: handle.createReadStream({ encoding: 'utf8', start: 0, end: size - 1, autoClose: false }),
        crlfDelay: Infinity,
      });
      for await (const line of lines) {
        const time = /^\[([^\]]+)\]/.exec(line)?.[1];
        if (Date.parse(time) >= startedAt && line.includes(prefix)) {
          events.push(JSON.parse(line.slice(line.indexOf(prefix) + prefix.length)));
        }
      }
    } finally {
      await handle.close();
    }
  }
  return events;
}

// Explicit installed-artifact lane, never a default fixture or model simulation.
// Observes the exact launch's durable output; does not start an app or warm files
// before its first startup, and does not mutate any profile or configuration.
test(
  'the installed candidate actually consumes its own startup hints instead of silently skipping them',
  { timeout: 160000 },
  async () => {
    const file = process.env.CAT_CAFE_STARTUP_READ_AHEAD_LAUNCH;
    assert.ok(file && path.isAbsolute(file), 'Supply the explicitly owned fresh launch receipt');
    const launch = JSON.parse(await fs.readFile(file, 'utf8'));
    await waitForNativeReady(path.join(launch.instance, 'data/logs/startup-state.json'), launch.pid);
    const identity = JSON.parse(await fs.readFile(path.join(launch.app, 'desktop-instance.json'), 'utf8'));
    assert.equal(await fs.realpath(identity.CAT_CAFE_DESKTOP_INSTANCE_ROOT), await fs.realpath(launch.instance));
    for (const name of ['FRONTEND_PORT', 'API_SERVER_PORT', 'REDIS_PORT'])
      assert.ok(![3003, 3004, 6399].includes(Number(identity[name])));
    const entry = path.join(launch.app, 'packages/api/dist/index.desktop.js');
    const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(entry), '.startup-read-ahead.json'), 'utf8'));
    assert.equal(
      createHash('sha256')
        .update(await fs.readFile(entry))
        .digest('hex'),
      manifest.entrySha256,
    );
    const events = await readLaunchEvents(path.join(launch.instance, 'data/logs'), Date.parse(launch.started));
    assert.equal(events.length, 1, 'Exactly one API read-ahead result belongs to this launch');
    const [actual] = events;
    assert.equal(actual.status, 'ready', 'A healthy API fallback cannot pass performance-fix acceptance');
    assert.equal(actual.files, manifest.files.length);
    assert.equal(
      actual.bytes,
      manifest.files.reduce((sum, item) => sum + item.bytes, 0),
    );
    assert.equal(actual.errors, 0);
    assert.ok(Number.isSafeInteger(actual.budgetMs) && actual.budgetMs > 0 && actual.budgetMs <= 15000);
    assert.ok(actual.elapsedMs <= actual.budgetMs);
    await fs.writeFile(
      `${file}.read-ahead-observed.json`,
      JSON.stringify({ ...launch, actual, expectedFiles: manifest.files.length }, null, 2),
    );
    console.log(JSON.stringify({ source: launch.source, packageSha256: launch.packageSha256, ...actual }));
  },
);
