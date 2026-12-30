param(
  [Parameter(Mandatory = $true)][string]$ExePath,
  [int]$Cols = 100,
  [int]$Rows = 24
)

$ErrorActionPreference = 'Stop'

$code = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class WinConPty {
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const int STARTF_USESTDHANDLES = 0x00000100;
  const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
  const uint INFINITE = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential)]
  struct COORD { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void ClosePseudoConsole(IntPtr hPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  public static int Run(string exePath, short cols, short rows) {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = false };
    SafeFileHandle ptyInRead, ptyInWrite, ptyOutRead, ptyOutWrite;
    if (!CreatePipe(out ptyInRead, out ptyInWrite, ref sa, 0)) return 101;
    if (!CreatePipe(out ptyOutRead, out ptyOutWrite, ref sa, 0)) return 102;

    var size = new COORD { X = cols, Y = rows };
    IntPtr hPC;
    int hr = CreatePseudoConsole(size, ptyInRead, ptyOutWrite, 0, out hPC);
    if (hr != 0) return hr;

    // Close the sides owned by ConPTY
    ptyInRead.Close();
    ptyOutWrite.Close();

    IntPtr lpSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
    IntPtr attrList = Marshal.AllocHGlobal(lpSize);
    if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) return 103;
    if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) return 104;

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    // Isolate child stdio from the host PowerShell process's redirected pipes so
    // all child stdout/stderr/stdin routes exclusively through the PseudoConsole.
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = IntPtr.Zero;
    si.StartupInfo.hStdOutput = IntPtr.Zero;
    si.StartupInfo.hStdError = IntPtr.Zero;
    si.lpAttributeList = attrList;

    PROCESS_INFORMATION pi;
    var cmd = new StringBuilder("\"" + exePath + "\"");
    bool ok = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, Environment.CurrentDirectory, ref si, out pi);
    DeleteProcThreadAttributeList(attrList);
    Marshal.FreeHGlobal(attrList);
    if (!ok) {
      ClosePseudoConsole(hPC);
      return 105;
    }

    var outStream = new FileStream(ptyOutRead, FileAccess.Read, 4096, false);
    var inStream = new FileStream(ptyInWrite, FileAccess.Write, 4096, false);
    var hostOut = Console.OpenStandardOutput();
    var hostIn = Console.OpenStandardInput();

    var outThread = new Thread(() => {
      byte[] buf = new byte[4096];
      try {
        int n;
        while ((n = outStream.Read(buf, 0, buf.Length)) > 0) {
          hostOut.Write(buf, 0, n);
          hostOut.Flush();
        }
      } catch { }
    }) { IsBackground = true };
    outThread.Start();

    var resizeRe = new Regex("\x1b\\]9999;(\\d+);(\\d+)\x07");
    var inThread = new Thread(() => {
      byte[] buf = new byte[4096];
      try {
        int n;
        while ((n = hostIn.Read(buf, 0, buf.Length)) > 0) {
          string s = Encoding.UTF8.GetString(buf, 0, n);
          if (s.IndexOf("\x1b]9999;") >= 0) {
            foreach (Match m in resizeRe.Matches(s)) {
              short c = (short)Math.Max(20, Math.Min(400, int.Parse(m.Groups[1].Value)));
              short r = (short)Math.Max(4, Math.Min(200, int.Parse(m.Groups[2].Value)));
              ResizePseudoConsole(hPC, new COORD { X = c, Y = r });
            }
            s = resizeRe.Replace(s, "");
            if (s.Length == 0) continue;
            byte[] cleaned = Encoding.UTF8.GetBytes(s);
            inStream.Write(cleaned, 0, cleaned.Length);
            inStream.Flush();
          } else {
            inStream.Write(buf, 0, n);
            inStream.Flush();
          }
        }
      } catch { }
      try { TerminateProcess(pi.hProcess, 0); } catch { }
    }) { IsBackground = true };
    inThread.Start();

    WaitForSingleObject(pi.hProcess, INFINITE);
    try { ClosePseudoConsole(hPC); } catch { }
    try { inStream.Close(); } catch { }
    try { outStream.Close(); } catch { }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
  }
}
"@

Add-Type -TypeDefinition $code -Language CSharp
$exitCode = [WinConPty]::Run($ExePath, [int16]$Cols, [int16]$Rows)
exit $exitCode
