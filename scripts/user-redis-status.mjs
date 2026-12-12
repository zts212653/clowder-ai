#!/usr/bin/env node
/**
 * Cross-platform `pnpm redis:user:status` entry point (clowder-ai#521).
 *
 * Replaces `./scripts/user-redis.sh status` in package.json so Windows
 * PowerShell / cmd and Unix shells share the same dependency-free status check.
 */
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function encodeRespCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const buf = Buffer.from(String(arg), 'utf8');
    out += `$${buf.length}\r\n${arg}\r\n`;
  }
  return out;
}

function parseRespValue(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;

  if (prefix === '+' || prefix === '-') {
    const text = buf.subarray(offset + 1, lineEnd).toString('utf8');
    return { value: prefix === '-' ? new Error(text) : text, nextOffset: lineEnd + 2 };
  }
  if (prefix === ':') {
    const num = Number.parseInt(buf.subarray(offset + 1, lineEnd).toString('utf8'), 10);
    return { value: num, nextOffset: lineEnd + 2 };
  }
  if (prefix === '$') {
    const len = Number.parseInt(buf.subarray(offset + 1, lineEnd).toString('utf8'), 10);
    if (len < 0) return { value: null, nextOffset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (end + 2 > buf.length) return null;
    return { value: buf.subarray(start, end).toString('utf8'), nextOffset: end + 2 };
  }
  if (prefix === '*') {
    const count = Number.parseInt(buf.subarray(offset + 1, lineEnd).toString('utf8'), 10);
    if (count < 0) return { value: null, nextOffset: lineEnd + 2 };
    let cursor = lineEnd + 2;
    const items = [];
    for (let i = 0; i < count; i += 1) {
      const parsed = parseRespValue(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new Error(`Unsupported RESP prefix: ${prefix}`);
}

export function sendRedisCommands(port, commands, { host = '127.0.0.1', timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const chunks = [];
    let settled = false;

    const finish = (err, results) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(results);
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => finish(new Error(`Timed out connecting to Redis on ${host}:${port}`)));
    socket.on('error', (err) => finish(err));

    socket.on('connect', () => {
      for (const cmd of commands) {
        socket.write(encodeRespCommand(cmd));
      }
    });

    socket.on('data', (chunk) => {
      chunks.push(chunk);
      const merged = Buffer.concat(chunks);
      const results = [];
      let offset = 0;
      try {
        for (let i = 0; i < commands.length; i += 1) {
          const parsed = parseRespValue(merged, offset);
          if (!parsed) return;
          results.push(parsed.value);
          offset = parsed.nextOffset;
        }
      } catch (err) {
        finish(err);
        return;
      }
      finish(null, results);
    });

    socket.on('end', () => {
      if (!settled) finish(new Error('Redis closed connection before replying'));
    });
  });
}

function configValue(resp) {
  if (Array.isArray(resp) && resp.length >= 2 && typeof resp[1] === 'string') {
    return resp[1];
  }
  return '';
}

export async function queryUserRedisStatus(env = process.env, { host = '127.0.0.1', timeoutMs = 2000 } = {}) {
  const portRaw = env.USER_REDIS_PORT || '6401';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      running: false,
      exitCode: 1,
      lines: [`[user-redis] invalid USER_REDIS_PORT: ${portRaw}`],
    };
  }

  const profile = env.USER_REDIS_PROFILE || 'user';
  const dataDir = env.USER_REDIS_DATA_DIR || path.join(os.homedir(), '.cat-cafe', `redis-${profile}`);
  const url = `redis://${host}:${port}`;
  const auth = typeof env.REDISCLI_AUTH === 'string' && env.REDISCLI_AUTH.length > 0 ? env.REDISCLI_AUTH : null;

  const baseCommands = [
    ['PING'],
    ['CONFIG', 'GET', 'dir'],
    ['CONFIG', 'GET', 'dbfilename'],
    ['CONFIG', 'GET', 'appendonly'],
    ['DBSIZE'],
  ];
  const commands = auth ? [['AUTH', auth], ...baseCommands] : baseCommands;

  let replies;
  try {
    replies = await sendRedisCommands(port, commands, { host, timeoutMs });
  } catch {
    return {
      running: false,
      exitCode: 1,
      lines: [
        `[user-redis] stopped (port ${port})`,
        `[user-redis] data dir: ${dataDir}`,
        `[user-redis] REDIS_URL=${url}`,
      ],
    };
  }

  let cursor = 0;
  if (auth) {
    const authResp = replies[cursor++];
    if (authResp instanceof Error) {
      return {
        running: false,
        authError: true,
        exitCode: 1,
        lines: [
          `[user-redis] running, but authentication failed (port ${port}; check REDISCLI_AUTH)`,
          `[user-redis] data dir: ${dataDir}`,
          `[user-redis] REDIS_URL=${url}`,
        ],
      };
    }
  }

  const [ping, dirResp, dbfileResp, appendonlyResp, dbsizeResp] = replies.slice(cursor);
  if (ping instanceof Error && /^NOAUTH\b/i.test(ping.message)) {
    return {
      running: false,
      authRequired: true,
      exitCode: 1,
      lines: [
        `[user-redis] running, but authentication is required (port ${port}; set REDISCLI_AUTH)`,
        `[user-redis] data dir: ${dataDir}`,
        `[user-redis] REDIS_URL=${url}`,
      ],
    };
  }

  if (ping !== 'PONG') {
    return {
      running: false,
      exitCode: 1,
      lines: [
        `[user-redis] stopped (port ${port})`,
        `[user-redis] data dir: ${dataDir}`,
        `[user-redis] REDIS_URL=${url}`,
      ],
    };
  }

  const dir = configValue(dirResp);
  const dbfile = configValue(dbfileResp);
  const appendonly = configValue(appendonlyResp);
  const dbsize = typeof dbsizeResp === 'number' ? dbsizeResp : '';

  return {
    running: true,
    exitCode: 0,
    lines: [
      '[user-redis] running',
      `  profile:    ${profile}`,
      `  port:       ${port}`,
      `  dbsize:     ${dbsize}`,
      `  dir:        ${dir}`,
      `  dbfilename: ${dbfile}`,
      `  appendonly: ${appendonly}`,
      `  REDIS_URL:  ${url}`,
    ],
  };
}

async function main() {
  const result = await queryUserRedisStatus(process.env);
  for (const line of result.lines) {
    console.log(line);
  }
  process.exit(result.exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
