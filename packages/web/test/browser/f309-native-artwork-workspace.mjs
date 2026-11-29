import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function assertOutsideTestedCheckout(sourceRoot, target) {
  const relative = path.relative(path.resolve(sourceRoot), path.resolve(target));
  assert.ok(
    relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
    'native artwork evidence must stay outside the tested checkout',
  );
}

/** Own the fixture's files and durable evidence separately from its API/process lifetime. */
export async function allocateNativeArtworkWorkspace({ sourceRoot, evidence }) {
  assertOutsideTestedCheckout(sourceRoot, evidence);
  await mkdir(evidence, { recursive: true });
  const root = await mkdtemp(path.join(evidence, 'workspace-'));
  const directory = path.join(root, 'artwork');
  const manifestPath = path.join(evidence, `${path.basename(root)}.json`);
  const manifest = { root, directory, sourceRoot, createdAt: new Date().toISOString() };
  const persist = () => writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await persist();
  // The API still resolves a real Git workspace and exact original revision. A killed test leaves
  // this private evidence workspace intact, rather than untracked files in the tested checkout.
  await copyFile(path.join(sourceRoot, 'cat-template.json'), path.join(root, 'cat-template.json'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'core.fsmonitor', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  git('add', 'cat-template.json');
  git(
    '-c',
    'user.name=Codex61Sol-GPT-6.1-sol',
    '-c',
    'user.email=codex61-sol@cat-cafe.local',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'Seed the private artwork fixture workspace',
    '-m',
    'Why: keep real F063 workspace ownership without putting interruptible files in the tested checkout.',
  );
  await mkdir(directory);
  return {
    root,
    directory,
    manifestPath,
    async recordSource(source) {
      manifest.source = source;
      await persist();
    },
    async recordFailure(error) {
      manifest.failure = { error: String(error), at: new Date().toISOString() };
      await persist();
    },
    async close() {
      await rm(root, { recursive: true, force: true });
      manifest.removedAt = new Date().toISOString();
      await persist();
    },
  };
}
