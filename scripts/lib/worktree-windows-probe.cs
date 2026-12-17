using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class WorktreeWindowsProbe {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct FindData {
        public uint Attributes;
        System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        uint SizeHigh, SizeLow, Reserved0, Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] string AlternateName;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct FileTag { public uint Attributes, Tag; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
                                            uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFileAttributesW(string path);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, out FileTag info, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr FindFirstFileW(string path, out FindData data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool FindNextFileW(IntPtr search, out FindData data);
    [DllImport("kernel32.dll")]
    static extern bool FindClose(IntPtr search);

    const uint Directory = 0x10, Reparse = 0x400, Invalid = 0xffffffff;
    const uint ReadData = 1, OpenExisting = 3, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
    const uint MountPointTag = 0xa0000003, SymlinkTag = 0xa000000c;
    const int FileAttributeTagInfo = 9, NoMoreFiles = 18;

    public static int Scan(string root) {
        // Extended paths support generated dependency trees beyond MAX_PATH.
        // The caller admits only a resolved local drive path.
        string path = @"\\?\" + root;
        uint attributes = GetFileAttributesW(path);
        if (attributes == Invalid) {
            int error = Marshal.GetLastWin32Error();
            return error == 2 || error == 3 ? -error : error;
        }
        if ((attributes & (Directory | Reparse)) != Directory) return 4390;
        var pending = new Stack<string>();
        pending.Push(path);
        while (pending.Count != 0) {
            var entry = pending.Pop();
            FileTag tag;
            using (var handle = CreateFileW(entry, ReadData, 0, IntPtr.Zero, OpenExisting,
                                            BackupSemantics | OpenReparsePoint, IntPtr.Zero)) {
                if (handle.IsInvalid) return Marshal.GetLastWin32Error();
                if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, out tag, 8))
                    return Marshal.GetLastWin32Error();
            }
            if ((tag.Attributes & Reparse) != 0 && tag.Tag != MountPointTag && tag.Tag != SymlinkTag) return 4393;
            if ((tag.Attributes & (Directory | Reparse)) == (Directory | Reparse)) {
                // An OS current-directory handle opened through a junction refers to its target.
                // Probe the target directory handle only. Never enumerate its children.
                using (var target = CreateFileW(entry, ReadData, 0, IntPtr.Zero, OpenExisting,
                                               BackupSemantics, IntPtr.Zero)) {
                    if (target.IsInvalid) {
                        int error = Marshal.GetLastWin32Error();
                        if (error != 2 && error != 3) return error;
                    }
                }
            }
            if ((tag.Attributes & (Directory | Reparse)) != Directory) continue;
            FindData data;
            IntPtr search = FindFirstFileW(entry + @"\*", out data);
            if (search == new IntPtr(-1)) {
                int error = Marshal.GetLastWin32Error();
                if (error != 2) return error;
                continue;
            }
            try {
                do {
                    if (data.Name != "." && data.Name != "..")
                        pending.Push(entry + @"\" + data.Name);
                } while (FindNextFileW(search, out data));
                int error = Marshal.GetLastWin32Error();
                if (error != NoMoreFiles) return error;
            } finally { FindClose(search); }
        }
        return 0;
    }
}
