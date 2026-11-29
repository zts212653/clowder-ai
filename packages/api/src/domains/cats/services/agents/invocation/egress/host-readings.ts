import { execFile } from 'node:child_process';

/**
 * F325: one socket of one process as `nettop` reports it. `nettop` only lists sockets that are still
 * open and drops a closed one entirely, so callers keep their own per-socket ledger (see EgressLedger).
 */
export interface ConnectionReading {
  pid: number;
  /** pid + protocol + both endpoints: the same socket across samples. */
  key: string;
  /** Leaves the machine: a non-loopback peer, or the local proxy that forwards it out. */
  outbound: boolean;
  /** The peer's port when it is another loopback service; a process's own model gateway there also leaves (see process-markers). */
  loopbackPort?: number;
  txBytes: number;
  rxBytes: number;
}

const SOCKET_LABEL = /^(tcp|udp)([46]) (\S+)<->(\S+)$/;
const PROCESS_PID = /\.(\d+)$/;

/** Parses `nettop -L 1 -n -x -J bytes_in,bytes_out` (CSV: label,bytes_in,bytes_out,). */
export function parseNettopReading(text: string, proxyPorts: ReadonlySet<number>): ConnectionReading[] {
  const reading: ConnectionReading[] = [];
  let pid: number | undefined;
  for (const line of text.split('\n')) {
    const cells = /^(.*),([^,]*),([^,]*),$/.exec(line.trimEnd());
    if (!cells || !cells[1]) continue;
    const socket = SOCKET_LABEL.exec(cells[1]);
    if (!socket) {
      const owner = PROCESS_PID.exec(cells[1]);
      pid = owner ? Number(owner[1]) : undefined;
      continue;
    }
    if (pid === undefined || cells[2] === '' || cells[3] === '') continue;
    const connection = socketReading(pid, cells, socket, proxyPorts);
    if (connection) reading.push(connection);
  }
  return reading;
}

function socketReading(
  pid: number,
  cells: RegExpExecArray,
  socket: RegExpExecArray,
  proxyPorts: ReadonlySet<number>,
): ConnectionReading | undefined {
  const rxBytes = Number(cells[2]);
  const txBytes = Number(cells[3]);
  const peer = parseEndpoint(socket[4], socket[2] === '6');
  if (!peer || !Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) return undefined;
  const outbound = !isLoopbackHost(peer.host) || proxyPorts.has(peer.port);
  return {
    pid,
    key: `${pid} ${cells[1]}`,
    outbound,
    ...(outbound ? {} : { loopbackPort: peer.port }),
    txBytes,
    rxBytes,
  };
}

/** nettop writes IPv4 as `host:port` and IPv6 as `host.port`; `*` is an unconnected socket. */
function parseEndpoint(raw: string, ipv6: boolean): { host: string; port: number } | undefined {
  const at = ipv6 ? raw.lastIndexOf('.') : raw.lastIndexOf(':');
  if (at <= 0) return undefined;
  const port = Number(raw.slice(at + 1));
  if (!Number.isInteger(port) || port <= 0) return undefined;
  return { host: raw.slice(0, at), port };
}

export function isLoopbackHost(host: string): boolean {
  const bare = host
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  return bare === '::1' || bare === 'localhost' || bare.startsWith('127.') || bare.startsWith('::ffff:127.');
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
const DEFAULT_PROXY_PORT: Record<string, number> = { 'http:': 80, 'https:': 443, 'socks5:': 1080, 'socks5h:': 1080 };

/**
 * Cats reach the internet through the proxy configured for the API (here Clash on 127.0.0.1:7897), so
 * a loopback connection to that port is outbound traffic. Every other loopback peer (Clowder AI's own
 * API and MCP, dev servers) stays on this machine and is not counted.
 */
export function loopbackProxyPorts(env: NodeJS.ProcessEnv = process.env): Set<number> {
  const ports = new Set<number>();
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]?.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (!isLoopbackHost(url.hostname)) continue;
      const port = url.port ? Number(url.port) : DEFAULT_PROXY_PORT[url.protocol];
      if (port) ports.add(port);
    } catch {
      // A malformed proxy variable names no port; nothing to recognise.
    }
  }
  return ports;
}

const NETTOP_TIMEOUT_MS = 4_000;

/** `nettop` takes at most 20 `-p` options; a 21st is a usage error (exit 64) and no reading at all. */
const NETTOP_MAX_PIDS = 20;

/**
 * One `nettop` reading of the given pids, in groups nettop accepts; null when nettop is unavailable or
 * any group failed this time (a reading that silently left processes out would look like their
 * connections closed).
 */
export async function readNettop(
  pids: readonly number[],
  proxyPorts: ReadonlySet<number>,
): Promise<ConnectionReading[] | null> {
  if (process.platform !== 'darwin' || pids.length === 0) return null;
  const readings: ConnectionReading[] = [];
  for (let at = 0; at < pids.length; at += NETTOP_MAX_PIDS) {
    const group = await readNettopGroup(pids.slice(at, at + NETTOP_MAX_PIDS), proxyPorts);
    if (!group) return null;
    readings.push(...group);
  }
  return readings;
}

function readNettopGroup(
  pids: readonly number[],
  proxyPorts: ReadonlySet<number>,
): Promise<ConnectionReading[] | null> {
  const args = ['-L', '1', '-n', '-x', '-J', 'bytes_in,bytes_out', ...pids.flatMap((pid) => ['-p', String(pid)])];
  return new Promise((resolve) => {
    execFile('/usr/bin/nettop', args, { timeout: NETTOP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? null : parseNettopReading(String(stdout), proxyPorts));
    });
  });
}

/** A row of the process table: enough to walk a turn's tree and tell whether a process started during the turn. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  /** `ps` lstart, local time, one-second resolution. */
  startedAt: string;
  /** Only filled by an environment read. */
  commandAndEnvironment?: string;
}

const PROCESS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s*$/;

export function parseProcessTable(text: string): Map<number, ProcessRow> {
  const table = new Map<number, ProcessRow>();
  for (const line of text.split('\n')) {
    const row = PROCESS_ROW.exec(line);
    if (row) table.set(Number(row[1]), { pid: Number(row[1]), ppid: Number(row[2]), startedAt: row[3] });
  }
  return table;
}

/** The whole process table without command lines (every few seconds while cats work, so it stays light). */
export function readProcessTable(): Promise<Map<number, ProcessRow> | null> {
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-ax', '-o', 'pid=,ppid=,lstart='],
      { timeout: NETTOP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : parseProcessTable(String(stdout))),
    );
  });
}
