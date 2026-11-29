import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { createTestChildEnvironment } from './_harness.mjs';

const allocationModule = new URL('./f309-native-artwork-workspace.mjs', import.meta.url).href;
const original = '<svg xmlns="http://www.w3.org/2000/svg"><text>owned original</text></svg>';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const childCode = `
  const { allocateNativeArtworkWorkspace } = await import(process.argv[1]);
  const { writeFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const input = JSON.parse(process.argv[2]);
  const workspace = await allocateNativeArtworkWorkspace(input);
  const absolute = path.join(workspace.directory, 'native-original.svg');
  await writeFile(absolute, input.original);
  await workspace.recordSource({ absolute, sha256: input.sha256, kind: 'svg' });
  process.stdout.write(JSON.stringify({ ready: true, absolute, manifestPath: workspace.manifestPath }) + '\\n');
  setInterval(() => {}, 1000);
`;

export function registerNativeArtworkFixtureLifecycle() {
  test('native artwork fixture: failed private owner setup restores its process context', async (t) => {
    const { startRealWorkspaceOwner } = await import('./f309-ordinary-workspace-real-owner.mjs');
    const root = await mkdtemp(path.join(tmpdir(), 'f309-owner-context-'));
    const cwd = process.cwd();
    const keys = ['CAT_CAFE_DATA_DIR', 'CAT_CAFE_WORKSPACE_ROOT'];
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    t.after(async () => {
      process.chdir(cwd);
      for (const key of keys) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
      await rm(root, { recursive: true, force: true });
    });
    await assert.rejects(
      startRealWorkspaceOwner(path.join(root, 'private-data'), { workspaceRoot: path.join(root, 'absent') }),
      { code: 'ENOENT' },
    );
    assert.equal(process.cwd(), cwd);
    assert.deepEqual(Object.fromEntries(keys.map((key) => [key, process.env[key]])), before);
    const workspace = path.join(root, 'existing-workspace');
    await mkdir(workspace);
    const physicalWorkspace = await realpath(workspace);
    let enteredWorkspace = false;
    const failure = new Error('controlled failure after entering the private workspace');
    await assert.rejects(
      startRealWorkspaceOwner(path.join(root, 'private-data'), {
        workspaceRoot: workspace,
        configure: async () => {
          assert.equal(process.cwd(), physicalWorkspace, 'control: setup really entered the private workspace');
          enteredWorkspace = true;
          throw failure;
        },
      }),
      (error) => error === failure,
    );
    assert.equal(enteredWorkspace, true, 'the post-chdir setup failure must actually run');
    assert.equal(process.cwd(), cwd, 'cwd must be restored after a post-chdir setup failure');
    assert.deepEqual(Object.fromEntries(keys.map((key) => [key, process.env[key]])), before);
  });

  test('native artwork fixture: hard interruption preserves its original without dirtying the next stage', async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'f309-fixture-lifetime-'));
    let child, lines;
    t.after(async () => {
      lines?.close();
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    });
    const sourceRoot = path.join(root, 'source');
    const evidence = path.join(root, 'evidence');
    await mkdir(path.join(sourceRoot, 'f309-native-artwork-preexisting'), { recursive: true });
    await writeFile(path.join(sourceRoot, 'cat-template.json'), '{"cats":[]}');
    await writeFile(path.join(sourceRoot, 'f309-native-artwork-preexisting', 'keep.svg'), original);
    const git = (...args) => execFileSync('git', ['-C', sourceRoot, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@cat-cafe.local',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      'Owned interruption control',
    );
    assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), '');
    const { allocateNativeArtworkWorkspace } = await import(allocationModule);
    await assert.rejects(
      allocateNativeArtworkWorkspace({ sourceRoot, evidence: path.join(sourceRoot, 'inside-evidence') }),
      /outside the tested checkout/,
    );
    assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), '', 'refuse unsafe evidence before IO');
    child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        childCode,
        allocationModule,
        JSON.stringify({ sourceRoot, evidence, original, sha256: hash(original) }),
      ],
      { env: createTestChildEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
      once(child, 'exit').then(([code, signal]) => {
        throw new Error(`fixture child exited before readiness (${code ?? signal}): ${stderr}`);
      }),
    ]);
    const ready = JSON.parse(line);
    assert.equal(ready.ready, true, stderr);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    assert.equal((await exited)[1], 'SIGKILL');
    const manifest = JSON.parse(await readFile(ready.manifestPath, 'utf8'));
    assert.equal(manifest.source.absolute, ready.absolute);
    assert.equal(
      hash(await readFile(ready.absolute)),
      manifest.source.sha256,
      'the interrupted original stays traceable',
    );
    assert.equal(
      await readFile(path.join(sourceRoot, 'f309-native-artwork-preexisting', 'keep.svg'), 'utf8'),
      original,
    );
    assert.equal(git('diff', 'HEAD'), '', 'preexisting source bytes remain unchanged');
    assert.equal(
      git('status', '--porcelain=v1', '--untracked-files=all'),
      '',
      'the next stage must see a clean source tree even though finally could not run',
    );
    const relative = path.relative(sourceRoot, ready.absolute);
    assert.ok(
      relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
      'private evidence must not rely on ignoring or deleting fixture files in the source checkout',
    );
  });
}
