import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { decideNativeHookPayload } from '../../../scripts/native-effect-target-guard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'f306-copy-namespace-')));
const projectRoot = join(root, 'projects/relay-station');
const main = join(projectRoot, 'cat-cafe');
const runtime = join(projectRoot, 'cat-cafe-runtime');
const output = join(root, 'ordinary');
for (const path of [main, output, join(runtime, 'packages/api/dist/nested')]) mkdirSync(path, { recursive: true });
writeFileSync(join(runtime, 'file.txt'), 'fixture');
writeFileSync(join(runtime, 'copy-source.txt'), 'replacement');
writeFileSync(join(runtime, 'packages/api/dist/nested/asset.js'), 'replacement');
after(() => rmSync(root, { recursive: true, force: true }));

const noHost = { selfHost: () => ({ confidence: 'none' }) };
function parity(command, expected) {
  for (const tool of ['exec_command', 'Bash']) {
    const payload = { tool_name: tool, cwd: main, tool_input: { cmd: command, command } };
    const got = decideNativeHookPayload(payload, noHost);
    assert.equal(got.decision, expected, `${tool}: ${command}: ${JSON.stringify(got)}`);
  }
}

test('ordinary topology-preserving predecessors do not invalidate an exact copy target', () => {
  const source = join(runtime, 'copy-source.txt');
  const rows = [
    [`mkdir -p ${join(output, 'made-directory')}`, '&&', join(output, 'made-directory/copied.txt')],
    [`cd ${output}`, '&&', join(output, 'after-cd.txt')],
    [`cp -- ${source} ${join(output, 'first-copy.txt')}`, '&&', join(output, 'second-copy.txt')],
    [`printf hi > ${join(output, 'message.log')}`, ';', join(output, 'after-redirect.txt')],
    [`echo hi > ${join(output, 'echo.log')}`, ';', join(output, 'after-echo.txt')],
    [`touch ${join(output, 'touched.txt')}`, ';', join(output, 'after-touch.txt')],
    [`rm -f ${join(output, 'absent.txt')}`, ';', join(output, 'after-rm.txt')],
    [`trash ${join(output, 'absent.txt')}`, ';', join(output, 'after-trash.txt')],
  ];
  for (const [predecessor, separator, destination] of rows)
    parity(`${predecessor} ${separator} cp -- ${source} ${destination}`, 'allow');
});

// F306 subtraction (You 2026-11-27, thread_muj3x2kabkbmx42l#0001795784683309-001744-54e7bcf8):
// a copy destination whose physical identity cannot be proved unique is no longer denied as
// unparsed. pnpm's hard-linked and symlinked node_modules made that the common case. A
// destination that resolves into the runtime is still a write to it (see the last test).
// The accepted boundary is an alias the cat itself prepares: an alias created earlier in the
// same command line or concurrently, a recursive merge through an alias below the destination
// root, and a hard-linked destination after a predecessor that is not a read: the link count
// was read before that predecessor ran (shared-inode cases are in the subtraction suite).
test('ordinary preparation and an unresolved copy source leave the physical destination authoritative', () => {
  const destination = join(output, 'backup.txt');
  const command = ["python3 - <<'PY'", 'print("prepared")', 'PY', `cp "$UNRESOLVED_SOURCE" ${destination}`].join('\n');
  parity(command, 'allow');
  const hardlink = join(output, 'linked.txt');
  linkSync(join(runtime, 'file.txt'), hardlink);
  parity(command.replace(destination, hardlink), 'allow');
});

test('alias-creating predecessors are the accepted boundary, not an unparsed denial', () => {
  const alias = join(output, 'substitution-alias');
  const source = join(runtime, 'copy-source.txt');
  const prepare = `ln -s ${runtime} ${alias}`;
  const copy = `cp -- ${source} ${join(alias, 'copied.txt')}`;
  for (const command of [
    `${prepare}; echo "$(${copy})"`,
    `${prepare}; echo \`${copy}\``,
    `echo "$(${prepare})"; ${copy}`,
    `echo \`${prepare}\`; ${copy}`,
    `echo "$(${prepare})" "$(${copy})"`,
    `${prepare}; ${copy}`,
  ])
    parity(command, 'allow');

  const ordinaryCopy = `cp -- ${source} ${join(output, 'nested-copy.txt')}`;
  parity(`echo "$(${ordinaryCopy})"`, 'allow');
  parity(`echo "$(mkdir -p ${join(output, 'nested-dir')})" "$(${ordinaryCopy})"`, 'allow');
});

test('a concurrently prepared alias is the accepted boundary, not an unparsed denial', () => {
  const alias = join(output, 'background-alias');
  const source = join(runtime, 'copy-source.txt');
  const prepare = `ln -s ${runtime} ${alias}`;
  const delayedCopy = `sleep 1 && cp -- ${source} ${join(alias, 'copied.txt')}`;
  for (const command of [
    `${delayedCopy} & ${prepare}; wait`,
    `{ ${delayedCopy}; } & ${prepare}; wait`,
    `( ${delayedCopy} ) & ${prepare}; wait`,
    `${delayedCopy} | cat & ${prepare}; wait`,
    `{ ${delayedCopy}; } | ${prepare}`,
    `${prepare} < <(${delayedCopy})`,
  ])
    parity(command, 'allow');
});

test('a recursive merge through an alias below its root is the accepted boundary', () => {
  const source = join(runtime, 'packages/api/dist');
  const ordinary = join(output, 'ordinary-merge');
  const aliased = join(output, 'aliased-merge');
  const symlinked = join(output, 'symlinked-merge');
  for (const target of [ordinary, aliased, symlinked]) mkdirSync(join(target, 'dist/nested'), { recursive: true });
  writeFileSync(join(ordinary, 'dist/nested/asset.js'), 'ordinary');
  linkSync(join(runtime, 'file.txt'), join(ordinary, 'unrelated-sibling-hardlink'));
  linkSync(join(runtime, 'file.txt'), join(aliased, 'dist/nested/asset.js'));
  symlinkSync(join(runtime, 'file.txt'), join(symlinked, 'dist/nested/asset.js'));
  parity(`cp -R ${source} ${ordinary}`, 'allow');
  parity(`cp -R ${source} ${aliased}`, 'allow');
  parity(`cp -R ${source} ${symlinked}`, 'allow');
});

test('a destination that resolves into the runtime is still a write to it', () => {
  const link = join(output, 'runtime-link');
  symlinkSync(runtime, link);
  parity(`cp -- ${join(output, 'message.log')} ${join(link, 'copied.txt')}`, 'deny');
  parity(`cp -- ${join(output, 'message.log')} ${join(runtime, 'copied.txt')}`, 'deny');
});
