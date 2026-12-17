const { execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { canonicalWithMissingSuffix } = require('./runtime-config');

// Ownership probe outcomes. `owned`/`same`/`external`/`protected`/`other` are definitive:
// the listener proved what it is. `owned-unverified` and `probe-limited` describe a probe
// that could not be completed (older Redis builds do not implement every CONFIG GET
// parameter, and a cold AOF load can outlast the probe). Those two are never evidence of a
// foreign occupant: they must not trigger port replacement, and must never make this
// desktop stop a Redis child it just spawned itself.
const PROBE_DISPOSITIONS = Object.freeze({
  OWNED: 'owned',
  OWNED_UNVERIFIED: 'owned-unverified',
  SAME: 'same',
  EXTERNAL: 'external',
  PROTECTED: 'protected',
  OTHER: 'other',
  LOADING: 'loading',
  LIMITED: 'probe-limited',
  UNKNOWN: 'unknown',
});

// Why a probe was inconclusive. Logged/diagnostic only; no credentials or command lines.
const PROBE_LIMIT_REASONS = Object.freeze({
  SYSLOG_IDENT_UNSUPPORTED: 'syslog-ident-unsupported',
  SYSLOG_IDENT_EMPTY: 'syslog-ident-empty',
  SYSLOG_IDENT_MISMATCH: 'syslog-ident-mismatch',
  CONFIG_DIR_UNSUPPORTED: 'config-dir-unsupported',
  CONFIG_DIR_EMPTY: 'config-dir-empty',
  CONFIG_DIR_UNVERIFIABLE: 'config-dir-unverifiable',
  PROBE_TIMEOUT: 'probe-timeout',
  PROBE_ABORTED: 'probe-aborted',
  PROTOCOL_UNRECOGNIZED: 'protocol-unrecognized',
  LISTENER_NOT_SPAWNED: 'listener-not-spawned-child',
  CHILD_PID_MISSING: 'child-pid-missing',
});

// A root AOF and appendonlydir whose write times differ by less than this are ambiguous:
// a rename either way could silently roll history back.
const AOF_MTIME_MARGIN_MS = 1_000;
const OWNERSHIP_LOOKUP_TIMEOUT_MS = 6_000;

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

/**
 * Decide whether the process that owns the listening socket belongs to the Redis child this
 * desktop spawned. Only the OS listener table and the parent-PID chain are consulted: no
 * credentials, no command lines and no data directory contents are read or logged.
 *
 * `owned`        the child PID itself, or a descendant of it in our spawn tree
 * `foreign`      a different process owns the socket
 * `inconclusive` the lookup was unavailable, ambiguous or timed out
 */
function classifySpawnedListenerOwnership(listenerPids, childPid, listenerProcess, expectedExecutable) {
  const unique = [...new Set((listenerPids || []).map(String).filter(Boolean))];
  if (unique.length !== 1) return 'inconclusive';
  const listener = unique[0];
  if (listener === String(childPid)) return 'owned';
  if (!listenerProcess || !Array.isArray(listenerProcess.chain)) return 'inconclusive';
  if (!listenerProcess.chain.map(String).includes(String(childPid))) return 'foreign';
  // A descendant is still our spawn tree, but only the Redis executable may hold the Redis
  // port there; anything else means a different program owns it.
  const expectedName = expectedExecutable ? path.basename(expectedExecutable).toLowerCase() : undefined;
  if (expectedName && listenerProcess.name && String(listenerProcess.name).toLowerCase() !== expectedName)
    return 'foreign';
  return 'owned';
}

async function windowsListenerPids(port, signal) {
  const run = promisify(execFile);
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const table = await run(path.join(system32, 'netstat.exe'), ['-ano'], { windowsHide: true, signal }).catch(
    () => null,
  );
  if (!table) return null;
  const pid = windowsRedisListenerPid(table.stdout, port);
  return pid ? [pid] : [];
}

// The native TCP table is the only Windows source of the owning PID; the CIM query below
// supplies the parent chain in a single call so the whole lookup stays inside one timeout.
async function windowsListenerProcess(listenerPid, signal) {
  const run = promisify(execFile);
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const script = `
    $ErrorActionPreference='Stop'
    $target=[int]$env:CLOWDER_REDIS_LISTENER_PID
    try { $all=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,ExecutablePath } catch { return }
    $byId=@{}
    foreach ($entry in $all) { $byId[[int]$entry.ProcessId]=$entry }
    if (-not $byId.ContainsKey($target)) { return }
    $chain=@()
    $current=$target
    for ($i=0; $i -lt 16; $i++) {
      if ($current -le 0 -or -not $byId.ContainsKey($current)) { break }
      $chain += $current
      $current=[int]$byId[$current].ParentProcessId
    }
    $self=$byId[$target]
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    [Console]::Write((@{ pid=$target; name=[IO.Path]::GetFileName($self.ExecutablePath); chain=($chain -join ',') } | ConvertTo-Json -Compress))
  `;
  const result = await run(
    path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      windowsHide: true,
      signal,
      maxBuffer: 8192,
      env: { ...process.env, CLOWDER_REDIS_LISTENER_PID: String(listenerPid) },
    },
  ).catch(() => null);
  if (!result?.stdout) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    const chain = String(parsed.chain || '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => /^\d+$/.test(value));
    return { name: String(parsed.name || ''), chain: chain.length ? chain : [String(parsed.pid)] };
  } catch {
    return null;
  }
}

async function posixListenerPids(port, signal) {
  const run = promisify(execFile);
  const lookups = [
    {
      command: 'ss',
      args: ['-H', '-ltnp', `sport = :${port}`],
      parse: (stdout) => [...stdout.matchAll(/pid=(\d+)/g)].map((match) => match[1]),
    },
    {
      command: 'lsof',
      args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
      parse: (stdout) => stdout.split(/\s+/).filter((token) => /^\d+$/.test(token)),
    },
  ];
  for (const lookup of lookups) {
    const result = await run(lookup.command, lookup.args, { windowsHide: true, signal }).catch(() => null);
    if (!result) continue;
    return [...new Set(lookup.parse(result.stdout))];
  }
  return null;
}

// Returns the parent PID, null at the root of the tree, or undefined when the lookup failed.
async function posixParentPid(pid, signal, run) {
  if (process.platform === 'linux') {
    const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => undefined);
    if (stat === undefined) return undefined;
    const parent = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/)[1];
    if (!/^\d+$/.test(parent ?? '')) return undefined;
    return Number(parent) > 0 ? parent : null;
  }
  const result = await run('ps', ['-o', 'ppid=', '-p', String(pid)], { windowsHide: true, signal }).catch(
    () => undefined,
  );
  if (result === undefined) return undefined;
  const parent = result.stdout.trim();
  if (!/^\d+$/.test(parent)) return null;
  return Number(parent) > 0 ? parent : null;
}

async function posixListenerProcess(listenerPid, signal) {
  const run = promisify(execFile);
  const chain = [];
  let current = String(listenerPid);
  for (let depth = 0; depth < 16; depth += 1) {
    const parent = await posixParentPid(current, signal, run);
    // The first hop must resolve, and an interrupted walk cannot rule out our child being a
    // remote ancestor, so both cases stay inconclusive instead of claiming a foreign owner.
    if (parent === undefined) return null;
    if (parent === null) break;
    chain.push(parent);
    current = parent;
  }
  return { name: '', chain };
}

async function verifySpawnedListenerOwnership({
  port,
  childPid,
  executable,
  timeoutMs = OWNERSHIP_LOOKUP_TIMEOUT_MS,
} = {}) {
  const child = Number(childPid);
  if (!Number.isInteger(child) || child <= 0) return 'inconclusive';
  const signal = AbortSignal.timeout(timeoutMs);
  const listeners =
    process.platform === 'win32' ? await windowsListenerPids(port, signal) : await posixListenerPids(port, signal);
  if (!Array.isArray(listeners) || listeners.length !== 1) return 'inconclusive';
  if (String(listeners[0]) === String(child)) return 'owned';
  const listenerProcess =
    process.platform === 'win32'
      ? await windowsListenerProcess(listeners[0], signal)
      : await posixListenerProcess(listeners[0], signal);
  return classifySpawnedListenerOwnership(listeners, child, listenerProcess, executable);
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

/**
 * Read one `CONFIG GET <field>` reply from a buffered RESP stream. Redis answers with a two
 * element array; an old build replies with an error, an empty array, or another shape for a
 * parameter it does not implement. Every such case is reported as a limitation, never as
 * evidence about the owner.
 */
function readConfigGetReply(buffer, field) {
  if (buffer.length === 0) return { pending: true };
  const text = buffer.toString('utf8');
  if (!text.includes('\r\n')) return { pending: true };
  if (text.startsWith('-')) return { error: text.slice(1).split('\r\n')[0] };
  if (/^\*0\r\n/.test(text) || /^\*-1\r\n/.test(text)) return { empty: true };
  const header = /^\*2\r\n\$\d{1,2}\r\n([a-z-]+)\r\n\$(\d{1,5})\r\n/.exec(text);
  if (!header) return text.length > 1024 ? { malformed: true } : { pending: true };
  if (header[1] !== field) return { malformed: true };
  const start = header[0].length;
  const end = start + Number(header[2]);
  if (buffer.length < end + 2) return { pending: true };
  if (buffer.subarray(end, end + 2).toString('utf8') !== '\r\n') return { malformed: true };
  return { value: buffer.subarray(start, end).toString('utf8') };
}

async function probeRedisOnce(port, expected, protectedDirectory, startupId, bundledExecutable, signal) {
  const result = await new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    let settled = false;
    let reply = Buffer.alloc(0);
    let field = 'ping';
    // Set when CONFIG GET dir positively matched our data directory. It stays valid even
    // when the startup marker cannot be read, and is then the definitive disposition.
    let dirDisposition;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      socket.destroy();
      resolve(value);
    };
    // Every inconclusive end carries the directory evidence already collected, so a
    // listener that proved it uses our data directory is never downgraded to "limited".
    const limited = (reason) => finish({ kind: PROBE_DISPOSITIONS.LIMITED, reason, directory: dirDisposition });
    const onAbort = () => limited(PROBE_LIMIT_REASONS.PROBE_ABORTED);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const askConfig = (name, next) => {
      field = next;
      reply = Buffer.alloc(0);
      socket.write(`CONFIG GET ${name}\r\n`);
    };
    // Without a spawn marker the data directory is the only evidence available; a
    // capability-limited directory read is then simply the best answer we have.
    const askSyslogIdent = (limitation) => {
      if (!startupId) {
        if (limitation) return limited(limitation);
        return finish({ kind: dirDisposition ?? PROBE_DISPOSITIONS.UNKNOWN });
      }
      askConfig('syslog-ident', 'syslog-ident');
    };
    socket.setTimeout(1200);
    socket.once('connect', () => socket.write('PING\r\n'));
    socket.on('data', (chunk) => {
      if (reply.length + chunk.length > 8192) return limited(PROBE_LIMIT_REASONS.PROTOCOL_UNRECOGNIZED);
      reply = Buffer.concat([reply, chunk]);
      const text = reply.toString('utf8');
      if (!text.includes('\r\n')) return;
      // Redis answers -LOADING while an AOF/RDB is still being loaded. It is a transient
      // state, not evidence that this listener belongs to an external program.
      if (/^-LOADING\b/.test(text)) return finish({ kind: PROBE_DISPOSITIONS.LOADING });
      if (field === 'ping') {
        if (/^\+PONG\r\n/.test(text)) return askConfig('dir', 'dir');
        if (/^-(?:NOAUTH|NOPERM|DENIED)\b/.test(text)) return finish({ kind: PROBE_DISPOSITIONS.PROTECTED });
        if (/^HTTP\/1\.[01] \d{3}\b/.test(text)) return finish({ kind: PROBE_DISPOSITIONS.OTHER });
        return finish({ kind: PROBE_DISPOSITIONS.UNKNOWN, reason: PROBE_LIMIT_REASONS.PROTOCOL_UNRECOGNIZED });
      }
      if (field === 'dir') {
        const parsed = readConfigGetReply(reply, 'dir');
        if (parsed.pending) return;
        if (parsed.error || parsed.empty || parsed.malformed) {
          return askSyslogIdent(
            parsed.error
              ? PROBE_LIMIT_REASONS.CONFIG_DIR_UNSUPPORTED
              : parsed.empty
                ? PROBE_LIMIT_REASONS.CONFIG_DIR_EMPTY
                : PROBE_LIMIT_REASONS.PROTOCOL_UNRECOGNIZED,
          );
        }
        const disposition = compareRedisDirectory(parsed.value, expected);
        // A listener that provably serves another data directory is a definitive owner.
        if (disposition === 'external') return finish({ kind: PROBE_DISPOSITIONS.EXTERNAL });
        dirDisposition = disposition === 'same' ? PROBE_DISPOSITIONS.SAME : undefined;
        return askSyslogIdent(disposition === 'same' ? undefined : PROBE_LIMIT_REASONS.CONFIG_DIR_UNVERIFIABLE);
      }
      const parsed = readConfigGetReply(reply, 'syslog-ident');
      if (parsed.pending) return;
      if (parsed.error || parsed.empty || parsed.malformed) {
        return limited(
          parsed.error
            ? PROBE_LIMIT_REASONS.SYSLOG_IDENT_UNSUPPORTED
            : parsed.empty
              ? PROBE_LIMIT_REASONS.SYSLOG_IDENT_EMPTY
              : PROBE_LIMIT_REASONS.PROTOCOL_UNRECOGNIZED,
        );
      }
      if (parsed.value === startupId) return finish({ kind: PROBE_DISPOSITIONS.OWNED });
      // A different non-empty marker belongs to another instance; keep the directory
      // evidence and stay inconclusive rather than declaring an external owner.
      return finish({
        kind: dirDisposition ?? PROBE_DISPOSITIONS.UNKNOWN,
        reason: PROBE_LIMIT_REASONS.SYSLOG_IDENT_MISMATCH,
      });
    });
    socket.once('error', () => limited(PROBE_LIMIT_REASONS.PROBE_TIMEOUT));
    socket.once('timeout', () => limited(PROBE_LIMIT_REASONS.PROBE_TIMEOUT));
    socket.once('close', () => limited(PROBE_LIMIT_REASONS.PROBE_TIMEOUT));
  });
  if (result.kind === PROBE_DISPOSITIONS.PROTECTED) {
    const disposition = compareRedisDirectory(await protectedDirectory(port, bundledExecutable), expected);
    return { kind: disposition === 'unknown' ? PROBE_DISPOSITIONS.PROTECTED : disposition };
  }
  return result;
}

const delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    setTimeout(done, ms);
    function done() {
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });

/**
 * Probe an already-listening Redis listener and report a disposition plus, when the probe
 * could not be completed, a reason code.
 *
 * A transient -LOADING reply is retried briefly before it is reported, so a cold-loading
 * instance is never mistaken for an external owner.
 *
 * `ownedChildPid` names the Redis child this desktop just spawned. When the probe is
 * inconclusive (an old Redis build without CONFIG GET syslog-ident, an error/empty reply,
 * or a timeout) the listener is attributed through the OS listener table and the child's
 * spawn tree: our own live child is reported as `owned-unverified` and never abandoned,
 * while a positively identified different process stays `probe-limited` and fails closed.
 */
async function probeRedisOwnership(
  port,
  expected,
  protectedDirectory = protectedRedisDirectory,
  startupId,
  bundledExecutable,
  options = {},
) {
  const {
    signal,
    loadingAttempts = 3,
    loadingRetryDelayMs = 150,
    ownedChildPid,
    verifyListenerOwnership = verifySpawnedListenerOwnership,
  } = options || {};
  const attempts = Math.max(1, loadingAttempts);
  let result;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) return { disposition: PROBE_DISPOSITIONS.LIMITED, reason: PROBE_LIMIT_REASONS.PROBE_ABORTED };
    result = await probeRedisOnce(port, expected, protectedDirectory, startupId, bundledExecutable, signal);
    if (result.kind !== PROBE_DISPOSITIONS.LOADING) break;
    if (attempt + 1 < attempts) await delay(loadingRetryDelayMs, signal);
  }
  const confirmOwnership = async () => {
    const child = Number(ownedChildPid);
    if (!Number.isInteger(child) || child <= 0) return 'inconclusive';
    try {
      return await verifyListenerOwnership({ port, childPid: child, executable: bundledExecutable });
    } catch {
      return 'inconclusive';
    }
  };
  if (result.kind === PROBE_DISPOSITIONS.LOADING) {
    if (!ownedChildPid) return { disposition: PROBE_DISPOSITIONS.LOADING };
    return (await confirmOwnership()) === 'owned'
      ? { disposition: PROBE_DISPOSITIONS.OWNED_UNVERIFIED, reason: 'loading' }
      : { disposition: PROBE_DISPOSITIONS.LOADING };
  }
  if (result.kind !== PROBE_DISPOSITIONS.SAME && result.kind !== PROBE_DISPOSITIONS.LIMITED) {
    return { disposition: result.kind, reason: result.reason };
  }
  // The directory evidence survives a failed syslog-ident read: it is definitive on its own.
  const directoryProven = result.kind === PROBE_DISPOSITIONS.SAME || result.directory === PROBE_DISPOSITIONS.SAME;
  if (!ownedChildPid)
    return {
      disposition: directoryProven ? PROBE_DISPOSITIONS.SAME : PROBE_DISPOSITIONS.LIMITED,
      reason: result.reason,
    };
  const evidence = await confirmOwnership();
  if (evidence === 'owned') {
    return {
      disposition: directoryProven ? PROBE_DISPOSITIONS.OWNED : PROBE_DISPOSITIONS.OWNED_UNVERIFIED,
      reason: result.reason,
    };
  }
  if (evidence === 'foreign')
    return {
      disposition: directoryProven ? PROBE_DISPOSITIONS.SAME : PROBE_DISPOSITIONS.LIMITED,
      reason: PROBE_LIMIT_REASONS.LISTENER_NOT_SPAWNED,
    };
  // No positive disproof. A capability-limited probe must never make this desktop abandon
  // the Redis child it spawned; report the unverified-but-live state distinctly instead.
  // A listener that positively reported another instance's marker still stays `same`.
  return {
    disposition:
      directoryProven && result.kind !== PROBE_DISPOSITIONS.LIMITED
        ? PROBE_DISPOSITIONS.SAME
        : PROBE_DISPOSITIONS.OWNED_UNVERIFIED,
    reason: result.reason ?? PROBE_LIMIT_REASONS.CHILD_PID_MISSING,
  };
}

/** Backwards-compatible string form of {@link probeRedisOwnership}. */
async function probeRedisListener(port, expected, protectedDirectory, startupId, bundledExecutable, options) {
  const { disposition } = await probeRedisOwnership(
    port,
    expected,
    protectedDirectory,
    startupId,
    bundledExecutable,
    options,
  );
  return disposition;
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

function backupPath(dataDir, name) {
  const candidate = path.join(dataDir, name);
  if (!fs.existsSync(candidate)) return candidate;
  const stem = name.replace(/\.bak$/, '');
  for (let index = 1; index < 100; index += 1) {
    const next = path.join(dataDir, `${stem}-${index}.bak`);
    if (!fs.existsSync(next)) return next;
  }
  return path.join(dataDir, `${stem}-${Date.now()}.bak`);
}

function aofLayoutConflict(message, reason) {
  return Object.assign(new Error(message), { code: 'AOF_LAYOUT_CONFLICT', reason });
}

/**
 * P98: Redis 7+ uses appendonlydir/ and silently ignores a legacy root appendonly.aof.
 * The migration is strictly non-destructive: it only renames one layout out of the way so
 * the surviving AOF is the sole authority and Redis can upgrade it in place.
 *
 *   empty appendonlydir/                              -> archive the empty directory
 *   root clearly newer (rootMtime > dirMtime + 1s)    -> archive appendonlydir/
 *   dir clearly newer  (dirMtime > rootMtime + 1s)    -> archive the root AOF
 *   write times within 1s, or a rename fails          -> AOF_LAYOUT_CONFLICT, nothing moved
 */
function prepareRedisAofLayout(dataDir, options = {}) {
  const { log = () => {}, now = Date.now(), rename = fs.renameSync } = options || {};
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
  const rootMtime = fs.statSync(rootAof).mtimeMs;
  // An empty appendonlydir/ holds no history at all, so it is a leftover of a later failed
  // multipart start and can never be the authoritative AOF.
  const dirMtime =
    dirEntries.length === 0
      ? undefined
      : Math.max(
          fs.statSync(multipartDir).mtimeMs,
          ...dirEntries.map((name) => {
            try {
              return fs.statSync(path.join(multipartDir, name)).mtimeMs;
            } catch {
              return 0;
            }
          }),
        );
  const mtimeNote =
    dirMtime === undefined ? 'dirEmpty=true' : `rootMtime=${Math.round(rootMtime)} dirMtime=${Math.round(dirMtime)}`;
  if (dirMtime === undefined || rootMtime > dirMtime + AOF_MTIME_MARGIN_MS) {
    // The legacy root AOF is the only history. Move the stale multipart directory aside so
    // Redis loads the root file and rewrites it as multi-part on the next start.
    const backup = backupPath(dataDir, `appendonlydir.stale-${now}.bak`);
    try {
      rename(multipartDir, backup);
    } catch (error) {
      log(
        `[redis-aof] layout=conflict reason=archive-stale-multipart-failed source=${multipartDir} target=${backup} error=${error?.code || 'rename-failed'}`,
      );
      throw aofLayoutConflict(
        '无法把过期的 Redis appendonlydir 归档重命名（该目录可能被另一个 Redis 实例占用）。已拒绝启动，未修改任何 AOF 文件。请先正常关闭占用该数据目录的 Redis 进程后重试。',
        'archive-stale-multipart-failed',
      );
    }
    log(`[redis-aof] layout=legacy-root archived-stale-multipart=${backup} ${mtimeNote}`);
    return { layout: 'legacy-root', rootAof, archivedMultipart: backup };
  }
  if (dirMtime > rootMtime + AOF_MTIME_MARGIN_MS) {
    const backup = backupPath(dataDir, `appendonly.aof.legacy-${now}.bak`);
    try {
      rename(rootAof, backup);
    } catch (error) {
      log(
        `[redis-aof] layout=conflict reason=archive-stale-root-failed source=${rootAof} target=${backup} error=${error?.code || 'rename-failed'}`,
      );
      throw aofLayoutConflict(
        '无法把过期的根 Redis appendonly.aof 归档重命名（该文件可能被另一个 Redis 实例占用）。已拒绝启动，未修改任何 AOF 文件。请先正常关闭占用该数据目录的 Redis 进程后重试。',
        'archive-stale-root-failed',
      );
    }
    log(`[redis-aof] layout=multipart archived-stale-root=${backup} ${mtimeNote}`);
    return { layout: 'multipart', multipartDir, archivedRoot: backup };
  }
  log(
    `[redis-aof] layout=conflict reason=ambiguous-mtimes root=${rootAof} dir=${multipartDir} hint="backup data/redis, then rename either appendonlydir or appendonly.aof to a .manual.bak name" ${mtimeNote}`,
  );
  throw aofLayoutConflict(
    'Redis 同时存在根 appendonly.aof 与 appendonlydir，且两者写入时间相差不超过 1 秒，无法安全判断哪份历史更新。已拒绝启动，未修改任何 AOF 文件。请先完整备份 data/redis 目录，再按你确认的较新历史二选一后重新启动：① 若根 appendonly.aof 较新，把 appendonlydir 重命名为 appendonlydir.manual.bak；② 若 appendonlydir 较新，把 appendonly.aof 重命名为 appendonly.aof.manual.bak。',
    'ambiguous-mtimes',
  );
}

module.exports = {
  PROBE_DISPOSITIONS,
  PROBE_LIMIT_REASONS,
  classifySpawnedListenerOwnership,
  compareRedisDirectory,
  prepareRedisAofLayout,
  probeRedisListener,
  probeRedisOwnership,
  verifySpawnedListenerOwnership,
  waitForRedisReady,
  windowsRedisListenerPid,
};
