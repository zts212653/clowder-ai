import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { buildWindowsStatus, resolveWindowsStatusPorts } from './lib/platform-status.mjs';

const ROOT = resolve(process.cwd());
const localRequire = createRequire(import.meta.url);
const BUILD_CHILD_ENV_INHERITED_CWD_EXCEPTIONS = [];

function resolvePackageBin(packageName) {
  const pkgPath = localRequire.resolve(`${packageName}/package.json`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[packageName];
  assert.equal(typeof bin, 'string', `${packageName} package.json must declare a bin entry`);
  return resolve(dirname(pkgPath), bin);
}

function createSandbox(envFile = '') {
  const dir = mkdtempSync(join(tmpdir(), 'cc-start-dev-profile-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'packages/shared/src'), { recursive: true });
  for (const relative of [
    'scripts/read-deployment-default.mjs',
    'packages/shared/src/deployment-defaults.ts',
    'packages/shared/src/deployment-profiles.json',
  ]) {
    cpSync(join(ROOT, relative), join(dir, relative));
  }
  mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
  cpSync(resolve(ROOT, 'scripts/start-dev.sh'), join(dir, 'scripts', 'start-dev.sh'));
  cpSync(resolve(ROOT, 'scripts/lib/node-runtime-guard.sh'), join(dir, 'scripts/lib', 'node-runtime-guard.sh'));
  cpSync(resolve(ROOT, 'scripts/lib/redis-rdb-first.sh'), join(dir, 'scripts/lib', 'redis-rdb-first.sh'));

  const downloadOverrides = resolve(ROOT, 'scripts/download-source-overrides.sh');
  if (existsSync(downloadOverrides)) {
    cpSync(downloadOverrides, join(dir, 'scripts', 'download-source-overrides.sh'));
  }

  if (envFile) {
    writeFileSync(join(dir, '.env'), envFile, 'utf8');
  }

  return dir;
}

function listTypeScriptFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? listTypeScriptFiles(path) : entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}

function hasWorkingDirectoryOption(call) {
  const options = call.arguments[1];
  return (
    options !== undefined &&
    ts.isObjectLiteralExpression(options) &&
    options.properties.some(
      (property) =>
        (ts.isShorthandPropertyAssignment(property) && property.name.text === 'workingDirectory') ||
        (ts.isPropertyAssignment(property) &&
          ((ts.isIdentifier(property.name) && property.name.text === 'workingDirectory') ||
            (ts.isStringLiteral(property.name) && property.name.text === 'workingDirectory'))),
    )
  );
}

function collectBuildChildEnvCallsMissingWorkingDirectory() {
  const sourceRoot = resolve(ROOT, 'packages/api/src');
  const findings = [];

  for (const path of listTypeScriptFiles(sourceRoot)) {
    const source = readFileSync(path, 'utf8');
    const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    function visit(node) {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'buildChildEnv' &&
        !hasWorkingDirectoryOption(node)
      ) {
        findings.push(`${relative(ROOT, path).replaceAll('\\', '/')}::${node.getText(sourceFile)}`);
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return findings.sort();
}

// Fixture commands must preserve the supplied environment and avoid host login/logout hooks.
function runSourceOnly({ sandboxDir, env = {}, extraArgs = [], commands }) {
  const command = (
    commands ?? [
      `source scripts/start-dev.sh --source-only ${extraArgs.join(' ')}`,
      'printf "PROFILE=%s\\nASR=%s\\nPROXY=%s\\nTTS=%s\\nLLM=%s\\nEMBED=%s\\nTTL=%s\\nREDIS_PROFILE=%s\\n" "$PROFILE" "$ASR_ENABLED" "$ANTHROPIC_PROXY_ENABLED" "$TTS_ENABLED" "$LLM_POSTPROCESS_ENABLED" "${EMBED_ENABLED:-}" "$MESSAGE_TTL_SECONDS" "$REDIS_PROFILE"',
    ]
  ).join('; ');

  return spawnSync('bash', ['-c', command], {
    cwd: sandboxDir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TERM: process.env.TERM ?? 'xterm-256color',
      ...env,
    },
    encoding: 'utf8',
  });
}

function runApiLaunchCommand({ sandboxDir, env = {}, extraArgs = [] }) {
  const command = [
    `source scripts/start-dev.sh --source-only ${extraArgs.join(' ')}`,
    'printf "%s\\n" "$(api_launch_command)"',
  ].join('; ');

  return spawnSync('bash', ['-c', command], {
    cwd: sandboxDir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TERM: process.env.TERM ?? 'xterm-256color',
      ...env,
    },
    encoding: 'utf8',
  });
}

function shellFailureDetails(result) {
  return `shell exit=${result.status}, signal=${result.signal ?? 'none'}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
}

describe('start-dev strict profile isolation', () => {
  it('renders the startup banner from the same selected deployment artifact', () => {
    const sandboxDir = createSandbox();
    try {
      const file = join(sandboxDir, 'packages/shared/src/deployment-profiles.json');
      const input = JSON.parse(readFileSync(file, 'utf8'));
      input.profiles[input.activeProfile].brand.displayName = 'Startup Fixture Écran';
      writeFileSync(file, JSON.stringify(input));
      const result = runSourceOnly({ sandboxDir, extraArgs: ['--memory'] });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.ok(result.stdout.startsWith('🐱 Startup Fixture Écran 启动\n'), result.stdout);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('reads unprofiled startup defaults instead of a second shell definition', () => {
    const sandboxDir = createSandbox();
    try {
      const file = join(sandboxDir, 'packages/shared/src/deployment-profiles.json');
      const input = JSON.parse(readFileSync(file, 'utf8'));
      input.startupProfiles.unprofiled = structuredClone(input.startupProfiles.dev);
      input.startupProfiles.unprofiled.common.ANTHROPIC_PROXY_ENABLED = '1';
      input.startupProfiles.unprofiled.common.REDIS_PROFILE = 'opensource';
      writeFileSync(file, JSON.stringify(input));
      const commands =
        'source scripts/start-dev.sh --source-only --memory >/dev/null && trap - EXIT INT TERM && printf "%s/%s" "$ANTHROPIC_PROXY_ENABLED" "$REDIS_PROFILE"';
      const result = spawnSync('bash', ['-c', commands], {
        cwd: sandboxDir,
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.equal(result.stdout, '1/opensource');
      const overridden = spawnSync('bash', ['-c', commands], {
        cwd: sandboxDir,
        env: { PATH: process.env.PATH, ANTHROPIC_PROXY_ENABLED: '0', REDIS_PROFILE: 'dev' },
        encoding: 'utf8',
      });
      assert.equal(overridden.status, 0, shellFailureDetails(overridden));
      assert.equal(overridden.stdout, '0/dev');
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('reads synthetic startup switches from the deployment artifact while preserving explicit overrides', () => {
    const sandboxDir = createSandbox();
    try {
      const file = join(sandboxDir, 'packages/shared/src/deployment-profiles.json');
      const input = JSON.parse(readFileSync(file, 'utf8'));
      input.startupProfiles = {
        dev: {
          common: {
            ANTHROPIC_PROXY_ENABLED: '0',
            ASR_ENABLED: '1',
            TTS_ENABLED: '0',
            LLM_POSTPROCESS_ENABLED: '0',
            MESSAGE_TTL_SECONDS: '0',
            THREAD_TTL_SECONDS: '0',
            TASK_TTL_SECONDS: '0',
            SUMMARY_TTL_SECONDS: '0',
            REDIS_PROFILE: 'opensource',
          },
          posix: { AUDIO_SERVICE_ENABLED: '0' },
          win32: { ASR_ENABLED: '0' },
        },
      };
      writeFileSync(file, JSON.stringify(input));
      const commands = [
        'source scripts/start-dev.sh --source-only --profile=dev',
        'printf "PROXY=%s\\nREDIS_PROFILE=%s\\nAPI_ASR=%s\\n" "$ANTHROPIC_PROXY_ENABLED" "$REDIS_PROFILE" "$CAT_CAFE_SERVICE_ASR_ENABLED"',
      ];
      let result = runSourceOnly({ sandboxDir, commands });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROXY=0\nREDIS_PROFILE=opensource\nAPI_ASR=\n/);
      result = runSourceOnly({ sandboxDir, commands, env: { ANTHROPIC_PROXY_ENABLED: '1', ASR_ENABLED: '0' } });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROXY=1\nREDIS_PROFILE=opensource\nAPI_ASR=0/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });
  it('reuses wrapper-verified production artifacts without changing user start arguments', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runSourceOnly({
        sandboxDir,
        env: {
          CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED: '1',
          CAT_CAFE_DEPLOYMENT_ID: 'runtime',
          CAT_CAFE_RUNTIME_ROOT: sandboxDir,
        },
        commands: [
          'source scripts/start-dev.sh --source-only --prod-web',
          'reuse_verified_runtime_artifacts',
          'printf "QUICK=%s\\n" "$QUICK_MODE"',
        ],
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /QUICK=true/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('waits for HTTP readiness after port listen before reporting startup complete', () => {
    const sandboxDir = createSandbox();
    const callsPath = join(sandboxDir, 'ready-calls');
    try {
      const result = runSourceOnly({
        sandboxDir,
        commands: [
          'source scripts/start-dev.sh --source-only --quick',
          `curl() { local n=0; [ ! -f '${callsPath}' ] || n=$(cat '${callsPath}'); n=$((n+1)); printf '%s' "$n" > '${callsPath}'; [ "$n" -lt 2 ] && printf 503 || printf 200; }`,
          'sleep() { :; }',
          'wait_for_api_readiness 3102 "$$" 5',
        ],
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.equal(readFileSync(callsPath, 'utf8'), '2', '503 must not count as ready');
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('ignores inherited shell env for profile-controlled vars when strict mode is on', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runSourceOnly({
        sandboxDir,
        env: {
          CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1',
          ANTHROPIC_PROXY_ENABLED: '1',
          ASR_ENABLED: '1',
          TTS_ENABLED: '1',
          LLM_POSTPROCESS_ENABLED: '1',
          EMBED_ENABLED: '1',
          MESSAGE_TTL_SECONDS: '0',
          THREAD_TTL_SECONDS: '0',
          TASK_TTL_SECONDS: '0',
          SUMMARY_TTL_SECONDS: '0',
          REDIS_PROFILE: 'dev',
        },
        extraArgs: ['--', '--profile=opensource'],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROFILE=opensource/);
      assert.match(result.stdout, /ASR=0/);
      assert.match(result.stdout, /PROXY=0/);
      assert.match(result.stdout, /TTS=0/);
      assert.match(result.stdout, /LLM=0/);
      assert.match(result.stdout, /EMBED=0/);
      assert.match(result.stdout, /TTL=0/);
      assert.match(result.stdout, /REDIS_PROFILE=opensource/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('production profile has TTL=0 and shares redis-opensource instance', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runSourceOnly({
        sandboxDir,
        env: {
          CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1',
        },
        extraArgs: ['--', '--profile=production'],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROFILE=production/);
      assert.match(result.stdout, /ASR=0/);
      assert.match(result.stdout, /PROXY=0/);
      assert.match(result.stdout, /TTL=0/);
      assert.match(result.stdout, /REDIS_PROFILE=opensource/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('still allows non-sidecar .env overrides after strict sanitize', () => {
    const sandboxDir = createSandbox('ASR_ENABLED=1\nMESSAGE_TTL_SECONDS=123\nREDIS_PROFILE=custom\n');
    try {
      const result = runSourceOnly({
        sandboxDir,
        env: {
          CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1',
          ANTHROPIC_PROXY_ENABLED: '1',
          ASR_ENABLED: '1',
          EMBED_ENABLED: '1',
          MESSAGE_TTL_SECONDS: '0',
          REDIS_PROFILE: 'dev',
        },
        extraArgs: ['--', '--profile=opensource'],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROFILE=opensource/);
      assert.match(result.stdout, /ASR=0/);
      assert.match(result.stdout, /EMBED=0/);
      assert.match(result.stdout, /TTL=123/);
      assert.match(result.stdout, /REDIS_PROFILE=custom/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('preserves explicit .env sidecar flags for API lifecycle without enabling legacy direct spawn', () => {
    const sandboxDir = createSandbox('ASR_ENABLED=1\nTTS_ENABLED=1\nWHISPER_PORT=19976\n');
    try {
      const command = [
        'source scripts/start-dev.sh --source-only -- --profile=opensource',
        'printf "ASR=%s\\nTTS=%s\\nLEGACY_ASR=%s\\nLEGACY_TTS=%s\\n" "$ASR_ENABLED" "$TTS_ENABLED" "${CAT_CAFE_SERVICE_ASR_ENABLED:-}" "${CAT_CAFE_SERVICE_TTS_ENABLED:-}"',
      ].join('; ');
      const result = spawnSync('bash', ['-c', command], {
        cwd: sandboxDir,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          TERM: process.env.TERM ?? 'xterm-256color',
          CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1',
        },
        encoding: 'utf8',
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /ASR=0/);
      assert.match(result.stdout, /TTS=0/);
      assert.match(result.stdout, /LEGACY_ASR=1/);
      assert.match(result.stdout, /LEGACY_TTS=1/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('does NOT derive EMBED_ENABLED from EMBED_MODE (sidecar lifecycle owned by API startup reconciler)', () => {
    // EMBED_MODE only controls the API in-process embedding mode (off/shadow/on).
    // Sidecar startup is no longer triggered by EMBED_MODE; the API spawns
    // sidecars via /api/services/embedding-model/start based on
    // .cat-cafe/services.json (embedding-model.enabled).
    const sandboxDir = createSandbox('EMBED_MODE=on\n');
    try {
      const result = runSourceOnly({
        sandboxDir,
        env: {
          CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1',
        },
        extraArgs: ['--', '--profile=opensource'],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROFILE=opensource/);
      assert.match(result.stdout, /EMBED=0/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('bridges .env EMBED_ENABLED=1 to CAT_CAFE_SERVICE_EMBED_ENABLED for API lifecycle', () => {
    // When .env sets EMBED_ENABLED=1, the script must export
    // CAT_CAFE_SERVICE_EMBED_ENABLED=1 so the API startup reconciler knows to
    // launch the embedding sidecar.  A previous bug (d93b109d8) wrote the
    // source tag as "env/.env override" instead of ".env override", causing
    // preserve_explicit_service_flag_for_api() to skip the bridge.
    const sandboxDir = createSandbox('EMBED_ENABLED=1\n');
    try {
      const command = [
        'source scripts/start-dev.sh --source-only',
        'printf "SERVICE_EMBED=%s\\n" "${CAT_CAFE_SERVICE_EMBED_ENABLED:-unset}"',
      ].join('; ');
      const result = spawnSync('bash', ['-c', command], {
        cwd: sandboxDir,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          TERM: process.env.TERM ?? 'xterm-256color',
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(
        result.stdout,
        /SERVICE_EMBED=1/,
        'EMBED_ENABLED=1 in .env must bridge to CAT_CAFE_SERVICE_EMBED_ENABLED=1',
      );
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('respects explicit EMBED_ENABLED=0 override even when EMBED_MODE=on', () => {
    const sandboxDir = createSandbox('EMBED_MODE=on\nEMBED_ENABLED=0\n');
    try {
      const result = runSourceOnly({
        sandboxDir,
        env: {
          CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1',
        },
        extraArgs: ['--', '--profile=opensource'],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /PROFILE=opensource/);
      assert.match(result.stdout, /EMBED=0/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('marks default dev API launches with NODE_ENV=development for child process semantics', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runApiLaunchCommand({ sandboxDir });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /NODE_ENV=development/, result.stdout);
      assert.match(result.stdout, /pnpm run dev/, result.stdout);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('keeps API dev watcher away from build artifacts', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'packages/api/package.json'), 'utf8'));
    const devScript = pkg.scripts.dev;
    const supervisor = readFileSync(resolve(ROOT, 'packages/api/scripts/dev-supervisor.mjs'), 'utf8');

    assert.match(devScript, /(?:^| && )node scripts\/dev-supervisor\.mjs$/);
    assert.match(supervisor, /'watch'/);
    assert.match(supervisor, /'--exclude',\s*'dist\/\*\*'/);
    assert.match(supervisor, /'--exclude',\s*'\.\.\/shared\/dist\/\*\*'/);
    assert.match(supervisor, /'src\/index\.ts'/);

    const help = spawnSync(process.execPath, [resolvePackageBin('tsx'), 'watch', '--help'], {
      cwd: resolve(ROOT, 'packages/api'),
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: '',
      },
    });
    assert.equal(help.status, 0, help.error?.message || help.stderr || help.stdout);
    const helpText = `${help.stdout}\n${help.stderr}`;
    assert.match(helpText, /--exclude <string>/);
    assert.match(helpText, /--ignore <string>.*Deprecated: use --exclude/);
  });

  it('marks opensource profile API launches WITHOUT --prod-web as NODE_ENV=development (dev:direct path)', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runApiLaunchCommand({
        sandboxDir,
        env: { CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1' },
        extraArgs: ['--', '--profile=opensource'],
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /NODE_ENV=development/, result.stdout);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('marks --prod-web + --profile=opensource API launches as NODE_ENV=production (runtime/start:direct path)', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runApiLaunchCommand({
        sandboxDir,
        env: { CAT_CAFE_STRICT_PROFILE_DEFAULTS: '1' },
        extraArgs: ['--prod-web', '--', '--profile=opensource'],
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /NODE_ENV=production/, result.stdout);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('runs --prod-web API launches without the dev watcher even when no env wrapper injects it', () => {
    const sandboxDir = createSandbox();
    try {
      const result = runApiLaunchCommand({
        sandboxDir,
        extraArgs: ['--prod-web'],
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /pnpm run start/, result.stdout);
      assert.doesNotMatch(result.stdout, /pnpm run dev/, result.stdout);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });
});

describe('cross-platform pnpm-start profile propagation (#421)', () => {
  it('package.json scripts.start routes through start-entry.mjs', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    assert.match(pkg.scripts.start, /start-entry\.mjs start\b/, 'pnpm start must route through start-entry.mjs');
  });

  it('package.json scripts.start:status routes through start-entry.mjs for Windows pnpm shells', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));

    assert.match(
      pkg.scripts['start:status'],
      /start-entry\.mjs status\b/,
      'pnpm start:status must not invoke ./scripts/start-dev.sh directly',
    );
  });

  it('start-dev wires F247 cloud supporting services through optional helper stage', () => {
    const source = readFileSync(resolve(ROOT, 'scripts/start-dev.sh'), 'utf8');
    const mainSource = source.slice(source.indexOf('\nmain() {'));
    const apiReadyIndex = mainSource.indexOf(
      'wait_for_port_or_exit "$API_PORT" "API Server" "$API_PID" "${API_WAIT_TIMEOUT:-120}"',
    );
    const cloudStartIndex = mainSource.indexOf('\n    maybe_start_f247_cloud_services');

    assert.match(source, /f247-cloud-services\.mjs/);
    assert.match(source, /start --optional/);
    assert.match(source, /CAT_CAFE_F247_CLOUD_AUTOSTART/);
    assert.match(source, /start --optional --owner-file=/);
    assert.match(source, /stop-owned --owner-file=/);
    assert.ok(apiReadyIndex >= 0, 'API readiness wait must remain discoverable');
    assert.ok(
      cloudStartIndex > apiReadyIndex,
      'F247 cloud autostart must run only after the API-dependent principal probe can reach a ready API',
    );
  });

  it('registers exact worktree Redis ownership before launching services and releases it on cleanup', () => {
    const source = readFileSync(resolve(ROOT, 'scripts/start-dev.sh'), 'utf8');
    const mainSource = source.slice(source.indexOf('\nmain() {'));
    const setupIndex = mainSource.indexOf('\n    setup_storage');
    const registerIndex = mainSource.indexOf('\n    register_redis_dev_lease');
    const cleanupSource = source.slice(source.indexOf('\ncleanup() {'), source.indexOf('\ntrap cleanup EXIT'));

    assert.ok(setupIndex >= 0, 'storage setup must remain discoverable');
    assert.ok(registerIndex > setupIndex, 'worktree Redis ownership must be registered after Redis is healthy');
    assert.match(source, /register-dev --port "\$REDIS_PORT" --redis-pid "\$redis_pid"/);
    assert.match(source, /--data-dir "\$REDIS_DATA_DIR"/);
    assert.match(source, /--owner-pid "\$\$" --project-root "\$PROJECT_DIR"/);
    assert.match(
      source,
      /case "\$DAEMON_DEPLOYMENT_ID" in\s+runtime\|alpha\) return 0/s,
      'runtime and Alpha deployments must remain outside the worktree dev lease namespace',
    );
    assert.match(cleanupSource, /remove_redis_dev_lease/);
  });

  it('contains an optional F247 helper process failure inside the cloud capability boundary', () => {
    const sandboxDir = createSandbox();
    writeFileSync(join(sandboxDir, 'scripts', 'f247-cloud-services.mjs'), '', 'utf8');
    try {
      const result = runSourceOnly({
        sandboxDir,
        commands: [
          'source scripts/start-dev.sh --source-only',
          'node() { return 17; }',
          'maybe_start_f247_cloud_services',
          'printf "CONTINUED=1\\nOWNER=%s\\n" "${F247_CLOUD_OWNER_FILE:-empty}"',
        ],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /CONTINUED=1/);
      assert.match(result.stdout, /OWNER=empty/);
      assert.match(result.stdout, /F247 cloud supporting services degraded/i);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('runs the F247 recovery monitor as a managed job only from the official runtime', () => {
    const sandboxDir = createSandbox();
    writeFileSync(join(sandboxDir, 'scripts', 'f247-cloud-services.mjs'), '', 'utf8');
    try {
      const result = runSourceOnly({
        sandboxDir,
        commands: [
          'source scripts/start-dev.sh --source-only',
          'is_official_runtime_data_owner() { [ "$F247_TEST_OFFICIAL" = "yes" ]; }',
          'node() { printf "%s\\n" "$2" >> launches; }',
          'F247_TEST_OFFICIAL=no maybe_start_f247_cloud_services',
          'printf "WORKTREE=%s\\n" "$(paste -sd, launches)"',
          'rm launches',
          'F247_TEST_OFFICIAL=yes maybe_start_f247_cloud_services',
          'wait',
          'printf "RUNTIME=%s\\nMANAGED=%s\\n" "$(paste -sd, launches)" "${#MANAGED_PIDS[@]}"',
        ],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /WORKTREE=start\n/);
      assert.match(result.stdout, /RUNTIME=start,watch\nMANAGED=1\n/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('exports the persisted edge interface to the F247 boot helper', () => {
    const sandboxDir = createSandbox();
    writeFileSync(join(sandboxDir, '.env.local'), 'CAT_CAFE_CLOUDFLARED_EDGE_INTERFACE=en0\n');
    writeFileSync(join(sandboxDir, 'scripts', 'f247-cloud-services.mjs'), '', 'utf8');
    try {
      const result = runSourceOnly({
        sandboxDir,
        commands: [
          'source scripts/start-dev.sh --source-only',
          'node() { printenv CAT_CAFE_CLOUDFLARED_EDGE_INTERFACE; }',
          'maybe_start_f247_cloud_services',
        ],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /^en0$/m);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('reports live F247 degradation without changing daemon status semantics', () => {
    const sandboxDir = createSandbox();
    writeFileSync(join(sandboxDir, 'scripts', 'f247-cloud-services.mjs'), '', 'utf8');
    try {
      const result = runSourceOnly({
        sandboxDir,
        commands: [
          'source scripts/start-dev.sh --source-only',
          'node() { printf "%s\\n" "$*" > node-args; return 1; }',
          'print_f247_cloud_status_summary',
          'printf "NODE_ARGS=%s\\n" "$(cat node-args)"',
          'printf "RESULT=%s\\n" "$?"',
        ],
      });

      assert.equal(result.status, 0, shellFailureDetails(result));
      assert.match(result.stdout, /F247 cloud: degraded/i);
      assert.match(result.stdout, /NODE_ARGS=.*status --summary/);
      assert.match(result.stdout, /RESULT=0/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('startup entrypoints no longer project a retired connector gateway capability', () => {
    for (const path of [
      'start-entry.mjs',
      'start-dev.sh',
      'runtime-worktree.sh',
      'start-windows.ps1',
      'review-start.sh',
    ]) {
      const source = readFileSync(resolve(ROOT, 'scripts', path), 'utf8');
      assert.doesNotMatch(source, /CONNECTOR_GATEWAY_AUTOSTART|connectorGatewayAutostart/, path);
    }
  });

  it('does not advertise connector lifecycle authority through the .env template', () => {
    const envExample = readFileSync(resolve(ROOT, '.env.example'), 'utf8');

    assert.doesNotMatch(envExample, /^\s*#?\s*CONNECTOR_GATEWAY_AUTOSTART=/m);
  });

  it('runtime-only lifecycle capabilities are stripped from agent and terminal shells', () => {
    const acpClient = readFileSync(
      resolve(ROOT, 'packages/api/src/domains/cats/services/agents/providers/acp/AcpClient.ts'),
      'utf8',
    );
    const acpHttpClient = readFileSync(
      resolve(ROOT, 'packages/api/src/domains/cats/services/agents/providers/acp/AcpHttpStreamClient.ts'),
      'utf8',
    );
    const runtimeOnlyEnv = readFileSync(resolve(ROOT, 'packages/api/src/utils/runtime-only-env.ts'), 'utf8');

    // Official AGY profiles may also opt out of inheriting the parent env (#5792); stripping still applies.
    const scopedChildEnv =
      /buildChildEnv\(this\.config\.env, \{\s*workingDirectory: this\.config\.cwd,?\s*(?:inheritParentEnv: this\.config\.inheritParentEnv,?\s*)?\}\)/;
    assert.match(acpClient, scopedChildEnv);
    assert.match(acpHttpClient, scopedChildEnv);
    // One list, owned by one module…
    assert.match(
      runtimeOnlyEnv,
      /export const RUNTIME_ONLY_LIFECYCLE_ENV_KEYS = \[\s*'CONNECTOR_GATEWAY_AUTOSTART',\s*'CAT_CAFE_PROVISION_GLOBAL_SIDECAR',\s*'CAT_CAFE_RUNTIME_ARTIFACTS_VERIFIED',\s*'CAT_CAFE_ALPHA_COORDINATES',?\s*\] as const;/,
    );
    // …consumed by every spawn path that runs cat-authored commands, never re-copied.
    for (const consumer of [
      'packages/api/src/domains/terminal/tmux-gateway.ts',
      'packages/api/src/utils/cli-spawn.ts',
      'packages/api/src/infrastructure/managed-runner/managed-runner-environment.ts',
    ]) {
      const source = readFileSync(resolve(ROOT, consumer), 'utf8');
      assert.match(
        source,
        /import \{ RUNTIME_ONLY_LIFECYCLE_ENV_KEYS \} from '[./]+(utils\/)?runtime-only-env\.js';/,
        `${consumer} must consume the shared runtime-only list`,
      );
      assert.doesNotMatch(source, /'CONNECTOR_GATEWAY_AUTOSTART'|'CAT_CAFE_PROVISION_GLOBAL_SIDECAR'/, consumer);
    }
  });

  it('requires every buildChildEnv caller to declare its intended working directory or a narrow exception', () => {
    assert.deepEqual(
      collectBuildChildEnvCallsMissingWorkingDirectory(),
      BUILD_CHILD_ENV_INHERITED_CWD_EXCEPTIONS,
      'new buildChildEnv callers must pass workingDirectory so child PWD/INIT_CWD cannot drift from spawn cwd',
    );
  });

  it('Windows status succeeds only when required API and web PID files are running', () => {
    const sandboxDir = mkdtempSync(join(tmpdir(), 'cc-windows-status-'));
    try {
      const { apiPort, webPort } = resolveWindowsStatusPorts({ projectRoot: sandboxDir, env: {} });
      const runDir = join(sandboxDir, '.cat-cafe', 'run', 'windows');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, `api-${apiPort}.pid`), '41\n');
      writeFileSync(join(runDir, `web-${webPort}.pid`), '42\n');
      writeFileSync(join(runDir, 'embed-9878.pid'), '999\n');

      const result = buildWindowsStatus({
        projectRoot: sandboxDir,
        env: {},
        pidIsRunning: (pid) => new Set([41, 42]).has(pid),
      });

      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.lines, [
        'Clowder AI Windows status',
        `  api-${apiPort}: running (PID: 41)`,
        `  web-${webPort}: running (PID: 42)`,
      ]);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('Windows status fails when optional or stale PID files exist but a required service is missing', () => {
    const sandboxDir = mkdtempSync(join(tmpdir(), 'cc-windows-status-'));
    try {
      const { apiPort, webPort } = resolveWindowsStatusPorts({ projectRoot: sandboxDir, env: {} });
      const runDir = join(sandboxDir, '.cat-cafe', 'run', 'windows');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, `api-${apiPort}.pid`), '41\n');
      writeFileSync(join(runDir, 'embed-9878.pid'), '999\n');

      const result = buildWindowsStatus({
        projectRoot: sandboxDir,
        env: {},
        pidIsRunning: (pid) => new Set([41, 999]).has(pid),
      });

      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.lines, [
        'Clowder AI Windows status',
        `  api-${apiPort}: running (PID: 41)`,
        `  web-${webPort}: not running (missing PID file)`,
      ]);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('Windows status reads active ports from .env before falling back to home defaults', () => {
    const sandboxDir = mkdtempSync(join(tmpdir(), 'cc-windows-status-'));
    try {
      writeFileSync(join(sandboxDir, '.env'), 'API_SERVER_PORT=3112\nFRONTEND_PORT=3111\n');
      const runDir = join(sandboxDir, '.cat-cafe', 'run', 'windows');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'api-3112.pid'), '51\n');
      writeFileSync(join(runDir, 'web-3111.pid'), '52\n');

      const result = buildWindowsStatus({
        projectRoot: sandboxDir,
        env: {},
        pidIsRunning: (pid) => new Set([51, 52]).has(pid),
      });

      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.lines, [
        'Clowder AI Windows status',
        '  api-3112: running (PID: 51)',
        '  web-3111: running (PID: 52)',
      ]);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('start-entry.mjs sets CAT_CAFE_PROFILE and CAT_CAFE_STRICT_PROFILE_DEFAULTS for Windows when --profile is present', () => {
    const source = readFileSync(resolve(ROOT, 'scripts/start-entry.mjs'), 'utf8');

    assert.ok(
      source.includes('childEnv.CAT_CAFE_PROFILE = profileName'),
      'Windows path must set CAT_CAFE_PROFILE from --profile arg',
    );
    assert.ok(
      source.includes("childEnv.CAT_CAFE_STRICT_PROFILE_DEFAULTS = '1'"),
      'Windows path must set CAT_CAFE_STRICT_PROFILE_DEFAULTS=1 when profile is present',
    );

    assert.ok(source.includes('env: childEnv'), 'Windows spawn must use childEnv (which contains profile env vars)');
  });

  it('start-entry.mjs marks Unix runtime-worktree starts as no-watch before dispatch', () => {
    const source = readFileSync(resolve(ROOT, 'scripts/start-entry.mjs'), 'utf8');
    const unixDispatchStart = source.indexOf('// Unix: dispatch based on mode');
    const runtimeStartBlock = source.slice(
      source.indexOf("mode === 'start'", unixDispatchStart),
      source.indexOf("} else if (mode === 'start:direct'", unixDispatchStart),
    );

    assert.match(
      runtimeStartBlock,
      /CAT_CAFE_DIRECT_NO_WATCH:\s*'1'/,
      'pnpm start must mark runtime-worktree startup as no-watch before dispatching',
    );
  });

  it('legacy restart environment cannot bypass foreign process ownership', () => {
    const sandboxDir = createSandbox();
    try {
      const script = `
source "$1" --source-only >/dev/null
pid_cwd() { printf '%s\\n' /tmp/foreign-runtime-owner; }
CAT_CAFE_RUNTIME_RESTART_OK=1
guard_fn=guard_port_kill_ownership
"$guard_fn" 39876 API 424242
`;
      const result = spawnSync('bash', ['-c', script, '_', join(sandboxDir, 'scripts', 'start-dev.sh')], {
        cwd: sandboxDir,
        encoding: 'utf8',
        env: { ...process.env, API_SERVER_PORT: '39876', FRONTEND_PORT: '39875', PREVIEW_GATEWAY_PORT: '0' },
      });

      assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(`${result.stdout}\n${result.stderr}`, /cross worktree|跨 worktree/i);
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /继续强制释放/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('legacy restart environment cannot bypass an unreadable process owner', () => {
    const sandboxDir = createSandbox();
    try {
      const script = `
source "$1" --source-only >/dev/null
pid_cwd() { return 1; }
CAT_CAFE_RUNTIME_RESTART_OK=1
guard_fn=guard_port_kill_ownership
"$guard_fn" 39876 API 424242
`;
      const result = spawnSync('bash', ['-c', script, '_', join(sandboxDir, 'scripts', 'start-dev.sh')], {
        cwd: sandboxDir,
        encoding: 'utf8',
        env: { ...process.env, API_SERVER_PORT: '39876', FRONTEND_PORT: '39875', PREVIEW_GATEWAY_PORT: '0' },
      });

      assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(`${result.stdout}\n${result.stderr}`, /unknown-cwd/);
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /继续强制释放/);
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('start-windows.ps1 clears inherited profile vars when strict mode is on', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.ok(
      ps1.includes('CAT_CAFE_STRICT_PROFILE_DEFAULTS'),
      'start-windows.ps1 must check CAT_CAFE_STRICT_PROFILE_DEFAULTS for strict mode',
    );

    for (const v of [
      'ANTHROPIC_PROXY_ENABLED',
      'ASR_ENABLED',
      'TTS_ENABLED',
      'LLM_POSTPROCESS_ENABLED',
      'REDIS_PROFILE',
    ]) {
      assert.ok(ps1.includes(v), `start-windows.ps1 must reference profile var ${v}`);
    }
  });

  it('start-windows.ps1 applies profile defaults matching start-dev.sh opensource profile', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.ok(
      ps1.includes('--startup-profile $startupProfile win32'),
      'Windows must consume the source startup artifact',
    );
    for (const profile of ['dev', 'production', 'opensource']) {
      const result = spawnSync(
        process.execPath,
        ['scripts/read-deployment-default.mjs', '--startup-profile', profile, 'win32'],
        { cwd: ROOT, encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
      const defaults = JSON.parse(result.stdout);
      assert.equal(defaults.ANTHROPIC_PROXY_ENABLED, profile === 'dev' ? '1' : '0');
      assert.equal(defaults.ASR_ENABLED, profile === 'dev' ? '1' : '0');
      assert.equal(defaults.TTS_ENABLED, profile === 'dev' ? '1' : '0');
      assert.equal(defaults.LLM_POSTPROCESS_ENABLED, profile === 'dev' ? '1' : '0');
      for (const key of ['MESSAGE_TTL_SECONDS', 'THREAD_TTL_SECONDS', 'TASK_TTL_SECONDS', 'SUMMARY_TTL_SECONDS'])
        assert.equal(defaults[key], '0');
    }

    assert.ok(
      ps1.includes('GetEnvironmentVariable'),
      'start-windows.ps1 must check existing env before applying profile default',
    );
    assert.ok(
      ps1.includes('API startup reconciler'),
      'start-windows.ps1 must delegate sidecar lifecycle to the API startup reconciler',
    );
    assert.ok(
      !/Start-Job[\s\S]*embed-server\.ps1/i.test(ps1),
      'start-windows.ps1 must not directly Start-Job embed-server.ps1',
    );
    assert.ok(
      ps1.includes('CAT_CAFE_SERVICE_ASR_ENABLED') && ps1.includes('CAT_CAFE_SERVICE_TTS_ENABLED'),
      'start-windows.ps1 must preserve explicit .env sidecar flags for API startup lifecycle',
    );
  });

  it('start-windows.ps1 fails closed when an external Redis URL is unreachable', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.match(
      ps1,
      /function Stop-RedisStartup\s*\{[\s\S]*?Get-Job -Name "redis-bootstrap"[\s\S]*?Stop-Job[\s\S]*?Remove-Job[\s\S]*?install\.ps1[\s\S]*?REDIS_URL[\s\S]*?-Memory[\s\S]*?exit 1[\s\S]*?\}/,
      'the shared failure path must clean the bootstrap job, explain both persistent-storage repairs, and exit non-zero',
    );

    assert.match(
      ps1,
      /Stop-RedisStartup\s+-Reason\s+"Redis is not reachable at \$safeConfiguredRedisUrl\."/,
      'an unreachable external REDIS_URL must stop startup instead of selecting memory storage',
    );
    assert.ok(
      ps1.lastIndexOf('Stop-RedisStartup -Reason') < ps1.indexOf('Start-Job -Name "api"'),
      'every Redis failure path must run before API startup',
    );
  });

  it('start-windows.ps1 fails closed when managed Redis does not start', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.match(
      ps1,
      /Stop-RedisStartup\s+-Reason\s+"Managed Redis failed to start on port \$RedisPort\. Check \$redisLogFile for details\."/,
      'a failed managed Redis start must stop startup before the API and web jobs are created',
    );
  });

  it('start-windows.ps1 fails closed when no Redis binary is installed', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.match(
      ps1,
      /Stop-RedisStartup\s+-Reason\s+"Redis is not installed\."/,
      'a missing Redis binary must stop startup instead of silently choosing volatile storage',
    );
  });

  it('start-windows.ps1 fails closed on an unexpected Redis bootstrap exception', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.match(
      ps1,
      /catch\s*\{[\s\S]*?Write-InstallerExceptionDetails\s+-Context\s+"Redis start"[\s\S]*?Stop-RedisStartup\s+-Reason\s+"Redis bootstrap failed\."/,
      'an unexpected Redis bootstrap exception must stop startup after printing its diagnostic details',
    );
  });

  it('--memory hands the API a self-consistent in-memory environment', () => {
    const sandboxDir = createSandbox();
    try {
      // A child shell sees only exported variables — what the API process inherits.
      const result = runSourceOnly({
        sandboxDir,
        env: { REDIS_URL: 'redis://localhost:6398', CAT_CAFE_INVOCATION_REGISTRY: 'redis' },
        commands: [
          'source scripts/start-dev.sh --source-only --memory >/dev/null',
          'trap - EXIT INT TERM',
          'setup_storage >/dev/null',
          'bash -c \'printf "%s|%s|%s" "$MEMORY_STORE" "$CAT_CAFE_INVOCATION_REGISTRY" "$(printenv REDIS_URL || echo unset)"\'',
        ],
      });
      assert.equal(result.status, 0, shellFailureDetails(result));
      // Without Redis the API refuses to boot unless the registry is explicitly "memory".
      assert.equal(result.stdout, '1|memory|unset');
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it('start-windows.ps1 -Memory selects the in-memory registry for the API job only', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');
    // $env: outlives the script in an interactive PowerShell session, so a later run without
    // -Memory would inherit degraded callback auth even with Redis available.
    assert.doesNotMatch(
      ps1,
      /\$env:CAT_CAFE_INVOCATION_REGISTRY\s*=(?!=)|SetEnvironmentVariable\(\s*["']CAT_CAFE_INVOCATION_REGISTRY/,
      'the launcher must not write the invocation registry into the caller session',
    );
    // The API job reloads .env and then applies this table, so -Memory must add the entry there.
    const optIn = ps1.search(
      /if\s*\(\$Memory\)\s*\{\s*\$runtimeEnvOverrides\[["']CAT_CAFE_INVOCATION_REGISTRY["']\]\s*=\s*["']memory["']\s*\}/,
    );
    const table = ps1.search(/\$runtimeEnvOverrides\s*=\s*@\{/);
    const apiJob = ps1.search(/Start-Job -Name "api"/);
    assert.ok(table >= 0 && table < optIn && optIn < apiJob, 'the -Memory API job must get registry=memory');
  });

  it('start-windows.ps1 enables volatile storage only for explicit -Memory mode', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');
    const assignments = ps1.match(/\$env:MEMORY_STORE\s*=\s*["']1["']/g) ?? [];

    assert.equal(assignments.length, 1, 'the launcher must have exactly one MEMORY_STORE opt-in');
    assert.match(
      ps1,
      /if\s*\(\$Memory\)\s*\{[\s\S]*?Remove-Item Env:REDIS_URL[\s\S]*?\$env:MEMORY_STORE\s*=\s*["']1["'][\s\S]*?\}/,
      'MEMORY_STORE=1 must be scoped to the explicit -Memory switch',
    );
    assert.doesNotMatch(
      ps1,
      /\$useRedis\s*=\s*\$false/,
      'Redis failure branches must not converge on an implicit memory fallback',
    );
  });

  it('start-windows.ps1 reapplies profile defaults inside Start-Job after .env reload', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    assert.ok(ps1.includes('$profileDefaults'), 'start-windows.ps1 must pass $profileDefaults to Start-Job');

    const jobBlocks = ps1.match(/Start-Job[\s\S]*?-ScriptBlock\s*\{([\s\S]*?)\}\s*-ArgumentList/g);
    assert.ok(jobBlocks && jobBlocks.length > 0, 'start-windows.ps1 must have Start-Job blocks');
    const apiJobBlock = jobBlocks.find((b) => b.includes('-Name "api"'));
    assert.ok(apiJobBlock, 'start-windows.ps1 must have an API Start-Job block');
    assert.ok(
      apiJobBlock.includes('profileDefaults') && apiJobBlock.includes('GetEnvironmentVariable'),
      'API job must reapply profileDefaults with env-check after .env reload',
    );
  });

  it('start-windows.ps1 runtimeEnvOverrides does not clobber profile vars', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');

    const overridesMatch = ps1.match(/\$runtimeEnvOverrides\s*=\s*@\{([^}]+)\}/s);
    assert.ok(overridesMatch, 'start-windows.ps1 must define $runtimeEnvOverrides');
    const overridesBlock = overridesMatch[1];
    assert.ok(
      !overridesBlock.includes('CAT_CAFE_PROFILE'),
      'runtimeEnvOverrides must not override CAT_CAFE_PROFILE (it flows via env inheritance)',
    );
    assert.ok(
      !overridesBlock.includes('CAT_CAFE_STRICT_PROFILE'),
      'runtimeEnvOverrides must not override CAT_CAFE_STRICT_PROFILE_DEFAULTS (it flows via env inheritance)',
    );

    assert.ok(ps1.includes('Start-Job'), 'start-windows.ps1 must use Start-Job (which inherits parent process env)');
  });

  it('start-windows.ps1 passes explicit service lifecycle flags into the API job', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');
    const overridesMatch = ps1.match(/\$runtimeEnvOverrides\s*=\s*@\{([^}]+)\}/s);
    assert.ok(overridesMatch, 'start-windows.ps1 must define $runtimeEnvOverrides');
    const overridesBlock = overridesMatch[1];

    for (const flag of [
      'CAT_CAFE_SERVICE_ASR_ENABLED',
      'CAT_CAFE_SERVICE_TTS_ENABLED',
      'CAT_CAFE_SERVICE_LLM_POSTPROCESS_ENABLED',
      'CAT_CAFE_SERVICE_EMBED_ENABLED',
      'CAT_CAFE_SERVICE_AUDIO_ENABLED',
    ]) {
      assert.match(
        overridesBlock,
        new RegExp(`${flag}\\s*=\\s*\\$env:${flag}`),
        `runtimeEnvOverrides must pass ${flag} into the API job`,
      );
    }
  });

  it('start-windows.ps1 marks production Redis API job as global sidecar owner', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');
    const overridesMatch = ps1.match(/\$runtimeEnvOverrides\s*=\s*@\{([^}]+)\}/s);
    assert.ok(overridesMatch, 'start-windows.ps1 must define $runtimeEnvOverrides');
    const overridesBlock = overridesMatch[1];

    assert.match(
      ps1,
      /\$globalSidecarOwner\s*=\s*if\s*\(\$useRedis\s*-and\s*-not\s*\$Dev\)\s*\{\s*['"]1['"]\s*\}\s*else\s*\{\s*\$null\s*\}/,
      'Windows production Redis starts must opt into global sidecar ownership, while -Dev/-Memory stay non-owner',
    );
    assert.match(
      overridesBlock,
      /CAT_CAFE_PROVISION_GLOBAL_SIDECAR\s*=\s*\$globalSidecarOwner/,
      'runtimeEnvOverrides must pass CAT_CAFE_PROVISION_GLOBAL_SIDECAR into the API job after dotenv reload',
    );
  });

  it('start-windows.ps1 marks production API job as connector runtime but leaves -Dev unmarked', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');
    const overridesMatch = ps1.match(/\$runtimeEnvOverrides\s*=\s*@\{([^}]+)\}/s);
    assert.ok(overridesMatch, 'start-windows.ps1 must define $runtimeEnvOverrides');
    const overridesBlock = overridesMatch[1];

    assert.match(
      ps1,
      /\$runtimeRootMarker\s*=\s*if\s*\(-not\s*\$Dev\)\s*\{\s*\$ProjectRoot\s*\}\s*else\s*\{\s*\$null\s*\}/,
      'Windows production starts must mark the API job as runtime, while -Dev stays fail-closed',
    );
    assert.match(
      overridesBlock,
      /CAT_CAFE_RUNTIME_ROOT\s*=\s*\$runtimeRootMarker/,
      'runtimeEnvOverrides must pass CAT_CAFE_RUNTIME_ROOT into the API job after dotenv reload',
    );
    assert.match(
      ps1,
      /\$workspaceRootMarker\s*=\s*if\s*\(-not\s*\$Dev\)\s*\{\s*[\s\S]*\$ProjectRoot[\s\S]*\}\s*else\s*\{\s*\$env:CAT_CAFE_WORKSPACE_ROOT\s*\}/,
      'Windows production starts must default CAT_CAFE_WORKSPACE_ROOT to $ProjectRoot while preserving explicit env overrides',
    );
    assert.match(
      ps1,
      /\$workspaceRootMarker\s*=\s*if\s*\(-not\s*\$Dev\)\s*\{\s*if\s*\(\$env:CAT_CAFE_WORKSPACE_ROOT\)\s*\{\s*\$env:CAT_CAFE_WORKSPACE_ROOT\s*\}\s*else\s*\{\s*\$ProjectRoot\s*\}\s*\}/,
      'Windows production CAT_CAFE_WORKSPACE_ROOT must prefer explicit $env override before falling back to $ProjectRoot (guards against accidental override-stripping refactors)',
    );
    assert.match(
      overridesBlock,
      /CAT_CAFE_WORKSPACE_ROOT\s*=\s*\$workspaceRootMarker/,
      'runtimeEnvOverrides must pass CAT_CAFE_WORKSPACE_ROOT into the API job after dotenv reload',
    );
  });

  it('start-windows.ps1 assigns NODE_ENV inside the API Start-Job', () => {
    const ps1 = readFileSync(resolve(ROOT, 'scripts/start-windows.ps1'), 'utf8');
    const jobBlocks = ps1.match(/Start-Job[\s\S]*?-ScriptBlock\s*\{([\s\S]*?)\}\s*-ArgumentList/g);
    assert.ok(jobBlocks && jobBlocks.length > 0, 'start-windows.ps1 must have Start-Job blocks');
    const apiJobBlock = jobBlocks.find((b) => b.includes('-Name "api"'));
    assert.ok(apiJobBlock, 'start-windows.ps1 must have an API Start-Job block');
    assert.match(ps1, /NODE_ENV\s*=\s*\$apiNodeEnv/, 'Windows runtime env overrides must include NODE_ENV');
    assert.match(apiJobBlock, /runtimeEnvOverrides/, 'API job must consume runtimeEnvOverrides');
  });
});

describe('pnpm start runs in place for open-source git checkouts (#50)', () => {
  // start-entry.mjs hands Unix starts to bash launchers; Windows always starts in place.
  const unixIt = process.platform === 'win32' ? it.skip : it;
  const recordedEnv = ['CAT_CAFE_DIRECT_NO_WATCH', 'CAT_CAFE_RESPECT_DOTENV_PORTS', 'CAT_CAFE_STRICT_PROFILE_DEFAULTS'];

  function createStartEntryFixture({
    activeProfile = 'opensource',
    ownGit = true,
    runtimeWorktree,
    plainDir,
    packageScripts = false,
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'start-entry-issue50-'));
    const project = join(root, 'project');
    for (const path of [
      'scripts/start-entry.mjs',
      'scripts/lib/platform-status.mjs',
      'packages/shared/src/deployment-defaults.ts',
    ]) {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      cpSync(resolve(ROOT, path), join(project, path));
    }
    const profiles = JSON.parse(readFileSync(resolve(ROOT, 'packages/shared/src/deployment-profiles.json'), 'utf8'));
    profiles.profiles[activeProfile] ??= profiles.profiles.opensource;
    profiles.activeProfile = activeProfile;
    writeFileSync(join(project, 'packages/shared/src/deployment-profiles.json'), JSON.stringify(profiles));
    if (packageScripts) {
      // The real public entries, so pnpm's own argument forwarding (its leading `--`) is exercised.
      const { scripts } = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
      writeFileSync(
        join(project, 'package.json'),
        JSON.stringify({ private: true, scripts: { start: scripts.start, 'start:status': scripts['start:status'] } }),
      );
    }
    // Stub launchers only record which entry ran, its arguments and startup env; nothing is started.
    for (const launcher of ['start-dev.sh', 'runtime-worktree.sh']) {
      writeFileSync(
        join(project, 'scripts', launcher),
        [
          '#!/bin/bash',
          `{ printf '%s' '${launcher}'; printf ' %s' "$@"; printf '\\n'; env | grep -E '^(${recordedEnv.join('|')})=' | sort; } >> "$START_ENTRY_RECORD"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    }
    if (ownGit === 'parent') {
      // A release archive unpacked inside another checkout: only the parent directory has .git.
      spawnSync('git', ['init', '-q'], { cwd: root });
    } else if (ownGit) {
      spawnSync('git', ['init', '-q'], { cwd: project });
    }
    if (runtimeWorktree) {
      // An earlier `pnpm start` / `pnpm runtime:start` already created the runtime worktree.
      const git = (...args) =>
        spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
          cwd: project,
          encoding: 'utf8',
        });
      git('add', '-A');
      git('commit', '-q', '-m', 'fixture');
      const added = git('worktree', 'add', '-q', join(root, runtimeWorktree), '-b', 'runtime/main-sync');
      assert.equal(added.status, 0, added.stderr);
    }
    if (plainDir) mkdirSync(join(root, plainDir), { recursive: true });
    return { root, project };
  }

  const runtimeEnv = ['CAT_CAFE_RUNTIME_DIR', 'CAT_CAFE_RUNTIME_BRANCH', 'CAT_CAFE_RUNTIME_REMOTE'];

  function runStartEntry(project, args, extraEnv = {}, { viaPnpm = false } = {}) {
    const record = join(project, 'start-entry-record.txt');
    rmSync(record, { force: true });
    const env = { ...process.env, START_ENTRY_RECORD: record };
    for (const key of [...recordedEnv, ...runtimeEnv, 'CAT_CAFE_PROFILE']) delete env[key];
    Object.assign(env, extraEnv);
    const [command, commandArgs] = viaPnpm ? ['pnpm', args] : [process.execPath, ['scripts/start-entry.mjs', ...args]];
    const result = spawnSync(command, commandArgs, {
      cwd: project,
      encoding: 'utf8',
      env,
      timeout: 20_000,
    });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n') : [];
  }

  function withFixture(options, check) {
    const { root, project } = createStartEntryFixture(options);
    try {
      check(project);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  unixIt('open-source git checkout: pnpm start launches start-dev.sh in the checkout, not a runtime worktree', () => {
    withFixture({}, (project) => {
      assert.deepEqual(runStartEntry(project, ['start']), [
        'start-dev.sh --prod-web --profile=opensource',
        'CAT_CAFE_DIRECT_NO_WATCH=1',
        'CAT_CAFE_RESPECT_DOTENV_PORTS=1',
        'CAT_CAFE_STRICT_PROFILE_DEFAULTS=1',
      ]);
    });
  });

  unixIt('open-source git checkout: pnpm start forwards startup flags to start-dev.sh', () => {
    withFixture({}, (project) => {
      assert.equal(
        runStartEntry(project, ['start', '--daemon', '--quick'])[0],
        'start-dev.sh --prod-web --profile=opensource --daemon --quick',
      );
    });
  });

  unixIt('open-source git checkout: pnpm start:status reports the in-place daemon', () => {
    withFixture({}, (project) => {
      assert.deepEqual(runStartEntry(project, ['status']), ['start-dev.sh --status']);
    });
  });

  unixIt('release archive without its own .git keeps the in-place runtime entry', () => {
    withFixture({ ownGit: false }, (project) => {
      assert.deepEqual(runStartEntry(project, ['start']), ['runtime-worktree.sh start', 'CAT_CAFE_DIRECT_NO_WATCH=1']);
      assert.deepEqual(runStartEntry(project, ['status']), ['runtime-worktree.sh daemon-status']);
    });
  });

  unixIt('release archive inside another checkout is not treated as its own git checkout', () => {
    withFixture({ ownGit: 'parent' }, (project) => {
      assert.deepEqual(runStartEntry(project, ['start']), ['runtime-worktree.sh start', 'CAT_CAFE_DIRECT_NO_WATCH=1']);
    });
  });

  unixIt('a checkout that already has a runtime worktree keeps using it, so earlier Hub settings stay in place', () => {
    withFixture({ runtimeWorktree: 'cat-cafe-runtime' }, (project) => {
      assert.deepEqual(runStartEntry(project, ['start']), ['runtime-worktree.sh start', 'CAT_CAFE_DIRECT_NO_WATCH=1']);
      assert.deepEqual(runStartEntry(project, ['status']), ['runtime-worktree.sh daemon-status']);
      const notice = spawnSync(process.execPath, ['scripts/start-entry.mjs', 'start'], {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, START_ENTRY_RECORD: join(project, 'notice-record.txt'), CAT_CAFE_RUNTIME_DIR: '' },
      });
      assert.match(notice.stderr, /existing runtime worktree .*cat-cafe-runtime[\s\S]*pnpm start:direct/);
    });
  });

  unixIt('runtime environment settings keep the runtime entry, even before the worktree exists', () => {
    withFixture({}, (project) => {
      for (const [key, value] of [
        ['CAT_CAFE_RUNTIME_DIR', '../my-runtime'],
        ['CAT_CAFE_RUNTIME_BRANCH', 'runtime/custom'],
        ['CAT_CAFE_RUNTIME_REMOTE', 'upstream'],
      ]) {
        assert.deepEqual(runStartEntry(project, ['start'], { [key]: value }), [
          'runtime-worktree.sh start',
          'CAT_CAFE_DIRECT_NO_WATCH=1',
        ]);
        assert.deepEqual(runStartEntry(project, ['status'], { [key]: value }), ['runtime-worktree.sh daemon-status']);
      }
      assert.equal(runStartEntry(project, ['start'])[0], 'start-dev.sh --prod-web --profile=opensource');
    });
  });

  unixIt('runtime-only options keep their runtime meaning instead of reaching start-dev.sh', () => {
    const sha = 'a'.repeat(40);
    withFixture({}, (project) => {
      for (const options of [
        ['--dir', '../custom-runtime'],
        ['--branch', 'runtime/custom'],
        ['--remote', 'upstream'],
        ['--sync'],
        ['--no-sync'],
        ['--no-install'],
        ['--expected-target-sha', sha],
        [`--expected-target-sha=${sha}`],
        ['--force'],
        ['--help'],
        ['-h'],
      ]) {
        assert.equal(
          runStartEntry(project, ['start', '--', '--daemon', ...options])[0],
          `runtime-worktree.sh start -- --daemon ${options.join(' ')}`,
        );
      }
      // status queries the named runtime: pnpm's leading `--` is dropped and only target options are passed.
      assert.deepEqual(runStartEntry(project, ['status', '--', '--dir', '../custom-runtime']), [
        'runtime-worktree.sh daemon-status --dir ../custom-runtime',
      ]);
      assert.deepEqual(runStartEntry(project, ['status', '--', '--branch', 'runtime/custom', '--remote', 'upstream']), [
        'runtime-worktree.sh daemon-status --branch runtime/custom --remote upstream',
      ]);
    });
  });

  unixIt('arguments after the child separator belong to start-dev.sh and do not request the runtime', () => {
    withFixture({}, (project) => {
      assert.equal(
        runStartEntry(project, ['start', '--', '--daemon', '--', '--no-sync'])[0],
        'start-dev.sh --prod-web --profile=opensource -- --daemon -- --no-sync',
      );
    });
  });

  unixIt(
    'real pnpm forwarding: an explicit --dir runtime stays on runtime-worktree.sh; plain flags start in place',
    () => {
      withFixture({ packageScripts: true, runtimeWorktree: 'custom-runtime' }, (project) => {
        const customRuntime = join(dirname(project), 'custom-runtime');
        assert.equal(
          runStartEntry(project, ['start', '--', '--dir', customRuntime, '--no-sync'], {}, { viaPnpm: true })[0],
          `runtime-worktree.sh start -- --dir ${customRuntime} --no-sync`,
        );
        assert.deepEqual(
          runStartEntry(project, ['start:status', '--', '--dir', customRuntime], {}, { viaPnpm: true }),
          [`runtime-worktree.sh daemon-status --dir ${customRuntime}`],
        );
        assert.equal(
          runStartEntry(project, ['start', '--', '--daemon'], {}, { viaPnpm: true })[0],
          'start-dev.sh --prod-web --profile=opensource -- --daemon',
        );
      });
    },
  );

  unixIt('an unrelated directory named cat-cafe-runtime does not turn a new checkout back to the runtime', () => {
    withFixture({ plainDir: 'cat-cafe-runtime' }, (project) => {
      assert.equal(runStartEntry(project, ['start'])[0], 'start-dev.sh --prod-web --profile=opensource');
    });
  });

  unixIt('a non-open-source distribution keeps pnpm start on the runtime worktree entry', () => {
    withFixture({ activeProfile: 'home' }, (project) => {
      assert.deepEqual(runStartEntry(project, ['start']), ['runtime-worktree.sh start', 'CAT_CAFE_DIRECT_NO_WATCH=1']);
      assert.deepEqual(runStartEntry(project, ['status']), ['runtime-worktree.sh daemon-status']);
    });
  });
});

describe('embedding sidecar startup guards', () => {
  it('does not silently fall back to sentence-transformers on Apple Silicon', () => {
    const apiScript = readFileSync(resolve(ROOT, 'scripts/services/embed-api.py'), 'utf8');

    assert.match(apiScript, /EMBED_ALLOW_ST_FALLBACK/);
    assert.match(apiScript, /platform\.system\(\)\s*==\s*["']Darwin["']/);
    assert.match(apiScript, /platform\.machine\(\)\s*==\s*["']arm64["']/);
    assert.match(apiScript, /SentenceTransformer fallback disabled/);
  });

  it('pins embedding install dependencies away from transformers v5 drift', () => {
    const installScript = readFileSync(resolve(ROOT, 'scripts/services/embed-install.sh'), 'utf8');
    const installPs1 = readFileSync(resolve(ROOT, 'scripts/services/embed-install.ps1'), 'utf8');
    const apiScript = readFileSync(resolve(ROOT, 'scripts/services/embed-api.py'), 'utf8');

    assert.match(installScript, /PIP_DEPS_ARM64=.*transformers<5/);
    assert.match(installScript, /PIP_DEPS_OTHER=.*transformers<5/);
    assert.match(installScript, /PIP_DEPS_ARM64=.*huggingface-hub\[hf_xet\]<1\.0/);
    assert.match(installScript, /PIP_DEPS_OTHER=.*huggingface-hub\[hf_xet\]<1\.0/);
    assert.match(installScript, /PIP_DEPS_ARM64=.*httpx\[socks\]/);
    assert.match(installScript, /PIP_DEPS_OTHER=.*httpx\[socks\]/);
    assert.equal((installPs1.match(/'httpx\[socks\]'/g) ?? []).length, 2);
    assert.match(apiScript, /mlx_embeddings\.utils/);
    assert.match(apiScript, /attn_implementation["']:\s*["']eager/);
  });

  it('keeps setup docs aligned with Console-managed embedding service lifecycle', () => {
    const setupDoc = readFileSync(resolve(ROOT, 'SETUP.md'), 'utf8');
    const setupZhDoc = readFileSync(resolve(ROOT, 'SETUP.zh-CN.md'), 'utf8');

    assert.match(setupDoc, /install the \*\*Embedding\*\* service from Console settings/i);
    assert.doesNotMatch(setupDoc, /scripts\/embed-server\.sh/);
    assert.match(setupZhDoc, /Console 设置里安装并启用 \*\*Embedding\*\* 服务/);
    assert.doesNotMatch(setupZhDoc, /EMBED_MODE.*on/);
    assert.doesNotMatch(setupZhDoc, /scripts\/embed-server\.sh/);
  });
});

describe('TTS sidecar startup guards', () => {
  it('preloads runtime voice assets during install and starts from cache', () => {
    const installScript = readFileSync(resolve(ROOT, 'scripts/services/tts-install.sh'), 'utf8');
    const installPs1 = readFileSync(resolve(ROOT, 'scripts/services/tts-install.ps1'), 'utf8');
    const serverScript = readFileSync(resolve(ROOT, 'scripts/services/tts-server.sh'), 'utf8');
    const apiScript = readFileSync(resolve(ROOT, 'scripts/services/tts-api.py'), 'utf8');

    assert.match(installScript, /POST_INSTALL_HOOK_ARM64=["']tts_install_arm64_warmup["']/);
    assert.match(installScript, /generate_audio/);
    assert.match(installScript, /mlx-audio>=0\.4\.7/);
    assert.match(installScript, /QWEN3_CLONE_DEFAULT_MODEL=/);
    assert.match(installScript, /TTS_MODEL:-[\s\S]*qwen3-clone[\s\S]*TTS_MODEL="\$QWEN3_CLONE_DEFAULT_MODEL"/);
    assert.match(apiScript, /MIN_MLX_AUDIO_VERSION/);
    assert.match(installScript, /zm_yunjian/);
    assert.match(installScript, /_CATCAFE_HF_PROXY_FOR_DOWNLOAD/);
    assert.match(serverScript, /HF_HUB_OFFLINE/);
    assert.match(serverScript, /mlx-audio\|qwen3-clone/);
    assert.doesNotMatch(apiScript, /except Exception:\s*\n\s*pass\s+# Warmup may fail/);
    assert.match(apiScript, /os\.environ\.get\(["']CAT_CAFE_HOME["']\)/);
    assert.match(apiScript, /CAT_CAFE_HOME[\s\S]*piper-models/);
    assert.doesNotMatch(apiScript, /Path\.home\(\)\s*\/\s*["']\.cat-cafe["']\s*\/\s*["']piper-models["']/);
    assert.match(installScript, /HF_ENDPOINT/);
    assert.match(installPs1, /HF_ENDPOINT/);
    assert.doesNotMatch(installScript, /base="https:\/\/huggingface\.co\/rhasspy\/piper-voices/);
    assert.doesNotMatch(installPs1, /\{ "https:\/\/huggingface\.co\/rhasspy\/piper-voices/);
  });
});

describe('Whisper sidecar startup guards', () => {
  it('preloads faster-whisper model artifacts via snapshot_download before runtime load', () => {
    const installTemplate = readFileSync(resolve(ROOT, 'scripts/services/install-template.sh'), 'utf8');
    const prereqPs1 = readFileSync(resolve(ROOT, 'scripts/services/prereq-check.ps1'), 'utf8');

    assert.match(installTemplate, /from faster_whisper\.utils import _MODELS/);
    assert.match(installTemplate, /from huggingface_hub import snapshot_download/);
    assert.match(installTemplate, /'faster-whisper snapshot download'/);
    assert.match(installTemplate, /snapshot_download\(repo_id,/);
    assert.match(installTemplate, /WhisperModel\(model_path,/);
    assert.doesNotMatch(installTemplate, /WhisperModel\(sys\.argv\[1\]/);
    assert.doesNotMatch(installTemplate, /from faster_whisper\.utils import download_model/);

    assert.match(prereqPs1, /from faster_whisper\.utils import _MODELS/);
    assert.match(prereqPs1, /from huggingface_hub import snapshot_download/);
    assert.match(prereqPs1, /'faster-whisper snapshot download'/);
    assert.match(prereqPs1, /snapshot_download\(repo_id,/);
    assert.match(prereqPs1, /raise ValueError\(f'Invalid faster-whisper model \{model_id!r\},/);
    assert.match(prereqPs1, /WhisperModel\(model_path,/);
    assert.doesNotMatch(prereqPs1, /WhisperModel\(sys\.argv\[1\]/);
    assert.doesNotMatch(prereqPs1, /from faster_whisper\.utils import download_model/);
    assert.doesNotMatch(prereqPs1, /raise ValueError\(f"Invalid faster-whisper model/);
  });

  it('normalizes socks proxy env before HuggingFace runtime loads', () => {
    const helperPath = resolve(ROOT, 'scripts/services/proxy-env.sh');
    const helperPs1Path = resolve(ROOT, 'scripts/services/proxy-env.ps1');
    const huggingFaceServiceScripts = [
      'scripts/services/whisper-server.sh',
      'scripts/services/embed-server.sh',
      'scripts/services/llm-postprocess-server.sh',
      'scripts/services/tts-server.sh',
      'scripts/services/install-template.sh',
    ];
    const result = spawnSync(
      'bash',
      [
        '-c',
        [
          `source "${helperPath}"`,
          'HTTP_PROXY=socks://127.0.0.1:7897/',
          'HTTPS_PROXY=socks://127.0.0.1:7897/',
          'ALL_PROXY=socks5h://127.0.0.1:7897/',
          'normalize_socks_proxy_env',
          'printf "%s\\n%s\\n%s\\n" "$HTTP_PROXY" "$HTTPS_PROXY" "$ALL_PROXY"',
        ].join('; '),
      ],
      { encoding: 'utf8' },
    );

    assert.equal(result.status, 0, shellFailureDetails(result));
    assert.equal(
      result.stdout,
      ['socks5://127.0.0.1:7897/', 'socks5://127.0.0.1:7897/', 'socks5h://127.0.0.1:7897/'].join('\n') + '\n',
    );
    for (const relativePath of huggingFaceServiceScripts) {
      const script = readFileSync(resolve(ROOT, relativePath), 'utf8');
      assert.match(script, /normalize_socks_proxy_env/, `${relativePath} must normalize inherited proxy env`);
    }

    const helperPs1 = readFileSync(helperPs1Path, 'utf8');
    assert.match(helperPs1, /function\s+Normalize-SocksProxyEnv/);
    assert.match(helperPs1, /socks:\/\/\*/);
    assert.match(helperPs1, /socks5:\/\//);

    for (const relativePath of [
      'scripts/services/whisper-server.ps1',
      'scripts/services/embed-server.ps1',
      'scripts/services/llm-postprocess-server.ps1',
      'scripts/services/tts-server.ps1',
    ]) {
      const script = readFileSync(resolve(ROOT, relativePath), 'utf8');
      assert.match(script, /proxy-env\.ps1/, `${relativePath} must load PowerShell proxy normalization`);
      assert.match(script, /Normalize-SocksProxyEnv/, `${relativePath} must normalize inherited proxy env`);
    }
  });
});

describe('Windows Python resolver guards', () => {
  it('does not block behind a Python install lock after another installer has finished', () => {
    const resolver = readFileSync(resolve(ROOT, 'scripts/services/python-resolve.ps1'), 'utf8');
    const lockFunction = resolver.match(/function Install-PythonToProjectDir \{[\s\S]*?\n\}/)?.[0] ?? '';

    assert.ok(lockFunction.includes('Try-ProjectPython'), 'lock wait path must re-check project Python');
    assert.match(lockFunction, /WaitOne\(\[TimeSpan\]::FromSeconds\(/);
    assert.doesNotMatch(lockFunction, /WaitOne\(\[TimeSpan\]::FromMinutes\(10\)\)/);
    assert.match(lockFunction, /Project Python already present and valid \(installed by concurrent install\)/);
  });

  it('bounds Windows portable Python downloads and retries the alternate proxy mode', () => {
    const resolver = readFileSync(resolve(ROOT, 'scripts/services/python-resolve.ps1'), 'utf8');
    const innerFunction = resolver.match(/function Install-PythonToProjectDirInner \{[\s\S]*?\n\}/)?.[0] ?? '';

    assert.match(innerFunction, /\$downloadTimeoutSec\s*=/);
    assert.match(innerFunction, /foreach\s*\(\$downloadMode\s+in\s+\$downloadModes\)/);
    assert.match(innerFunction, /Invoke-WebRequest[\s\S]*-TimeoutSec\s+\$downloadTimeoutSec/);
    assert.match(innerFunction, /Retrying Python download via/);
  });
});
