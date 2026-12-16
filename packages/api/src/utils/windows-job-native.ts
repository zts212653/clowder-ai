/**
 * #1838: the native half of Windows API job ownership — the PowerShell/C# bodies and how they are
 * launched. Lifecycle, records and verdicts live in `windows-job-owner.ts`.
 *
 * The PowerShell bodies are passed through `-EncodedCommand`. The Windows desktop build compiles
 * the shared C# before packaging so probes can run under the ordinary desktop user's token.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const JOB_NAME_PREFIX = 'Local\\ClowderApiJob-';
/** A provider host's job: its record must also name the API controlling it. */
export const PROVIDER_JOB_NAME_PREFIX = 'Local\\ClowderProviderJob-';

export function isClowderJobName(name: string): boolean {
  return name.startsWith(JOB_NAME_PREFIX) || name.startsWith(PROVIDER_JOB_NAME_PREFIX);
}
export const HELPER_READY = 'JOB_READY_HELPER_OUTSIDE';
export const HELPER_TIMEOUT = 'JOB_FAILED_TIMEOUT';
export const WORKING_DIRECTORY_HELD = 'WORKING_DIRECTORY_HELD';
export const INTEROP_LOAD_FAILURE = 'JOB_FAILED_INTEROP_LOAD';
/**
 * #DEF-002: the interop could not be loaded or compiled at all. Unlike a job-creation failure this
 * is an environment limitation, so the provider host may continue without a kernel job rather than
 * failing every turn before it starts.
 */
export const INTEROP_UNAVAILABLE = 'JOB_FAILED_INTEROP_UNAVAILABLE';
export const WINDOWS_JOB_INTEROP_DLL = 'native/ClowderJobInterop.dll';

/**
 * Whether a helper failure means the interop could not be built or loaded at all, as opposed to a
 * job that was created but could not own its target. Only the former permits degradation.
 */
export function isInteropUnavailableReason(reason: string): boolean {
  return (
    reason.includes(INTEROP_UNAVAILABLE) ||
    reason.includes(INTEROP_LOAD_FAILURE) ||
    reason.startsWith('JOB_FAILED_EXIT:12')
  );
}

const INTEROP_USINGS = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
`;

const JOB_INTEROP_SOURCE = String.raw`
public static class ClowderJobInterop {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
    public long PerProcess, PerJob;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveLimit;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit {
    public BasicLimit Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime,
  // ThisPeriodTotalKernelTime, TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminated.
  [StructLayout(LayoutKind.Sequential)] struct BasicAccounting {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodUserTime;
    public long ThisPeriodKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit info, uint size);
  // QueryInformationJobObject's result layout depends on the information class; class 1 has its own.
  [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")]
  static extern bool QueryBasicAccounting(IntPtr job, int kind, ref BasicAccounting info, uint size, out uint returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
  [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);

  [StructLayout(LayoutKind.Sequential)] struct AttributeTag { public uint Attributes, ReparseTag; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out AttributeTag info, uint size);

  public static SafeFileHandle[] HoldDirectoryTree(string path) {
    var paths = new Stack<string>();
    for (var dir = new DirectoryInfo(path); dir.Parent != null; dir = dir.Parent)
      paths.Push(dir.FullName);
    var handles = new List<SafeFileHandle>();
    try {
      foreach (var current in paths) {
        // FILE_LIST_DIRECTORY, share READ | WRITE, OPEN_EXISTING, open the directory itself.
        // Leaving FILE_SHARE_DELETE unset prevents renames while the lease is active.
        var handle = CreateFile(current, 1, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        handles.Add(handle);
        if (handle.IsInvalid) throw new Win32Exception();
        AttributeTag info;
        if (!GetFileInformationByHandleEx(handle, 9, out info, (uint)Marshal.SizeOf(typeof(AttributeTag))))
          throw new Win32Exception();
        if ((info.Attributes & 0x410) != 0x10) throw new IOException("Expected a directory without a reparse point");
      }
      return handles.ToArray();
    } catch {
      foreach (var handle in handles) handle.Dispose();
      throw;
    }
  }

  // 0x2000 = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: when the last handle closes, the kernel kills
  // every remaining member. No BREAKAWAY flag is set, so descendants cannot leave the job.
  public static void Configure(IntPtr job) {
    var info = new ExtendedLimit();
    info.Basic.Flags = 0x2000;
    if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(info))) throw new Win32Exception();
  }

  public static int ActiveProcesses(IntPtr job, out uint active) {
    var info = new BasicAccounting();
    uint returned;
    active = 0;
    if (!QueryBasicAccounting(job, 1, ref info, (uint)Marshal.SizeOf(info), out returned))
      return Marshal.GetLastWin32Error();
    active = info.ActiveProcesses;
    return 0;
  }
}
`;

const VOLUME_INTEROP_SOURCE = String.raw`
// Check physical volume identity through the same opened directory handle.
public static class ClowderVolumeIdentity {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle h, StringBuilder path, uint length, uint flags);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int kind, IntPtr data, uint length);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool GetVolumeInformationByHandleW(SafeFileHandle h, IntPtr name, uint size, out uint serial, out uint maximum, out uint flags, StringBuilder fs, uint fsSize);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
  static extern uint GetDriveType(string root);
  public static bool IsRoot(string path) {
    // OPEN_EXISTING, BACKUP_SEMANTICS + OPEN_REPARSE_POINT; never DELETE_ON_CLOSE.
    using (var h = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      var data = Marshal.AllocHGlobal(65536);
      try {
        if (!GetFileInformationByHandleEx(h, 9, data, 8)) throw new Win32Exception(Marshal.GetLastWin32Error());
        int attributes = Marshal.ReadInt32(data);
        if ((attributes & 0x400) != 0 || (attributes & 0x10) == 0) return false;
        if (!GetFileInformationByHandleEx(h, 2, data, 65536)) throw new Win32Exception(Marshal.GetLastWin32Error());
        int bytes = Marshal.ReadInt32(data);
        if (bytes != 2 || Marshal.PtrToStringUni(IntPtr.Add(data, 4), 1) != @"\") return false;
        var final = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandle(h, final, 32768, 1);
        if (length == 0 || length >= 32768) throw new Win32Exception(Marshal.GetLastWin32Error());
        string root = final.ToString();
        if (!root.StartsWith(@"\\?\Volume{", StringComparison.OrdinalIgnoreCase) || !root.EndsWith(@"}\")) return false;
        var fs = new StringBuilder(64); uint serial, maximum, flags;
        if (!GetVolumeInformationByHandleW(h, IntPtr.Zero, 0, out serial, out maximum, out flags, fs, 64))
          throw new Win32Exception(Marshal.GetLastWin32Error());
        return fs.ToString() == "NTFS" && (flags & 8) != 0 && GetDriveType(root) == 3;
      } finally { Marshal.FreeHGlobal(data); }
    }
  }
}
`;

/** Desktop compiles both types into one DLL. Source checkouts keep each command short. */
export const WINDOWS_JOB_INTEROP_SOURCE = INTEROP_USINGS + JOB_INTEROP_SOURCE + VOLUME_INTEROP_SOURCE;

/** PowerShell single-quoted literal: only `'` needs doubling, so no injection surface remains. */
function psLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Every helper starts in UTF-8. Chinese Windows defaults redirected PowerShell output to the OEM
 * code page, so a failure reason reached Node as mojibake and hid the real cause from the UAT log.
 */
const POWERSHELL_PREAMBLE = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
`;

/** Compile-or-load failures carry their own diagnostic; a host may degrade instead of dying. */
function interopFailureWrapper(interop: string): string {
  return `try {
${interop}
} catch {
  Write-Output '${INTEROP_UNAVAILABLE}'
  [Console]::Error.WriteLine(($_ | Out-String))
  exit 12
}`;
}

/**
 * #DEF-002: load the assembly bytes instead of `Add-Type -LiteralPath`. `Assembly.LoadFrom`
 * rejects a path on a mapped/network drive (the UAT runtime is on G:) with "loadFromRemoteSources",
 * and the compiler path is what fails under a restricted token. Loading the bytes avoids both.
 */
function loadAssemblyScript(path: string): string {
  return `try {
  $interopBytes = [IO.File]::ReadAllBytes(${psLiteral(path)})
  [void][Reflection.Assembly]::Load($interopBytes)
} catch {
  Write-Output '${INTEROP_LOAD_FAILURE}'
  throw
}`;
}

// Old optimized entries can persist after a development build. Only the package receipt declares
// the new layout, independently of DLL presence, so a missing DLL cannot fall back to compilation.
const desktopReceipt = new URL('../desktop-bundle.json', import.meta.url);
const packagedInterop = existsSync(desktopReceipt)
  ? (JSON.parse(readFileSync(desktopReceipt, 'utf8')) as { windowsJobInterop?: { asset: string } }).windowsJobInterop
  : undefined;
const loadPackagedInterop =
  packagedInterop?.asset === `dist/${WINDOWS_JOB_INTEROP_DLL}`
    ? loadAssemblyScript(fileURLToPath(new URL(`../${WINDOWS_JOB_INTEROP_DLL}`, import.meta.url)))
    : undefined;

/**
 * #DEF-002: source builds compile the same interop once at build time. Loading those bytes skips
 * CodeDom entirely, which is what fails under a restricted token or a locked down TEMP directory.
 * The desktop receipt keeps precedence because it pins the shipped asset.
 */
const builtInteropPath = fileURLToPath(new URL(`../${WINDOWS_JOB_INTEROP_DLL}`, import.meta.url));
const loadBuiltInterop =
  loadPackagedInterop === undefined && existsSync(builtInteropPath) ? loadAssemblyScript(builtInteropPath) : undefined;

const JOB_INTEROP =
  loadPackagedInterop ?? loadBuiltInterop ?? `Add-Type -TypeDefinition @'\n${INTEROP_USINGS}${JOB_INTEROP_SOURCE}'@`;
export const WINDOWS_VOLUME_INTEROP =
  loadPackagedInterop ?? loadBuiltInterop ?? `Add-Type -TypeDefinition @'\n${INTEROP_USINGS}${VOLUME_INTEROP_SOURCE}'@`;

/**
 * The helper: spawned before the API admits any provider, it stays OUTSIDE the job it manages and
 * holds the job's only handle until the API exits.
 *
 * Order matters. Once the API is a member, any helper exit closes the handle and the kernel kills
 * the API with it (KILL_ON_JOB_CLOSE). So everything that can fail for ordinary reasons — identity,
 * job creation, configuration, the durable owner record — happens BEFORE the assign. A record left
 * by a failed assign names a job that never owned anything: it reads absent, has no linked
 * executions, and is cleared. The record also carries the session: the `Local\` name resolves only
 * inside this session, so a query from another session cannot tell "gone" from "not visible".
 *
 * Parameters are bound as literals: PowerShell does not forward trailing `-EncodedCommand` args.
 */
export function jobOwnerScript(input: {
  targetPid: number;
  expectedScript: string;
  jobName: string;
  ownerRecordPath: string;
  /** Provider hosts: the API that started the target, which must be its parent; 0 for none. */
  controllerPid?: number;
}): string {
  const parameters = [
    `$TargetProcessId = ${input.targetPid}`,
    `$ExpectedScript = ${psLiteral(input.expectedScript)}`,
    `$JobName = ${psLiteral(input.jobName)}`,
    `$OwnerRecordPath = ${psLiteral(input.ownerRecordPath)}`,
    `$ControllerPid = ${input.controllerPid ?? 0}`,
  ].join('\n');
  return `${POWERSHELL_PREAMBLE}$ProgressPreference = 'SilentlyContinue'
Write-Output 'JOB_STAGE interop'
${interopFailureWrapper(JOB_INTEROP)}
${parameters}
${String.raw`
# Only adopt the exact process this deployment started: exact pid, and the script file name (the
# recorded CommandLine keeps whatever path form the process was launched with).
Write-Output 'JOB_STAGE target_identity'
# Query both identities once. Under concurrent cold starts a second full CIM request can exhaust
# the helper's deadline even after its first request has found the right host.
$filter = "ProcessId = $TargetProcessId"
if ($ControllerPid -ne 0) { $filter += " OR ProcessId = $ControllerPid" }
$rows = Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,CommandLine,CreationDate -ErrorAction Stop
$targetRow = $null
$controllerRow = $null
foreach ($row in $rows) {
  if ($row.ProcessId -eq $TargetProcessId) { $targetRow = $row }
  if ($row.ProcessId -eq $ControllerPid) { $controllerRow = $row }
}
if (!$targetRow -or !$targetRow.CommandLine.Contains($ExpectedScript)) { Write-Output 'JOB_FAILED_NOT_OUR_PROCESS'; exit 4 }

# A provider host's job outlives nothing but the host, so its record also names the API that can
# still launch into this execution: exact pid and birth, read while that API waits for this host.
$controller = $null
if ($ControllerPid -ne 0) {
  if ($targetRow.ParentProcessId -ne $ControllerPid) { Write-Output 'JOB_FAILED_CONTROLLER_NOT_PARENT'; exit 11 }
  Write-Output 'JOB_STAGE controller_identity'
  if (!$controllerRow -or !$controllerRow.CreationDate) { Write-Output 'JOB_FAILED_CONTROLLER_IDENTITY'; exit 11 }
  $controller = [ordered]@{
    pid       = $ControllerPid
    # Full precision as a round-trip string: a millisecond cut could let a reborn pid read as the same.
    createdAt = $controllerRow.CreationDate.ToUniversalTime().ToString('o')
  }
}

Write-Output 'JOB_STAGE create_job'
$jobHandle = [ClowderJobInterop]::CreateJobObject([IntPtr]::Zero, $JobName)
if ($jobHandle -eq [IntPtr]::Zero) { Write-Output 'JOB_FAILED_CREATE'; exit 5 }
# SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE
$targetHandle = [ClowderJobInterop]::OpenProcess(0x101101, $false, $TargetProcessId)
$heldDirectories = @()

try {
  if ($targetHandle -eq [IntPtr]::Zero) { Write-Output 'JOB_FAILED_OPEN'; exit 6 }
  [ClowderJobInterop]::Configure($jobHandle)

  $record = [ordered]@{
    v         = 1
    jobName   = $JobName
    apiPid    = $TargetProcessId
    helperPid = $PID
    sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    createdAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  }
  if ($controller) { $record['controller'] = $controller }
  Write-Output 'JOB_STAGE persist_owner'
  $temporaryPath = $OwnerRecordPath + '.' + $PID + '.tmp'
  [System.IO.File]::WriteAllText($temporaryPath, ($record | ConvertTo-Json -Compress))
  [System.IO.File]::Move($temporaryPath, $OwnerRecordPath)

  Write-Output 'JOB_STAGE assign_job'
  if (-not [ClowderJobInterop]::AssignProcessToJobObject($jobHandle, $targetHandle)) {
    Write-Output "JOB_FAILED_ASSIGN $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    exit 7
  }

  # From here on an exit also ends the API. Both checks are contradictions of a successful assign,
  # so failing them stops a process whose ownership cannot be trusted rather than admitting writers.
  Write-Output 'JOB_STAGE membership'
  $hostInside = $false
  $helperInside = $false
  if (-not [ClowderJobInterop]::IsProcessInJob($targetHandle, $jobHandle, [ref]$hostInside)) { Write-Output 'JOB_FAILED_MEMBERSHIP_QUERY'; exit 8 }
  if (-not $hostInside) { Write-Output 'JOB_FAILED_HOST_OUTSIDE'; exit 8 }
  if (-not [ClowderJobInterop]::IsProcessInJob([Diagnostics.Process]::GetCurrentProcess().Handle, $jobHandle, [ref]$helperInside)) { Write-Output 'JOB_FAILED_MEMBERSHIP_QUERY'; exit 8 }
  if ($helperInside) { Write-Output 'JOB_FAILED_HELPER_INSIDE'; exit 9 }

  Write-Output 'JOB_READY_HELPER_OUTSIDE'
  [Console]::Out.Flush()

  if ($ControllerPid -ne 0) {
    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
    $request = [Console]::In.ReadLine()
    if ($request) {
      $heldDirectories = [ClowderJobInterop]::HoldDirectoryTree(($request | ConvertFrom-Json).path)
      [Console]::WriteLine('${WORKING_DIRECTORY_HELD}')
      [Console]::Out.Flush()
    }
  }

  # Hold the handle until the API is gone; this exit closes it and the kernel reaps the members.
  # WaitForSingleObject takes a UInt32: a bare 0xFFFFFFFF is inferred as Int32 -1 and throws, which
  # would land in finally, close the job and kill the API at startup.
  $waitResult = [ClowderJobInterop]::WaitForSingleObject($targetHandle, [uint32]::MaxValue)
  if ($waitResult -ne 0) { Write-Output "JOB_FAILED_WAIT $waitResult"; exit 10 }
} finally {
  [void][ClowderJobInterop]::CloseHandle($targetHandle)
  [void][ClowderJobInterop]::CloseHandle($jobHandle)
  foreach ($directory in $heldDirectories) { $directory.Dispose() }
}
`}`;
}

/**
 * The restart-time query. It reports what it observed plus its own session; the TS side alone
 * decides the verdict. Only `absent` with ERROR_FILE_NOT_FOUND (2) can ever become a stop.
 */
export function jobQueryScript(jobNames: readonly string[]): string {
  const list = jobNames.map(psLiteral).join(',');
  return `${POWERSHELL_PREAMBLE}${interopFailureWrapper(JOB_INTEROP)}
$JobNames = @(${list})
${String.raw`
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$jobs = foreach ($JobName in $JobNames) {
  $jobHandle = [ClowderJobInterop]::OpenJobObject(0x0004, $false, $JobName)
  if ($jobHandle -eq [IntPtr]::Zero) {
    $jobNativeError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $state = if ($jobNativeError -eq 2) { 'absent' } else { 'unknown' }
    @{ jobName = $JobName; sessionId = $sessionId; state = $state; nativeError = $jobNativeError }
    continue
  }
  try {
    $active = 0
    $queryError = [ClowderJobInterop]::ActiveProcesses($jobHandle, [ref]$active)
    if ($queryError -ne 0) {
      @{ jobName = $JobName; sessionId = $sessionId; state = 'unknown'; nativeError = $queryError }
      continue
    }
    @{ jobName = $JobName; sessionId = $sessionId; state = 'present'; activeProcesses = $active }
  } finally {
    [void][ClowderJobInterop]::CloseHandle($jobHandle)
  }
}
$jobs | ConvertTo-Json -Compress
`}`;
}

export interface OrphanProviderJobTarget {
  jobName: string;
  apiPid: number;
  helperPid: number;
  sessionId: number;
  createdAt: number;
  controller: { pid: number; createdAt: string };
}

/**
 * Verify and terminate only the exact provider-host process while its job handle is open. Every
 * identity check is bound to that handle (or to the same owner-record timestamp); a PID alone is
 * never accepted and no process is terminated by PID after the native read. Refusals return a
 * diagnosis and leave the job and every process untouched. The helper and controller are outside
 * the provider job and are never eligible for termination.
 */
export function orphanProviderJobTerminationScript(targets: readonly OrphanProviderJobTarget[]): string {
  const list = targets
    .map(
      (target) =>
        `$Targets += ,([ordered]@{ jobName = ${psLiteral(target.jobName)}; apiPid = ${target.apiPid}; helperPid = ${target.helperPid}; sessionId = ${target.sessionId}; createdAt = ${target.createdAt}; controllerPid = ${target.controller.pid} })`,
    )
    .join('\n');
  return `${POWERSHELL_PREAMBLE}${interopFailureWrapper(JOB_INTEROP)}
$ProviderJobPrefix = ${psLiteral(PROVIDER_JOB_NAME_PREFIX)}
$Targets = @()
${list}
${String.raw`
function Invoke-OrphanTarget($target, $currentSessionId, $providerJobPrefix) {
  $jobName = [string]$target.jobName
  $result = [ordered]@{
    jobName = $jobName
    action = 'unknown'
    state = 'unknown'
    reason = ''
    activeProcesses = 0
  }
  if (-not $jobName.StartsWith($providerJobPrefix, [StringComparison]::Ordinal) -or $jobName.Length -le $providerJobPrefix.Length) {
    $result.reason = 'job_not_provider_host'
    return $result
  }
  if ($currentSessionId -ne [int]$target.sessionId) {
    # Local\ jobs are only visible in their own session; absence from here is never proof.
    $result.reason = 'session_mismatch'
    return $result
  }
  $jobHandle = [ClowderJobInterop]::OpenJobObject(0x0004, $false, $jobName)
  if ($jobHandle -eq [IntPtr]::Zero) {
    $openError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($openError -eq 2) {
      $result.action = 'absent'
      $result.state = 'absent'
      $result.reason = 'job_absent'
    } else {
      $result.reason = "job_open_failed:$openError"
      $result.nativeError = $openError
    }
    return $result
  }
  try {
    $active = 0
    $queryError = [ClowderJobInterop]::ActiveProcesses($jobHandle, [ref]$active)
    if ($queryError -ne 0) {
      $result.reason = "job_query_failed:$queryError"
      $result.nativeError = $queryError
      return $result
    }
    $result.state = 'present'
    $result.action = 'refused'
    $result.activeProcesses = $active
    if ($target.apiPid -eq $target.helperPid -or $target.apiPid -eq $target.controllerPid -or $target.helperPid -eq $target.controllerPid) {
      $result.reason = 'owner_pid_alias'
      return $result
    }
    if ($active -le 0) {
      $result.reason = 'job_has_no_active_processes'
      return $result
    }
    try {
      $rows = Get-CimInstance Win32_Process -Filter "ProcessId = $($target.apiPid) OR ProcessId = $($target.helperPid) OR ProcessId = $($target.controllerPid)" -Property ProcessId,CreationDate -ErrorAction Stop
    } catch {
      $result.reason = 'process_identity_query_failed'
      return $result
    }
    $hostRow = $null
    $helperRow = $null
    $controllerRow = $null
    foreach ($row in $rows) {
      if ($row.ProcessId -eq $target.apiPid) { $hostRow = $row }
      if ($row.ProcessId -eq $target.helperPid) { $helperRow = $row }
      if ($row.ProcessId -eq $target.controllerPid) { $controllerRow = $row }
    }
    $createdAtLimit = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$target.createdAt + 2000).UtcDateTime
    if (!$hostRow -or !$hostRow.CreationDate) {
      $result.reason = 'host_process_missing'
      return $result
    }
    if ($hostRow.CreationDate.ToUniversalTime() -gt $createdAtLimit) {
      $result.reason = 'host_process_newer_than_owner_record'
      return $result
    }
    if (!$helperRow -or !$helperRow.CreationDate) {
      $result.reason = 'helper_process_missing'
      return $result
    }
    if ($helperRow.CreationDate.ToUniversalTime() -gt $createdAtLimit) {
      $result.reason = 'helper_process_newer_than_owner_record'
      return $result
    }
    $hostHandle = [ClowderJobInterop]::OpenProcess(0x101101, $false, [int]$target.apiPid)
    if ($hostHandle -eq [IntPtr]::Zero) {
      $result.reason = 'host_open_failed'
      return $result
    }
    try {
      $hostInside = $false
      if (-not [ClowderJobInterop]::IsProcessInJob($hostHandle, $jobHandle, [ref]$hostInside)) {
        $result.reason = 'host_membership_query_failed'
        return $result
      }
      if (-not $hostInside) {
        $result.reason = 'host_not_in_job'
        return $result
      }
      $helperHandle = [ClowderJobInterop]::OpenProcess(0x1000, $false, [int]$target.helperPid)
      if ($helperHandle -eq [IntPtr]::Zero) {
        $result.reason = 'helper_open_failed'
        return $result
      }
      try {
        $helperInside = $false
        if (-not [ClowderJobInterop]::IsProcessInJob($helperHandle, $jobHandle, [ref]$helperInside)) {
          $result.reason = 'helper_membership_query_failed'
          return $result
        }
        if ($helperInside) {
          $result.reason = 'helper_in_job'
          return $result
        }
      } finally {
        [void][ClowderJobInterop]::CloseHandle($helperHandle)
      }
      if ($controllerRow) {
        $controllerHandle = [ClowderJobInterop]::OpenProcess(0x1000, $false, [int]$target.controllerPid)
        if ($controllerHandle -eq [IntPtr]::Zero) {
          $result.reason = 'controller_open_failed'
          return $result
        }
        try {
          $controllerInside = $false
          if (-not [ClowderJobInterop]::IsProcessInJob($controllerHandle, $jobHandle, [ref]$controllerInside)) {
            $result.reason = 'controller_membership_query_failed'
            return $result
          }
          if ($controllerInside) {
            $result.reason = 'controller_in_job'
            return $result
          }
        } finally {
          [void][ClowderJobInterop]::CloseHandle($controllerHandle)
        }
      }
      $verifierInside = $false
      $verifierHandle = [Diagnostics.Process]::GetCurrentProcess().Handle
      if (-not [ClowderJobInterop]::IsProcessInJob($verifierHandle, $jobHandle, [ref]$verifierInside)) {
        $result.reason = 'verifier_membership_query_failed'
        return $result
      }
      if ($verifierInside) {
        $result.reason = 'verifier_in_job'
        return $result
      }
      if (-not [ClowderJobInterop]::TerminateProcess($hostHandle, 1)) {
        $result.reason = "terminate_failed:$([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
        return $result
      }
      $result.action = 'terminated'
      $result.reason = 'verified_host_terminated'
      $result.terminatedPid = [int]$target.apiPid
      return $result
    } finally {
      [void][ClowderJobInterop]::CloseHandle($hostHandle)
    }
  } finally {
    [void][ClowderJobInterop]::CloseHandle($jobHandle)
  }
}

$currentSessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$results = @()
foreach ($target in $Targets) {
  $results += Invoke-OrphanTarget $target $currentSessionId $ProviderJobPrefix
}
Write-Output (ConvertTo-Json -InputObject @($results) -Compress -Depth 4)
`}`;
}

/**
 * Whether each recorded controller still exists as the same process: `alive` (same pid and birth),
 * `gone` (no such pid, or a pid reused by a later process), or `unknown` (the query itself failed).
 * The TS side alone decides what any of these permits.
 */
export function controllerQueryScript(controllers: ReadonlyArray<{ pid: number; createdAt: string }>): string {
  // The unary comma keeps each pair a pair: `@(@(1,2))` would flatten a single entry into `@(1,2)`.
  const list = controllers.map(({ pid, createdAt }) => `$Controllers += ,@(${pid},${psLiteral(createdAt)})`).join('\n');
  return `${POWERSHELL_PREAMBLE}$Controllers = @()\n${list}\n${String.raw`
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$verdicts = [ordered]@{}
foreach ($entry in $Controllers) {
  $pidValue = $entry[0]
  $key = "$($entry[0]):$($entry[1])"
  try {
    $row = Get-CimInstance Win32_Process -Filter "ProcessId = $pidValue" -ErrorAction Stop
  } catch {
    $verdicts[$key] = 'unknown'
    continue
  }
  if (!$row) { $verdicts[$key] = 'gone'; continue }
  $birth = $row.CreationDate.ToUniversalTime().ToString('o')
  $verdicts[$key] = if ($birth -eq $entry[1]) { 'alive' } else { 'gone' }
}
Write-Output ([ordered]@{ sessionId = $sessionId; verdicts = $verdicts } | ConvertTo-Json -Compress)
`}`;
}

/** `-EncodedCommand` takes UTF-16LE base64, which sidesteps all cmd/PowerShell quoting hazards. */
export function powershellArgs(script: string): string[] {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}
