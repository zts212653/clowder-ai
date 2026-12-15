import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import Fastify from 'fastify';

const AUTH = { 'x-cat-cafe-user': 'test-user' };

describe('issue #2350 API contracts: zero-write external capability read and projectSkills-only governance confirm', () => {
  it('reads an unconfigured external project via GET /api/capabilities?readOnly=1 with zero writes and absent status', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'issue-2350-api-')));
    const main = join(dir, 'main');
    const external = join(dir, 'external-unconfigured');
    const configured = join(dir, 'external-configured');
    const keys = [
      'CAT_CAFE_DEPLOYMENT_ID',
      'CAT_CAFE_RUNTIME_ROOT',
      'CAT_CAFE_WORKSPACE_ROOT',
      'PROJECT_ALLOWED_ROOTS',
    ];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const cwd = process.cwd();
    let app;
    try {
      await mkdir(join(main, '.cat-cafe'), { recursive: true });
      await mkdir(join(main, 'cat-cafe-skills', 'collaborative-thinking'), { recursive: true });
      await mkdir(join(main, 'cat-cafe-skills', 'refs'), { recursive: true });
      await writeFile(join(main, 'pnpm-workspace.yaml'), 'packages: []\n');
      await writeFile(
        join(main, 'cat-cafe-skills', 'collaborative-thinking', 'SKILL.md'),
        '# Collaborative Thinking\n',
      );
      await writeFile(join(main, 'cat-cafe-skills', 'refs', 'shared.md'), '# Shared\n');
      await writeFile(
        join(main, '.cat-cafe', 'capabilities.json'),
        JSON.stringify({
          version: 2,
          capabilities: [{ id: 'collaborative-thinking', type: 'skill', enabled: true, source: 'cat-cafe' }],
        }),
      );
      await mkdir(external, { recursive: true });
      await writeFile(join(external, 'README.md'), '# External Repo\n');

      await mkdir(join(configured, '.cat-cafe'), { recursive: true });
      await writeFile(
        join(configured, '.cat-cafe', 'capabilities.json'),
        JSON.stringify({
          version: 2,
          capabilities: [{ id: 'collaborative-thinking', type: 'skill', enabled: true, source: 'cat-cafe' }],
        }),
      );

      Object.assign(process.env, {
        CAT_CAFE_DEPLOYMENT_ID: 'runtime',
        CAT_CAFE_RUNTIME_ROOT: main,
        CAT_CAFE_WORKSPACE_ROOT: main,
        PROJECT_ALLOWED_ROOTS: dir,
      });
      process.chdir(main);

      const { capabilitiesRoutes } = await import(`../dist/routes/capabilities.js?i2350=${dir}`);
      app = Fastify();
      await app.register(capabilitiesRoutes);
      await app.ready();

      // 1) Unconfigured external project with readOnly=1 returns 200 absent and writes ZERO files
      const absentRes = await app.inject({
        method: 'GET',
        url: `/api/capabilities?projectPath=${encodeURIComponent(external)}&readOnly=1`,
        headers: AUTH,
      });
      assert.equal(absentRes.statusCode, 200, absentRes.payload);
      const absentBody = absentRes.json();
      assert.equal(absentBody.status, 'absent');
      assert.equal(absentBody.reason, 'config_missing');
      assert.deepEqual(absentBody.items, []);
      assert.deepEqual(await readdir(external), ['README.md']);

      // 2) Configured external project with readOnly=1 returns 200 present board with zero writes
      const beforeConfigured = await readFile(join(configured, '.cat-cafe', 'capabilities.json'));
      const presentRes = await app.inject({
        method: 'GET',
        url: `/api/capabilities?projectPath=${encodeURIComponent(configured)}&readOnly=1`,
        headers: AUTH,
      });
      assert.equal(presentRes.statusCode, 200, presentRes.payload);
      assert.ok(presentRes.json().items.some((item) => item.id === 'collaborative-thinking'));
      assert.ok((await readFile(join(configured, '.cat-cafe', 'capabilities.json'))).equals(beforeConfigured));

      // 3) Invalid / moved path returns 400
      const invalidRes = await app.inject({
        method: 'GET',
        url: `/api/capabilities?projectPath=${encodeURIComponent(join(dir, 'does-not-exist'))}&readOnly=1`,
        headers: AUTH,
      });
      assert.equal(invalidRes.statusCode, 400);

      // 4) POST /api/governance/confirm with ONLY projectSkills previews (zero-write) and installs ONLY selected links
      const selection = { projectSkills: { skillIds: ['collaborative-thinking'], providers: ['gemini'] } };
      const previewRes = await app.inject({
        method: 'POST',
        url: '/api/governance/confirm',
        headers: AUTH,
        payload: { projectPath: external, dryRun: true, selection },
      });
      assert.equal(previewRes.statusCode, 200, previewRes.payload);
      const previewBody = previewRes.json();
      assert.equal(previewBody.ok, true);
      assert.ok(previewBody.report.previewChecksum);
      assert.equal(previewBody.report.actions.length, 2);
      assert.deepEqual(
        previewBody.report.actions.map((a) => ({ file: a.file, action: a.action })),
        [
          { file: '.gemini/skills/.cat-cafe-shared-refs', action: 'symlinked' },
          { file: '.gemini/skills/collaborative-thinking', action: 'symlinked' },
        ],
      );
      // Zero writes during preview
      assert.deepEqual(await readdir(external), ['README.md']);

      // Explicit confirmation with expectedPreviewChecksum writes ONLY those 2 symlinks
      const confirmRes = await app.inject({
        method: 'POST',
        url: '/api/governance/confirm',
        headers: AUTH,
        payload: {
          projectPath: external,
          dryRun: false,
          selection,
          expectedPreviewChecksum: previewBody.report.previewChecksum,
        },
      });
      assert.equal(confirmRes.statusCode, 200, confirmRes.payload);
      assert.equal(confirmRes.json().ok, true);
      const skillLink = join(external, '.gemini', 'skills', 'collaborative-thinking');
      const refsLink = join(external, '.gemini', 'skills', '.cat-cafe-shared-refs');
      assert.equal(
        resolve(dirname(skillLink), await readlink(skillLink)),
        join(main, 'cat-cafe-skills', 'collaborative-thinking'),
      );
      assert.equal(resolve(dirname(refsLink), await readlink(refsLink)), join(main, 'cat-cafe-skills', 'refs'));
      await assert.rejects(lstat(join(external, 'AGENTS.md')), { code: 'ENOENT' });
      await assert.rejects(lstat(join(external, '.cat-cafe')), { code: 'ENOENT' });
    } finally {
      await app?.close();
      process.chdir(cwd);
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
