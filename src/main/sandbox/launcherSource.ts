/**
 * Source of the command sandbox's launcher (Windows), compiled on first use with the C# compiler
 * that ships with Windows (.NET Framework 4). Kept as source so the program the app runs can be read
 * here; CommandSandbox builds and uses it. ASCII only: the compiler reads it in the system code page.
 */
export const LAUNCHER_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/*
 * Windows command sandbox. One AppContainer profile per canonical project path. Only the
 * project's package SID receives Modify rights; git metadata is read-only. No write-up by
 * low-integrity processes generally, no change of ownership and no drive-wide permissions.
 * A separate custom capability has read-only access to the staged command-line tools.
 *
 * profile|drop <package SID> <moniker> : create or remove the app-owned Windows profile
 * tools <empty staging folder>        : grant read/execute to inherited tool files
 * run <package SID> <command>         : UTF-16LE base64, or @spool-file
 * grant|seal <sid> <folder> <names>   : apply grant / remove writes from protected entries
 * revoke|check <sid> <folder>         : remove or verify the sandbox's grant
 *
 * Existing grants from the previous launcher can be revoked, but are not accepted for run.
 * Exits with 125 on launcher errors; a failed seal prevents the next sandboxed command.
 */
static class GdaSandbox
{
    [StructLayout(LayoutKind.Sequential)]
    struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct ACL_SIZE_INFORMATION { public uint AceCount, AclBytesInUse, AclBytesFree; }

    [StructLayout(LayoutKind.Sequential)]
    struct FILETIME { public uint Low, High; }

    [StructLayout(LayoutKind.Sequential)]
    struct BY_HANDLE_FILE_INFORMATION
    {
        public uint FileAttributes;
        public FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WIN32_FIND_DATA
    {
        public uint FileAttributes;
        public FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint FileSizeHigh, FileSizeLow, Reserved0, Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string FileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateFileName;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    /** One entry of a folder's listing; times as FILETIME (UTC) */
    struct Entry { public string Name; public uint Attributes; public long Created, Written; }

    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int returned);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetSecurityDescriptorSacl(IntPtr sd, bool present, IntPtr sacl, bool defaulted);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSid(string text, out IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr text);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorControl(IntPtr sd, out ushort control, out uint revision);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetSecurityDescriptorControl(IntPtr sd, ushort mask, ushort bits);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool InitializeSecurityDescriptor(IntPtr sd, uint revision);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetSecurityDescriptorDacl(IntPtr sd, bool present, IntPtr dacl, bool defaulted);
    [DllImport("advapi32.dll", SetLastError = true)] static extern uint GetSecurityInfo(IntPtr handle, int type, uint info, IntPtr owner, IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetKernelObjectSecurity(IntPtr handle, uint info, IntPtr sd);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetAclInformation(IntPtr acl, ref ACL_SIZE_INFORMATION info, int length, int cls);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetAce(IntPtr acl, int index, out IntPtr ace);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool InitializeAcl(IntPtr acl, int length, int revision);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool AddAce(IntPtr acl, int revision, int startIndex, IntPtr aces, int length);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool AddAccessAllowedAceEx(IntPtr acl, int revision, int flags, uint mask, IntPtr sid);
    [DllImport("advapi32.dll")] static extern bool EqualSid(IntPtr a, IntPtr b);
    [DllImport("advapi32.dll")] static extern int GetLengthSid(IntPtr sid);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr file, out BY_HANDLE_FILE_INFORMATION info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr FindFirstFileEx(string pattern, int infoLevel, out WIN32_FIND_DATA data, int searchOp, IntPtr filter, int flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool FindNextFile(IntPtr find, out WIN32_FIND_DATA data);
    [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr find);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFileAttributes(string name);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFinalPathNameByHandle(IntPtr file, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, int length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);

    const uint TOKEN_QUERY = 8;
    const int TokenIntegrityLevel = 25;
    const uint READ_EXECUTE = 0x1200A9, DELETE_RIGHT = 0x10000;
    static bool LegacyCleanup;
    const int LOW_LEVEL = 0x1000;
    const uint LABEL_SECURITY_INFORMATION = 0x10, WRITE_OWNER = 0x80000;
    const byte MANDATORY_LABEL_ACE = 0x11;
    const int ACL_REVISION = 2;
    const int STARTF_USESTDHANDLES = 0x100;
    const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
    const uint HANDLE_FLAG_INHERIT = 1, INFINITE = 0xFFFFFFFF, CREATE_NO_WINDOW = 0x08000000, CREATE_SUSPENDED = 0x4;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectBasicAccountingInformation = 1, JobObjectExtendedLimitInformation = 9;
    const int SE_FILE_OBJECT = 1;
    const uint DACL_SECURITY_INFORMATION = 4;
    // Read, write, execute and delete: what "Modify" means in the Explorer's permissions dialog
    const uint MODIFY = 0x1301BF;
    const byte OBJECT_INHERIT = 0x1, CONTAINER_INHERIT = 0x2, INHERITED = 0x10;
    const ushort SE_DACL_AUTO_INHERITED = 0x0400, SE_DACL_PROTECTED = 0x1000;
    const uint READ_CONTROL = 0x20000, WRITE_DAC = 0x40000;
    const uint SHARE_ALL = 7, OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    const uint FILE_LIST_DIRECTORY = 0x1, FILE_READ_ATTRIBUTES = 0x80, SHARE_READ_WRITE = 3;
    const uint FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_REPARSE_POINT = 0x400, INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
    static readonly IntPtr INVALID_HANDLE = new IntPtr(-1);

    // UTF-8 whatever the console code page is: the app reads these lines
    static readonly TextWriter Out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    static readonly TextWriter Err = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true };

    static int Main(string[] args)
    {
        try
        {
            if (args.Length == 3 && (args[0] == "profile" || args[0] == "drop")) return Profile(args[2], args[1], args[0] == "drop");
            if (args.Length == 2 && args[0] == "tools") return StageTools(args[1]);
            if (args.Length == 2 && args[0] == "version")
            {
                var v = System.Diagnostics.FileVersionInfo.GetVersionInfo(args[1]);
                Out.WriteLine("v" + v.FileMajorPart + "." + v.FileMinorPart);
                return 0;
            }
            LegacyCleanup = args.Length == 3 && args[0] == "revoke" && args[1].StartsWith("S-1-9-", StringComparison.Ordinal);
            if (args.Length == 3 && args[0] == "run") return Run(args[1], ReadCommandLine(args[2]));
            if (args.Length >= 3 && args.Length <= 5 && args[0] == "grant" && (args.Length < 5 || args[4] == "files"))
            {
                return Walk(args[1], args[2], true, args.Length >= 4 ? args[3] : "");
            }
            if (args.Length == 3 && args[0] == "revoke") return Walk(args[1], args[2], false, "");
            if (args.Length >= 3 && args.Length <= 5 && args[0] == "seal")
                return SealCommand(args[1], args[2], args.Length >= 4 ? args[3] : "", args.Length == 5 ? long.Parse(args[4]) : -1);
            if ((args.Length == 3 || (args.Length == 4 && args[3] == "files")) && args[0] == "check")
            {
                return HasGrant(args[1], args[2]) ? 0 : 1;
            }
            Fail("usage: gda-sandbox run|grant|revoke|seal|check <sid> <command or folder> (see the source)");
            return 125;
        }
        catch (Exception e)
        {
            Fail(e.Message);
            return 125;
        }
    }

    static void Fail(string message) { Err.WriteLine("[gda-sandbox] " + message); }

    static Exception Win32(string what) { return Win32(what, Marshal.GetLastWin32Error()); }

    static Exception Win32(string what, int code) { return new Exception(what + " failed: " + new Win32Exception(code).Message + " (" + code + ")"); }

    static IntPtr Sid(string text)
    {
        IntPtr sid;
        if (!ConvertStringSidToSid(text, out sid)) throw Win32("ConvertStringSidToSid(" + text + ")");
        return sid;
    }

    static string SidText(IntPtr sid)
    {
        IntPtr text;
        if (!ConvertSidToStringSid(sid, out text)) throw Win32("ConvertSidToStringSid");
        string result = Marshal.PtrToStringUni(text);
        LocalFree(text);
        return result;
    }

    static IntPtr TokenInfo(IntPtr token, int cls)
    {
        int length;
        GetTokenInformation(token, cls, IntPtr.Zero, 0, out length);
        IntPtr buffer = Marshal.AllocHGlobal(length);
        if (!GetTokenInformation(token, cls, buffer, length, out length)) throw Win32("GetTokenInformation");
        return buffer;
    }

    /** Paths longer than MAX_PATH need the \\?\ form */
    static string Long(string path)
    {
        if (path.StartsWith(@"\\?\")) return path;
        if (path.StartsWith(@"\\")) return @"\\?\UNC\" + path.Substring(2);
        return @"\\?\" + path;
    }

    static string ReadCommandLine(string arg)
    {
        if (!arg.StartsWith("@")) return Encoding.Unicode.GetString(Convert.FromBase64String(arg));
        string file = arg.Substring(1);
        string text = File.ReadAllText(file, Encoding.UTF8);
        try { File.Delete(file); } catch { }
        return text;
    }

    // ---------------------------------------------------------------------------------------------
    // run
    // ---------------------------------------------------------------------------------------------

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFOEX { public STARTUPINFO Startup; public IntPtr List; }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid, Capabilities; public int CapabilityCount, Reserved; }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int CreateAppContainerProfile(string name, string title, string description, IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernelbase.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool DeriveCapabilitySidsFromName(string name, out IntPtr groups, out uint groupCount, out IntPtr caps, out uint count);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll")] static extern uint SetErrorMode(uint mode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder line, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX startup, out PROCESS_INFORMATION info);

    // Only app-owned profile names, and only when Windows derives exactly the requested
    // package identity. No capabilities to the network, devices, user libraries or COM.
    static int Profile(string name, string expected, bool drop)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(name, @"\Agda\.cmd\.[0-9a-f]{32}\z"))
            throw new Exception("Invalid sandbox profile name");
        IntPtr sid;
        Marshal.ThrowExceptionForHR(DeriveAppContainerSidFromAppContainerName(name, out sid));
        try
        {
            if (SidText(sid) != expected) throw new Exception("Unexpected workspace identity");
        }
        finally { FreeSid(sid); }
        if (drop)
        {
            int result = DeleteAppContainerProfile(name);
            if (result != unchecked((int)0x80070002) && result != unchecked((int)0x80070003))
                Marshal.ThrowExceptionForHR(result);
            return 0;
        }
        int hr = CreateAppContainerProfile(name, "Gemini Desktop Agent", "Isolated workspace commands", IntPtr.Zero, 0, out sid);
        if (hr == unchecked((int)0x800700B7)) return 0; // already exists
        Marshal.ThrowExceptionForHR(hr);
        try
        {
            if (SidText(sid) != expected) throw new Exception("Unexpected new workspace identity");
        }
        finally { FreeSid(sid); }
        return 0;
    }

    // This private capability is used exclusively on the app's immutable runtime copies. It
    // grants no rights to the original installations, project folders or other profiles.
    static IntPtr RuntimeSid()
    {
        IntPtr groups, caps; uint groupCount, count;
        if (!DeriveCapabilitySidsFromName("GdaLocalCommandToolsReadOnlyV1", out groups, out groupCount, out caps, out count) || count != 1)
            throw Win32("DeriveCapabilitySidsFromName");
        // These and our token buffers are reclaimed at exit (one command per launcher).
        return Marshal.ReadIntPtr(caps);
    }

    static void StartContained(string sid, string line, uint flags, STARTUPINFO startup, out PROCESS_INFORMATION info)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(sid, @"\AS-1-15-2(-[0-9]{1,10}){7}\z"))
            throw new Exception("Missing AppContainer identity");
        var readOnly = new SID_AND_ATTRIBUTES { Sid = RuntimeSid(), Attributes = 4 };
        var grant = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)));
        Marshal.StructureToPtr(readOnly, grant, false);
        var caps = new SECURITY_CAPABILITIES { AppContainerSid = Sid(sid), Capabilities = grant, CapabilityCount = 1 };
        var capSize = new IntPtr(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
        var cap = Marshal.AllocHGlobal(capSize);
        Marshal.StructureToPtr(caps, cap, false);
        var bytes = IntPtr.Zero;
        var ex = new STARTUPINFOEX { Startup = startup };
        ex.Startup.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        // Only the three standard pipes. Never pass an incidental handle to a workspace program.
        var std = new List<IntPtr>();
        foreach (IntPtr h in new[] { startup.hStdInput, startup.hStdOutput, startup.hStdError })
            if (h != IntPtr.Zero && h != INVALID_HANDLE && !std.Contains(h)) std.Add(h);
        if (std.Count == 0) throw new Exception("Missing standard handles");
        var handleBytes = new IntPtr(std.Count * IntPtr.Size);
        var handles = Marshal.AllocHGlobal(handleBytes);
        Marshal.Copy(std.ToArray(), 0, handles, std.Count);
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
        if (bytes == IntPtr.Zero) throw Win32("InitializeProcThreadAttributeList size");
        ex.List = Marshal.AllocHGlobal(bytes);
        if (!InitializeProcThreadAttributeList(ex.List, 2, 0, ref bytes)) throw Win32("InitializeProcThreadAttributeList");
        try
        {
            if (!UpdateProcThreadAttribute(ex.List, 0, new IntPtr(0x20009), cap, capSize, IntPtr.Zero, IntPtr.Zero)) throw Win32("SecurityCapabilities");
            if (!UpdateProcThreadAttribute(ex.List, 0, new IntPtr(0x20002), handles, handleBytes, IntPtr.Zero, IntPtr.Zero)) throw Win32("HandleList");
            SetErrorMode(0x8003); // never let a failed CLI hang on a GUI error dialog
            if (!CreateProcess(null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, flags | 0x80000, IntPtr.Zero, null, ref ex, out info))
                throw Win32("CreateProcess(AppContainer)");
        }
        finally
        {
            DeleteProcThreadAttributeList(ex.List);
            Marshal.FreeHGlobal(ex.List);
            Marshal.FreeHGlobal(handles);
            Marshal.FreeHGlobal(cap);
            Marshal.FreeHGlobal(grant);
            LocalFree(caps.AppContainerSid);
        }
    }

    // Fail closed before the first instruction. Never retry a failed launch at normal integrity.
    static void CheckContained(IntPtr process, string expectedSid)
    {
        IntPtr t;
        if (!OpenProcessToken(process, TOKEN_QUERY, out t)) throw Win32("OpenProcessToken(child)");
        try
        {
            if (Marshal.ReadInt32(TokenInfo(t, 29)) != 1 || SidText(Marshal.ReadIntPtr(TokenInfo(t, 31))) != expectedSid
                || SidText(Marshal.ReadIntPtr(TokenInfo(t, TokenIntegrityLevel))) != "S-1-16-4096")
                throw new Exception("Unexpected sandbox identity");
            var capabilities = TokenInfo(t, 30);
            if (Marshal.ReadInt32(capabilities) != 1 || !EqualSid(Marshal.ReadIntPtr(capabilities, IntPtr.Size), RuntimeSid()))
                throw new Exception("Unexpected sandbox capabilities");
        }
        finally { CloseHandle(t); }
    }

    static int Run(string sandboxSid, string commandLine)
    {
        // Protected entries are sealed by the app ("seal") before and after each command
        var startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        foreach (IntPtr h in new[] { startup.hStdInput, startup.hStdOutput, startup.hStdError })
            if (h != IntPtr.Zero && h != INVALID_HANDLE) SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);

        // The command and all it starts share one job they cannot leave (no breakaway is allowed). When
        // the command itself ends, what it left running is ended before the app seals the workspace:
        // a program it left behind could otherwise write on through files it had opened before the
        // seal. Closing the job's only handle (the launcher's, not inherited) ends them as well, so
        // they also go when the launcher itself is ended.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Win32("CreateJobObject");
        var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
            throw Win32("SetInformationJobObject");

        // Share the launcher's console when it has one; otherwise get a hidden one instead of a window.
        // Suspended until it is in the job: nothing it starts can be outside
        uint flags = CREATE_SUSPENDED | (GetConsoleWindow() == IntPtr.Zero ? CREATE_NO_WINDOW : 0);
        PROCESS_INFORMATION info;
        StartContained(sandboxSid, commandLine, flags, startup, out info);
        try { CheckContained(info.hProcess, sandboxSid); }
        catch
        {
            TerminateProcess(info.hProcess, 125);
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
            throw;
        }
        if (!AssignProcessToJobObject(job, info.hProcess))
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(info.hProcess, 125);
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
            throw Win32("AssignProcessToJobObject", error);
        }
        if (ResumeThread(info.hThread) == 0xFFFFFFFF)
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(info.hProcess, 125);
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
            throw Win32("ResumeThread", error);
        }
        CloseHandle(info.hThread);
        WaitForSingleObject(info.hProcess, INFINITE);
        uint code;
        GetExitCodeProcess(info.hProcess, out code);
        CloseHandle(info.hProcess);
        EndJob(job);
        CloseHandle(job);
        return (int)code;
    }

    /** Ends whatever still runs in the job, and waits (up to 10 s) until all of it is gone */
    static void EndJob(IntPtr job)
    {
        TerminateJobObject(job, 1);
        for (int waited = 0; waited < 10000; waited += 10)
        {
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
            if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out accounting, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) return;
            if (accounting.ActiveProcesses == 0) return;
            System.Threading.Thread.Sleep(10);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // grant / revoke / check
    // ---------------------------------------------------------------------------------------------

    sealed class Tally
    {
        public int Objects, Changed, Links, Skipped, Protected, Failed, RevokeFailed;
        // Integrity labels put on or taken off, and those that could not be (see SetLabel)
        public int Labels, LabelsFailed;
        public string FirstError, FirstRevokeError;
    }

    static readonly string[] NoNames = new string[0];

    // Called before populating an app-owned cache. Files inherit only Read & Execute,
    // separate from all per-project grants. Nobody receives a write grant here.
    static int StageTools(string folder)
    {
        string path = Long(Path.GetFullPath(folder));
        string problem;
        IntPtr pin = PinFolder(path, out problem);
        if (pin == IntPtr.Zero) throw new Exception("Cannot pin tool cache: " + problem);
        try
        {
            int error;
            var entries = ListFolder(path, out error);
            if (entries == null || entries.Count != 0) throw new Exception("Expected empty tool staging folder");
            var tally = new Tally();
            Update(path, true, true, RuntimeSid(), false, tally, true);
            if (tally.Changed != 1 || tally.Failed > 0) throw new Exception("Failed to grant tool read access: " + tally.FirstError);
            return 0;
        }
        finally { CloseHandle(pin); }
    }

    /** A failure; one while taking the grant off (revoking) leaves the grant there, which grant and revoke report */
    static void Note(Tally tally, string path, int code, bool revoking)
    {
        string text = path.Replace(@"\\?\", "") + ": " + new Win32Exception(code).Message;
        tally.Failed++;
        if (tally.FirstError == null) tally.FirstError = text;
        if (!revoking) return;
        tally.RevokeFailed++;
        if (tally.FirstRevokeError == null) tally.FirstRevokeError = text;
    }

    static string FinalPath(IntPtr handle)
    {
        var buffer = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandle(handle, buffer, (uint)buffer.Capacity, 0);
        return length == 0 || length >= buffer.Capacity ? null : buffer.ToString();
    }

    /**
     * Opens a folder after making sure it is the folder its path names: no junction, symbolic link or
     * other link on the way or at its end (its final path is that same path). While the handle is
     * open, neither it nor any folder above it can be renamed, moved or replaced (listing access,
     * without FILE_SHARE_DELETE). IntPtr.Zero, and the reason, when it is not such a folder.
     */
    static IntPtr PinFolder(string path, out string problem)
    {
        IntPtr handle = CreateFile(path, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, SHARE_READ_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (handle == INVALID_HANDLE)
        {
            problem = "cannot open it (" + new Win32Exception(Marshal.GetLastWin32Error()).Message + ")";
            return IntPtr.Zero;
        }
        BY_HANDLE_FILE_INFORMATION info;
        string final = FinalPath(handle);
        if (!GetFileInformationByHandle(handle, out info) || (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0)
            problem = "not a folder";
        else if (final == null)
            problem = "its real path is unknown";
        else if (!string.Equals(final.TrimEnd('\\'), path.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            problem = "it leads to " + final.Replace(@"\\?\", "") + " through a junction or link";
        else
        {
            problem = null;
            return handle;
        }
        CloseHandle(handle);
        return IntPtr.Zero;
    }

    /**
     * Gives the folder an entry its contents inherit, then adds the inherited copy to everything
     * already inside (or removes both). Done object by object instead of by the system's own
     * propagation, which would also change the permissions of hard links (shared with names outside
     * the folder, like pnpm's store) and follow junctions out of it.
     */
    static int Walk(string sidText, string folder, bool grant, string protectedNames)
    {
        IntPtr sid = Sid(sidText);
        string root = Long(Path.GetFullPath(folder).TrimEnd('\\'));
        if (root.EndsWith(":")) root += "\\";
        // Granting: only the very folder the app checked, and it stays in place until the walk is done
        // (taking a grant back may follow a link: it only ever removes the sandbox's own entries)
        IntPtr pin = IntPtr.Zero;
        if (grant)
        {
            string problem;
            pin = PinFolder(root, out problem);
            if (pin == IntPtr.Zero)
            {
                Fail(folder + ": " + problem + ", not granted");
                return 2;
            }
        }
        try
        {
            var tally = new Tally();
            if (grant)
            {
                // Walk each existing level before changing its parent. GetSecurityInfo
                // can otherwise report inherited ACEs as explicit/protected mid-walk.
                IntPtr canWrite = CreateFile(root, READ_CONTROL | WRITE_DAC, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
                if (canWrite == INVALID_HANDLE) { Fail("cannot change the permissions of " + folder + ": access denied"); return 2; }
                CloseHandle(canWrite);
                WalkTree(root, sid, true, protectedNames.Length > 0 ? protectedNames.Split('|') : NoNames, tally, false);
            }
            int errorsBeforeRoot = tally.Failed;
            Update(root, true, true, sid, grant, tally);
            if (tally.Failed > errorsBeforeRoot)
            {
                Fail("cannot change the permissions of " + folder + ": " + tally.FirstError);
                return 2;
            }
            if (!grant) WalkTree(root, sid, false, NoNames, tally, false);
            Out.WriteLine("done objects=" + tally.Objects + " changed=" + tally.Changed + " links=" + tally.Links +
                " skipped=" + tally.Skipped + " protected=" + tally.Protected + " labels=" + tally.Labels +
                " label-failed=" + tally.LabelsFailed + " failed=" + tally.Failed +
                (tally.FirstError != null ? " first=" + tally.FirstError : ""));
            // Where the grant could not be taken off, sandboxed commands can still change things
            if (tally.RevokeFailed > 0)
            {
                Fail("could not take the sandbox's permissions off " + tally.RevokeFailed + " item(s) in " + folder + ", first " + tally.FirstRevokeError);
                return 3;
            }
            return 0;
        }
        finally
        {
            if (pin != IntPtr.Zero) CloseHandle(pin);
        }
    }

    /**
     * What sandboxed commands may not change even inside the workspace: git's own folder (its hooks
     * and settings run programs when git is used outside the sandbox) and, right inside the workspace,
     * the entries the app names (its own hook and MCP settings).
     */
    static bool IsProtected(string name, bool atRoot, string[] rootNames)
    {
        if (string.Equals(name, ".git", StringComparison.OrdinalIgnoreCase)) return true;
        if (!atRoot) return false;
        foreach (string n in rootNames)
            if (n.Length > 0 && string.Equals(name, n, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    /** The entries of a folder, without "." and ".."; null (and the error) when it cannot be listed */
    static List<Entry> ListFolder(string dir, out int error)
    {
        WIN32_FIND_DATA data;
        IntPtr find = FindFirstFileEx(dir.TrimEnd('\\') + "\\*", 1 /* FindExInfoBasic */, out data, 0, IntPtr.Zero, 2 /* FIND_FIRST_EX_LARGE_FETCH */);
        if (find == INVALID_HANDLE)
        {
            error = Marshal.GetLastWin32Error();
            return null;
        }
        var entries = new List<Entry>();
        try
        {
            do
            {
                if (data.FileName == "." || data.FileName == "..") continue;
                entries.Add(new Entry
                {
                    Name = data.FileName,
                    Attributes = data.FileAttributes,
                    Created = ((long)data.CreationTime.High << 32) | data.CreationTime.Low,
                    Written = ((long)data.LastWriteTime.High << 32) | data.LastWriteTime.Low
                });
            } while (FindNextFile(find, out data));
        }
        finally { FindClose(find); }
        error = 0;
        return entries;
    }

    /**
     * Whether git may take a folder with these entries for a repository of its own, whatever its
     * name: a HEAD file, and a commondir file or entries named objects and refs (git for Windows only
     * checks that they are there). Git looks for one in every folder on the way up from where it
     * runs, before any .git further up, and then uses its settings and hooks ("git init --bare" makes
     * one). Links count as whatever they could stand for.
     */
    static bool LooksLikeRepository(List<Entry> entries)
    {
        bool head = false, objects = false, refs = false, commondir = false;
        foreach (Entry e in entries)
        {
            bool isLink = (e.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
            bool asFile = isLink || (e.Attributes & FILE_ATTRIBUTE_DIRECTORY) == 0;
            if (string.Equals(e.Name, "HEAD", StringComparison.OrdinalIgnoreCase)) head |= asFile;
            else if (string.Equals(e.Name, "objects", StringComparison.OrdinalIgnoreCase)) objects = true;
            else if (string.Equals(e.Name, "refs", StringComparison.OrdinalIgnoreCase)) refs = true;
            else if (string.Equals(e.Name, "commondir", StringComparison.OrdinalIgnoreCase)) commondir |= asFile;
        }
        return head && (commondir || (objects && refs));
    }

    /**
     * The entries below root get the grant (or lose it); protected ones and what they hold lose it.
     * Links are not followed. Granting skips them; taking the grant back takes it off the link
     * itself (one made in a granted folder inherited it). sealing: print each link met ("seal").
     */
    static void WalkTree(string root, IntPtr sid, bool grant, string[] rootNames, Tally tally, bool sealing, bool readTree = false)
    {
        var finish = new Stack<KeyValuePair<string, bool>>();
        var pending = new Stack<KeyValuePair<string, bool>>();
        pending.Push(new KeyValuePair<string, bool>(root, grant));
        while (pending.Count > 0)
        {
            var next = pending.Pop();
            string dir = next.Key;
            bool give = next.Value;
            // Granting: the folder must still be the one found earlier, not swapped for a junction
            // since, and stay so while its entries are listed
            IntPtr pin = IntPtr.Zero;
            if (give || grant || readTree)
            {
                string problem;
                pin = PinFolder(dir, out problem);
                if (pin == IntPtr.Zero)
                {
                    if (sealing) Note(tally, dir, 5, true);
                    else tally.Skipped++;
                    continue;
                }
            }
            try
            {
                int error;
                List<Entry> entries = ListFolder(dir, out error);
                if (entries == null)
                {
                    Note(tally, dir, error, !give);
                    continue;
                }
                // Granting: a folder git takes for a repository (like a test's sample repository) is
                // protected like a .git. Do not grant it write access even briefly.
                if (give && (object)dir != (object)root && LooksLikeRepository(entries))
                {
                    tally.Protected++;
                    give = false;
                }
                if (grant && (object)dir != (object)root) finish.Push(new KeyValuePair<string, bool>(dir, give));
                foreach (Entry entry in entries)
                {
                    string name = entry.Name;
                    string path = dir.TrimEnd('\\') + "\\" + name;
                    bool isDir = (entry.Attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                    if ((entry.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                    {
                        if (give || AceState(path, sid) == 0) tally.Skipped++;
                        else Update(path, isDir, false, sid, false, tally);
                        if (sealing) Out.WriteLine("sealed inner-link " + Plain(path));
                        continue;
                    }
                    bool entryGive = give;
                    if (give && IsProtected(name, (object)dir == (object)root, rootNames))
                    {
                        tally.Protected++;
                        if (!string.Equals(name, ".git", StringComparison.OrdinalIgnoreCase))
                        {
                            // The app's private config gets no access at all.
                            if (AceState(path, sid) != 0)
                            {
                                Update(path, isDir, false, sid, false, tally);
                                if (isDir) WalkTree(path, sid, false, NoNames, tally, false);
                            }
                            continue;
                        }
                        entryGive = false;
                    }
                    if (!isDir || !grant) Update(path, isDir, false, sid, entryGive, tally, !entryGive && (grant || readTree));
                    if (isDir) pending.Push(new KeyValuePair<string, bool>(path, entryGive));
                    if (tally.Objects % 2000 == 0) Out.WriteLine("progress " + tally.Objects);
                }
            }
            finally
            {
                if (pin != IntPtr.Zero) CloseHandle(pin);
            }
        }
        // Apply directory grants from the leaves up. Re-pin; never follow a replacement.
        while (finish.Count > 0)
        {
            var next = finish.Pop();
            string problem;
            IntPtr pin = PinFolder(next.Key, out problem);
            if (pin == IntPtr.Zero) { Note(tally, next.Key, 5, true); continue; }
            try { Update(next.Key, true, false, sid, next.Value, tally, !next.Value); }
            finally { CloseHandle(pin); }
        }
    }

    /** A path as the app knows it, without the \\?\ prefix */
    static string Plain(string path)
    {
        if (path.StartsWith(@"\\?\UNC\")) return @"\\" + path.Substring(8);
        return path.StartsWith(@"\\?\") ? path.Substring(4) : path;
    }

    // ---------------------------------------------------------------------------------------------
    // seal
    // ---------------------------------------------------------------------------------------------

    /** since: see Relabel (-1: programs only) */
    static int SealCommand(string sidText, string folder, string protectedNames, long since)
    {
        IntPtr sid = Sid(sidText);
        string root = Long(Path.GetFullPath(folder).TrimEnd('\\'));
        if (root.EndsWith(":")) root += "\\";
        uint attributes = GetFileAttributes(root);
        if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0)
        {
            Fail(folder + ": not a folder (" + new Win32Exception(Marshal.GetLastWin32Error()).Message + ")");
            return 125;
        }
        var tally = new Tally();
        Seal(root, sid, protectedNames.Length > 0 ? protectedNames.Split('|') : NoNames, since, tally);
        Out.WriteLine("done objects=" + tally.Objects + " changed=" + tally.Changed + " protected=" + tally.Protected +
            " labels=" + tally.Labels + " label-failed=" + tally.LabelsFailed +
            " failed=" + tally.Failed + (tally.FirstError != null ? " first=" + tally.FirstError : ""));
        // A protected entry sandboxed commands can still change: the app runs nothing in the sandbox
        if (tally.RevokeFailed > 0)
        {
            Fail("could not take the sandbox's permissions off " + tally.RevokeFailed + " protected item(s) in " + folder + ", first " + tally.FirstRevokeError);
            return 3;
        }
        return 0;
    }

    /**
     * Searches the whole tree below root (without following links) for protected entries that carry
     * the sandbox's grant, and takes it off them and everything they hold (see "seal"). Protected
     * entries without it are left alone, like the grant leaves them: nothing inside them has it.
     * The folders git takes for a repository (LooksLikeRepository) are found by the names each listing
     * already holds; the workspace itself keeps the grant (the app looks at it instead). Everything in
     * such a folder loses the grant, and the .git and repository folders inside it are named as well:
     * git run further down would find those first. Everything else the walk meets has its label
     * looked at (Relabel).
     */
    static void Seal(string root, IntPtr sid, string[] rootNames, long since, Tally tally)
    {
        // Folders still to look through; true: inside a repository folder sealed here
        var pending = new Stack<KeyValuePair<string, bool>>();
        pending.Push(new KeyValuePair<string, bool>(root, false));
        while (pending.Count > 0)
        {
            var next = pending.Pop();
            string dir = next.Key;
            bool inside = next.Value;
            bool atRoot = (object)dir == (object)root;
            int error;
            List<Entry> entries = ListFolder(dir, out error);
            if (entries == null)
            {
                // Without the list of the folder itself nothing was checked: that fails the seal
                Note(tally, dir, error, atRoot || inside);
                continue;
            }
            if (!atRoot && LooksLikeRepository(entries))
            {
                tally.Protected++;
                // One inside a sealed one lost the grant just now; one without it was protected when
                // the workspace was granted, and nothing inside it has the grant either
                if (!inside && !HasAce(dir, sid)) continue;
                if (!inside) Update(dir, true, false, sid, false, tally, true);
                Out.WriteLine("sealed repo " + Plain(dir));
                inside = true;
            }
            foreach (Entry entry in entries)
            {
                string name = entry.Name;
                string path = dir.TrimEnd('\\') + "\\" + name;
                bool isDir = (entry.Attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                bool isLink = (entry.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
                if (IsProtected(name, atRoot, rootNames))
                {
                    tally.Protected++;
                    if (!HasAce(path, sid)) continue;
                    bool readGit = !isLink && string.Equals(name, ".git", StringComparison.OrdinalIgnoreCase);
                    Update(path, isDir, false, sid, false, tally, readGit);
                    Out.WriteLine("sealed " + (isLink ? "link" : isDir ? "dir" : "file") + " " + Plain(path));
                    if (isDir && !isLink) WalkTree(path, sid, false, NoNames, tally, true, readGit);
                    continue;
                }
                if (inside)
                {
                    // As when the grant is taken back: a link loses it itself, and is named
                    if (isLink)
                    {
                        if (HasAce(path, sid)) Update(path, isDir, false, sid, false, tally);
                        Out.WriteLine("sealed inner-link " + Plain(path));
                        continue;
                    }
                    Update(path, isDir, false, sid, false, tally, true);
                }
                else if (!isLink) Relabel(path, isDir, entry, sid, since, tally);
                if (isDir && !isLink) pending.Push(new KeyValuePair<string, bool>(path, inside));
            }
        }
    }

    // Do not modify a label through links, including a file hard-linked
    // elsewhere after creation. The terminal component itself must be unchanged.
    static bool PlainOutput(IntPtr handle, string path)
    {
        BY_HANDLE_FILE_INFORMATION info;
        return GetFileInformationByHandle(handle, out info) && info.NumberOfLinks == 1 &&
            (info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == 0 &&
            String.Equals(FinalPath(handle), path, StringComparison.OrdinalIgnoreCase);
    }

    // No Low folder labels. An executable produced at Low must not stay Low when the
    // user starts it later. Files created normally inherit the workspace's package grant.
    static void Relabel(string path, bool isDir, Entry entry, IntPtr sid, long since, Tally tally)
    {
        if (isDir || !IsProgram(path)) return;
        IntPtr handle = CreateFile(path, READ_CONTROL | WRITE_OWNER, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        bool writable = handle != INVALID_HANDLE;
        if (!writable) handle = CreateFile(path, READ_CONTROL, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (handle == INVALID_HANDLE) return;
        try
        {
            IntPtr dacl, sacl, sd;
            if (GetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out dacl, out sacl, out sd) != 0) return;
            try
            {
                if (InheritedGrant(dacl, sid) && AceIn(dacl, sid) == 1 && PlainOutput(handle, path)) RestoreOutputLabel(path, ref handle, sacl, writable, tally);
            }
            finally { LocalFree(sd); }
        }
        finally { if (handle != INVALID_HANDLE) CloseHandle(handle); }
    }

    /** Whether the object still has a writable package grant. */
    static bool HasAce(string path, IntPtr sid) { return AceState(path, sid) == 1; }

    /** 1: write grant; 2: read-only grant; 0: none; -1: the DACL cannot be read. */
    static int AceState(string path, IntPtr sid)
    {
        IntPtr handle = CreateFile(path, READ_CONTROL, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (handle == INVALID_HANDLE) return -1;
        try
        {
            IntPtr dacl, sacl, sd;
            if (GetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out dacl, out sacl, out sd) != 0) return -1;
            try { return AceIn(dacl, sid); }
            finally { LocalFree(sd); }
        }
        finally { if (handle != INVALID_HANDLE) CloseHandle(handle); }
    }

    /** AceState of a DACL as read (IntPtr.Zero: there is none) */
    static int AceIn(IntPtr dacl, IntPtr sid)
    {
        if (dacl == IntPtr.Zero) return 0;
        var size = new ACL_SIZE_INFORMATION();
        if (!GetAclInformation(dacl, ref size, Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) return -1;
        int state = 0;
        for (int i = 0; i < size.AceCount; i++)
        {
            IntPtr ace;
            if (!GetAce(dacl, i, out ace)) return -1;
            if (!Ours(ace, sid)) continue;
            if (((uint)Marshal.ReadInt32(ace, 4) & ~READ_EXECUTE) != 0) return 1;
            state = 2;
        }
        return state;
    }

    /**
     * A program file. Windows starts a program at the lower of its caller's integrity and its file's
     * label: one with a Low label would run at Low when the user starts it too, unable to write
     * outside places labelled Low (a project's own electron.exe or python.exe, a build's app.exe)
     */
    static bool IsProgram(string path)
    {
        int dot = path.LastIndexOf('.');
        if (dot < 0 || dot < path.LastIndexOf('\\')) return false;
        string ext = path.Substring(dot);
        return string.Equals(ext, ".exe", StringComparison.OrdinalIgnoreCase)
            || string.Equals(ext, ".com", StringComparison.OrdinalIgnoreCase)
            || string.Equals(ext, ".scr", StringComparison.OrdinalIgnoreCase);
    }

    /** The integrity label in a SACL as read: its level (-1: none) and the label's ACE flags */
    static int LabelIn(IntPtr sacl, out byte flags)
    {
        flags = 0;
        if (sacl == IntPtr.Zero) return -1;
        var size = new ACL_SIZE_INFORMATION();
        if (!GetAclInformation(sacl, ref size, Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) return -1;
        for (int i = 0; i < size.AceCount; i++)
        {
            IntPtr ace;
            if (!GetAce(sacl, i, out ace) || Marshal.ReadByte(ace) != MANDATORY_LABEL_ACE) continue;
            // Type, flags, size (4 bytes), policy (4 bytes), then the SID S-1-16-<level>: revision,
            // count, authority (8 bytes in all), the level
            flags = Marshal.ReadByte(ace, 1);
            return Marshal.ReadInt32(ace, 16);
        }
        return -1;
    }

    // The user's data volume may not allow WRITE_OWNER, even on a new build output.
    // Instead of taking ownership or changing anyone's rights, publish a normal copy
    // in the SAME directory. Only a file born under this particular grant is eligible.
    // Skip customized ACLs, marked downloads, links, multiple streams, in-use files,
    // long paths and all unusual attributes. No user file is opened for data writes.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STREAM_INFO
    {
        public long Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 296)] public string Name;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr FindFirstStreamW(string file, int level, out STREAM_INFO stream, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool FindNextStreamW(IntPtr find, out STREAM_INFO stream);

    static bool SingleStream(string path)
    {
        STREAM_INFO stream;
        IntPtr streams = FindFirstStreamW(path, 0, out stream, 0);
        if (streams == INVALID_HANDLE) return false;
        try
        {
            return stream.Name == "::$DATA" && !FindNextStreamW(streams, out stream) && Marshal.GetLastWin32Error() == 38;
        }
        finally { FindClose(streams); }
    }

    static string OutputAcl(string file)
    {
        var acl = File.GetAccessControl(file);
        if (acl.AreAccessRulesProtected) return null;
        if (!acl.GetOwner(typeof(System.Security.Principal.SecurityIdentifier)).Equals(System.Security.Principal.WindowsIdentity.GetCurrent().User)) return null;
        return acl.GetSecurityDescriptorSddlForm(System.Security.AccessControl.AccessControlSections.Access);
    }

    static bool SameOutput(string file, BY_HANDLE_FILE_INFORMATION expected)
    {
        IntPtr h = CreateFile(Long(file), FILE_READ_ATTRIBUTES, 1, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (h == INVALID_HANDLE) return false;
        try
        {
            BY_HANDLE_FILE_INFORMATION now;
            return GetFileInformationByHandle(h, out now) && now.NumberOfLinks == 1 &&
                now.VolumeSerialNumber == expected.VolumeSerialNumber && now.FileIndexHigh == expected.FileIndexHigh &&
                now.FileIndexLow == expected.FileIndexLow && now.FileAttributes == expected.FileAttributes &&
                now.LastWriteTime.High == expected.LastWriteTime.High && now.LastWriteTime.Low == expected.LastWriteTime.Low &&
                now.FileSizeHigh == expected.FileSizeHigh && now.FileSizeLow == expected.FileSizeLow;
        }
        finally { CloseHandle(h); }
    }

    static bool PublishOutput(string path, ref IntPtr current)
    {
        string file = Plain(path);
        if (file.Length >= 245) return false;
        BY_HANDLE_FILE_INFORMATION before;
        if (!GetFileInformationByHandle(current, out before) || before.NumberOfLinks != 1 ||
            (before.FileAttributes & ~(uint)0xa0) != 0 || before.FileSizeHigh != 0 || before.FileSizeLow > 512 * 1024 * 1024)
            return false;
        string parent = Path.GetDirectoryName(file);
        string problem;
        IntPtr pin = PinFolder(Long(parent), out problem);
        if (pin == IntPtr.Zero) return false;
        string temp = null;
        try
        {
            // Deny concurrent data writes during the copy. Verify the original file identity.
            IntPtr input = CreateFile(path, 0x80000000, 1, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
            if (input == INVALID_HANDLE) return false;
            try
            {
                BY_HANDLE_FILE_INFORMATION now;
                if (!GetFileInformationByHandle(input, out now) || before.VolumeSerialNumber != now.VolumeSerialNumber ||
                    before.FileIndexHigh != now.FileIndexHigh || before.FileIndexLow != now.FileIndexLow ||
                    now.NumberOfLinks != 1 || !SingleStream(path)) return false;
                // Never re-publish ordinary user data to change a label. A
                // generated executable may have an unconventional extension.
                if (!IsProgram(file)) {
                    using (var image = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                        if (image.ReadByte() != 0x4d || image.ReadByte() != 0x5a) return false;
                }
                string access = OutputAcl(file);
                if (access == null) return false;
                string candidate = Path.Combine(parent, ".gda-publish-" + Guid.NewGuid().ToString("N") + ".tmp");
                using (var destination = new FileStream(candidate, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                using (var source = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    temp = candidate;
                    source.CopyTo(destination);
                    destination.Flush(true);
                }
                File.SetCreationTimeUtc(temp, File.GetCreationTimeUtc(file));
                File.SetLastWriteTimeUtc(temp, File.GetLastWriteTimeUtc(file));
                if (OutputAcl(temp) != access || new FileInfo(temp).Length != now.FileSizeLow) return false;
            }
            finally { CloseHandle(input); }
            CloseHandle(current);
            current = INVALID_HANDLE;
            if (!SameOutput(file, before) || !SingleStream(path)) return false;
            string safety = Path.Combine(parent, ".gda-previous-" + Guid.NewGuid().ToString("N") + ".tmp");
            File.Replace(temp, file, safety);
            temp = null;
            // Never discard an intervening save. The atomic backup contains the exact object
            // replaced, even if another editor saved after the identity check above.
            if (!SameOutput(safety, before) || !SingleStream(Long(safety)))
            {
                Out.WriteLine("concurrent output retained " + safety);
                return false;
            }
            File.Delete(safety);
            return true;
        }
        catch (Exception) { return false; }
        finally
        {
            if (temp != null && !string.Equals(Path.GetDirectoryName(temp), parent, StringComparison.OrdinalIgnoreCase)) temp = null;
            if (temp != null) try { File.Delete(temp); } catch { }
            CloseHandle(pin);
        }
    }

    static void RestoreOutputLabel(string output, ref IntPtr handle, IntPtr sacl, bool writable, Tally tally)
    {
        byte flags;
        if (LabelIn(sacl, out flags) != LOW_LEVEL) return;
        if (writable && WriteLabel(handle)) tally.Labels++;
        else if (output != null && PublishOutput(output, ref handle)) tally.Labels++;
        else tally.LabelsFailed++;
    }

    static bool WriteLabel(IntPtr handle)
    {
        IntPtr acl = Marshal.AllocHGlobal(64);
        IntPtr sd = Marshal.AllocHGlobal(64);
        try
        {
            // An empty list takes the label off
            if (!InitializeAcl(acl, 64, ACL_REVISION)) return false;
            if (!InitializeSecurityDescriptor(sd, 1) || !SetSecurityDescriptorSacl(sd, true, acl, false)) return false;
            return SetKernelObjectSecurity(handle, LABEL_SECURITY_INFORMATION, sd);
        }
        finally
        {
            Marshal.FreeHGlobal(sd);
            Marshal.FreeHGlobal(acl);
        }
    }

    // A package SID can access a file at Medium with a matching DACL. In particular an
    // NTFS owner with WRITE_DAC but no WRITE_OWNER need not change the integrity label.
    static void Update(string path, bool isDir, bool isRoot, IntPtr sid, bool grant, Tally tally, bool readOnly = false)
    {
        tally.Objects++;
        bool labels = LegacyCleanup || (!grant && !readOnly);
        IntPtr handle = CreateFile(path, READ_CONTROL | WRITE_DAC | (labels ? WRITE_OWNER : 0), SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (labels && handle == INVALID_HANDLE)
        {
            labels = false;
            handle = CreateFile(path, READ_CONTROL | WRITE_DAC, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        }
        if (handle == INVALID_HANDLE)
        {
            int error = Marshal.GetLastWin32Error();
            // Taking the grant off what never had it changes nothing, also where its DACL cannot be written
            if (!grant && AceState(path, sid) == 0)
            {
                tally.Skipped++;
                return;
            }
            Note(tally, path, error, !grant);
            return;
        }
        try
        {
            if (grant || readOnly)
            {
                BY_HANDLE_FILE_INFORMATION info;
                if (!GetFileInformationByHandle(handle, out info) || (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (!isDir && info.NumberOfLinks > 1))
                {
                    tally.Links++;
                    // Never grant through a link. A protected entry may still need revocation.
                    if (grant) return;
                    readOnly = false;
                }
            }
            IntPtr dacl, sacl, sd;
            uint err = GetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out dacl, out sacl, out sd);
            if (err != 0)
            {
                Note(tally, path, (int)err, !grant);
                return;
            }
            try
            {
                uint rights = readOnly ? READ_EXECUTE : !grant ? 0 :
                    (!isDir && IsProgram(path) ? READ_EXECUTE | DELETE_RIGHT : MODIFY);
                bool removeLow = !grant && !readOnly && (LegacyCleanup || InheritedGrant(dacl, sid)) && AceIn(dacl, sid) == 1;
                if (!UpdateDacl(handle, path, isDir, isRoot, sid, grant, rights, dacl, sd, tally)) return;
                if (removeLow && (LegacyCleanup || isDir || PlainOutput(handle, path))) RestoreOutputLabel(isDir || LegacyCleanup ? null : path, ref handle, sacl, labels, tally);
            }
            finally { LocalFree(sd); }
        }
        finally { if (handle != INVALID_HANDLE) CloseHandle(handle); }
    }

    /** Update's DACL part (dacl and sd as read); false after an error, which is noted */
    static bool UpdateDacl(IntPtr handle, string path, bool isDir, bool isRoot, IntPtr sid, bool grant, uint rights, IntPtr dacl, IntPtr sd, Tally tally)
    {
        // No DACL at all: everyone may already change it
        if (dacl == IntPtr.Zero)
        {
            Note(tally, path, 5, !grant);
            return false;
        }
        ushort control; uint revision;
        GetSecurityDescriptorControl(sd, out control, out revision);
        // Existing objects receive explicit grants. Only later creations inherit a
        // package entry, so cleanup never changes a pre-existing Low label.
        byte flags = isDir ? (byte)(OBJECT_INHERIT | CONTAINER_INHERIT) : (byte)0;
        IntPtr acl = Rebuild(dacl, sid, rights, flags);
        if (acl == IntPtr.Zero) return true;
        IntPtr newSd = Marshal.AllocHGlobal(64);
        try
        {
            if (!InitializeSecurityDescriptor(newSd, 1)) throw Win32("InitializeSecurityDescriptor");
            if (!SetSecurityDescriptorDacl(newSd, true, acl, false)) throw Win32("SetSecurityDescriptorDacl");
            ushort keep = (ushort)(control & (SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED));
            // Keep existing inheritance. Track the inherited bit on newly created items so
            // they can be distinguished from a user's own original files at cleanup.
            if (grant && isDir) keep |= 0x500;
            if (!SetSecurityDescriptorControl(newSd, (ushort)(0x100 | SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED), keep)) throw Win32("SetSecurityDescriptorControl");
            if (!SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, newSd))
            {
                Note(tally, path, Marshal.GetLastWin32Error(), !grant);
                return false;
            }
            tally.Changed++;
            return true;
        }
        finally
        {
            Marshal.FreeHGlobal(newSd);
            Marshal.FreeHGlobal(acl);
        }
    }

    static bool Ours(IntPtr ace, IntPtr sid)
    {
        // ACCESS_ALLOWED_ACE: type, flags, size (4 bytes), mask (4 bytes), then the SID
        return Marshal.ReadByte(ace) == 0 && EqualSid(new IntPtr(ace.ToInt64() + 8), sid);
    }

    static bool InheritedGrant(IntPtr dacl, IntPtr sid)
    {
        if (dacl == IntPtr.Zero) return false;
        var size = new ACL_SIZE_INFORMATION();
        if (!GetAclInformation(dacl, ref size, Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) return false;
        for (int i = 0; i < size.AceCount; i++)
        {
            IntPtr ace;
            if (GetAce(dacl, i, out ace) && Ours(ace, sid)) return (Marshal.ReadByte(ace, 1) & INHERITED) != 0;
        }
        return false;
    }

    /** The DACL with the sandbox's entry added or removed; IntPtr.Zero when it already is that way */
    static IntPtr Rebuild(IntPtr dacl, IntPtr sid, uint rights, byte flags)
    {
        bool grant = rights != 0;
        var size = new ACL_SIZE_INFORMATION();
        if (!GetAclInformation(dacl, ref size, Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) throw Win32("GetAclInformation");
        int revision = Marshal.ReadByte(dacl);
        int ours = 0;
        bool exact = false;
        for (int i = 0; i < size.AceCount; i++)
        {
            IntPtr ace;
            if (!GetAce(dacl, i, out ace) || !Ours(ace, sid)) continue;
            ours++;
            byte aceFlags = Marshal.ReadByte(ace, 1);
            uint mask = (uint)Marshal.ReadInt32(ace, 4);
            if (aceFlags == flags && mask == rights) exact = true;
        }
        if (grant && exact && ours == 1) return IntPtr.Zero;
        if (!grant && ours == 0) return IntPtr.Zero;

        int length = (int)size.AclBytesInUse + (grant ? 8 + GetLengthSid(sid) : 0);
        IntPtr acl = Marshal.AllocHGlobal(length);
        if (!InitializeAcl(acl, length, revision)) throw Win32("InitializeAcl");
        bool explicitEntry = (flags & INHERITED) == 0;
        bool added = false;
        for (int i = 0; i < size.AceCount; i++)
        {
            IntPtr ace;
            if (!GetAce(dacl, i, out ace)) throw Win32("GetAce");
            if (Ours(ace, sid)) continue;
            // Explicit entries go before the inherited ones, as Windows expects
            if (grant && !added && explicitEntry && (Marshal.ReadByte(ace, 1) & INHERITED) != 0)
            {
                if (!AddAccessAllowedAceEx(acl, revision, flags, rights, sid)) throw Win32("AddAccessAllowedAceEx");
                added = true;
            }
            int aceSize = Marshal.ReadInt16(ace, 2) & 0xFFFF;
            if (!AddAce(acl, revision, -1, ace, aceSize)) throw Win32("AddAce");
        }
        if (grant && !added && !AddAccessAllowedAceEx(acl, revision, flags, rights, sid)) throw Win32("AddAccessAllowedAceEx");
        return acl;
    }

    static bool HasGrant(string sidText, string folder)
    {
        IntPtr sid = Sid(sidText);
        string root = Long(Path.GetFullPath(folder).TrimEnd('\\'));
        if (root.EndsWith(":")) root += "\\";
        IntPtr handle = CreateFile(root, READ_CONTROL, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (handle == INVALID_HANDLE) throw Win32("open " + folder);
        try
        {
            IntPtr dacl, sacl, sd;
            uint err = GetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out dacl, out sacl, out sd);
            if (err != 0) throw Win32("GetSecurityInfo", (int)err);
            try
            {
                if (dacl == IntPtr.Zero) return false;
                var size = new ACL_SIZE_INFORMATION();
                if (!GetAclInformation(dacl, ref size, Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) throw Win32("GetAclInformation");
                for (int i = 0; i < size.AceCount; i++)
                {
                    IntPtr ace;
                    if (!GetAce(dacl, i, out ace) || !Ours(ace, sid)) continue;
                    byte aceFlags = Marshal.ReadByte(ace, 1);
                    uint mask = (uint)Marshal.ReadInt32(ace, 4);
                    if ((aceFlags & INHERITED) == 0 && (aceFlags & (OBJECT_INHERIT | CONTAINER_INHERIT)) == (OBJECT_INHERIT | CONTAINER_INHERIT) && (mask & MODIFY) == MODIFY)
                        return true;
                }
                return false;
            }
            finally { LocalFree(sd); }
        }
        finally { if (handle != INVALID_HANDLE) CloseHandle(handle); }
    }
}
`
