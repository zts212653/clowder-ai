import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyAcpBootstrap } from '../../dist/domains/cats/services/agents/providers/acp/bootstrap/acp-bootstrap-context.js';
import { auditedWindowsAcpStartup } from '../../dist/domains/cats/services/agents/providers/acp/bootstrap/acp-bootstrap-startup-policy.js';
import { prepareDshSecretPatch } from '../../dist/domains/cats/services/agents/providers/dsh-secret-patch.js';
import { inspectDshNativeLaunch } from '../../dist/config/native-accounts/dsh-installation.js';
import { resolveWindowsSpawnPlan } from '../../dist/utils/cli-spawn-win.js';
const windows = { skip: process.platform !== 'win32' };
const bridge = fileURLToPath(
  new URL('../../dist/domains/cats/services/agents/providers/pi/pi-acp-bridge.js', import.meta.url),
);
const args = [bridge, '--pi-command', process.execPath];
const cleanEnv = { NODE_OPTIONS: '', NODE_PATH: '' };

function fixtureDshEntry(root, version = '0.2.3') {
  const scope = join(realpathSync(root), 'node_modules', '@deepseek-ai');
  const packageRoot = join(scope, 'dsh');
  const entry = join(packageRoot, 'lib', 'bin.js');
  mkdirSync(join(packageRoot, 'lib'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }));
  writeFileSync(entry, '// compatible standalone entry');
  for (const name of ['dsh-app-boot', 'dsh-acp', 'dsh-base', 'dsh-acp-app']) {
    const moduleRoot = join(scope, name);
    mkdirSync(moduleRoot, { recursive: true });
    writeFileSync(join(moduleRoot, 'index.js'), '// compatible module');
    if (name === 'dsh-base' || name === 'dsh-acp-app') {
      writeFileSync(join(moduleRoot, 'package.json'), '{}');
      writeFileSync(join(moduleRoot, 'cordis.patch.yml'), '[]');
    }
  }
  return entry;
}

test('Windows DSH startup admits the exact managed guard overlay, then rejects any patch delta', windows, async () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-dsh-secret-policy-'));
  const entry = fixtureDshEntry(root);
  const env = { ...cleanEnv, DSH_HOME: join(root, 'native-home') };
  try {
    const argv = await prepareDshSecretPatch('dsh', ['--profile', 'acp'], root);
    assert.equal(auditedWindowsAcpStartup(process.execPath, [entry, ...argv], env), 'dsh-0.2.3');
    assert.equal(auditedWindowsAcpStartup(process.execPath, [entry, ...argv, '--patch', 'unsafe.yml'], env), undefined);
    const patch = argv.at(-1);
    assert.ok(patch);
    writeFileSync(patch, '!!js/function >\n  function() {}');
    assert.equal(auditedWindowsAcpStartup(process.execPath, [entry, ...argv], env), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the retired Pi bridge no longer receives a shared-volume startup exception', windows, () => {
  assert.equal(auditedWindowsAcpStartup(process.execPath, args, cleanEnv), undefined);
  for (const invalid of [
    args.slice(0, 1),
    [...args, '--extension', 'unsafe.js'],
    ['--require', 'unsafe.js', ...args],
    [bridge, '--pi-command', 'pi'],
    [process.execPath, '--pi-command', process.execPath],
  ]) {
    assert.equal(auditedWindowsAcpStartup(process.execPath, invalid, cleanEnv), undefined);
  }
  for (const env of [
    { NODE_OPTIONS: '--require unsafe.js' },
    { NODE_PATH: 'unsafe' },
    { node_options: '--require unsafe.js' },
    { node_path: 'unsafe' },
  ]) {
    assert.equal(auditedWindowsAcpStartup(process.execPath, args, { ...cleanEnv, ...env }), undefined);
  }
});

test('cold-start verification fails closed if the admitted DSH startup environment changes', windows, () => {
  const root = mkdtempSync(join(tmpdir(), 'acp-policy-recheck-'));
  const entry = fixtureDshEntry(root);
  const dshArgs = [entry, '--profile', 'acp'];
  const env = { ...cleanEnv, DSH_HOME: join(root, 'native-home') };
  const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
  process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  try {
    const context = verifyAcpBootstrap(
      {
        projectRoot: root,
        command: process.execPath,
        args: dshArgs,
        poolKey: { projectPath: root, providerProfile: 'dsh' },
      },
      'dsh',
      join(root, 'bootstrap'),
      env,
    );
    assert.equal(context.isolation, 'dsh-0.2.3');
    env.NODE_OPTIONS = '--require unsafe.js';
    assert.throws(() => context.verifyCwd(), /startup.*changed/i);
  } finally {
    if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'audited DSH default initialization and empty patch layers are admitted; custom layers are rejected',
  windows,
  () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-dsh-policy-'));
    const entry = fixtureDshEntry(root);
    const home = join(realpathSync(root), 'home');
    const env = { ...cleanEnv, DSH_HOME: home };
    const classify = (argv = ['--profile', 'acp']) => auditedWindowsAcpStartup(process.execPath, [entry, ...argv], env);
    try {
      assert.equal(classify(), 'dsh-0.2.3', 'missing profile uses the audited official default');
      const profile = join(home, 'profiles', 'acp');
      mkdirSync(profile, { recursive: true });
      writeFileSync(join(profile, 'cordis.patch.yml'), '[]');
      assert.equal(classify(), undefined, 'a partial existing profile cannot silently become a default profile');
      rmSync(join(profile, 'cordis.patch.yml'));
      assert.equal(classify(), 'dsh-0.2.3', 'an empty profile can be initialized from the audited template');
      writeFileSync(
        join(profile, 'package.json'),
        JSON.stringify({
          dsh: {
            profile: {
              bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'],
            },
          },
        }),
      );
      const patch = join(profile, 'cordis.patch.yml');
      for (const empty of ['', '# default patch\n[]\n', '# comment only\n']) {
        writeFileSync(patch, empty);
        assert.equal(classify(), 'dsh-0.2.3');
      }
      for (const invalid of ['- id: custom\n  name: ./unsafe.js', '!!js/function >\n  function() {}', '[broken']) {
        writeFileSync(patch, invalid);
        assert.equal(classify(), undefined);
      }
      rmSync(patch);
      for (const homeValue of ['relative-home', '~/.dsh']) {
        assert.equal(
          auditedWindowsAcpStartup(process.execPath, [entry, '--profile', 'acp'], { ...env, DSH_HOME: homeValue }),
          undefined,
        );
      }
      assert.equal(
        auditedWindowsAcpStartup(process.execPath, [entry, '--profile', 'acp'], {
          ...env,
          dsh_home: join(home, 'ambiguous'),
        }),
        undefined,
      );
      writeFileSync(join(home, 'cordis.patch.yml'), '- id: custom');
      assert.equal(classify(), undefined);
      rmSync(join(home, 'cordis.patch.yml'));
      writeFileSync(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['custom'] } } }));
      assert.equal(classify(), undefined);
      assert.equal(classify(['--profile', 'acp', '--patch', 'unsafe.yml']), undefined);
      const impostor = join(home, 'dsh-impostor.js');
      writeFileSync(impostor, '// an arbitrary third-party entry is not the audited DSH');
      assert.equal(auditedWindowsAcpStartup(process.execPath, [impostor, '--profile', 'acp'], env), undefined);
      assert.equal(existsSync(join(home, 'sessions')), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'standalone Windows DSH applies the same minimum to the npm shim and startup, without following linked paths',
  windows,
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'acp-dsh-installation-')));
    const installation = join(root, 'install');
    const home = join(root, 'home');
    const env = { ...cleanEnv, DSH_HOME: home };
    const args = ['--profile', 'acp'];
    const command = join(installation, 'dsh.cmd');
    const discover = () => {
      const selected = resolveWindowsSpawnPlan(command, args, { refresh: true });
      return inspectDshNativeLaunch({ command: selected.command, args: selected.args, projectRoot: root, env: {} });
    };
    const classify = (entry) => auditedWindowsAcpStartup(process.execPath, [entry, ...args], env);
    try {
      mkdirSync(installation);
      writeFileSync(
        command,
        'SET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n',
      );
      for (const version of ['0.2.0-rc.1', 'latest']) {
        assert.equal(classify(fixtureDshEntry(installation, version)), undefined);
        assert.equal(discover(), null);
      }
      let entry;
      for (const version of ['0.2.0-rc.2', '0.2.1', '0.3.0-rc.1']) {
        entry = fixtureDshEntry(installation, version);
        assert.equal(classify(entry), `dsh-${version}`);
        assert.ok(discover());
      }
      const shadow = join(root, 'alias');
      symlinkSync(installation, shadow, 'junction');
      try {
        assert.equal(classify(join(shadow, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), undefined);
      } finally {
        rmSync(shadow);
      }
      mkdirSync(home);
      const outsideProfiles = join(root, 'outside-profiles');
      mkdirSync(outsideProfiles);
      const redirectedProfiles = join(home, 'profiles');
      symlinkSync(outsideProfiles, redirectedProfiles, 'junction');
      try {
        assert.equal(classify(entry), undefined);
        assert.equal(
          auditedWindowsAcpStartup(process.execPath, [entry, ...args], {
            ...env,
            DSH_HOME: join(redirectedProfiles, 'missing-home'),
          }),
          undefined,
        );
      } finally {
        rmSync(redirectedProfiles);
      }
      mkdirSync(join(redirectedProfiles, 'acp', 'node_modules'), { recursive: true });
      assert.equal(classify(entry), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
