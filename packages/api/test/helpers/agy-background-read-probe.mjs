import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Instrument the actual receipt read in both the caller and any isolated child.
// A bounded slow-filesystem gate releases only after an HTTP response, proving
// progress during the read rather than depending on a machine-speed threshold.
export async function probeBackgroundReads(t, action) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-read-probe-')));
  const armed = join(root, 'armed');
  const events = join(root, 'events.jsonl');
  const ack = join(root, 'http-served');
  const preload = join(root, 'observe.mjs');
  writeFileSync(
    preload,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  if (!String(path).endsWith('transcript.jsonl') || !fs.existsSync(${JSON.stringify(armed)}))
    return original.call(this, path, ...args);
  const record = phase => fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({pid: process.pid, phase}) + '\\n');
  record('start');
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(${JSON.stringify(ack)}) && Date.now() < deadline)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  try { return original.call(this, path, ...args); } finally { record('end'); }
};
syncBuiltinESMExports();
export function restore() { fs.readFileSync = original; syncBuiltinESMExports(); }
`,
  );
  const observer = await import(pathToFileURL(preload).href);
  const previousOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${previousOptions ?? ''} --import=${pathToFileURL(preload).href}`.trim();
  t.after(() => {
    observer.restore();
    if (previousOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousOptions;
    rmSync(root, { recursive: true, force: true });
  });
  const records = () =>
    existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const reading = () => records().reduce((active, record) => active + (record.phase === 'start' ? 1 : -1), 0) > 0;
  let servedDuringRead = false;
  const server = createServer((_request, response) => {
    response.on('finish', () => {
      if (reading()) {
        servedDuringRead = true;
        writeFileSync(ack, 'served');
      }
    });
    response.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let finished = false;
  const probe = (async () => {
    while (!finished) {
      if (reading()) await (await fetch(`http://127.0.0.1:${server.address().port}`)).text();
      await pause(5);
    }
  })();
  try {
    const result = await action((profileHome) => {
      const transcript = join(
        profileHome,
        '.gemini/antigravity-cli/brain/background-receipt-session/.system_generated/logs/transcript.jsonl',
      );
      appendFileSync(transcript, `${JSON.stringify({ content: `task id: ${'x'.repeat(14 * 1024 * 1024)}` })}\n`);
      writeFileSync(armed, 'ready');
    });
    return { result, reads: records().filter((record) => record.phase === 'start'), servedDuringRead };
  } finally {
    finished = true;
    await probe;
  }
}
