import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmdirSync, unlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const READY_TIMEOUT_MS = 12_000;

export const waitUntil = async (predicate, timeout = READY_TIMEOUT_MS) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('f320_fixture_timeout');
};
export async function startLayoutHost(binary, home, state, root, name, configArgs = []) {
  let socketRoot = root;
  if (process.platform === 'win32') {
    const { createWin32PrivateDirectory } = await import('../../dist/config/win32-fs-security.js');
    socketRoot = join(tmpdir(), `f3-${randomUUID().slice(0, 8)}`);
    createWin32PrivateDirectory(socketRoot);
  }
  const socketPath = join(socketRoot, `${name}.sock`);
  const child = spawn(binary, ['app-server', '--listen', `unix://${socketPath}`, ...configArgs], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
      CODEX_SQLITE_HOME: state,
      RUST_LOG: 'error',
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-8192);
  });
  let wire;
  let relay;
  let socket;
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      wire?.close();
      socket?.destroy();
      await Promise.all(
        [child, relay].filter(Boolean).map(async (process) => {
          if (!process.pid || process.exitCode !== null || process.signalCode !== null) return;
          const ended = once(process, 'exit');
          process.kill('SIGTERM');
          const escalation = setTimeout(() => process.kill('SIGKILL'), 2000);
          try {
            await ended;
          } finally {
            clearTimeout(escalation);
          }
        }),
      );
      if (socketRoot !== root) {
        try {
          unlinkSync(socketPath);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        rmdirSync(socketRoot);
      }
    })();
    return stopping;
  };
  try {
    const assertNativeAlive = () => {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`isolated native host exited: ${stderr}`);
    };
    if (process.platform === 'win32') {
      // Node maps Windows IPC to named pipes. The relay connects to the actual AF_UNIX socket.
      relay = spawn(
        'pwsh.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          fileURLToPath(new URL('./f320-unix-socket-relay.ps1', import.meta.url)),
          socketPath,
          String(READY_TIMEOUT_MS),
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      let relayError;
      let relayStderr = '';
      relay.on('error', (error) => {
        relayError = error;
      });
      relay.stderr.setEncoding('utf8').on('data', (data) => {
        relayStderr = (relayStderr + data).slice(-8192);
      });
      await waitUntil(() => {
        assertNativeAlive();
        if (relayError) throw relayError;
        if (relay.exitCode !== null || relay.signalCode !== null)
          throw new Error(`Windows Unix socket relay exited: ${relayStderr}`);
        return relayStderr.includes('f320_socket_connected');
      });
      socket = Duplex.from({ readable: relay.stdout, writable: relay.stdin });
    } else {
      const deadline = AbortSignal.timeout(READY_TIMEOUT_MS);
      await waitUntil(async () => {
        assertNativeAlive();
        const probe = connect(socketPath);
        try {
          await once(probe, 'connect', { signal: deadline });
          socket = probe;
          return true;
        } catch (error) {
          probe.destroy();
          if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return false;
          throw error;
        }
      });
    }
    wire = new WebSocket('ws://localhost', { createConnection: () => socket });
    await once(wire, 'open');
    const waiting = new Map();
    const events = [];
    let sequence = 0;
    wire.on('message', (bytes) => {
      const message = JSON.parse(bytes.toString());
      events.push(message);
      waiting.get(message.id)?.(message);
    });
    const rpc = async (method, params) => {
      const id = ++sequence;
      const response = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, 12000);
        waiting.set(id, (message) => {
          clearTimeout(timeout);
          waiting.delete(id);
          resolve(message);
        });
      });
      wire.send(JSON.stringify({ id, method, params }));
      const message = await response;
      if (message.error) throw new Error(`${method}: ${message.error.message.slice(0, 300)}`);
      return message.result;
    };
    await rpc('initialize', {
      clientInfo: { name: `f320_layout_${name}`, version: '1' },
      capabilities: { experimentalApi: true },
    });
    wire.send(JSON.stringify({ method: 'initialized' }));
    return { rpc, events, stop, socketPath, diagnostic: () => stderr };
  } catch (error) {
    await stop();
    throw error;
  }
}
