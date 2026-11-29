import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Review P1 (codex61-sol, #7452@06ac037): AGY runs the guard from the secret-runtime package copy, so a path
// next to the guard file pointed into packages/mcp-server/dist/runtime, where no viewing tool exists. Follow
// the real chain: packaged guard → denial hint → that CLI → the platform modules it loads.
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const TOOL = join(REPO, 'scripts', 'look-at-media.mjs');
const PACKAGED = join(REPO, 'packages/mcp-server/dist/runtime/scripts/lib/agy-media-read-budget.mjs');

function hintedTool() {
  return import(PACKAGED).then(({ decideAgyMediaRead }) => {
    const dir = mkdtempSync(join(tmpdir(), 'look-wiring-'));
    try {
      const clip = join(dir, 'clip.mp4');
      writeFileSync(clip, Buffer.alloc(9 * 1024 * 1024));
      const { reason } = decideAgyMediaRead({ target: clip });
      return /`node (\S+look-at-media\.mjs) /u.exec(reason)?.[1];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// A synthetic Google Cloud account resolves, but the synthetic HOME has no Google login: no token, no request.
const CLOUD = {
  cloud: {
    authType: 'oauth',
    clientId: 'google',
    googleCloud: { credential: 'local_adc', projectId: 'household-proj-1' },
  },
};

/** Run the CLI against a synthetic account store and a private TMPDIR; nothing can reach a real account. */
function run(tool, args, accounts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'look-wiring-home-'));
  const scratch = join(home, 'tmp');
  mkdirSync(join(home, '.cat-cafe'), { recursive: true });
  mkdirSync(scratch);
  writeFileSync(join(home, '.cat-cafe/accounts.json'), JSON.stringify(accounts));
  writeFileSync(join(home, '.cat-cafe/credentials.json'), '{}');
  writeFileSync(join(home, 'clip.mp4'), Buffer.alloc(4096, 1));
  try {
    const result = spawnSync(process.execPath, [tool, ...args], {
      cwd: home,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: scratch,
        CAT_CAFE_GLOBAL_CONFIG_ROOT: home,
        CAT_CAFE_CONFIG_ROOT: home,
        AUDIT_LOG_DIR: join(home, 'audit'),
        UPLOAD_DIR: join(home, 'uploads'),
      },
      timeout: 60_000,
    });
    return { ...result, leftovers: readdirSync(scratch).filter((name) => name.startsWith('look-at-media-')) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('the packaged guard names the real viewing tool, which loads the platform modules', async () => {
  assert.ok(existsSync(PACKAGED), 'secret-runtime package is built');
  const hinted = await hintedTool();
  assert.equal(hinted, TOOL);
  assert.ok(existsSync(hinted));
  const help = run(hinted, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--model/u);
  // Past argument parsing the CLI imports the account and request modules, then finds no Google Cloud account.
  const noAccount = run(hinted, ['clip.mp4', '--model', 'gemini-4-hydrogen', '--question', 'x']);
  assert.equal(noAccount.status, 1, noAccount.stderr);
  assert.match(noAccount.stderr, /no Google Cloud platform account/u);
});

// Review P2 (codex61-sol, #7452@06ac037): its own scratch directory was left behind on every exit.
test('the CLI removes its own scratch directory on failure exits, without sending anything', () => {
  for (const args of [
    ['clip.mp4', '--model', 'gemini-4-hydrogen', '--question', 'x'],
    ['--model', 'gemini-4-hydrogen', '--question', 'x'],
    ['clip.mp4', '--model', 'gemini-4-hydrogen'],
  ]) {
    const result = run(TOOL, args, CLOUD);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.deepEqual(result.leftovers, [], args.join(' '));
    assert.doesNotMatch(result.stderr, /no Google Cloud platform account/u, 'the synthetic account resolved');
  }
});
