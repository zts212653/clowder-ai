import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

// One request per line. Never request command lines or other process metadata.
const script = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
while ($null -ne [Console]::ReadLine()) {
  try {
    $fields = 'ProcessId','ParentProcessId','CreationDate','KernelModeTime','UserModeTime','WorkingSetSize','ThreadCount'
    $rows = Get-CimInstance Win32_Process -Property $fields | Select-Object -Property $fields
    [Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress))
  } catch { [Console]::WriteLine((ConvertTo-Json $_.Exception.Message -Compress)) }
}
`;

let cachedLinuxSysconf = null;
function linuxSysconf() {
  if (cachedLinuxSysconf) return cachedLinuxSysconf;
  const readConf = (key, fallback) => {
    try {
      const n = Number(execFileSync("getconf", [key], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      // fallback to standard Linux defaults
    }
    return fallback;
  };
  cachedLinuxSysconf = {
    clkTck: readConf("CLK_TCK", 100),
    pageSize: readConf("PAGESIZE", 4096),
  };
  return cachedLinuxSysconf;
}

export function parseProcBootTime(procStatText) {
  const m = String(procStatText || "").match(/^btime\s+(\d+)/m);
  return m ? Number(m[1]) : null;
}

/**
 * Parse a Linux `/proc/<pid>/stat` line.
 * Uses lastIndexOf(')') to survive process names containing spaces or parentheses.
 */
export function parseProcStat(statText) {
  const s = String(statText || "").trim();
  const lp = s.indexOf("(");
  const rp = s.lastIndexOf(")");
  if (lp <= 0 || rp <= lp) return null;
  const pid = Number(s.slice(0, lp).trim());
  const fields = s.slice(rp + 1).trim().split(/\s+/);
  // After "(comm)", fields[0]=state (field 3), fields[1]=ppid (field 4),
  // fields[11]=utime (field 14), fields[12]=stime (field 15),
  // fields[17]=num_threads (field 20), fields[19]=starttime (field 22), fields[21]=rss (field 24).
  if (fields.length < 22) return null;
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const threads = Number(fields[17]);
  const starttime = Number(fields[19]);
  const rssPages = Number(fields[21]);
  if (![pid, ppid, utime, stime, threads, starttime, rssPages].every(Number.isFinite)) return null;
  return { pid, ppid, utime, stime, threads, starttime, rssPages };
}

export function parseSmapsRollupPss(text) {
  const m = String(text || "").match(/^Pss:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) * 1024 : null;
}

/**
 * Sample Linux processes directly via `/proc` with tick-level CPU counters (10ms at HZ=100,
 * eliminating `ps time=` 1-second quantization artifacts such as 19.94% over 5s windows)
 * and `/proc/<pid>/smaps_rollup` PSS for target subtree memory (avoiding RSS double-counting).
 * Falls back to `rssPages * pageSize` per process if `smaps_rollup` is unreadable.
 */
export function linuxProcRows(rootPid = null, opts = {}) {
  const procDir = opts.procDir || "/proc";
  const sysconf = (opts.clkTck && opts.pageSize)
    ? { clkTck: opts.clkTck, pageSize: opts.pageSize }
    : linuxSysconf();
  const clkTck = opts.clkTck || sysconf.clkTck;
  const pageSize = opts.pageSize || sysconf.pageSize;

  const btimeSec = parseProcBootTime(fs.readFileSync(path.join(procDir, "stat"), "utf8"));
  if (btimeSec === null) throw Error("missing btime in /proc/stat");

  const entries = fs.readdirSync(procDir);
  const ticksTo100ns = 1e7 / clkTck;
  const rows = [];
  const byPid = new Map();
  const children = new Map();

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let statText;
    try {
      statText = fs.readFileSync(path.join(procDir, name, "stat"), "utf8");
    } catch {
      // Process exited or permission denied during enumeration.
      continue;
    }
    const parsed = parseProcStat(statText);
    if (!parsed) continue;
    const birthMs = Math.round(btimeSec * 1000 + (parsed.starttime / clkTck) * 1000);
    const row = {
      ProcessId: parsed.pid,
      ParentProcessId: parsed.ppid,
      WorkingSetSize: parsed.rssPages * pageSize,
      ThreadCount: parsed.threads,
      CreationDate: `/Date(${birthMs})/#${parsed.starttime}`,
      KernelModeTime: parsed.stime * ticksTo100ns,
      UserModeTime: parsed.utime * ticksTo100ns,
      _pssUsed: false,
    };
    rows.push(row);
    byPid.set(parsed.pid, row);
    if (!children.has(parsed.ppid)) children.set(parsed.ppid, []);
    children.get(parsed.ppid).push(row);
  }

  // Only walk smaps_rollup for the target subtree (or all rows if rootPid omitted) to avoid
  // unnecessary kernel page-table walks and EACCES on unrelated system processes.
  const targetRows = [];
  if (rootPid !== null && rootPid !== undefined) {
    const root = byPid.get(rootPid);
    if (root) {
      const seen = new Set();
      const queue = [root];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (seen.has(cur.ProcessId)) continue;
        seen.add(cur.ProcessId);
        targetRows.push(cur);
        for (const child of children.get(cur.ProcessId) || []) {
          queue.push(child);
        }
      }
    }
  } else {
    targetRows.push(...rows);
  }

  let pssFallback = false;
  for (const row of targetRows) {
    try {
      const rollup = fs.readFileSync(path.join(procDir, String(row.ProcessId), "smaps_rollup"), "utf8");
      const pss = parseSmapsRollupPss(rollup);
      if (pss !== null) {
        row.WorkingSetSize = pss;
        row._pssUsed = true;
        continue;
      }
    } catch {
      // Older kernel or restricted process: keep RSS fallback from /proc/<pid>/stat.
    }
    pssFallback = true;
  }

  return { rows, pssFallback };
}

function unixRows() {
  const ps = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time=,lstart=," +
    (process.platform === "darwin" ? "thcount=" : "nlwp=")], { encoding: "utf8" });
  return ps.trim().split("\n").map(line => {
    const [pid, parent, rss, time, ...rest] = line.trim().split(/\s+/);
    const [seconds, minutes, hours, days] = time.split(/[:-]/).reverse().map(Number);
    return { ProcessId: +pid, ParentProcessId: +parent, WorkingSetSize: rss * 1024,
      ThreadCount: +rest.pop(), CreationDate: rest.join(" "), KernelModeTime: 0,
      UserModeTime: (seconds + minutes * 60 + (hours || 0) * 3600 + (days || 0) * 86400) * 1e7 };
  });
}

export function tree(rows, pid, now, prev, wallTime = performance.timeOrigin + now) {
  if (!Array.isArray(rows)) throw Error(String(rows));
  const born = date => Number(date?.match(/^\/Date\((\d+)\)/)?.[1]) || Date.parse(date);
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ParentProcessId)) children.set(row.ParentProcessId, []);
    children.get(row.ParentProcessId).push(row);
  }
  const root = rows.find(r => r.ProcessId === pid);
  if (!root || (prev && prev.birth !== root.CreationDate)) throw Error("root exited or replaced");
  const ticks = new Map();
  let rss = 0, threads = 0, delta = 0;
  const queue = [root];
  for (const r of queue) {
    const key = r.ProcessId + ":" + r.CreationDate;
    if (ticks.has(key)) continue;
    if (!r.CreationDate || ![r.WorkingSetSize, r.ThreadCount, r.KernelModeTime, r.UserModeTime].every(Number.isFinite))
      throw Error("missing process counters");
    const total = r.KernelModeTime + r.UserModeTime;
    ticks.set(key, total);
    if (prev?.ticks.has(key)) delta += Math.max(0, total - prev.ticks.get(key));
    else if (prev) {
      const created = born(r.CreationDate);
      if (created >= prev.wallTime && created <= wallTime) delta += total;
    }
    rss += r.WorkingSetSize;
    threads += r.ThreadCount;
    for (const child of children.get(r.ProcessId) || []) {
      if (!(born(child.CreationDate) < born(r.CreationDate))) queue.push(child);
    }
  }
  // Working sets include shared pages once per process.
  // Departed processes have no final counters. Their last interval is unobservable.
  const exited = prev ? [...prev.ticks.keys()].filter(k => !ticks.has(k)).length : 0;
  return { now, wallTime, exited, birth: root.CreationDate, ticks, rss: rss / 1048576, threads,
    cpu: prev ? delta / 100 / (now - prev.now) : null };
}

export function sampler() {
  let worker, lines;
  const reasons = [], limitations = new Set();
  async function sample(pid, prev) {
    const start = performance.now();
    try {
      let rows;
      if (process.platform === "win32") {
        if (!worker) {
          worker = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
            { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
          lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
          worker.on("error", e => reasons.push(e.message));
          worker.stdin.on("error", e => reasons.push(e.message));
        }
        const timer = setTimeout(() => worker.kill(), 15000);
        try {
          worker.stdin.write("sample\n");
          const { value } = await lines.next();
          if (!value) throw Error("CIM worker unavailable");
          rows = JSON.parse(value);
        } finally { clearTimeout(timer); }
      } else if (process.platform === "linux") {
        try {
          const sampled = linuxProcRows(pid);
          rows = sampled.rows;
          if (sampled.pssFallback) {
            limitations.add("Memory includes RSS fallback: /proc/<pid>/smaps_rollup unavailable for one or more processes");
          }
        } catch {
          limitations.add("Linux /proc sampling unavailable; fell back to ps");
          rows = unixRows();
        }
      } else rows = unixRows();
      const result = tree(rows, pid, performance.now(), prev);
      if (result.exited) limitations.add('CPU lower bound: exited processes have no final counters');
      // CIM enumerates asynchronously. A child can start after its parent was
      // read but before the previous response reaches Node.
      return { ...result, wallTime: performance.timeOrigin + start, costMs: result.now - start };
    } catch (e) {
      reasons.push(e.message);
      return null;
    }
  }
  return { sample, reasons, limitations, close() { worker?.stdin.end(); } };
}
