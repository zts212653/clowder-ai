import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { connectedClient, fixture, git } from './lib/worktree-finish-fixture.mjs';
import { processRefs } from './lib/worktree-reaper-probes.mjs';

async function waitForNativePeer(path, gitDir, clientPid) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const refs = processRefs({ excludePids: [process.pid], observerPid: process.pid });
    if (refs?.openFilesComplete) {
      const daemon = refs.argvProcesses.find(
        (row) =>
          /git fsmonitor--daemon run /.test(row.command) &&
          [path, gitDir].every((location) =>
            refs.openFileProcesses.some((file) => file.pid === row.pid && file.path === location),
          ),
      );
      const peers = new Set(refs.unixFiles.filter((file) => file.pid === clientPid).map((file) => file.path));
      if (
        daemon &&
        refs.unixFiles.some(
          (file) =>
            file.pid === daemon.pid && file.path?.endsWith('fsmonitor--daemon.ipc') && peers.has(`->${file.pcb}`),
        )
      )
        return { refs, daemonPid: daemon.pid };
    }
    assert.ok(Date.now() < deadline, 'the independent native Git process must accept this exact client');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForStartedNativeDaemon(path, gitDir) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const refs = processRefs({ excludePids: [process.pid], observerPid: process.pid });
    if (refs?.openFilesComplete) {
      const owned = refs.argvProcesses.filter((row) => {
        if (
          ![path, gitDir].every((location) =>
            refs.openFileProcesses.some((file) => file.pid === row.pid && file.path === location),
          )
        ) {
          return false;
        }
        let command = row.command;
        // Darwin bulk ps can expose only `(git)` under load; re-observe that exact PID before matching.
        if (command === '(git)' && Number.isSafeInteger(row.pid) && row.pid > 0) {
          const observed = spawnSync('ps', ['-ww', '-p', String(row.pid), '-o', 'command='], {
            encoding: 'utf8',
            timeout: 2000,
          });
          command = observed.status === 0 ? observed.stdout.trim() : '';
        }
        return /git fsmonitor--daemon run /.test(command);
      });
      if (owned.length === 1) return owned[0].pid;
      assert.ok(owned.length <= 1, 'exact fixture root must not match multiple native daemons');
    }
    assert.ok(Date.now() < deadline, 'exact fixture root must identify its own newly started daemon');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function spawnReadyProcess(code, cwd, children) {
  const proc = spawn('python3', ['-I', '-S', '-c', code], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(proc);
  const [ready] = await Promise.race([
    once(proc.stdout, 'data'),
    once(proc, 'exit').then(([exitCode]) => {
      throw new Error(`fixture helper exited before ready: ${exitCode}`);
    }),
  ]);
  assert.equal(ready.toString().trim(), 'ready');
  return proc;
}

async function askProcess(proc, expected) {
  const read = once(proc.stdout, 'data');
  proc.stdin.write('check\n');
  const [reply] = await read;
  assert.equal(reply.toString().trim(), expected);
  assert.equal(proc.exitCode, null);
}

describe(
  'finish preserves established Unix IPC consumers',
  { skip: process.platform !== 'darwin', timeout: 180000 },
  () => {
    let fx;
    let path;
    let child;
    let extraChildren;
    let socket;
    let pausedPid;
    let independentPath;
    let externalDirs;
    const stableProcesses = () => {
      const refs = processRefs({ excludePids: [process.pid], observerPid: process.pid });
      assert.ok(refs?.openFilesComplete);
      return () => refs;
    };
    const makeExternalDir = (prefix = '/tmp/worktree-socket-') => {
      const dir = mkdtempSync(prefix);
      externalDirs.push(dir);
      return dir;
    };
    beforeEach(() => {
      fx = fixture({ tempDirectory: '/tmp' });
      git(fx.repo, 'config', 'core.fsmonitor', 'false');
      path = fx.make();
      socket = join(git(path, 'rev-parse', '--absolute-git-dir').trim(), 'fsmonitor--daemon.ipc');
      extraChildren = [];
      externalDirs = [];
    });
    afterEach(async () => {
      if (pausedPid) process.kill(pausedPid, 'SIGCONT');
      pausedPid = undefined;
      for (const proc of [child, ...extraChildren]) {
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          const exited = once(proc, 'exit');
          proc.kill('SIGTERM');
          await exited;
        }
      }
      child = undefined;
      extraChildren = [];
      if (independentPath) spawnSync('git', ['-C', independentPath, 'fsmonitor--daemon', 'stop']);
      independentPath = undefined;
      for (const dir of externalDirs) rmSync(dir, { recursive: true, force: true });
      externalDirs = [];
      spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'stop']);
      rmSync(fx.root, { recursive: true, force: true });
    });
    const startClient = async (code, cwd = git(path, 'rev-parse', '--absolute-git-dir').trim()) => {
      child = await spawnReadyProcess(code, cwd, []);
    };
    const checkConnection = async (expected = 'open') => askProcess(child, expected);

    const createRealColdFsmonitorSocket = async () => {
      git(path, 'config', '--worktree', 'core.fsmonitor', 'true');
      const daemon = spawn('git', ['-C', path, 'fsmonitor--daemon', 'run'], { cwd: fx.repo, stdio: 'ignore' });
      extraChildren.push(daemon);
      const deadline = Date.now() + 5000;
      while (spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'status']).status !== 0) {
        assert.equal(daemon.exitCode, null, 'daemon exited before becoming ready');
        assert.ok(Date.now() < deadline, 'native daemon readiness deadline');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const exited = once(daemon, 'exit');
      daemon.kill('SIGKILL'); // Only this fixture's foreground child; leave a real Git-created stale UDS.
      await exited;
      assert.equal(lstatSync(socket).isSocket(), true);
    };

    const assertRouteAReleasedWithRestoreBoundary = async ({ probe }) => {
      mkdirSync(join(path, '.cat-cafe'), { recursive: true });
      writeFileSync(join(path, '.cat-cafe/pre-removal.txt'), 'verified snapshot\n');
      git(path, 'config', '--worktree', 'catcafe.test.marker', 'preserved-config');
      const head = git(path, 'rev-parse', 'HEAD').trim();

      const receipt = fx.finish(path, { cwdProbe: probe });
      assert.equal(receipt.state, 'released');
      assert.equal(receipt.storageDisposition, 'removed');
      assert.equal(existsSync(path), false);
      assert.equal(existsSync(socket), false);
      assert.deepEqual(fx.finish(path, { mode: 'check' }), receipt);

      // Accepted Route A tradeoff: a hidden detached consumer reading the removed path after release
      // fails with ENOENT rather than staying uninterrupted online.
      await checkConnection('enoent');

      // G7 recovery boundary: restore brings back the verified pre-removal snapshot exactly.
      execFileSync('/bin/sh', ['-c', receipt.restore], { cwd: fx.repo, stdio: 'pipe' });
      assert.equal(git(path, 'rev-parse', 'HEAD').trim(), head);
      assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), 'original\n');
      assert.equal(readFileSync(join(path, '.cat-cafe/pre-removal.txt'), 'utf8'), 'verified snapshot\n');
      assert.equal(git(path, 'config', '--worktree', 'catcafe.test.marker').trim(), 'preserved-config');

      const second = fx.finish(path, { cwdProbe: undefined });
      assert.equal(second.state, 'released');
      assert.equal(second.storageDisposition, 'removed');
      assert.equal(existsSync(path), false);
      assert.deepEqual(fx.finish(path, { mode: 'check' }), second);
    };

    for (const bound of [false, true]) {
      it(`does not stop a native Git monitor with a connected client outside its cwd, client bound=${bound}`, async () => {
        git(path, 'config', '--worktree', 'core.fsmonitor', 'true');
        git(path, 'fsmonitor--daemon', 'start');
        await startClient(connectedClient('fsmonitor--daemon.ipc', bound));
        assert.throws(() => fx.finish(path, { cwdProbe: undefined }), /active Unix IPC consumer/);
        assert.equal(spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'status']).status, 0);
        await checkConnection();
        assert.equal(existsSync(path), true);
      });
    }

    it('protects a queued native connection before the server has an accepted descriptor', async () => {
      git(path, 'fsmonitor--daemon', 'start');
      pausedPid = await waitForStartedNativeDaemon(path, dirname(socket));
      process.kill(pausedPid, 'SIGSTOP'); // Only the daemon just started for this exact temporary checkout.
      assert.match(
        spawnSync('ps', ['-p', String(pausedPid), '-o', 'state='], { encoding: 'utf8' }).stdout.trim(),
        /^T/,
      );
      await startClient(connectedClient());
      assert.throws(() => fx.finish(path, { cwdProbe: undefined }), /active Unix IPC consumer/);
      await checkConnection();
      assert.equal(existsSync(path), true);
    });

    it('preserves the monitor when its Unix descriptor identity cannot be resolved', () => {
      git(path, 'fsmonitor--daemon', 'start');
      const refs = processRefs({ excludePids: [process.pid], observerPid: process.pid });
      assert.ok(refs);
      assert.throws(
        () => fx.finish(path, { cwdProbe: () => ({ ...refs, unixFiles: [] }) }),
        /target Unix descriptors unknown/,
      );
      assert.equal(spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'status']).status, 0);
    });

    for (const relativeBind of ['fsmonitor--daemon.ipc', './fsmonitor--daemon.ipc']) {
      it(`preserves communicating endpoints after the listener closed for target-name relative bind=${relativeBind}`, async () => {
        await startClient(`import os,socket,sys
root=os.path.dirname(open('gitdir').read().strip())
listener=socket.socket(socket.AF_UNIX); listener.bind(${JSON.stringify(relativeBind)})
listener.listen(1); client=socket.socket(socket.AF_UNIX); client.connect('fsmonitor--daemon.ipc')
server,_=listener.accept(); listener.close(); os.chdir('/')
client.sendall(b'ping'); assert server.recv(4)==b'ping'
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
assert open(os.path.join(root,'README.md')).read().strip()=='original'
print('open',flush=True); sys.stdin.readline()
`);
        const inode = lstatSync(socket).ino;
        assert.equal(spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'status']).status, 1);
        assert.throws(() => fx.finish(path, { cwdProbe: stableProcesses() }), /detached Unix IPC endpoint/);
        await checkConnection();
        assert.equal(lstatSync(socket).ino, inode);
        assert.equal(existsSync(path), true);
      });
    }

    for (const [label, addressExpr] of [
      [
        'checkout absolute /tmp alias with dotdot',
        (checkoutPath) => {
          const viaTmp = checkoutPath.replace(/^\/private\/tmp\//, '/tmp/');
          return { bindAddress: `${viaTmp}/sub/../d.sock`, subdir: join(checkoutPath, 'sub') };
        },
      ],
      [
        'private gitDir absolute /tmp alias with dotdot',
        (_checkoutPath, gitDir) => {
          const viaTmp = gitDir.replace(/^\/private\/tmp\//, '/tmp/');
          return { bindAddress: `${viaTmp}/sub/../d.sock`, subdir: join(gitDir, 'sub') };
        },
      ],
    ]) {
      it(`blocks detached Unix IPC endpoint normalized inside target scope: ${label}`, async () => {
        await createRealColdFsmonitorSocket();
        const gitDir = dirname(socket);
        const { bindAddress, subdir } = addressExpr(path, gitDir);
        mkdirSync(subdir, { recursive: true });
        child = spawn(
          'python3',
          [
            '-I',
            '-S',
            '-c',
            `import json,os,socket,sys
cfg=json.loads(sys.stdin.readline())
addr=cfg['addr']
listener=socket.socket(socket.AF_UNIX); listener.bind(addr); listener.listen(1)
client=socket.socket(socket.AF_UNIX); client.connect(addr); server,_=listener.accept()
listener.close(); os.unlink(addr); os.rmdir(cfg['subdir']); os.chdir('/')
client.sendall(b'ping'); assert server.recv(4)==b'ping'
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
print('open',flush=True); sys.stdin.readline()
`,
          ],
          { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] },
        );
        child.stdin.write(`${JSON.stringify({ addr: bindAddress, subdir })}\n`);
        const [ready] = await Promise.race([
          once(child.stdout, 'data'),
          once(child, 'exit').then(([exitCode]) => {
            throw new Error(`fixture helper exited before ready: ${exitCode}`);
          }),
        ]);
        assert.equal(ready.toString().trim(), 'ready');
        const inode = lstatSync(socket).ino;
        assert.throws(
          () => fx.finish(path, { cwdProbe: stableProcesses() }),
          /detached Unix IPC endpoint targeting checkout scope/,
        );
        await checkConnection();
        assert.equal(lstatSync(socket).ino, inode);
        assert.equal(existsSync(path), true);
      });
    }

    for (const [label, targetDir] of [
      ['checkout via stable symlink and dotdot', (checkoutPath) => join(checkoutPath, '.cat-cafe')],
      ['private gitDir via stable symlink and dotdot', (_checkoutPath, gitDir) => gitDir],
    ]) {
      it(`blocks detached Unix IPC endpoint after socket unlink when stable symlink+dotdot still resolves into target: ${label}`, async () => {
        await createRealColdFsmonitorSocket();
        const gitDir = dirname(socket);
        const targetParent = targetDir(path, gitDir);
        const subdir = join(targetParent, 'sub');
        mkdirSync(subdir, { recursive: true });
        const extDir = makeExternalDir();
        const linkPath = join(extDir, 'link');
        symlinkSync(subdir, linkPath);
        const bindAddress = `${linkPath}/../d.sock`;
        const resolvedSocketPath = join(targetParent, 'd.sock');
        child = spawn(
          'python3',
          [
            '-I',
            '-S',
            '-c',
            `import json,os,socket,sys
cfg=json.loads(sys.stdin.readline())
addr=cfg['addr']
listener=socket.socket(socket.AF_UNIX); listener.bind(addr); listener.listen(1)
client=socket.socket(socket.AF_UNIX); client.connect(addr); server,_=listener.accept()
listener.close(); os.chdir('/')
client.sendall(b'ping'); assert server.recv(4)==b'ping'
print('ready',flush=True); sys.stdin.readline()
os.unlink(addr)
print('unlinked',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
print('open',flush=True); sys.stdin.readline()
`,
          ],
          { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] },
        );
        child.stdin.write(`${JSON.stringify({ addr: bindAddress })}\n`);
        const [ready] = await Promise.race([
          once(child.stdout, 'data'),
          once(child, 'exit').then(([exitCode]) => {
            throw new Error(`fixture helper exited before ready: ${exitCode}`);
          }),
        ]);
        assert.equal(ready.toString().trim(), 'ready');
        assert.equal(existsSync(resolvedSocketPath), true);

        const inode = lstatSync(socket).ino;
        assert.throws(
          () => fx.finish(path, { cwdProbe: stableProcesses() }),
          /detached Unix IPC endpoint targeting checkout scope/,
        );

        // Unlink the leaf socket while the stable symlink+.. parent still resolves into the target.
        await askProcess(child, 'unlinked');
        assert.equal(existsSync(resolvedSocketPath), false);
        assert.throws(
          () => fx.finish(path, { cwdProbe: stableProcesses() }),
          /detached Unix IPC endpoint targeting checkout scope/,
        );
        await checkConnection();
        assert.equal(lstatSync(socket).ino, inode);
        assert.equal(existsSync(path), true);
      });
    }

    for (const [label, netstatFailure] of [
      ['non-zero exit', () => ({ status: 1, stdout: '', stderr: 'netstat failed' })],
      ['malformed header', () => ({ status: 0, stdout: 'Unexpected header\n', stderr: '' })],
      [
        'malformed row',
        () => ({
          status: 0,
          stdout:
            'Active LOCAL (UNIX) domain sockets\n' +
            'Address Type Recv-Q Send-Q Inode Conn Refs Nextref rxbytes txbytes rhiwat shiwat process:pid state options gencnt flags flags1 usecnt rtncnt fltrs Addr\n' +
            'bad-row\n',
          stderr: '',
        }),
      ],
    ]) {
      it(`fails closed when netstat observation fails during cold IPC check: ${label}`, async (t) => {
        await createRealColdFsmonitorSocket();
        const inode = lstatSync(socket).ino;
        const realSpawnSync = childProcess.spawnSync;
        t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
          if (command === '/usr/sbin/netstat') return netstatFailure();
          return realSpawnSync(command, args, options);
        });
        syncBuiltinESMExports();
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
        assert.throws(
          () => fx.finish(path, { cwdProbe: stableProcesses() }),
          /Unix connection (observations|format|identity) unknown/,
        );
        assert.equal(lstatSync(socket).ino, inode);
        assert.equal(existsSync(path), true);
      });
    }

    it('rejects custom fsmonitor.socketDir with cold IPC intact', async () => {
      await createRealColdFsmonitorSocket();
      const customDir = makeExternalDir('/tmp/worktree-custom-sockdir-');
      git(path, 'config', '--worktree', 'fsmonitor.socketDir', customDir);
      const inode = lstatSync(socket).ino;
      assert.throws(() => fx.finish(path, { cwdProbe: stableProcesses() }), /custom or unknown socket directory/);
      assert.equal(lstatSync(socket).ino, inode);
      assert.equal(existsSync(path), true);
    });

    it('protects a moved socket after another listener takes its original absolute address', async () => {
      const externalSocketDir = makeExternalDir();
      await startClient(`import os,socket,sys
root=os.path.dirname(open('gitdir').read().strip())
alias=${JSON.stringify(join(externalSocketDir, 'listener.sock'))}
listener=socket.socket(socket.AF_UNIX); listener.bind(alias); os.rename(alias,'fsmonitor--daemon.ipc'); listener.listen(1)
other=socket.socket(socket.AF_UNIX); other.bind(alias); other.listen(1)
client=socket.socket(socket.AF_UNIX); client.connect('fsmonitor--daemon.ipc'); server,_=listener.accept()
listener.close(); os.chdir('/')
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
assert open(os.path.join(root,'README.md')).read().strip()=='original'
print('open',flush=True); sys.stdin.readline()
`);
      const inode = lstatSync(socket).ino;
      assert.throws(() => fx.finish(path, { cwdProbe: stableProcesses() }), /cold IPC placement changed/);
      await checkConnection();
      assert.equal(lstatSync(socket).ino, inode);
      assert.equal(existsSync(path), true);
    });

    it('protects a communicating endpoint when its Git directory is renamed beside a replacement listener', async () => {
      const renamedGitDir = `${dirname(socket)}-m`;
      await startClient(`import os,socket,sys
old=os.getcwd()
renamed=old+'-m'
root=os.path.dirname(open('gitdir').read().strip())
name='fsmonitor--daemon.ipc'
listener=socket.socket(socket.AF_UNIX); listener.bind(os.path.join(old,name)); listener.listen(1)
os.rename(old,renamed)
with open(os.path.join(root,'.git'),'w') as git_link: git_link.write('gitdir: '+renamed+'\\n')
os.mkdir(old)
other=socket.socket(socket.AF_UNIX); other.bind(os.path.join(old,name)); other.listen(1)
client=socket.socket(socket.AF_UNIX); client.connect(name); server,_=listener.accept()
listener.close(); os.chdir('/')
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
assert open(os.path.join(root,'README.md')).read().strip()=='original'
print('open',flush=True); sys.stdin.readline()
`);
      const renamedSocket = join(renamedGitDir, 'fsmonitor--daemon.ipc');
      const inode = lstatSync(renamedSocket).ino;
      assert.throws(() => fx.finish(path, { cwdProbe: undefined }), /cold IPC placement changed/);
      await checkConnection();
      assert.equal(lstatSync(renamedSocket).ino, inode);
      assert.equal(existsSync(path), true);
    });

    // Auditable Route A contract evidence for the 5 retired synthetic hidden-consumer scenarios:
    // online guard no longer blocks these hidden non-target-named clients, their post-removal reads fail
    // with ENOENT as explicitly accepted, and G7 restores the exact pre-removal verified snapshot.
    it('Route A hidden-consumer boundary #1: same-dir renamed relative socket releases with G7 restore boundary', async () => {
      await startClient(`import os,socket,sys
root=os.path.dirname(open('gitdir').read().strip())
listener=socket.socket(socket.AF_UNIX); listener.bind('original.sock')
os.rename('original.sock','fsmonitor--daemon.ipc')
listener.listen(1); client=socket.socket(socket.AF_UNIX); client.connect('fsmonitor--daemon.ipc')
server,_=listener.accept(); listener.close(); os.chdir('/')
client.sendall(b'ping'); assert server.recv(4)==b'ping'
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
try:
 open(os.path.join(root,'README.md')).read()
 print('still-present',flush=True)
except FileNotFoundError:
 print('enoent',flush=True)
sys.stdin.readline()
`);
      assert.equal(spawnSync('git', ['-C', path, 'fsmonitor--daemon', 'status']).status, 1);
      await assertRouteAReleasedWithRestoreBoundary({ probe: stableProcesses() });
    });

    for (const [idx, renameSocket] of [
      [2, false],
      [3, true],
    ]) {
      it(`Route A hidden-consumer boundary #${idx}: rebound external symlink alias (renamed=${renameSocket}) releases with G7 restore boundary`, async () => {
        const externalSocketDir = makeExternalDir();
        await startClient(`import os,socket,sys
root=os.path.dirname(open('gitdir').read().strip())
outside=${JSON.stringify(externalSocketDir)}
alias=os.path.join(outside,'alias')
alternate=os.path.join(outside,'alternate')
os.mkdir(alternate); os.symlink(os.getcwd(),alias)
name='fsmonitor--daemon.ipc'
original=os.path.join(alias,${renameSocket ? "'first.sock'" : 'name'})
listener=socket.socket(socket.AF_UNIX); listener.bind(original)
${renameSocket ? "os.rename('first.sock',name)" : ''}
listener.listen(1)
os.unlink(alias); os.symlink(alternate,alias)
other=socket.socket(socket.AF_UNIX); other.bind(original); other.listen(1)
client=socket.socket(socket.AF_UNIX); client.connect(name); server,_=listener.accept()
listener.close(); os.chdir('/')
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
try:
 open(os.path.join(root,'README.md')).read()
 print('still-present',flush=True)
except FileNotFoundError:
 print('enoent',flush=True)
sys.stdin.readline()
`);
        await assertRouteAReleasedWithRestoreBoundary({ probe: stableProcesses() });
      });
    }

    for (const [idx, swapDirectory] of [
      [4, false],
      [5, true],
    ]) {
      it(`Route A hidden-consumer boundary #${idx}: older listener alias rebound (directory swapped=${swapDirectory}) releases with G7 restore boundary`, async () => {
        const externalSocketDir = makeExternalDir();
        const switchAddress = swapDirectory
          ? `
current=os.path.join(outside,'current')
saved=os.path.join(outside,'saved')
staged=os.path.join(outside,'staged')
inner=os.path.join(current,'inner')
alias=os.path.join(inner,'peer.sock')
os.makedirs(inner)
other=socket.socket(socket.AF_UNIX); other.bind(alias); other.listen(1)
os.rename(current,saved); os.makedirs(inner)
os.symlink(os.path.join(os.getcwd(),name),alias)
listener=socket.socket(socket.AF_UNIX); listener.bind(alias); listener.listen(1)
os.rename(current,staged); os.rename(saved,current)
os.mkdir(os.path.join(current,'unrelated'))
`
          : `
alias=os.path.join(outside,'alias.sock')
alternate=os.path.join(outside,'alternate')
os.mkdir(alternate)
other_path=os.path.join(alternate,'other.sock')
os.symlink(other_path,alias)
other=socket.socket(socket.AF_UNIX); other.bind(alias); other.listen(1)
os.unlink(alias); os.symlink(os.path.join(os.getcwd(),name),alias)
listener=socket.socket(socket.AF_UNIX); listener.bind(alias); listener.listen(1)
os.unlink(alias); os.symlink(other_path,alias)
`;
        await startClient(`import os,socket,sys
root=os.path.dirname(open('gitdir').read().strip())
outside=${JSON.stringify(externalSocketDir)}
name='fsmonitor--daemon.ipc'
${switchAddress}
client=socket.socket(socket.AF_UNIX); client.connect(name); server,_=listener.accept()
listener.close(); os.chdir('/')
print('ready',flush=True); sys.stdin.readline()
server.sendall(b'pong'); assert client.recv(4)==b'pong'
try:
 open(os.path.join(root,'README.md')).read()
 print('still-present',flush=True)
except FileNotFoundError:
 print('enoent',flush=True)
sys.stdin.readline()
`);
        await assertRouteAReleasedWithRestoreBoundary({ probe: undefined });
      });
    }

    it('finishes cold IPC under real concurrent external Unix sockets without filtering netstat, restores full state, and finishes again', async (t) => {
      // Create two distinct historical commits: one reachable only via HEAD reflog, and another
      // reachable only via a worktree-private ref (refs/worktree/private-note).
      const baseHead = git(path, 'rev-parse', 'HEAD').trim();
      writeFileSync(join(path, 'temp-reflog.txt'), 'reflog history\n');
      git(path, 'add', 'temp-reflog.txt');
      git(path, 'commit', '-qm', 'temp reflog commit');
      const reflogOid = git(path, 'rev-parse', 'HEAD').trim();
      git(path, 'reset', '--hard', baseHead);
      const baseTree = git(path, 'rev-parse', `${baseHead}^{tree}`).trim();
      const privateRefOid = git(
        path,
        'commit-tree',
        baseTree,
        '-p',
        baseHead,
        '-m',
        'worktree private ref only',
      ).trim();
      git(path, 'update-ref', 'refs/worktree/private-note', privateRefOid);
      assert.equal(git(path, 'rev-parse', 'HEAD').trim(), baseHead);
      assert.notEqual(reflogOid, baseHead);
      assert.notEqual(privateRefOid, baseHead);
      assert.notEqual(privateRefOid, reflogOid);

      // Prepare external noise root and start noise #3 (resident connection whose socket and parent dir
      // strictly predate the target cold socket) BEFORE creating the cold fsmonitor socket.
      const noiseDir = makeExternalDir('/tmp/worktree-noise-');
      const parentCtimeDir = join(noiseDir, 'refreshed-parent');
      mkdirSync(parentCtimeDir, { recursive: true });
      const parentCtimeSock = join(parentCtimeDir, 'resident.sock');
      const parentCtimePeer = await spawnReadyProcess(
        `import os,socket,sys
addr=${JSON.stringify(parentCtimeSock)}
bump=${JSON.stringify(join(parentCtimeDir, 'bump-ctime'))}
s=socket.socket(socket.AF_UNIX); s.bind(addr); s.listen(1)
c=socket.socket(socket.AF_UNIX); c.connect(addr); a,_=s.accept()
os.chdir('/')
print('ready',flush=True)
for line in sys.stdin:
 cmd=line.strip()
 if cmd=='bump':
  open(bump,'w').close(); os.unlink(bump)
  print('bumped',flush=True)
 else:
  a.sendall(b'ok'); assert c.recv(2)==b'ok'
  print('open',flush=True)
`,
        noiseDir,
        extraChildren,
      );
      const residentSockCtimeNs = lstatSync(parentCtimeSock, { bigint: true }).ctimeNs;
      const parentCtimeBeforeNs = lstatSync(parentCtimeDir, { bigint: true }).ctimeNs;
      await new Promise((resolve) => setTimeout(resolve, 25));

      await createRealColdFsmonitorSocket();
      const inode = lstatSync(socket).ino;
      const coldBirthNs = lstatSync(socket, { bigint: true }).birthtimeNs;
      assert.ok(residentSockCtimeNs < coldBirthNs, 'resident socket must predate target cold socket');
      assert.ok(parentCtimeBeforeNs < coldBirthNs, 'parent dir ctime must predate target cold socket before refresh');

      // Refresh the same-UID parent directory ctime strictly AFTER target cold socket birth while keeping
      // resident.sock itself older than coldBirthNs.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const bumped = once(parentCtimePeer.stdout, 'data');
      parentCtimePeer.stdin.write('bump\n');
      assert.equal((await bumped)[0].toString().trim(), 'bumped');
      const parentCtimeAfterNs = lstatSync(parentCtimeDir, { bigint: true }).ctimeNs;
      assert.ok(parentCtimeAfterNs > parentCtimeBeforeNs, 'parent dir ctime must advance after refresh');
      assert.ok(parentCtimeAfterNs >= coldBirthNs, 'refreshed parent dir ctime must be >= target cold socket birth');
      assert.equal(
        lstatSync(parentCtimeSock, { bigint: true }).ctimeNs,
        residentSockCtimeNs,
        'resident socket ctime itself must stay older than target cold socket',
      );

      // Noise #1: Late-born external listener + accepted connection (ctime strictly after target cold socket birth)
      const lateSock = join(noiseDir, 'late-born.sock');
      const latePeer = await spawnReadyProcess(
        `import os,socket,sys,time
time.sleep(0.02)
addr=${JSON.stringify(lateSock)}
s=socket.socket(socket.AF_UNIX); s.bind(addr); s.listen(1)
c=socket.socket(socket.AF_UNIX); c.connect(addr); a,_=s.accept(); os.chdir('/')
print('ready',flush=True)
for _ in sys.stdin:
 a.sendall(b'ok'); assert c.recv(2)==b'ok'; print('open',flush=True)
`,
        noiseDir,
        extraChildren,
      );
      assert.ok(lstatSync(lateSock, { bigint: true }).ctimeNs > coldBirthNs);

      // Noise #2: Deleted external address (ENOENT detached connection, like SSH multiplex) + sibling-prefix external socket
      const deletedSock = join(noiseDir, 'deleted-external.sock');
      const siblingPrefixDir = `${path}-sibling`;
      mkdirSync(siblingPrefixDir, { recursive: true });
      externalDirs.push(siblingPrefixDir);
      const siblingPrefixSock = join(siblingPrefixDir, 'sibling-peer.sock');
      const deletedPeer = await spawnReadyProcess(
        `import os,socket,sys
addr=${JSON.stringify(deletedSock)}
sib=${JSON.stringify(siblingPrefixSock)}
s=socket.socket(socket.AF_UNIX); s.bind(addr); s.listen(1)
c=socket.socket(socket.AF_UNIX); c.connect(addr); a,_=s.accept()
s.close(); os.unlink(addr)
s2=socket.socket(socket.AF_UNIX); s2.bind(sib); s2.listen(1)
c2=socket.socket(socket.AF_UNIX); c2.connect(sib); a2,_=s2.accept()
s2.close(); os.unlink(sib); os.chdir('/')
print('ready',flush=True)
for _ in sys.stdin:
 a.sendall(b'ok'); assert c.recv(2)==b'ok'
 a2.sendall(b'ok'); assert c2.recv(2)==b'ok'
 print('open',flush=True)
`,
        noiseDir,
        extraChildren,
      );
      assert.equal(existsSync(deletedSock), false);
      assert.equal(existsSync(siblingPrefixSock), false);

      // Also keep an independent native Git monitor running with a connected client (tests #7310 (git) reobservation)
      independentPath = fx.make('cat-cafe-independent-monitor');
      git(independentPath, 'fsmonitor--daemon', 'start');
      const independentGitDir = git(independentPath, 'rev-parse', '--absolute-git-dir').trim();
      await startClient(connectedClient(), independentGitDir);
      const { refs, daemonPid } = await waitForNativePeer(independentPath, independentGitDir, child.pid);

      mkdirSync(join(path, '.cat-cafe'));
      writeFileSync(join(path, '.cat-cafe/private.txt'), 'preserved output\n');
      const until = new Date(Date.now() + 86_400_000).toISOString();
      fx.finish(path, { mode: 'retain', reason: 'original cold socket', until });
      assert.equal(fx.finish(path, { mode: 'check' }).state, 'retained');
      assert.throws(() => fx.finish(path, { sourceRef: 'task:other' }), /retention source mismatch/);
      assert.throws(
        () => fx.finish(path, { cwdProbe: () => ({ ...refs, openFilesComplete: false }) }),
        /socket holder observations unknown/,
      );

      const archiveRoot = join(fx.root, '.worktree-release-archives');
      writeFileSync(archiveRoot, 'cannot create an archive directory');
      assert.throws(() => fx.finish(path, { cwdProbe: () => refs }), /worktree release incomplete.*EEXIST.*mkdir/);
      assert.equal(lstatSync(socket).ino, inode);
      assert.equal(existsSync(`${socket}.lock`), false);
      assert.equal(fx.finish(path, { mode: 'check' }).state, 'retained');
      rmSync(archiveRoot);

      const argvProcesses = refs.argvProcesses.map((row) =>
        row.pid === daemonPid ? { ...row, command: '(git)' } : row,
      );
      const placeholderRefs = { ...refs, argvProcesses, argv: argvProcesses.map((row) => row.command) };
      const nativeCommand = refs.argvProcesses.find((row) => row.pid === daemonPid).command;
      const realExec = childProcess.execFileSync;
      let argvAvailable = false;
      let reobserved = 0;
      t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
        if (command === 'ps' && args[0] === '-ww' && args[2] === String(daemonPid)) {
          assert.deepEqual(args, ['-ww', '-p', String(daemonPid), '-o', 'command=']);
          reobserved++;
          return argvAvailable ? `${nativeCommand}\n` : '(git)\n';
        }
        return realExec(command, args, options);
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      assert.throws(() => fx.finish(path, { cwdProbe: () => placeholderRefs }), /detached Unix IPC endpoint/);
      assert.equal(existsSync(path), true);
      assert.equal(lstatSync(socket).ino, inode);
      assert.equal(fx.finish(path, { mode: 'check' }).state, 'retained');
      assert.equal(child.exitCode, null);
      const unknownObservations = reobserved;
      argvAvailable = true;

      // First real finish under unfiltered live macOS netstat + all 3 external noise classes + independent daemon:
      const receipt = fx.finish(path, { cwdProbe: () => placeholderRefs });
      assert.ok(reobserved > unknownObservations, 'release must reobserve the independent daemon argv');
      assert.equal(receipt.state, 'released');
      assert.equal(receipt.storageDisposition, 'removed');
      assert.equal(existsSync(path), false);
      assert.equal(existsSync(socket), false);
      assert.deepEqual(fx.finish(path, { mode: 'check' }), receipt);

      // Layer 1 (Archive & pinned refs readback): originals, config.worktree, old reflog, and private ref
      assert.equal(
        readFileSync(join(receipt.archivePath, 'files/.cat-cafe/private.txt'), 'utf8'),
        'preserved output\n',
      );
      const manifest = JSON.parse(readFileSync(join(receipt.archivePath, 'manifest.json'), 'utf8'));
      const pinnedHeads = new Set(manifest.pinnedRefs.map((item) => item.head));
      assert.equal(pinnedHeads.has(baseHead), true);
      assert.equal(pinnedHeads.has(reflogOid), true);
      assert.equal(pinnedHeads.has(privateRefOid), true);
      const archivedReflog = readFileSync(join(receipt.archivePath, 'git-metadata/logs/HEAD'), 'utf8');
      assert.match(archivedReflog, new RegExp(reflogOid));
      assert.doesNotMatch(archivedReflog, new RegExp(privateRefOid));
      const archivedPrivateRef = readFileSync(
        join(receipt.archivePath, 'git-metadata/refs/worktree/private-note'),
        'utf8',
      ).trim();
      assert.equal(archivedPrivateRef, privateRefOid);
      for (const pinned of manifest.pinnedRefs) {
        assert.equal(git(fx.repo, 'rev-parse', '--verify', pinned.ref).trim(), pinned.head);
      }

      // Layer 2 (Restored worktree direct readback): HEAD, ignored original, and config.worktree are restored
      // directly into the worktree; old reflog and refs/worktree/* remain in archive + pinned refs until replayed.
      execFileSync('/bin/sh', ['-c', receipt.restore], { cwd: fx.repo, stdio: 'pipe' });
      assert.equal(git(path, 'rev-parse', 'HEAD').trim(), baseHead);
      assert.equal(git(path, 'config', '--worktree', 'core.fsmonitor').trim(), 'true');
      assert.equal(readFileSync(join(path, '.cat-cafe/private.txt'), 'utf8'), 'preserved output\n');
      assert.equal(
        readFileSync(join(git(path, 'rev-parse', '--absolute-git-dir').trim(), 'config.worktree'), 'utf8'),
        readFileSync(join(receipt.archivePath, 'git-metadata/config.worktree'), 'utf8'),
      );
      assert.doesNotMatch(git(path, 'reflog', 'show', '--format=%H', 'HEAD'), new RegExp(reflogOid));
      assert.equal(spawnSync('git', ['-C', path, 'rev-parse', '--verify', 'refs/worktree/private-note']).status, 128);

      // Layer 3 (Replayable history verification from archive + pinned refs):
      assert.equal(git(path, 'show', `${reflogOid}:temp-reflog.txt`), 'reflog history\n');
      assert.equal(git(path, 'log', '-1', '--format=%s', privateRefOid).trim(), 'worktree private ref only');
      git(path, 'update-ref', 'refs/worktree/private-note', archivedPrivateRef);
      assert.equal(git(path, 'rev-parse', '--verify', 'refs/worktree/private-note').trim(), privateRefOid);

      // All external concurrent connections remain alive and uninterrupted:
      await askProcess(latePeer, 'open');
      await askProcess(deletedPeer, 'open');
      await askProcess(parentCtimePeer, 'open');

      // Second real finish -> same-source --check on the restored checkout:
      const secondReceipt = fx.finish(path, { cwdProbe: undefined });
      assert.equal(secondReceipt.state, 'released');
      assert.equal(secondReceipt.storageDisposition, 'removed');
      assert.equal(existsSync(path), false);
      assert.deepEqual(fx.finish(path, { mode: 'check' }), secondReceipt);
      assert.notEqual(basename(secondReceipt.archivePath), basename(receipt.archivePath));
      assert.equal(
        readFileSync(join(secondReceipt.archivePath, 'git-metadata/refs/worktree/private-note'), 'utf8').trim(),
        privateRefOid,
      );

      await askProcess(latePeer, 'open');
      await askProcess(deletedPeer, 'open');
      await askProcess(parentCtimePeer, 'open');
      await checkConnection();
    });
  },
);
