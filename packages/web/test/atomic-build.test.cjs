const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, it } = require('node:test');

const {
  DIST_DIR,
  PREVIOUS_DIR,
  STAGING_DIR,
  promoteStaging,
  runAtomicBuild,
} = require('../scripts/atomic-build-lib.cjs');

const sandboxes = [];
const configPath = path.resolve(__dirname, '../next.config.js');

function makeWebRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-cafe-web-atomic-'));
  sandboxes.push(root);
  fs.mkdirSync(path.join(root, DIST_DIR));
  fs.writeFileSync(path.join(root, DIST_DIR, 'BUILD_ID'), 'old-build\n');
  fs.writeFileSync(path.join(root, DIST_DIR, 'stale-chunk.js'), 'old chunk');
  return root;
}

function writeStaging(root, buildId) {
  fs.mkdirSync(path.join(root, STAGING_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, STAGING_DIR, 'new-chunk.js'), 'new chunk');
  if (buildId !== undefined) fs.writeFileSync(path.join(root, STAGING_DIR, 'BUILD_ID'), `${buildId}\n`);
}

function readBuildId(root) {
  return fs.readFileSync(path.join(root, DIST_DIR, 'BUILD_ID'), 'utf8').trim();
}

function loadConfig(env) {
  const originalLoad = Module._load;
  const snapshot = {};
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === '@ducanh2912/next-pwa') return { default: () => (config) => config, runtimeCaching: [] };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    for (const [key, value] of Object.entries(env)) {
      snapshot[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[configPath];
    return require(configPath);
  } finally {
    delete require.cache[configPath];
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

afterEach(() => {
  for (const dir of sandboxes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('atomic Web build', () => {
  it('a failed build keeps the live .next and its BUILD_ID untouched', async () => {
    const root = makeWebRoot();
    const result = await runAtomicBuild({
      webRoot: root,
      run: async () => {
        // Half-written staging output: compilation started, then failed.
        writeStaging(root, 'half-written');
        fs.writeFileSync(path.join(root, STAGING_DIR, 'partial.js'), 'partial');
        return 1;
      },
    });
    assert.deepEqual(result, { ok: false, code: 1 });
    assert.equal(readBuildId(root), 'old-build');
    assert.equal(fs.existsSync(path.join(root, DIST_DIR, 'stale-chunk.js')), true);
    assert.equal(fs.existsSync(path.join(root, STAGING_DIR)), false, 'staging is cleaned after a failure');
    assert.equal(fs.existsSync(path.join(root, PREVIOUS_DIR)), false);
  });

  it('promote rewrites staging paths in required-server-files.json before the swap', () => {
    const root = makeWebRoot();
    writeStaging(root, 'new-build');
    const required = {
      config: { distDir: STAGING_DIR, other: 'keep' },
      files: [
        `${STAGING_DIR}\\server\\app.js`,
        `${STAGING_DIR}/server/app.js.map`,
        STAGING_DIR,
        'package.json',
      ],
    };
    fs.writeFileSync(path.join(root, STAGING_DIR, 'required-server-files.json'), JSON.stringify(required));
    promoteStaging({ webRoot: root });
    const written = JSON.parse(
      fs.readFileSync(path.join(root, DIST_DIR, 'required-server-files.json'), 'utf8'),
    );
    assert.equal(written.config.distDir, DIST_DIR);
    assert.equal(written.config.other, 'keep');
    assert.deepEqual(written.files, [
      `${DIST_DIR}\\server\\app.js`,
      `${DIST_DIR}/server/app.js.map`,
      DIST_DIR,
      'package.json',
    ]);
    assert.doesNotMatch(JSON.stringify(written), /\.next-build-staging/);
  });

  it('a successful build promotes the staged BUILD_ID into .next', async () => {
    const root = makeWebRoot();
    const result = await runAtomicBuild({
      webRoot: root,
      run: async () => {
        writeStaging(root, 'new-build');
        return 0;
      },
    });
    assert.deepEqual(result, { ok: true, code: 0, buildId: 'new-build' });
    assert.equal(readBuildId(root), 'new-build');
    assert.equal(fs.existsSync(path.join(root, DIST_DIR, 'new-chunk.js')), true);
    assert.equal(fs.existsSync(path.join(root, DIST_DIR, 'stale-chunk.js')), false, 'stale chunks leave with the old build');
    assert.equal(fs.existsSync(path.join(root, STAGING_DIR)), false);
    assert.equal(fs.existsSync(path.join(root, PREVIOUS_DIR)), false, 'the rollback directory is cleaned up');
  });

  it('a staging directory without BUILD_ID is never promoted', async () => {
    const root = makeWebRoot();
    await assert.rejects(
      () =>
        runAtomicBuild({
          webRoot: root,
          run: async () => {
            writeStaging(root, undefined);
            return 0;
          },
        }),
      /缺少 BUILD_ID/,
    );
    assert.equal(readBuildId(root), 'old-build');
    assert.equal(fs.existsSync(path.join(root, STAGING_DIR)), false);
  });

  it('a Windows rename failure restores the previous build and explains the retry', async () => {
    const root = makeWebRoot();
    const originalRename = fs.renameSync;
    let blocked = 0;
    fs.renameSync = (from, to) => {
      if (String(from).endsWith(STAGING_DIR)) {
        blocked += 1;
        const error = new Error('synthetic EPERM');
        error.code = 'EPERM';
        throw error;
      }
      return originalRename(from, to);
    };
    try {
      await assert.rejects(
        () =>
          runAtomicBuild({
            webRoot: root,
            run: async () => {
              writeStaging(root, 'new-build');
              return 0;
            },
          }),
        /请先停止正在运行的 next start/,
      );
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(blocked, 1);
    assert.equal(readBuildId(root), 'old-build', 'the previous build is restored after a blocked swap');
    assert.equal(fs.existsSync(path.join(root, DIST_DIR, 'stale-chunk.js')), true);
  });

  it('next.config.js maps the staging env to distDir and rejects other names', () => {
    const staged = loadConfig({ CAT_CAFE_WEB_ATOMIC_DIST_DIR: STAGING_DIR });
    assert.equal(staged.distDir, STAGING_DIR);
    assert.throws(
      () => loadConfig({ CAT_CAFE_WEB_ATOMIC_DIST_DIR: '.next-other' }),
      /CAT_CAFE_WEB_ATOMIC_DIST_DIR must name .next-build-staging/,
    );
    assert.equal(loadConfig({ CAT_CAFE_WEB_ATOMIC_DIST_DIR: undefined }).distDir, undefined);
  });

  it('the package build script goes through the atomic wrapper', () => {
    const pkg = require('../package.json');
    assert.match(pkg.scripts.build, /scripts\/build-atomic\.mjs/);
    assert.equal(pkg.scripts.postbuild.includes('write-build-stamp.cjs'), true);
  });

  it('the tracked tsconfig already includes live and staging Next type outputs', () => {
    const tsconfig = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../tsconfig.json'), 'utf8'));
    assert.ok(tsconfig.include.includes(`${DIST_DIR}/types/**/*.ts`));
    assert.ok(tsconfig.include.includes(`${STAGING_DIR}/types/**/*.ts`));
  });
});
