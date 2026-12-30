using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class WinHelper {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    delegate bool HandlerRoutine(uint ctrlType);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(HandlerRoutine handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] list, uint count);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetLastError();
    static string Quote(string a) {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return a;
        var sb = new StringBuilder("\""); int bs = 0;
        foreach (char c in a) {
            if (c == '\\') { bs++; continue; }
            if (c == '"') { sb.Append('\\', bs * 2 + 1).Append('"'); bs = 0; continue; }
            if (bs > 0) { sb.Append('\\', bs); bs = 0; } sb.Append(c);
        }
        return sb.Append('\\', bs * 2).Append('"').ToString();
    }
    public static int Main(string[] args) {
        if (args.Length >= 1 && args[0] == "host") return Host(args);
        if (args.Length >= 3 && args[0] == "ctrlbreak") return CtrlBreak(uint.Parse(args[1]), args[2]);
        return 2;
    }
    static int Host(string[] args) {
        if (args.Length < 4) return 2;
        string state = args[1], cwd = args[2], exe = args[3];
        var cmd = new StringBuilder(Quote(exe));
        for (int i = 4; i < args.Length; i++) cmd.Append(' ').Append(Quote(args[i]));
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.dwFlags = 1; si.wShowWindow = 0; // SW_HIDE
        PROCESS_INFORMATION pi;
        // CREATE_NEW_CONSOLE only: hidden dedicated console, target is group leader (group id == pid).
        // CREATE_NEW_PROCESS_GROUP is ignored with CREATE_NEW_CONSOLE; CTRL_BREAK_EVENT targets pi.dwProcessId.
        if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x10, IntPtr.Zero, cwd, ref si, out pi)) {
            try { File.WriteAllText(state, "error=" + GetLastError()); } catch {} return 3;
        }
        int targetPid = pi.dwProcessId, exitCode = 137; bool exited = false;
        try {
            File.WriteAllText(state, "pid=" + targetPid + ";code=running");
            uint wait = WaitForSingleObject(pi.hProcess, 120000), code = 0;
            exited = wait == 0 && GetExitCodeProcess(pi.hProcess, out code);
            if (exited) exitCode = (int)code; else TerminateProcess(pi.hProcess, 137);
            File.WriteAllText(state, "pid=" + targetPid + ";code=" + exitCode + ";exited=" + (exited ? "1" : "0"));
            return 0;
        } catch (Exception) {
            if (!exited) { TerminateProcess(pi.hProcess, 137); WaitForSingleObject(pi.hProcess, 5000); }
            try { File.WriteAllText(state, "pid=" + targetPid + ";code=137;exited=0;error=state-write-failed"); } catch {}
            return 4;
        } finally { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
    }
    static int CtrlBreak(uint targetPid, string outPath) {
        var sb = new StringBuilder(); FreeConsole();
        bool attached = AttachConsole(targetPid);
        sb.Append("attached=").Append(attached ? "1" : "0").Append(";err=").Append(GetLastError()).Append(";");
        if (!attached) { File.WriteAllText(outPath, sb.ToString()); return 3; }
        HandlerRoutine handler = delegate(uint t) { return true; };
        bool set = SetConsoleCtrlHandler(handler, true); GC.KeepAlive(handler);
        uint[] pids = new uint[64]; uint n = GetConsoleProcessList(pids, (uint)pids.Length);
        uint self = (uint)Process.GetCurrentProcess().Id; bool targetPresent = false, safe = n >= 1 && n <= 2;
        sb.Append("handler=").Append(set ? "1" : "0").Append(";pids=");
        for (uint i = 0; i < n && i < pids.Length; i++) {
            sb.Append(pids[i]).Append(",");
            if (pids[i] == targetPid) targetPresent = true;
            if (pids[i] != targetPid && pids[i] != self) safe = false;
        }
        sb.Append(";self=").Append(self).Append(";");
        if (!targetPresent || !safe) { File.WriteAllText(outPath, sb.Append("refused=1;").ToString()); return 4; }
        // Console membership verified above (only target+self); group 0 signals every process in this
        // dedicated console. Helper's handler returns true (ignores it); target Go gets CTRL_BREAK_EVENT.
        bool sent = GenerateConsoleCtrlEvent(1, 0);
        sb.Append("sent=").Append(sent ? "1" : "0").Append(";err=").Append(GetLastError()).Append(";");
        File.WriteAllText(outPath, sb.ToString()); return sent ? 0 : 5;
    }
}
