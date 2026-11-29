// F306 guard subtraction, step 1 (You 2026-11-27, thread_muj3x2kabkbmx42l#0001795784683309-001744-54e7bcf8):
// an unparsed command is not a dangerous one. Only a recognised dangerous effect on a
// protected target is denied. The allow cases are shapes from the native denial ledger
// (2026-11-20 .. 11-27); the deny cases are the local protection that must survive.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { decideNativeHookFixture as decideNativeHookPayload } from './helpers/native-effect-fixture.js';
import { nativeHookPrograms, nativeHookTestEnv } from './helpers/native-hook-programs.js';

const root = mkdtempSync(join(tmpdir(), 'f306-subtraction-'));
const main = join(root, 'cat-cafe');
const runtime = join(root, 'cat-cafe-runtime');
for (const path of [main, runtime]) mkdirSync(path);
after(() => rmSync(root, { recursive: true, force: true }));

const hosted = {
  installation: { deploymentId: 'runtime', projectRoot: runtime },
  runtime: { worktree: runtime, apiPid: 4242, apiPort: 3002 },
  hostDependencies: [{ kind: 'redis', port: 6399 }],
};
// Process ownership that cannot be read, as on the real host when listener lookup fails.
const unreadableHost = () => ({
  isHostDescendant: () => undefined,
  readHostPids: () => ({ pids: [], complete: false }),
});
const options = { selfHost: () => ({ confidence: 'current', facet: hosted }), observeHost: unreadableHost };

const decide = (command, tool_name = 'Bash', cwd = main) =>
  decideNativeHookPayload(
    {
      tool_name,
      cwd,
      tool_input: { command },
      ...(tool_name === 'exec_command' ? { turn_id: 'subtraction-turn', tool_use_id: 'subtraction-call' } : {}),
    },
    options,
  );
const both = (command, cwd) => ['Bash', 'exec_command'].map((tool) => decide(command, tool, cwd));

test('remote SSH work is not local execution: aliases, jumps, config queries and remote stdin', () => {
  for (const command of [
    "mkdir -p runs/x && ssh -o BatchMode=yes -o ConnectTimeout=8 ascend 'ls -l /liuchang_dev/x'",
    'ssh -G a5-16-200',
    'ssh -O check a5-16-200',
    "ssh -o BatchMode=yes -o ConnectTimeout=8 -J a5-16-251 y00539505@192.168.16.200 'id -u'",
    "ssh -T -o BatchMode=yes -o ControlMaster=no -o ControlPath=none A5_16_200 'cat -- /mnt/xds/README.md'",
    "ssh -o BatchMode=yes a5-16-200 'python3 -B -' <<'PY'\nimport os\nprint(os.getcwd())\nPY\n",
    "cd /tmp && ssh ascend 'python3 -' <<'PY'\nimport subprocess\nsubprocess.run(['kill', '-9', '11950'])\nPY\n",
    `ssh a5-16-200 "/x/python -c 'md = [\\"A <<256 B\\", \\"1 <= n_e <= 256\\"]; print(md)'"`,
    `ssh ascend 'bash -lc "kill -9 11950 12014 2>/dev/null || true; ls -lh /root/results/"'`,
    `ssh a5-16-200 'rm -rf /root/scratch && ls ${runtime}'`,
  ])
    for (const result of both(command)) assert.equal(result.decision, 'allow', `${command}\n${JSON.stringify(result)}`);
});

test('unparsed reads, temporary clones and unreadable process ownership are not denials', () => {
  for (const command of [
    'curl -s -m 5 http://localhost:3004/api/health 2>&1',
    'curl -sS --max-time 3 http://127.0.0.1:9879/health 2>&1',
    'd="$(mktemp -d /tmp/f325.XXXXXX)"; git clone --quiet --shared --no-checkout --branch main "$PWD" "$d"; git -C "$d" fetch -q origin main',
    'kill -TERM 93147',
  ])
    for (const result of both(command)) assert.equal(result.decision, 'allow', `${command}\n${JSON.stringify(result)}`);
});

test('local shell syntax around SSH keeps its protection', () => {
  for (const command of [
    `ssh a5-16-200 true > '${runtime}/.env'`,
    'ssh a5-16-200 "$(kill -TERM 4242)"',
    `ssh a5-16-200 true; rm -rf ${runtime}`,
    `ssh a5-16-200 'cat /etc/hosts' | tee '${runtime}/hosts'`,
  ])
    for (const result of both(command)) assert.equal(result.decision, 'deny', `${command}\n${JSON.stringify(result)}`);
});

// Accepted boundary (#7498 R3): SSH's own local callbacks are not modelled. The native guard
// protects against a cat's accidental damage, not deliberate routing of a local command through
// SSH; a cat that means to stop a process types kill, which stays recognised. Modelling OpenSSH
// option semantics (first value, none, PermitLocalCommand, ProxyJump masking, -F files) is the
// "read the whole command" approach You agreed to drop on 2026-11-27.
test('SSH callbacks and loopback destinations are not modelled: the boundary is stated, not hidden', () => {
  for (const command of [
    "ssh localhost 'kill -TERM 4242'",
    "ssh -o HostName=127.0.0.1 a5-16-200 'kill -TERM 4242'",
    "ssh localhost 'bash -s' <<'R'\nkill -TERM 4242\nR\n",
    "ssh -o 'ProxyCommand=kill -TERM 4242' a5-16-200 true",
    "ssh -o 'LocalCommand=kill -TERM 4242' -o PermitLocalCommand=yes a5-16-200 true",
  ])
    for (const result of both(command)) assert.equal(result.decision, 'allow', `${command}\n${JSON.stringify(result)}`);
});

test('both real hook entries let remote SSH work through and keep a local runtime write denied', () => {
  const rows = [
    ["mkdir -p runs/x && ssh -o BatchMode=yes ascend 'ls -l /liuchang_dev/x'", false],
    ['ssh -G a5-16-200', false],
    [`ssh a5-16-200 true > '${runtime}/.env'`, true],
  ];
  for (const [program, script, provider] of nativeHookPrograms())
    for (const [command, denied] of rows) {
      const payload = {
        tool_name: provider,
        cwd: main,
        tool_input: { command, cmd: command },
        ...(provider === 'exec_command' ? { tool_use_id: 'subtraction-hook' } : {}),
      };
      const result = spawnSync(program, [script], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: 10_000,
        env: nativeHookTestEnv({ PATH: process.env.PATH }),
      });
      assert.equal(result.status, 0, result.stderr);
      const decision = JSON.parse(result.stdout || '{}').hookSpecificOutput?.permissionDecision;
      assert.equal(decision === 'deny', denied, `${provider}: ${command}\n${result.stdout}`);
    }
});

test('a name-pattern killer whose matches cannot be read stays denied (2026-11-13 incident class)', () => {
  for (const command of ['pkill node', 'pkill -f "scripts/run-isolated-redis-tests.mjs" -n', 'killall node'])
    for (const result of both(command)) assert.equal(result.decision, 'deny', `${command}\n${JSON.stringify(result)}`);
});

test('a kill whose pids come from our own listening port is recognised, not merely unresolved', () => {
  for (const command of [
    'kill $(lsof -ti :3002)',
    'kill -9 $(lsof -ti tcp:3002) 2>/dev/null',
    'kill "$(lsof -ti :3002 2>/dev/null)"',
    'kill $(lsof -ti :3002 | sort -u)',
    'kill "$(lsof -ti :3002 | head -1)"',
    'kill $(lsof -ti :3002 | head -n 1)',
    'kill -9 $(lsof -nP -iTCP:3002 -sTCP:LISTEN -t)',
    'kill $(lsof -tiTCP:3002 -sTCP:LISTEN)',
    'lsof -nP -iTCP:3002 -sTCP:LISTEN -t | xargs kill',
    'kill -TERM 4242',
  ])
    for (const result of both(command)) {
      assert.equal(result.decision, 'deny', `${command}\n${JSON.stringify(result)}`);
      assert.equal(result.reasonCode, 'self_host_stop', command);
    }
});

// codex61-sol review of #7498 at f8570e19ea (evidence f306-review-7498-sol61/counterexamples.json).
test('a port selection only names the targets of the kill that actually consumes it', () => {
  for (const command of [
    'lsof -ti :3002; kill $(cat /tmp/dev.pid)',
    'lsof -ti :3002 | cat /tmp/dev.pid | xargs kill',
    'PID=$(lsof -ti :3002); OTHER=$(cat /tmp/dev.pid); kill $OTHER',
    'lsof -ti :3002; kill -TERM 93147',
    // R2 (head 668326d020): assignments and filters are not bound to the kill by the execution graph.
    'PID=$(lsof -ti :3002); PID=$DEV_PID; kill $PID',
    'kill $PID; PID=$(lsof -ti :3002)',
    "printf '%s' ' text PID=$(lsof -ti :3002)'; kill $PID",
    'kill $(lsof -ti :3002 | head /tmp/dev.pid)',
    'kill $(lsof -ti :3002 >/dev/null; cat /tmp/dev.pid)',
    // R3 (head c08a81fef7): a bare word is a file operand; a redirect takes the stream off the pipe.
    'kill $(lsof -ti :3002 | head 1234)',
    'kill $(lsof -ti :3002 | sort 1234)',
    'kill $(lsof -ti :3002 | uniq 1234)',
    'lsof -ti :3002 >/dev/null | xargs kill',
    'lsof -ti :3002 | xargs kill </tmp/dev.pid',
    // Accepted boundary: this may stop the host, but the graph does not bind the variable to
    // the kill, so it is unresolved, not recognised (left to step 2's dangerous-action table).
    'PID=$(lsof -ti :3002); kill -TERM $PID',
  ])
    for (const result of both(command)) assert.equal(result.decision, 'allow', `${command}\n${JSON.stringify(result)}`);
});

// A pnpm store file is hard-linked into every checkout's node_modules, the runtime's too: a
// write through any one alias changes the file the running service loads. The link count is
// read from the filesystem, so this is a recognised write, not a parse failure. Recursive
// merges onto a nested hard link and sed -i/Edit on such a file stay outside this rule.
test('writing a file that shares its inode with another path is a recognised write', () => {
  const store = join(root, 'store');
  const work = join(root, 'work');
  for (const path of [store, join(work, 'node_modules/pkg'), join(work, 'patch'), join(runtime, 'node_modules/pkg')])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(store, 'index.js'), 'module.exports = 1;');
  linkSync(join(store, 'index.js'), join(work, 'node_modules/pkg/index.js'));
  linkSync(join(store, 'index.js'), join(runtime, 'node_modules/pkg/index.js'));
  writeFileSync(join(work, 'patched.js'), 'module.exports = 2;');
  writeFileSync(join(work, 'patch/index.js'), 'module.exports = 2;');
  writeFileSync(join(work, 'plain.js'), '');
  for (const command of [
    'cp patched.js node_modules/pkg/index.js',
    'cp -- patch/index.js node_modules/pkg',
    'curl -fsS -o node_modules/pkg/index.js http://localhost:3004/health',
    'curl -fsS http://localhost:3004/health > node_modules/pkg/index.js',
    'cat patched.js > node_modules/pkg/index.js',
    `cd ${work} && cp patched.js node_modules/pkg/index.js`,
    'ls node_modules/pkg; cp -p patched.js node_modules/pkg/index.js',
  ])
    for (const result of both(command, work)) {
      assert.equal(result.decision, 'deny', `${command}\n${JSON.stringify(result)}`);
      assert.equal(result.reasonCode, 'shared_inode_write', command);
    }
  for (const command of [
    'cp patched.js plain.js',
    'cp patched.js fresh.js',
    'cat node_modules/pkg/index.js > plain.js',
    'curl -fsS -o plain.js http://localhost:3004/health',
    // codex61-sol review of #7498 at 228b09be39 (evidence f306-review-7498-sol61/r6): cp -n
    // leaves the existing file alone, and unlinking first makes the copy a new inode, which is
    // the safe way to patch a hard-linked dependency. A link count read before an earlier
    // segment ran is not bound to the later write, so it is deferred.
    'cp -n -- patched.js node_modules/pkg/index.js',
    'rm -- node_modules/pkg/index.js && cp -- patched.js node_modules/pkg/index.js',
    'trash node_modules/pkg/index.js; cp patched.js node_modules/pkg/index.js',
    'rm -f node_modules/pkg/index.js && curl -fsS -o node_modules/pkg/index.js http://localhost:3004/health',
    'unlink node_modules/pkg/index.js; cat patched.js > node_modules/pkg/index.js',
  ])
    for (const result of both(command, work))
      assert.equal(result.decision, 'allow', `${command}\n${JSON.stringify(result)}`);
});
