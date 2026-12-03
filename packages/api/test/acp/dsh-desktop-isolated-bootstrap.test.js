import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { stringify } from 'yaml';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { auditedWindowsAcpStartup } from '../../dist/domains/cats/services/agents/providers/acp/bootstrap/acp-bootstrap-startup-policy.js';
import { prepareDshSecretPatch } from '../../dist/domains/cats/services/agents/providers/dsh-secret-patch.js';
import { DSH_DESKTOP_RUNTIME } from '../../dist/routes/dsh-desktop-runtime.js';
import { dshSetupBootstrap } from '../../dist/routes/dsh-setup-launch.js';
import { resolveDshDesktopLaunch } from '../../dist/utils/dsh-desktop-launch.js';

test(
  'isolated Desktop ACP admits the exact packaged carrier, with a real same-volume spawn',
  {
    skip: process.platform !== 'win32' || !process.env.ACP_DSH_DESKTOP_TEST_COMMAND,
    timeout: 60_000,
  },
  async () => {
    const command = process.env.ACP_DSH_DESKTOP_TEST_COMMAND;
    const project = mkdtempSync(join(tmpdir(), 'dsh-acp-bootstrap-'));
    const volume = win32.parse(project).root;
    assert.equal(win32.parse(resolve(command)).root.toLowerCase(), volume.toLowerCase());
    const privateRoot = join(volume, `cat-cafe-acp-bootstrap-test-${randomUUID()}`);
    const home = join(project, 'home');
    mkdirSync(home);
    const args = ['--profile', 'acp'];
    const launch = { command, args, cwd: project, env: { DSH_HOME: home, NODE_OPTIONS: '', NODE_PATH: '' } };
    const key = 'CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT';
    const saved = process.env[key];
    try {
      process.env[key] = privateRoot;
      assert.equal(auditedWindowsAcpStartup(command, args, launch.env, privateRoot), 'dsh-desktop-0.2.2-rc.5');
      const fake = join(project, 'DeepSeek Harness.exe');
      writeFileSync(fake, 'unverified executable');
      assert.equal(
        auditedWindowsAcpStartup(
          fake,
          [
            '--expose-internals',
            join(project, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),
            ...args,
          ],
          launch.env,
          privateRoot,
        ),
        undefined,
      );
      const packaged = resolveDshDesktopLaunch(command, []);
      const nativeScope = dirname(dirname(dirname(packaged.args[1])));
      const nativeHome = join(project, 'native-home');
      const nativeCwd = join(nativeHome, 'profiles', 'desktop');
      mkdirSync(nativeCwd, { recursive: true });
      const credentialPath = join(nativeHome, '.credentials.yaml');
      writeFileSync(credentialPath, '{}\n');
      const script = join(project, 'credentials.mjs');
      const patch = join(home, 'member.patch.yml');
      writeFileSync(script, DSH_DESKTOP_RUNTIME);
      writeFileSync(
        patch,
        stringify([
          { id: 'credentials', disabled: true },
          {
            insert: [
              {
                id: 'clowder-desktop-credentials',
                name: pathToFileURL(script).href,
                config: { nativeScope, nativeHome, nativeCwd, credentialPath },
              },
            ],
          },
          {
            id: 'acp',
            inject: ['acpAppStartup', 'credentials'],
            config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          },
        ]),
      );
      const managedArgs = [...args, '--patch', patch];
      const managed = dshSetupBootstrap({ ...launch, args: managedArgs });
      assert.equal(managed.cwd, join(privateRoot, managed.cwd.split(/[\\/]/).at(-1)));
      assert.equal(managed.dshDefaultModel, JSON.stringify(['deepseek-official', 'deepseek-v4-flash']));
      const override = JSON.stringify(['deepseek-official', 'deepseek-v4-pro']);
      const layeredArgs = await prepareDshSecretPatch(command, managedArgs, project, override);
      assert.equal(dshSetupBootstrap({ ...launch, args: layeredArgs }).dshDefaultModel, managed.dshDefaultModel);
      const alternate = join(home, 'different-model.patch.yml');
      writeFileSync(alternate, readFileSync(patch, 'utf8').replace('deepseek-v4-flash', 'deepseek-v4-pro'));
      assert.throws(
        () => managed.verifyCwd(command, [...args, '--patch', alternate], launch.env),
        /dsh_setup_bootstrap_startup_changed/,
      );
      writeFileSync(script, '// replaced credential bridge');
      assert.throws(() => managed.verifyCwd(), /dsh_setup_bootstrap_startup_changed/);
      writeFileSync(script, DSH_DESKTOP_RUNTIME);
      assert.throws(
        () => dshSetupBootstrap({ ...launch, args: [...args, '--patch', join(project, 'unknown.patch.yml')] }),
        /dsh_setup_bootstrap_startup_unverified/,
      );
      assert.throws(
        () => dshSetupBootstrap({ ...launch, env: { ...launch.env, NODE_OPTIONS: '--require unknown.js' } }),
        /dsh_setup_bootstrap_startup_unverified/,
      );
      const verified = dshSetupBootstrap(launch);
      assert.equal(verified.isolation, 'dsh-desktop-0.2.2-rc.5');
      assert.equal(verified.dshDefaultModel, JSON.stringify(['deepseek-official', 'deepseek-v4-flash']));
      assert.throws(
        () => verified.verifyCwd(command, [...args, '--patch', alternate], launch.env),
        /dsh_setup_bootstrap_startup_changed/,
      );
      assert.equal(dirname(verified.cwd), privateRoot);
      writeFileSync(join(home, 'cordis.patch.yml'), '- id: untrusted\n');
      assert.throws(() => verified.verifyCwd(), /dsh_setup_bootstrap_startup_changed/);
      writeFileSync(join(home, 'cordis.patch.yml'), '[]\n');
      const acp = new AcpClient({
        command: verified.command,
        args: verified.args,
        cwd: verified.cwd,
        env: launch.env,
        verifyBootstrapCwd: verified.verifyCwd,
      });
      try {
        assert.equal((await acp.initialize()).agentInfo.name, 'deepseek-harness-acp');
        const session = await acp.newSession(project, []);
        assert.ok(session.sessionId);
        await acp.closeSession(session.sessionId);
      } finally {
        await acp.close();
      }
      process.env[key] = join(project, 'a-nonexistent-parent', 'bootstrap');
      assert.throws(() => dshSetupBootstrap(launch), /dsh_setup_bootstrap_root_untrusted/);
      process.env[key] = project;
      assert.throws(() => dshSetupBootstrap(launch), /dsh_setup_bootstrap_root_untrusted/);
      process.env[key] = 'Z:/unmatched-volume';
      assert.throws(() => dshSetupBootstrap(launch), /dsh_setup_bootstrap_root_invalid/);
    } finally {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  },
);
