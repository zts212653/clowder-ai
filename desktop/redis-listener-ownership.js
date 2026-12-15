const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { canonicalWithMissingSuffix } = require('./runtime-config');

function windowsRedisListenerPid(table, port) {
  const listeners = new Set(
    [
      ...table.matchAll(
        /^[ \t]*TCP[ \t]+(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)[ \t]+(?:0\.0\.0\.0:0|\[::\]:0)[ \t]+\S+[ \t]+([1-9]\d*)[ \t]*\r?$/gm,
      ),
    ]
      .filter((row) => Number(row[1]) === port)
      .map((row) => row[2]),
  );
  return listeners.size === 1 ? listeners.values().next().value : undefined;
}

// Return only a Redis data directory; never request credentials or expose a command line.
// CONFIG GET is unavailable for NOAUTH. Windows can sometimes attest an explicit --dir
// from the Redis process bound to that exact listener; a relative/ambiguous path is insufficient.
async function protectedRedisDirectory(port, bundledExecutable) {
  if (process.platform !== 'win32' || !bundledExecutable) return;
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const run = promisify(execFile);
  const options = { windowsHide: true, signal: AbortSignal.timeout(6000) };
  // The native numeric TCP table avoids waiting for the CIM networking provider.
  // Keep the filtered process lookup and the TCP table in the same time budget.
  const table = await run(path.join(system32, 'netstat.exe'), ['-ano'], options).catch(() => null);
  if (!table) return;
  const pid = windowsRedisListenerPid(table.stdout, port);
  if (!pid) return;
  const script = `
    $ErrorActionPreference='Stop'
    $p=Get-CimInstance Win32_Process -Filter ("ProcessId="+$env:CLOWDER_REDIS_PID+" AND Name='redis-server.exe'") -Property CommandLine,ExecutablePath
    if (!$p) { return }
    $parts=@([regex]::Matches($p.CommandLine,'(?:^|\\s)(?:"([^"]*)"|([^"\\s]+))(?=\\s|$)') | ForEach-Object { $_.Groups[1].Value+$_.Groups[2].Value })
    if ($parts.Count -lt 3 -or !$parts[1].StartsWith('--')) { return }
    # For the shipped Redis, dir cannot be changed at runtime by default. A config file,
    # include, module or protected-config override would invalidate startup --dir evidence.
    if ($parts -contains '--include' -or $parts -contains '--loadmodule' -or $parts -contains '--enable-protected-configs') { return }
    if (![IO.Path]::GetFullPath($p.ExecutablePath).Equals([IO.Path]::GetFullPath($env:CLOWDER_BUNDLED_REDIS),[StringComparison]::OrdinalIgnoreCase)) {
      function RedisHash($file) {
        $stream=[IO.File]::OpenRead($file)
        $sha=[Security.Cryptography.SHA256]::Create()
        try { [Convert]::ToBase64String($sha.ComputeHash($stream)) } finally { $sha.Dispose(); $stream.Dispose() }
      }
      if ((RedisHash $p.ExecutablePath) -cne (RedisHash $env:CLOWDER_BUNDLED_REDIS)) { return }
    }
    $idx=[Array]::IndexOf($parts,'--dir')
    if ($idx -lt 1 -or $idx -ne [Array]::LastIndexOf($parts,'--dir') -or $idx+1 -ge $parts.Count) { return }
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    $dir=$parts[$idx+1]
    if ($dir -match '^[a-zA-Z]:[\\\\/]') { [Console]::Write($dir) }
  `;
  const executable = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    ...options,
    maxBuffer: 8192,
    env: { ...process.env, CLOWDER_BUNDLED_REDIS: bundledExecutable, CLOWDER_REDIS_PID: pid },
  }).catch(() => null);
  return result?.stdout || undefined;
}

function compareRedisDirectory(reported, expected) {
  if (!reported) return 'unknown';
  if (process.platform === 'win32') {
    // The packaged MSYS Redis reports its actual working directory using /g/... .
    reported = reported.replace(/^\/(?:cygdrive\/)?([a-z])\//i, '$1:/');
    if (!/^[a-z]:[\\/]/i.test(reported)) return 'unknown';
  }
  if (!path.isAbsolute(reported)) return 'unknown';
  try {
    const actual = fs.realpathSync.native(reported);
    const own = canonicalWithMissingSuffix(expected);
    return path.relative(actual, own) === '' ? 'same' : 'external';
  } catch {
    return 'unknown';
  }
}

async function probeRedisOnce(port, expected, protectedDirectory, startupId, bundledExecutable, signal) {
  const result = await new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => finish({ kind: 'unknown', aborted: true });
    if (signal?.aborted) return finish({ kind: 'unknown', aborted: true });
    signal?.addEventListener?.('abort', onAbort, { once: true });
    let reply = Buffer.alloc(0),
      field;
    socket.setTimeout(1200);
    socket.once('connect', () => socket.write('PING\r\n'));
    socket.on('data', (chunk) => {
      if (reply.length + chunk.length > 8192) return finish({ kind: 'unknown' });
      reply = Buffer.concat([reply, chunk]);
      const text = reply.toString('utf8');
      if (!text.includes('\r\n')) return;
      // Redis answers -LOADING while an AOF/RDB is still being loaded. It is a transient
      // state, not evidence that this listener belongs to an external program.
      if (/^-LOADING\b/.test(text)) return finish({ kind: 'loading' });
      if (!field && /^\+PONG\r\n/.test(text)) {
        field = 'dir';
        reply = Buffer.alloc(0);
        socket.write('CONFIG GET dir\r\n');
        return;
      }
      if (/^-(?:NOAUTH|NOPERM|DENIED)\b/.test(text)) return finish({ kind: 'protected' });
      if (!field) return finish({ kind: /^HTTP\/1\.[01] \d{3}\b/.test(text) ? 'other' : 'unknown' });
      // Redis 5 on Windows can omit syslog-ident. Once CONFIG GET dir has matched the
      // expected data directory, an unsupported/empty identity query must degrade to
      // `same` (never stop or take over an existing listener). A missing CONFIG GET dir
      // capability is distinct from an unverified/external owner.
      if (text.startsWith('-')) {
        return finish({ kind: field === 'dir' ? 'probe-unavailable' : 'same' });
      }
      if (/^\*0\r\n/.test(text)) {
        return finish({ kind: field === 'dir' ? 'probe-unavailable' : 'same' });
      }
      const header = /^\*2\r\n\$\d{1,2}\r\n(dir|syslog-ident)\r\n\$(\d{1,4})\r\n/.exec(text);
      if (!header) return;
      if (header[1] !== field) return finish({ kind: 'unknown' });
      const end = header[0].length + Number(header[2]);
      if (reply.length !== end + 2 || reply.subarray(end).toString() !== '\r\n') return;
      const value = reply.subarray(header[0].length, end).toString('utf8');
      if (field === 'syslog-ident') return finish({ kind: value === startupId ? 'owned' : 'same' });
      const kind = compareRedisDirectory(value, expected);
      if (!startupId || kind !== 'same') return finish({ kind });
      field = 'syslog-ident';
      reply = Buffer.alloc(0);
      socket.write('CONFIG GET syslog-ident\r\n');
    });
    socket.once('error', () => finish({ kind: 'unknown' }));
    socket.once('timeout', () => finish({ kind: 'unknown' }));
    socket.once('close', () => finish({ kind: 'unknown' }));
  });
  if (result.kind === 'protected') {
    const disposition = compareRedisDirectory(await protectedDirectory(port, bundledExecutable), expected);
    return disposition === 'unknown' ? 'protected' : disposition;
  }
  return result.kind;
}

const delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });

/**
 * Probe an already-listening Redis listener. A transient -LOADING reply is retried briefly
 * before it is reported, so a cold-loading instance is never mistaken for an external owner.
 */
async function probeRedisListener(
  port,
  expected,
  protectedDirectory = protectedRedisDirectory,
  startupId,
  bundledExecutable,
  options = {},
) {
  const { signal, loadingAttempts = 3, loadingRetryDelayMs = 150 } = options || {};
  for (let attempt = 0; attempt < Math.max(1, loadingAttempts); attempt += 1) {
    if (signal?.aborted) return 'unknown';
    const kind = await probeRedisOnce(port, expected, protectedDirectory, startupId, bundledExecutable, signal);
    if (kind !== 'loading') return kind;
    if (attempt + 1 < loadingAttempts) await delay(loadingRetryDelayMs, signal);
  }
  return 'loading';
}

/**
 * Wait until a Redis child we just spawned can serve +PONG. Only valid for our own child:
 * timeout/ECONNRESET/ECONNREFUSED are retried while the child is alive, and fail fast once it
 * exits. -LOADING is retried until the deadline; a definitive protocol/auth refusal stops early
 * so the caller can run the existing fail-closed ownership check.
 */
async function waitForRedisReady(port, options = {}) {
  const {
    deadlineMs = 30_000,
    attemptTimeoutMs = 1_500,
    retryDelayMs = 150,
    signal,
    isChildExited,
    onLoading,
  } = options;
  const startedAt = Date.now();
  let attempts = 0;
  let loadingSeen = false;
  const deadline = startedAt + deadlineMs;

  const probeAttempt = () =>
    new Promise((resolve) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' });
      let settled = false;
      let reply = Buffer.alloc(0);
      const finish = (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', onAbort);
        socket.destroy();
        resolve(value);
      };
      const onAbort = () => finish({ state: 'aborted' });
      if (signal?.aborted) return finish({ state: 'aborted' });
      signal?.addEventListener?.('abort', onAbort, { once: true });
      socket.setTimeout(attemptTimeoutMs);
      socket.once('connect', () => socket.write('PING\r\n'));
      socket.on('data', (chunk) => {
        if (reply.length + chunk.length > 8192) return finish({ state: 'protocol' });
        reply = Buffer.concat([reply, chunk]);
        const text = reply.toString('utf8');
        if (!text.includes('\r\n')) return;
        if (/^\+PONG\r\n/.test(text)) return finish({ state: 'ready' });
        if (/^-LOADING\b/.test(text)) return finish({ state: 'loading' });
        if (/^-(?:NOAUTH|NOPERM|DENIED)\b/.test(text)) return finish({ state: 'protected' });
        if (/^HTTP\/1\.[01] \d{3}\b/.test(text)) return finish({ state: 'other' });
        finish({ state: 'protocol' });
      });
      socket.once('error', () => finish({ state: 'unreachable' }));
      socket.once('timeout', () => finish({ state: 'timeout' }));
      socket.once('close', () => finish({ state: 'unreachable' }));
    });
  while (Date.now() < deadline) {
    if (signal?.aborted)
      return { ready: false, reason: 'aborted', attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
    if (isChildExited?.())
      return { ready: false, reason: 'child_exited', attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
    attempts += 1;
    const result = await probeAttempt();
    if (result.state === 'ready')
      return { ready: true, reason: 'ready', attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
    if (result.state === 'loading') {
      loadingSeen = true;
      onLoading?.();
    } else if (result.state === 'protected' || result.state === 'other' || result.state === 'protocol') {
      return { ready: false, reason: result.state, attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
    } else if (result.state === 'aborted') {
      return { ready: false, reason: 'aborted', attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
    } else if (result.state === 'unreachable' || result.state === 'timeout') {
      if (isChildExited?.())
        return { ready: false, reason: 'child_exited', attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(retryDelayMs, remaining), signal);
  }
  return { ready: false, reason: 'timeout', attempts, loadingSeen, elapsedMs: Date.now() - startedAt };
}

/**
 * P98: Redis 7+ uses appendonlydir/ and silently ignores a legacy root appendonly.aof.
 * If both exist, archive the stale root AOF only when the multipart directory is clearly
 * newer; otherwise fail closed so no history can be rolled back silently. Nothing is deleted.
 */
function prepareRedisAofLayout(dataDir, options = {}) {
  const { log = () => {}, now = Date.now() } = options || {};
  const rootAof = path.join(dataDir, 'appendonly.aof');
  const multipartDir = path.join(dataDir, 'appendonlydir');
  const hasRoot = fs.existsSync(rootAof);
  const hasDir = fs.existsSync(multipartDir);
  if (!hasRoot && !hasDir) {
    log('[redis-aof] layout=none (no existing AOF)');
    return { layout: 'none' };
  }
  if (hasRoot && !hasDir) {
    log(`[redis-aof] layout=legacy-root (${rootAof})`);
    return { layout: 'legacy-root', rootAof };
  }
  if (!hasRoot && hasDir) {
    log(`[redis-aof] layout=multipart (${multipartDir})`);
    return { layout: 'multipart', multipartDir };
  }
  const dirEntries = fs.readdirSync(multipartDir);
  if (dirEntries.length === 0) {
    log(`[redis-aof] layout=conflict reason=empty-multipart-dir root=${rootAof}`);
    throw Object.assign(new Error('Redis appendonlydir 为空，无法确认 AOF 历史归属。'), {
      code: 'AOF_LAYOUT_CONFLICT',
    });
  }
  const rootMtime = fs.statSync(rootAof).mtimeMs;
  const dirMtime = Math.max(
    fs.statSync(multipartDir).mtimeMs,
    ...dirEntries.map((name) => {
      try {
        return fs.statSync(path.join(multipartDir, name)).mtimeMs;
      } catch {
        return 0;
      }
    }),
  );
  if (dirMtime <= rootMtime + 1_000) {
    log(
      `[redis-aof] layout=conflict reason=root-not-older rootMtime=${Math.round(rootMtime)} dirMtime=${Math.round(dirMtime)} root=${rootAof} dir=${multipartDir}`,
    );
    throw Object.assign(
      new Error(
        'Redis 同时存在根 appendonly.aof 与 appendonlydir，且根 AOF 不早于分片目录；继续启动可能静默忽略较新的历史数据。已拒绝启动，未修改任何 AOF 文件。',
      ),
      { code: 'AOF_LAYOUT_CONFLICT' },
    );
  }
  const backup = path.join(dataDir, `appendonly.aof.legacy-${now}.bak`);
  fs.renameSync(rootAof, backup);
  log(
    `[redis-aof] layout=multipart archived-stale-root=${backup} rootMtime=${Math.round(rootMtime)} dirMtime=${Math.round(dirMtime)}`,
  );
  return { layout: 'multipart', multipartDir, archivedRoot: backup };
}

module.exports = {
  prepareRedisAofLayout,
  probeRedisListener,
  waitForRedisReady,
  windowsRedisListenerPid,
};
