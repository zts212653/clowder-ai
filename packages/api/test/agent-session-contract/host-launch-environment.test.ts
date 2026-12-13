import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  type AgentAdapterEntry,
  type AgentAdapterLaunchPlan,
  agentAdapterLaunchPlanSchema,
} from '@clowder-ai/agent-contract';
import { BUNDLED_AGENT_DEFINITIONS } from '../../src/domains/plugin/bundled-plugin-definitions.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../src/domains/plugin/bundled-package-index.js';
import {
  createAgentLaunchHome,
  createAgentLaunchProcess,
  requiresBoundNativeProfile,
} from '../../src/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { createDeclaredReadonlyProcess } from '../../src/domains/plugin/declared/agent-adapter/launch/declared-readonly-process.js';
import { readHostNativeEnvironment } from '../../src/domains/plugin/declared/agent-adapter/launch/host-launch-environment.js';
import { admitsNativeProfileHelper } from '../../src/domains/plugin/declared/agent-adapter/launch/native-profile-authority.js';

process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);

const ENV_PROBE = `JSON.stringify({
  HOME: process.env.HOME ?? null,
  USERPROFILE: process.env.USERPROFILE ?? null,
  APPDATA: process.env.APPDATA ?? null,
  HOMEDRIVE: process.env.HOMEDRIVE ?? null,
  HOMEPATH: process.env.HOMEPATH ?? null,
  USERNAME: process.env.USERNAME ?? null,
  USERDOMAIN: process.env.USERDOMAIN ?? null,
  ProgramData: process.env.ProgramData ?? null,
  ALLUSERSPROFILE: process.env.ALLUSERSPROFILE ?? null,
  HTTP_PROXY: process.env.HTTP_PROXY ?? null,
  HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
  NO_PROXY: process.env.NO_PROXY ?? null,
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null,
  NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
  S1_2_HOST_SECRET: process.env.S1_2_HOST_SECRET ?? null,
})`;

async function readJson(stream: AsyncIterable<Uint8Array>) {
  const chunks = await Array.fromAsync(stream);
  // The source-loaded Windows provider host may prepend its own runner line when the test runner
  // passes --test through execArgv. The fixture's single-line JSON is the last object line.
  const line = Buffer.concat(chunks)
    .toString('utf8')
    .split(/\r?\n/)
    .findLast((entry) => entry.startsWith('{'));
  assert.ok(line);
  return JSON.parse(line) as Record<string, string | null>;
}

/**
 * The shipped `official.agent-codeagent` CLI contribution. Its declaration is loaded from the
 * tracked archive receipt, and its authority uses the real archived package digest, so the test
 * exercises the same identity the Host inventory verifies instead of inventing a trusted name.
 */
function codeagentCliAuthority() {
  const definition = BUNDLED_AGENT_DEFINITIONS.find(
    ({ manifest }) => manifest.pluginId === 'official.agent-codeagent',
  );
  assert.ok(definition);
  const declaration = definition.producer.adapterDeclaration.adapters.find(({ id }) => id === 'codeagent-cli');
  assert.ok(declaration);
  const archive = BUNDLED_PACKAGE_ARCHIVES[definition.catalogId];
  assert.ok(archive);
  const entry = declaration as unknown as AgentAdapterEntry;
  return {
    definition,
    declaration,
    entry,
    authority: {
      instance: { pluginId: definition.manifest.pluginId, packageDigest: archive.packageDigest },
      packageRecord: {
        pluginId: definition.manifest.pluginId,
        packageDigest: archive.packageDigest,
        version: archive.version,
        provenance: {
          kind: 'catalog' as const,
          catalogId: archive.catalogId,
          packageName: definition.producer.packageName,
          dependencyClosure: 'shipped' as const,
        },
      },
      entry,
    },
  };
}

test('host projection only returns approved, credential-free values', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'host-env-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const certificate = join(root, 'ca.pem');
  await writeFile(certificate, 'fixture certificate');
  const linkedTarget = join(root, 'certificate-target');
  await mkdir(linkedTarget);
  await writeFile(join(linkedTarget, 'ca.pem'), 'fixture certificate');
  const linkedDirectory = join(root, 'certificate-link');
  await symlink(linkedTarget, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');

  const allowed = readHostNativeEnvironment(
    {
      HOMEDRIVE: 'Z:',
      HOMEPATH: '\\Users\\real-private-home',
      USERPROFILE: 'Z:\\Users\\real-private-home',
      HOME: 'Z:\\Users\\real-private-home',
      APPDATA: 'Z:\\Users\\real-private-home',
      USERNAME: 'member',
      USERDOMAIN: 'EXAMPLE',
      ProgramData: 'C:\\ProgramData',
      ALLUSERSPROFILE: 'C:\\ProgramData',
      HTTP_PROXY: 'http://proxy.local:3128',
      HTTPS_PROXY: 'https://proxy.local:8443',
      NO_PROXY: 'localhost, .internal, ::1',
      NODE_EXTRA_CA_CERTS: certificate,
      NODE_OPTIONS: '--require=evil',
      ANTHROPIC_API_KEY: 'fixture-secret',
      CAT_CAFE_CALLBACK_TOKEN: 'fixture-secret',
    },
    { platform: 'win32', home: 'C:\\Users\\session\\agent-launch-1', authorized: true },
  );
  assert.deepEqual(allowed, {
    HOMEDRIVE: 'C:',
    HOMEPATH: '\\Users\\session\\agent-launch-1',
    USERNAME: 'member',
    USERDOMAIN: 'EXAMPLE',
    ProgramData: 'C:\\ProgramData',
    ALLUSERSPROFILE: 'C:\\ProgramData',
    HTTP_PROXY: 'http://proxy.local:3128',
    HTTPS_PROXY: 'https://proxy.local:8443',
    NO_PROXY: 'localhost,.internal,::1',
    NODE_EXTRA_CA_CERTS: certificate,
  });
  // The real private profile never crosses the boundary: only the launch home is projected.
  assert.equal(allowed.HOMEPATH, '\\Users\\session\\agent-launch-1');
  assert.equal('HOME' in allowed, false);
  assert.equal('USERPROFILE' in allowed, false);
  assert.equal('APPDATA' in allowed, false);
  assert.equal('NODE_OPTIONS' in allowed, false);
  assert.equal('ANTHROPIC_API_KEY' in allowed, false);
  assert.equal('CAT_CAFE_CALLBACK_TOKEN' in allowed, false);

  assert.deepEqual(
    readHostNativeEnvironment(
      { USERNAME: 'member', HTTP_PROXY: 'http://proxy.local:3128' },
      { platform: 'win32', home: 'C:\\Users\\session', authorized: false },
    ),
    {},
  );

  assert.deepEqual(
    readHostNativeEnvironment(
      {
        USERNAME: 'member',
        ProgramData: 'C:\\ProgramData',
        HTTP_PROXY: 'http://proxy.local:3128',
        NODE_EXTRA_CA_CERTS: join(root, 'missing.pem'),
      },
      { platform: 'linux', home: '/home/session', authorized: true },
    ),
    { HTTP_PROXY: 'http://proxy.local:3128' },
  );

  for (const proxy of [
    'http://user:password@proxy.local:3128',
    'http://proxy.local:3128/?token=fixture',
    'http://proxy.local:3128/path-token',
    'http://proxy.local:3128/../secret',
    'http://proxy.local:3128/%2e%2e/secret',
    'http://proxy.local:3128/path/..',
    'http://proxy.local:3128#fragment',
    'http://proxy.local:3128.evil\r',
    'http://proxy.local:3128@evil.local',
    'http://proxy.local:0',
    'http://proxy.local:99999',
    'http://proxy..local:3128',
    'ftp://proxy.local:3128',
    'http://proxy.local:3128\\evil',
    'http://proxy.local:3128/\u0007',
  ]) {
    assert.equal(
      readHostNativeEnvironment(
        { HTTP_PROXY: proxy },
        { platform: 'linux', home: '/home/session', authorized: true },
      ).HTTP_PROXY,
      undefined,
      proxy,
    );
  }
  assert.deepEqual(
    readHostNativeEnvironment(
      { HTTP_PROXY: 'http://[::1]:3128', HTTPS_PROXY: 'https://proxy.local' },
      { platform: 'linux', home: '/home/session', authorized: true },
    ),
    { HTTP_PROXY: 'http://[::1]:3128', HTTPS_PROXY: 'https://proxy.local' },
  );
  for (const certificatePath of [
    '\\\\server\\share\\ca.pem',
    '//server/share/ca.pem',
    'relative/ca.pem',
    join(root, 'missing.pem'),
    join(linkedDirectory, 'ca.pem'),
    `${certificate}?query`,
  ]) {
    assert.equal(
      readHostNativeEnvironment(
        { NODE_EXTRA_CA_CERTS: certificatePath },
        { platform: 'win32', home: 'C:\\Users\\session', authorized: true },
      ).NODE_EXTRA_CA_CERTS,
      undefined,
      certificatePath,
    );
  }
  assert.deepEqual(
    readHostNativeEnvironment(
      {
        USERNAME: 'bad\\name',
        USERDOMAIN: 'bad\u0007domain',
        ProgramData: '\\\\server\\share',
        ALLUSERSPROFILE: 'relative',
      },
      { platform: 'win32', home: '\\\\server\\share', authorized: true },
    ),
    {},
  );
});

test(
  'a catalog-admitted native helper receives Windows identity and credential-free network keys',
  { timeout: 60_000, skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'host-env-native-'));
    const workspace = join(root, 'workspace');
    const packageRoot = join(root, 'package');
    const hostHome = join(root, 'host-home');
    await Promise.all([mkdir(workspace), mkdir(packageRoot), mkdir(hostHome)]);
    const certificate = join(root, 'ca.pem');
    await writeFile(certificate, 'fixture certificate');
    await writeFile(join(packageRoot, 'helper.mjs'), `console.log(${ENV_PROBE});`);
    const sessionHome = await createAgentLaunchHome();
    let child: { terminate(): Promise<void> } | undefined;
    t.after(async () => {
      await child?.terminate().catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(sessionHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const names = [
      'HOMEDRIVE',
      'HOMEPATH',
      'USERNAME',
      'USERDOMAIN',
      'ProgramData',
      'ALLUSERSPROFILE',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'NODE_EXTRA_CA_CERTS',
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'S1_2_HOST_SECRET',
    ] as const;
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    Object.assign(process.env, {
      HOMEDRIVE: 'Z:',
      HOMEPATH: '\\Users\\real-private-home',
      USERNAME: 'FixtureUser',
      USERDOMAIN: 'FIXTURE',
      ProgramData: 'C:\\ProgramData',
      ALLUSERSPROFILE: 'C:\\ProgramData',
      HTTP_PROXY: 'http://proxy.fixture:3128',
      HTTPS_PROXY: 'https://proxy.fixture:8443',
      NO_PROXY: 'localhost,.fixture,::1',
      NODE_EXTRA_CA_CERTS: certificate,
      HOME: hostHome,
      USERPROFILE: hostHome,
      APPDATA: hostHome,
      S1_2_HOST_SECRET: 'fixture-secret',
    });
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    const { definition, declaration, entry, authority } = codeagentCliAuthority();
    const declaredPlans = declaration.launchPlan ?? [];
    // The shipped CLI declaration has no requiresNativeProfile flag at all.
    assert.equal(declaredPlans.some(({ requiresNativeProfile }) => requiresNativeProfile === true), false);
    assert.equal(requiresBoundNativeProfile(definition.manifest.pluginId, entry), false);
    const turnPlan = declaredPlans.find(({ id }) => id === 'cli-turn');
    assert.ok(turnPlan);
    const asLaunchPlan = (plan: unknown) => plan as AgentAdapterLaunchPlan;
    // The verified bundled identity, archived digest and startTurn declaration make this reachable.
    assert.equal(admitsNativeProfileHelper(authority, asLaunchPlan(turnPlan)), true);
    for (const id of ['cli-detect', 'cli-catalog', 'cli-turn-read-only', 'local-history-inspect']) {
      const rejected = declaredPlans.find((candidate) => candidate.id === id);
      assert.ok(rejected);
      assert.equal(admitsNativeProfileHelper(authority, asLaunchPlan(rejected)), false, id);
    }
    // A forged digest, a contribution that does not match the bundled declaration and a registered
    // ACP native input never inherit the Host identity projection.
    assert.equal(
      admitsNativeProfileHelper(
        { ...authority, instance: { ...authority.instance, packageDigest: `sha512-${'A'.repeat(86)}==` } },
        asLaunchPlan(turnPlan),
      ),
      false,
    );
    assert.equal(
      admitsNativeProfileHelper(
        { ...authority, entry: { ...entry, carriers: ['app_server'] } },
        asLaunchPlan(turnPlan),
      ),
      false,
    );
    const registeredAcp = {
      ...turnPlan,
      executable: {
        ...turnPlan.executable,
        nativeInput: {
          ...(turnPlan.executable.nativeInput as Record<string, unknown>),
          registeredAcp: { homeEnvironment: 'CODEAGENT_HOME' },
        },
      },
    };
    assert.equal(admitsNativeProfileHelper(authority, asLaunchPlan(registeredAcp)), false);

    // The launch plan mirrors the shipped cli-turn declaration (startTurn, normal, package helper).
    const plan = agentAdapterLaunchPlanSchema.parse({
      id: turnPlan.id,
      action: turnPlan.action,
      mode: turnPlan.mode,
      executable: {
        source: 'packageNode',
        command: 'helper.mjs',
        nativeInput: { command: basename(process.execPath) },
      },
      args: ['turn'],
      cwd: 'workspace',
      transport: 'stdio',
      // A plugin cannot shadow the Host-approved route with its own value.
      env: { HTTP_PROXY: 'http://127.0.0.1:1' },
    });
    const activation = new AbortController();
    const open = createAgentLaunchProcess({
      plans: [plan],
      action: plan.action,
      packageRoot,
      workspace,
      sessionId: 'trusted-native-helper',
      sessionHome,
      nativeProfileAuthority: authority,
      discovery: true,
      activation: activation.signal,
      assertCurrent: async () => {},
      prepareHelperInput: async () => ({ metadata: {} }),
    });
    const launched = await open({ hostSessionId: 'trusted-native-helper', planId: plan.id }, activation.signal);
    child = launched;
    const [result, exits] = await Promise.all([readJson(launched.stdout), Array.fromAsync(launched.exit)]);
    assert.equal(exits[0]?.code, 0);

    const segments = sessionHome.slice(2).split(/[\\/]+/).filter(Boolean);
    assert.equal(result.HOMEDRIVE, sessionHome.slice(0, 2).toUpperCase());
    assert.equal(result.HOMEPATH, `\\${segments.join('\\')}`);
    assert.notEqual(result.HOMEDRIVE, 'Z:');
    assert.notEqual(result.HOMEPATH, '\\Users\\real-private-home');
    assert.equal(result.USERNAME, 'FixtureUser');
    assert.equal(result.USERDOMAIN, 'FIXTURE');
    assert.equal(result.ProgramData, 'C:\\ProgramData');
    assert.equal(result.ALLUSERSPROFILE, 'C:\\ProgramData');
    assert.equal(result.HTTP_PROXY, 'http://proxy.fixture:3128');
    assert.equal(result.HTTPS_PROXY, 'https://proxy.fixture:8443');
    assert.equal(result.NO_PROXY, 'localhost,.fixture,::1');
    assert.equal(result.NODE_EXTRA_CA_CERTS, certificate);
    assert.equal(result.HOME, sessionHome);
    assert.equal(result.USERPROFILE, sessionHome);
    assert.equal(result.APPDATA, sessionHome);
    assert.equal(result.NODE_OPTIONS, null);
    assert.equal(result.S1_2_HOST_SECRET, null);

    // Plugin env cannot import NODE_* controls into the clean environment.
    const injected = agentAdapterLaunchPlanSchema.parse({
      ...plan,
      id: 'forged-native-helper',
      env: { NODE_OPTIONS: '--import=evil' },
    });
    const forged = createAgentLaunchProcess({
      plans: [injected],
      action: injected.action,
      packageRoot,
      workspace,
      sessionId: 'forged-native-helper',
      sessionHome,
      nativeProfileAuthority: authority,
      discovery: true,
      activation: activation.signal,
      assertCurrent: async () => {},
      prepareHelperInput: async () => ({ metadata: {} }),
    });
    await assert.rejects(
      forged({ hostSessionId: 'forged-native-helper', planId: injected.id }, activation.signal),
      /environment overlaps process controls/,
    );
  },
);

test(
  'an isolated discovery probe never receives the private home or Host network policy',
  { timeout: 60_000, skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'host-env-probe-'));
    let child: { terminate(): Promise<void> } | undefined;
    t.after(async () => {
      await child?.terminate().catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const names = [
      'USERNAME',
      'USERDOMAIN',
      'ProgramData',
      'ALLUSERSPROFILE',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'NODE_EXTRA_CA_CERTS',
    ] as const;
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    Object.assign(process.env, {
      USERNAME: 'HostFixtureIdentityNotAProbe',
      USERDOMAIN: 'HOST_FIXTURE_DOMAIN',
      ProgramData: 'C:\\ProgramData',
      ALLUSERSPROFILE: 'C:\\ProgramData',
      HTTP_PROXY: 'http://proxy.fixture:3128',
      HTTPS_PROXY: 'https://proxy.fixture:8443',
      NO_PROXY: 'localhost,.fixture',
      NODE_EXTRA_CA_CERTS: join(root, 'ca.pem'),
    });
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    const plan = agentAdapterLaunchPlanSchema.parse({
      id: 'isolated-probe',
      action: 'detect',
      executable: { source: 'path', command: basename(process.execPath) },
      args: ['-e', `console.log(${ENV_PROBE});`],
      cwd: 'privateHome',
      transport: 'stdio',
    });
    const lifetime = new AbortController();
    const open = createDeclaredReadonlyProcess({
      action: 'detect',
      plan,
      lifetime: lifetime.signal,
      signal: lifetime.signal,
      assertCurrent: async () => {},
    });
    const launched = await open({ planId: plan.id }, lifetime.signal);
    child = launched;
    const [result, exits] = await Promise.all([readJson(launched.stdout), Array.fromAsync(launched.exit)]);
    assert.equal(exits[0]?.code, 0);
    const neutralHome = result.HOME;
    assert.ok(neutralHome);
    assert.match(neutralHome, /clowder-disc-/);
    assert.notEqual(neutralHome, 'Z:\\Users\\real-private-home');
    assert.equal(result.USERPROFILE, neutralHome);
    // Windows injects the token profile unless the probe projects its neutral home explicitly.
    assert.equal(result.HOMEDRIVE, neutralHome.slice(0, 2).toUpperCase());
    const neutralSegments = neutralHome.slice(2).split(/[\\/]+/).filter(Boolean);
    assert.equal(result.HOMEPATH, `\\${neutralSegments.join('\\')}`);
    assert.notEqual(result.HOMEPATH, '\\Users\\real-private-home');
    assert.notEqual(result.USERNAME, 'HostFixtureIdentityNotAProbe');
    assert.notEqual(result.USERDOMAIN, 'HOST_FIXTURE_DOMAIN');
    assert.equal(result.ProgramData, null);
    assert.equal(result.ALLUSERSPROFILE, null);
    assert.equal(result.HTTP_PROXY, null);
    assert.equal(result.HTTPS_PROXY, null);
    assert.equal(result.NO_PROXY, null);
    assert.equal(result.NODE_EXTRA_CA_CERTS, null);
    assert.equal(result.NODE_OPTIONS, null);
    assert.equal(result.S1_2_HOST_SECRET, null);
  },
);
