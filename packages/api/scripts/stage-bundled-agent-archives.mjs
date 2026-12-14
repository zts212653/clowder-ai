import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Produce receipts in the paired Plugin checkout: pack:h9-agents for Agents, or
// node scripts/pack-bundled-features.mjs <absolute-directory> for --features.
const [directory, selection, ...extra] = process.argv.slice(2);
assert.ok(
  directory && isAbsolute(directory) && (selection === undefined || selection === '--features') && !extra.length,
  'usage: stage-bundled-agent-archives.mjs <absolute-archive-directory> [--features]',
);
const features = selection === '--features';
const group = features ? 'feature' : 'agent';
const variant = (() => {
  const value = process.env.CLOWDER_FEEDBACK_VARIANT;
  if (value === undefined || value === 'public') return 'public';
  if (value === 'intern') return 'intern';
  throw new TypeError(`CLOWDER_FEEDBACK_VARIANT must be exactly "public" or "intern"; received "${value}"`);
})();
const PUBLIC_FEEDBACK_PACKAGE = '@clowder-ai/feedback';
const INTERN_FEEDBACK_PACKAGE = '@clowder-ai/feedback-intern';
const PUBLIC_FEEDBACK_PLUGIN = 'official.feedback';
const INTERN_FEEDBACK_PLUGIN = 'official.feedback-intern';
const isPublicFeedback = ({ pluginId, packageName }) =>
  packageName === PUBLIC_FEEDBACK_PACKAGE || pluginId === PUBLIC_FEEDBACK_PLUGIN;
const isInternFeedback = ({ pluginId, packageName }) =>
  packageName === INTERN_FEEDBACK_PACKAGE || pluginId === INTERN_FEEDBACK_PLUGIN;
const isFeedback = (row) => isPublicFeedback(row) || isInternFeedback(row);
const isRsi = ({ pluginId, packageName }) =>
  /^official\.rsi(?:-|$)/u.test(pluginId) || /^@clowder-ai\/rsi(?:-|$)/u.test(packageName);
const { packages } = JSON.parse(await readFile(join(directory, `${group}-archives.json`), 'utf8'));
assert.ok(Array.isArray(packages) && packages.length === (features ? 7 : 8), `invalid ${group} archive count`);
const sourceRoot = fileURLToPath(new URL('../src/domains/plugin/', import.meta.url));
const receiptPath = join(sourceRoot, `bundled-${group}-archive-inputs.json`);
let existing = { packages: [] };
try {
  existing = JSON.parse(await readFile(receiptPath, 'utf8'));
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
assert.ok(existing && typeof existing === 'object' && !Array.isArray(existing), `invalid ${group} archive receipt`);
assert.ok(existing.packages === undefined || Array.isArray(existing.packages), `invalid ${group} archive packages`);
if (features) {
  for (const row of packages)
    assert.ok(!isRsi(row), `RSI is not part of the bundled feature selection: ${row.pluginId}`);
  const publicFeedback = packages.filter(isPublicFeedback);
  const internFeedback = packages.filter(isInternFeedback);
  if (
    existing.feedbackIntern ||
    existing.packages?.some(isFeedback) ||
    publicFeedback.length ||
    internFeedback.length
  ) {
    const [selected] = variant === 'intern' ? internFeedback : publicFeedback;
    assert.equal(selected?.pluginId, variant === 'intern' ? INTERN_FEEDBACK_PLUGIN : PUBLIC_FEEDBACK_PLUGIN);
    assert.equal(selected?.packageName, variant === 'intern' ? INTERN_FEEDBACK_PACKAGE : PUBLIC_FEEDBACK_PACKAGE);
  }
  assert.ok(
    publicFeedback.length + internFeedback.length <= 1,
    'feature archives cannot contain both feedback variants',
  );
  if (internFeedback.length === 1)
    assert.equal(variant, 'intern', 'the intern feedback receipt requires CLOWDER_FEEDBACK_VARIANT=intern');
  if (publicFeedback.length === 1)
    assert.equal(variant, 'public', 'the public feedback receipt requires CLOWDER_FEEDBACK_VARIANT=public');
}
const targets = new Set();
const staged = await Promise.all(
  packages.map(async (row) => {
    assert.match(row.pluginId, /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/u);
    assert.match(row.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
    assert.match(row.packageName, /^@clowder-ai\/[a-z0-9-]+$/u);
    const slug = row.packageName.slice('@clowder-ai/'.length);
    if (!features) {
      assert.match(row.pluginId, /^official\.agent-[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      assert.equal(row.pluginId, `official.${slug}`);
    }
    assert.equal(row.filename, `clowder-ai-${slug}-${row.version}.tgz`);
    assert.equal(row.manifest?.pluginId, row.pluginId);
    assert.equal(row.manifest?.version, row.version);
    assert.match(row.contentSri, /^sha512-[A-Za-z0-9+/]{86}==$/u);
    const target = join(sourceRoot, 'bundled-packages', row.pluginId, row.version, 'package.tgz');
    assert.ok(!targets.has(row.pluginId), `duplicate bundled package identity: ${row.pluginId}`);
    targets.add(row.pluginId);
    const source = join(directory, row.filename);
    assert.ok((await lstat(source)).isFile(), `package archive must be a regular file: ${row.filename}`);
    const bytes = await readFile(source);
    assert.equal(bytes.byteLength, row.size, `producer archive size: ${row.filename}`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), row.sha256, `producer SHA-256: ${row.filename}`);
    assert.equal(
      `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      row.sri,
      `producer SRI: ${row.filename}`,
    );
    return { row, target, bytes };
  }),
);

let output = { packages: staged.map(({ row }) => row) };
if (features) {
  const incoming = output.packages;
  const incomingCommon = incoming.filter((row) => !isFeedback(row));
  const internRow = incoming.find(isInternFeedback);
  if (internRow) {
    assert.equal(existing.packages.filter(isPublicFeedback).length, 1, 'stage public feedback first');
    // The intern build swaps only the single intern receipt. Keep the previous
    // public feedback receipt and refresh the six shared feature packages.
    const remaining = new Map(incomingCommon.map((row) => [row.pluginId, row]));
    const updated = [];
    for (const row of existing.packages ?? []) {
      if (isInternFeedback(row)) continue;
      if (isPublicFeedback(row)) {
        updated.push(row);
        continue;
      }
      const replacement = remaining.get(row.pluginId);
      if (!replacement) continue;
      updated.push(replacement);
      remaining.delete(row.pluginId);
    }
    updated.push(...remaining.values());
    output = { packages: updated, feedbackIntern: internRow };
  } else {
    const preservedIntern = existing.feedbackIntern;
    output =
      preservedIntern === undefined ? { packages: incoming } : { packages: incoming, feedbackIntern: preservedIntern };
  }
  assert.ok(!output.packages.some(isInternFeedback), 'feature packages cannot embed the intern feedback receipt');
  assert.ok(output.packages.filter(isPublicFeedback).length <= 1, 'feature packages contain more than one feedback');
  const identities = output.packages.map(({ pluginId }) => pluginId);
  assert.equal(new Set(identities).size, identities.length, 'duplicate bundled package identity');
}
// Distribution defaults are Host-owned policy in the tracked receipt, not a
// producer archive field. Preserve existing flags when a re-stage omits them.
const existingDefaults = new Map(
  [...(existing.packages ?? []), ...(existing.feedbackIntern ? [existing.feedbackIntern] : [])].flatMap((row) =>
    row && typeof row.pluginId === 'string' && typeof row.defaultEnabled === 'boolean'
      ? [[row.pluginId, row.defaultEnabled]]
      : [],
  ),
);
function applyDefaultPolicy(row) {
  const previous = existingDefaults.get(row.pluginId);
  if (previous !== undefined) row.defaultEnabled = previous;
  else if (row.defaultEnabled !== undefined)
    assert.equal(typeof row.defaultEnabled, 'boolean', `invalid defaultEnabled flag: ${row.pluginId}`);
  return row;
}
for (const row of output.packages) applyDefaultPolicy(row);
if (output.feedbackIntern) applyDefaultPolicy(output.feedbackIntern);

for (const { target, bytes } of staged) {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}
await writeFile(receiptPath, `${JSON.stringify(output, null, 2)}\n`);
