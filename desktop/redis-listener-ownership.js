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

async function probeRedisListener(
  port,
  expected,
  protectedDirectory = protectedRedisDirectory,
  startupId,
  bundledExecutable,
) {
  const result = await new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    let reply = Buffer.alloc(0),
      field;
    socket.setTimeout(1200);
    socket.once('connect', () => socket.write('PING\r\n'));
    socket.on('data', (chunk) => {
      if (reply.length + chunk.length > 8192) return finish({ kind: 'unknown' });
      reply = Buffer.concat([reply, chunk]);
      const text = reply.toString('utf8');
      if (!text.includes('\r\n')) return;
      if (!field && /^\+PONG\r\n/.test(text)) {
        field = 'dir';
        reply = Buffer.alloc(0);
        socket.write('CONFIG GET dir\r\n');
        return;
      }
      if (/^-(?:NOAUTH|NOPERM|DENIED)\b/.test(text)) return finish({ kind: 'protected' });
      if (!field) return finish({ kind: /^HTTP\/1\.[01] \d{3}\b/.test(text) ? 'other' : 'unknown' });
      if (text.startsWith('-')) return finish({ kind: 'unknown' });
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
    socket.once('close', () => resolve({ kind: 'unknown' }));
  });
  if (result.kind === 'protected') {
    const disposition = compareRedisDirectory(await protectedDirectory(port, bundledExecutable), expected);
    return disposition === 'unknown' ? 'protected' : disposition;
  }
  return result.kind;
}

module.exports = { probeRedisListener, windowsRedisListenerPid };
