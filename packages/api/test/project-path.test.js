import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';

const {
  validateProjectPath,
  validateProjectPathDetailed,
  isUnderAllowedRoot,
  getAllowedRoots,
  getDefaultDeniedRoots,
  isPathUnderRoots,
  isDenylistMode,
} = await import('../dist/utils/project-path.js');
const {
  classifyProjectSelection,
  migrateStoredProjectPath,
  redirectRuntimeProjectPath,
  resolvePersistentProjectPathDetailed,
  validateExternalProjectPathDetailed,
} = await import('../dist/utils/persistent-project-path.js');

describe('denylist mode (default)', () => {
  let savedAllowedRoots;

  before(() => {
    savedAllowedRoots = process.env.PROJECT_ALLOWED_ROOTS;
    delete process.env.PROJECT_ALLOWED_ROOTS;
  });

  after(() => {
    if (savedAllowedRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
    else process.env.PROJECT_ALLOWED_ROOTS = savedAllowedRoots;
  });

  it('uses denylist mode by default', () => {
    assert.strictEqual(isDenylistMode(), true);
  });

  it('accepts path under home directory', () => {
    assert.strictEqual(isUnderAllowedRoot(join(homedir(), 'projects')), true);
  });

  it('accepts home directory itself', () => {
    assert.strictEqual(isUnderAllowedRoot(homedir()), true);
  });

  it('accepts path under /tmp', () => {
    assert.strictEqual(isUnderAllowedRoot('/tmp/test-dir'), true);
  });

  it('accepts /opt, /srv, /mnt and other common project locations', () => {
    assert.strictEqual(isUnderAllowedRoot('/opt/projects'), true);
    assert.strictEqual(isUnderAllowedRoot('/srv/data'), true);
    assert.strictEqual(isUnderAllowedRoot('/mnt/disk/repo'), true);
    assert.strictEqual(isUnderAllowedRoot('/usr/code'), true);
    assert.strictEqual(isUnderAllowedRoot('/var/www/site'), true);
  });

  it('rejects paths under denied system directories', () => {
    if (process.platform === 'win32') {
      const systemRoot = process.env.SYSTEMROOT ?? 'C:\\Windows';
      assert.strictEqual(isUnderAllowedRoot(systemRoot), false);
      assert.strictEqual(isUnderAllowedRoot(join(systemRoot, 'System32', 'drivers')), false);
    } else if (process.platform === 'darwin') {
      assert.strictEqual(isUnderAllowedRoot('/dev/null'), false);
      assert.strictEqual(isUnderAllowedRoot('/sbin/mount'), false);
      assert.strictEqual(isUnderAllowedRoot('/System/Library'), false);
    } else {
      assert.strictEqual(isUnderAllowedRoot('/proc/1/status'), false);
      assert.strictEqual(isUnderAllowedRoot('/sys/class'), false);
      assert.strictEqual(isUnderAllowedRoot('/dev/null'), false);
      assert.strictEqual(isUnderAllowedRoot('/boot/vmlinuz'), false);
      assert.strictEqual(isUnderAllowedRoot('/sbin/init'), false);
      assert.strictEqual(isUnderAllowedRoot('/run/user'), false);
    }
  });

  it('getAllowedRoots() returns denied roots in denylist mode', () => {
    const roots = getAllowedRoots();
    assert.ok(Array.isArray(roots));
    assert.ok(roots.length > 0);
  });
});

describe('getDefaultDeniedRoots', () => {
  it('returns system directories for macOS', () => {
    const denied = getDefaultDeniedRoots('darwin');
    assert.ok(denied.includes('/dev'));
    assert.ok(denied.includes('/sbin'));
    assert.ok(denied.includes('/System'));
  });

  it('returns system directories for Linux', () => {
    const denied = getDefaultDeniedRoots('linux');
    assert.ok(denied.includes('/proc'));
    assert.ok(denied.includes('/sys'));
    assert.ok(denied.includes('/dev'));
    assert.ok(denied.includes('/boot'));
  });

  it('returns SYSTEMROOT for Windows', () => {
    const denied = getDefaultDeniedRoots('win32');
    assert.ok(denied.length >= 1);
  });
});

describe('isPathUnderRoots', () => {
  it('rejects cross-drive Windows paths', () => {
    assert.strictEqual(isPathUnderRoots('D:\\repo', ['C:\\work'], 'win32'), false);
    assert.strictEqual(isPathUnderRoots('C:\\work\\repo', ['C:\\work'], 'win32'), true);
  });
});

describe('validateProjectPath', () => {
  let testDir;
  let subDir;

  before(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cat-cafe-test-path-validation-'));
    subDir = join(testDir, 'project-a');
    mkdirSync(subDir, { recursive: true });
  });

  after(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('returns canonicalized path for valid directory', async () => {
    const result = await validateProjectPath(subDir);
    assert.ok(result);
    assert.strictEqual(result, await realpath(subDir));
  });

  it('returns null for nonexistent path', async () => {
    const result = await validateProjectPath('/nonexistent/path/xxx');
    assert.strictEqual(result, null);
  });

  it('classifies transient filesystem errors separately from invalid paths', async () => {
    const result = await validateProjectPathDetailed('/tmp/project', {
      realpath: async () => {
        const err = new Error('disk not ready');
        err.code = 'EIO';
        throw err;
      },
      stat: async () => {
        throw new Error('stat should not be reached');
      },
    });

    assert.deepStrictEqual(result, {
      ok: false,
      reason: 'io_error',
      message: 'disk not ready',
    });
  });

  it('returns null for denied system path', async () => {
    const result = await validateProjectPath('/dev');
    assert.strictEqual(result, null);
  });

  it('returns null for file (not directory)', async () => {
    const { writeFileSync } = await import('node:fs');
    const filePath = join(testDir, 'not-a-dir.txt');
    writeFileSync(filePath, 'test');
    const result = await validateProjectPath(filePath);
    assert.strictEqual(result, null);
  });

  it('resolves symlinks and checks real path', async () => {
    const linkPath = join(testDir, 'link-to-tmp');
    if (existsSync(linkPath)) rmSync(linkPath);
    symlinkSync(tmpdir(), linkPath);
    const result = await validateProjectPath(linkPath);
    assert.ok(result);
  });

  it('rejects symlinks that escape to denied paths', async () => {
    const linkPath = join(testDir, 'link-to-dev');
    if (existsSync(linkPath)) rmSync(linkPath);
    try {
      symlinkSync('/dev', linkPath);
      const result = await validateProjectPath(linkPath);
      assert.strictEqual(result, null);
    } catch {
      // symlink creation may fail in sandboxed environments
    }
  });
});

describe('resolvePersistentProjectPathDetailed', () => {
  let testDir;
  let runtimeRoot;
  let workspaceRoot;
  let runtimePackage;
  let workspacePackage;
  let externalProject;

  before(() => {
    testDir = mkdtempSync(join(tmpdir(), 'cat-cafe-persistent-project-path-'));
    runtimeRoot = join(testDir, 'cat-cafe-runtime');
    workspaceRoot = join(testDir, 'cat-cafe');
    runtimePackage = join(runtimeRoot, 'packages', 'api');
    workspacePackage = join(workspaceRoot, 'packages', 'api');
    externalProject = join(testDir, 'external-project');
    mkdirSync(runtimePackage, { recursive: true });
    mkdirSync(workspacePackage, { recursive: true });
    mkdirSync(externalProject, { recursive: true });
  });

  after(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('remaps the runtime root to the persistent workspace root', async () => {
    const result = await resolvePersistentProjectPathDetailed(runtimeRoot, { runtimeRoot, workspaceRoot });

    assert.deepStrictEqual(result, {
      ok: true,
      path: realpathSync(workspaceRoot),
      remappedFrom: realpathSync(runtimeRoot),
    });
    assert.equal(
      await redirectRuntimeProjectPath(runtimeRoot, { runtimeRoot, workspaceRoot }),
      realpathSync(workspaceRoot),
    );
  });

  it('preserves a runtime descendant relative path when remapping to the workspace', async () => {
    const result = await resolvePersistentProjectPathDetailed(runtimePackage, { runtimeRoot, workspaceRoot });

    assert.deepStrictEqual(result, {
      ok: true,
      path: realpathSync(workspacePackage),
      remappedFrom: realpathSync(runtimePackage),
    });
  });

  it('leaves an external project unchanged', async () => {
    const result = await resolvePersistentProjectPathDetailed(externalProject, { runtimeRoot, workspaceRoot });

    assert.deepStrictEqual(result, { ok: true, path: realpathSync(externalProject) });
    assert.equal(
      await redirectRuntimeProjectPath(externalProject, { runtimeRoot, workspaceRoot }),
      externalProject,
      'configured roots outside runtime retain the caller path spelling',
    );
  });

  it('leaves an in-place deployment root unchanged', async () => {
    const result = await resolvePersistentProjectPathDetailed(workspacePackage, {
      runtimeRoot: workspaceRoot,
      workspaceRoot,
    });

    assert.deepStrictEqual(result, { ok: true, path: realpathSync(workspacePackage) });
  });

  it('keeps the selected desktop user workspace under an installation root', async (t) => {
    const selected = join(runtimeRoot, 'user-state', 'profile-a', 'Clowder AI', 'project');
    const project = join(selected, 'notes');
    mkdirSync(project, { recursive: true });
    const options = { runtimeRoot, workspaceRoot: selected };

    assert.equal(await redirectRuntimeProjectPath(selected, options), selected);
    assert.deepStrictEqual(await resolvePersistentProjectPathDetailed(project, options), {
      ok: true,
      path: realpathSync(project),
    });
    assert.equal(await redirectRuntimeProjectPath(runtimePackage, options), null);

    for (const [key, value] of Object.entries({
      CAT_CAFE_RUNTIME_ROOT: runtimeRoot,
      CAT_CAFE_WORKSPACE_ROOT: selected,
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    assert.equal(await classifyProjectSelection(realpathSync(project)), undefined);
    assert.equal(await classifyProjectSelection(realpathSync(runtimePackage)), 'runtime_read_only');
  });

  it('fails closed when the matching workspace descendant does not exist', async () => {
    const runtimeOnly = join(runtimeRoot, 'runtime-only');
    mkdirSync(runtimeOnly);

    const result = await resolvePersistentProjectPathDetailed(runtimeOnly, { runtimeRoot, workspaceRoot });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'runtime_target_unmappable');
  });

  it('preserves a missing external legacy path when migrating stored ownership', async () => {
    const raw = join(testDir, 'missing-external');

    assert.equal(await migrateStoredProjectPath(raw, { runtimeRoot, workspaceRoot }), raw);
  });

  it('preserves virtual game project paths during stored ownership migration', async () => {
    const virtualProjectPath = 'games/werewolf';

    assert.equal(
      await migrateStoredProjectPath(virtualProjectPath, {
        runtimeRoot: process.cwd(),
        workspaceRoot,
      }),
      virtualProjectPath,
    );
  });

  it('does not require the internal runtime root to be project-allowlisted for an external target', async () => {
    const previousAllowedRoots = process.env.PROJECT_ALLOWED_ROOTS;
    process.env.PROJECT_ALLOWED_ROOTS = realpathSync(externalProject);

    try {
      const result = await resolvePersistentProjectPathDetailed(externalProject, { runtimeRoot, workspaceRoot });

      assert.deepStrictEqual(result, { ok: true, path: realpathSync(externalProject) });
    } finally {
      if (previousAllowedRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
      else process.env.PROJECT_ALLOWED_ROOTS = previousAllowedRoots;
    }
  });

  it('remaps a runtime target before applying the project allowlist to the workspace', async () => {
    const previousAllowedRoots = process.env.PROJECT_ALLOWED_ROOTS;
    process.env.PROJECT_ALLOWED_ROOTS = realpathSync(workspaceRoot);

    try {
      const result = await resolvePersistentProjectPathDetailed(runtimePackage, { runtimeRoot, workspaceRoot });

      assert.deepStrictEqual(result, {
        ok: true,
        path: realpathSync(workspacePackage),
        remappedFrom: realpathSync(runtimePackage),
      });
    } finally {
      if (previousAllowedRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
      else process.env.PROJECT_ALLOWED_ROOTS = previousAllowedRoots;
    }
  });

  it('fails closed for a missing stored path lexically inside runtime', async () => {
    assert.equal(await migrateStoredProjectPath(join(runtimeRoot, 'missing'), { runtimeRoot, workspaceRoot }), null);
  });

  it('fails closed for a missing stored runtime path across a canonical root alias', async () => {
    const runtimeAlias = join(testDir, 'runtime-alias');
    const canonicalRuntimeRoot = realpathSync(runtimeRoot);
    const canonicalMissingPath = join(canonicalRuntimeRoot, 'missing-through-alias');
    const realpathWithAlias = async (path) => {
      if (resolve(path) === resolve(runtimeAlias)) return canonicalRuntimeRoot;
      return realpath(path);
    };

    assert.equal(
      await migrateStoredProjectPath(canonicalMissingPath, {
        runtimeRoot: runtimeAlias,
        workspaceRoot,
        realpath: realpathWithAlias,
      }),
      null,
    );
  });

  it('rejects Clowder AI runtime and workspace descendants as external governance targets', async () => {
    for (const target of [runtimeRoot, runtimePackage, workspaceRoot, workspacePackage]) {
      const result = await validateExternalProjectPathDetailed(target, runtimeRoot, { runtimeRoot, workspaceRoot });
      assert.equal(result.ok, false, `${target} must not be treated as an external project`);
      assert.equal(result.reason, 'cat_cafe_owned_path');
    }
  });

  it('accepts a project outside both Clowder AI checkouts as an external governance target', async () => {
    const result = await validateExternalProjectPathDetailed(externalProject, runtimeRoot, {
      runtimeRoot,
      workspaceRoot,
    });

    assert.deepStrictEqual(result, { ok: true, path: realpathSync(externalProject) });
  });

  it('does not apply the project allowlist to internal governance exclusion roots', async () => {
    const previousAllowedRoots = process.env.PROJECT_ALLOWED_ROOTS;
    process.env.PROJECT_ALLOWED_ROOTS = realpathSync(externalProject);

    try {
      const result = await validateExternalProjectPathDetailed(externalProject, runtimeRoot, {
        runtimeRoot,
        workspaceRoot,
      });

      assert.deepStrictEqual(result, { ok: true, path: realpathSync(externalProject) });
    } finally {
      if (previousAllowedRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
      else process.env.PROJECT_ALLOWED_ROOTS = previousAllowedRoots;
    }
  });
});

describe('PROJECT_ALLOWED_ROOTS legacy mode', () => {
  let savedAllowedRootsEnv;
  let savedAllowedRootsAppendEnv;

  before(() => {
    savedAllowedRootsEnv = process.env.PROJECT_ALLOWED_ROOTS;
    savedAllowedRootsAppendEnv = process.env.PROJECT_ALLOWED_ROOTS_APPEND;
  });

  after(() => {
    if (savedAllowedRootsEnv === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
    else process.env.PROJECT_ALLOWED_ROOTS = savedAllowedRootsEnv;
    if (savedAllowedRootsAppendEnv === undefined) delete process.env.PROJECT_ALLOWED_ROOTS_APPEND;
    else process.env.PROJECT_ALLOWED_ROOTS_APPEND = savedAllowedRootsAppendEnv;
  });

  it('switches to allowlist mode when env var is set', () => {
    delete process.env.PROJECT_ALLOWED_ROOTS_APPEND;
    process.env.PROJECT_ALLOWED_ROOTS = [resolve('/opt/projects'), resolve('/srv/data')].join(delimiter);
    assert.strictEqual(isDenylistMode(), false);
    assert.strictEqual(isUnderAllowedRoot('/opt/projects/my-app'), true);
    assert.strictEqual(isUnderAllowedRoot('/srv/data/files'), true);
    assert.strictEqual(isUnderAllowedRoot(join(homedir(), 'projects')), false);
    assert.strictEqual(isUnderAllowedRoot('/tmp/foo'), false);
  });

  it('handles multiple paths separated by the platform delimiter', () => {
    delete process.env.PROJECT_ALLOWED_ROOTS_APPEND;
    process.env.PROJECT_ALLOWED_ROOTS = [resolve('/opt/a'), resolve('/opt/b'), homedir()].join(delimiter);
    assert.strictEqual(isUnderAllowedRoot('/opt/a/x'), true);
    assert.strictEqual(isUnderAllowedRoot('/opt/b/y'), true);
    assert.strictEqual(isUnderAllowedRoot(join(homedir(), 'z')), true);
    assert.strictEqual(isUnderAllowedRoot('/opt/c/w'), false);
  });

  it('falls back to denylist when env var is empty', () => {
    delete process.env.PROJECT_ALLOWED_ROOTS_APPEND;
    process.env.PROJECT_ALLOWED_ROOTS = '';
    assert.strictEqual(isDenylistMode(), true);
    assert.strictEqual(isUnderAllowedRoot(join(homedir(), 'projects')), true);
  });

  it('append mode respects platform defaults and explicitly allowed temporary roots', () => {
    const custom = resolve('/some/custom/root');
    process.env.PROJECT_ALLOWED_ROOTS = custom;
    process.env.PROJECT_ALLOWED_ROOTS_APPEND = 'true';
    assert.strictEqual(isUnderAllowedRoot(join(custom, 'project')), true);

    const resolvedTmpdir = realpathSync(tmpdir());
    if (process.platform === 'win32') {
      // Windows defaults to the user profile. An isolated USERPROFILE may itself be under TEMP.
      const outside = join(`${homedir()}-other`, 'Temp');
      assert.deepStrictEqual(new Set(getAllowedRoots()), new Set([homedir(), custom]));
      assert.strictEqual(isUnderAllowedRoot(join(homedir(), 'Temp', 'project')), true);
      assert.strictEqual(isUnderAllowedRoot(join(outside, 'project')), false);
      process.env.PROJECT_ALLOWED_ROOTS = [custom, outside, resolvedTmpdir].join(delimiter);
      assert.strictEqual(isUnderAllowedRoot(join(outside, 'project')), true);
      assert.strictEqual(isUnderAllowedRoot(join(homedir(), 'project')), true);
    }

    // Unix defaults include the real temporary root, including macOS /private/var/folders/…/T/.
    const testPath = join(resolvedTmpdir, 'some-test-project');
    assert.strictEqual(
      isUnderAllowedRoot(testPath),
      true,
      `path under resolved tmpdir (${resolvedTmpdir}) must be allowed in append mode`,
    );
  });
});
