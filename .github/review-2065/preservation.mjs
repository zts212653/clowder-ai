import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function verifyPreservation(before, after, prefixDigest) {
  const key = file => file.path.replaceAll('\\', '/').toLowerCase();
  const current = new Map(after.map(file => [key(file), file]));
  assert.equal(new Set(before.map(key)).size, before.length, 'Duplicate source paths');
  assert.equal(current.size, after.length, 'Duplicate current paths');
  assert.equal(current.size, before.length, 'Original library file set changed');
  const diagnosticAppends = [];
  for (const original of before) {
    const found = current.get(key(original));
    assert.ok(found, 'Original file disappeared: ' + original.path);
    if (found.size === original.size && found.sha256 === original.sha256) continue;
    assert.equal(key(original), 'data/logs/main.log', 'Protected file changed: ' + original.path);
    assert.ok(found.size > original.size, 'Diagnostic was shortened or rewritten');
    assert.equal(prefixDigest(original), original.sha256, 'Original diagnostic bytes were rewritten');
    diagnosticAppends.push({ path: original.path, bytesAdded: found.size - original.size });
  }
  return { protectedDataUnchanged: true, diagnosticAppends };
}

function hashOriginalPrefix(root, file) {
  assert.ok(Number.isSafeInteger(file.size) && file.size >= 0);
  const target = path.resolve(root, file.path);
  assert.equal(target, path.join(root, 'data', 'logs', 'main.log'));
  assert.ok(fs.lstatSync(target).isFile() && !fs.lstatSync(target).isSymbolicLink());
  const fd = fs.openSync(target, 'r');
  const hash = createHash('sha256');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    while (position < file.size) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, file.size - position), position);
      assert.ok(count > 0, 'Original diagnostic prefix is incomplete');
      hash.update(buffer.subarray(0, count));
      position += count;
    }
    return hash.digest('hex').toUpperCase();
  } finally { fs.closeSync(fd); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.RUNNER_OS, 'Windows');
  const root = path.resolve(process.argv[2]);
  const evidence = path.join(process.env.CANDIDATE_ROOT, 'evidence');
  assert.match(root, /^C:\\pr2065-legacy-[a-f0-9]{32}\\profile\\AppData\\Local\\Clowder AI$/);
  const read = name => JSON.parse(fs.readFileSync(path.join(evidence, name + '.json'), 'utf8').replace(/^\uFEFF/, ''));
  const result = verifyPreservation(read('source-before-copy'), read('source-after-attach'), file => hashOriginalPrefix(root, file));
  fs.writeFileSync(path.join(evidence, 'source-preservation.json'), JSON.stringify(result, null, 2));
}
