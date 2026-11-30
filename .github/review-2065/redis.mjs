import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_OS, 'Windows');
assert.equal(process.env.GITHUB_REPOSITORY, 'zts212653/clowder-ai');
const [label, expected] = process.argv.slice(2);
assert.match(label, /^[a-z-]+$/);
assert.match(expected, /^[CD]:\\pr2065-legacy-|^D:\\a\\_temp\\pr2065-legacy-/i);
const socket = net.createConnection({ host: '127.0.0.1', port: 6399 });
socket.setTimeout(15000, () => socket.destroy(new Error('Owned Redis timeout')));
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
let buffer = Buffer.alloc(0), pending;
function parse(offset = 0) {
  const end = buffer.indexOf('\r\n', offset);
  if (end < 0) return;
  const type = String.fromCharCode(buffer[offset]), text = buffer.toString('utf8', offset + 1, end);
  const start = end + 2;
  if (type === '-') throw new Error('Owned Redis: ' + text);
  if (type === '+' || type === ':') return { value: text, end: start };
  if (type === '$') {
    const n = Number(text);
    if (n === -1) return { value: null, end: start };
    if (buffer.length < start + n + 2) return;
    return { value: buffer.toString('utf8', start, start + n), end: start + n + 2 };
  }
  if (type === '*') {
    const values = []; let cursor = start;
    for (let n = 0; n < Number(text); n++) {
      const item = parse(cursor); if (!item) return;
      values.push(item.value); cursor = item.end;
    }
    return { value: values, end: cursor };
  }
  throw new Error('Unsupported RESP type');
}
socket.on('data', data => {
  buffer = Buffer.concat([buffer, data]);
  try {
    const item = parse();
    if (!item) return;
    buffer = buffer.subarray(item.end);
    const next = pending; pending = undefined; next.resolve(item.value);
  } catch (error) { pending?.reject(error); socket.destroy(); }
});
socket.on('error', error => pending?.reject(error));
function command(...parts) {
  assert.ok(!pending);
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    socket.write('*' + parts.length + '\r\n' + parts.map(v => '$' + Buffer.byteLength(v) + '\r\n' + v + '\r\n').join(''));
  });
}
function normalize(value) {
  return path.resolve(value.replace(/^\/cygdrive\/([a-z])\//i, (_, disk) => disk + ':/')).toLowerCase();
}
try {
  assert.equal(await command('PING'), 'PONG');
  const config = {};
  for (const key of ['dir', 'dbfilename', 'appendonly', 'appendfilename']) {
    const pair = await command('CONFIG', 'GET', key);
    config[key] = pair[1];
  }
  assert.equal(normalize(config.dir), normalize(expected), 'Actual Redis persistence directory');
  assert.equal(config.appendonly, 'yes');
  assert.equal(await command('SAVE'), 'OK');
  const persistence = await command('INFO', 'persistence');
  const files = [];
  for (const entry of fs.readdirSync(expected, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(expected, entry.name);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    files.push({ name: entry.name, bytes: fs.statSync(file).size, sha256: hash.digest('hex') });
  }
  assert.ok(files.some(f => f.name === config.dbfilename && f.bytes > 0), 'Owned SAVE produced no persistence file');
  fs.writeFileSync(path.join(process.env.CANDIDATE_ROOT, 'evidence', label + '-redis.json'),
    JSON.stringify({ config, persistence, files, explicitOwnedFixtureSave: true }, null, 2));
} finally { socket.end(); }
