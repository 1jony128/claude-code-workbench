import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, win32 } from 'node:path';

const environmentNames = new Set('SYSTEMROOT WINDIR SYSTEMDRIVE PATH PATHEXT COMSPEC USERPROFILE USERNAME HOME HOMEDRIVE HOMEPATH TEMP TMP APPDATA LOCALAPPDATA PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 PUBLIC PSMODULEPATH PSMODULEANALYSISCACHEPATH'.split(' '));

export function windowsPowerShellHostPath(path, cwd, canonical = realpathSync.native) {
  // A relative host entry would be resolved beneath the tool's working directory.
  if (typeof path !== 'string' || !/^[a-z]:[\\/][^:\x00-\x1f<>"|?*]+$/i.test(path)) return false;
  function inside(root, target) {
    const relative = win32.relative(root, target);
    return relative === '' || (!win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
  }
  if (inside(cwd, path)) return false;
  let root;
  try { root = canonical(cwd); } catch { return false; }
  // An optional location can be missing. Resolve its nearest existing parent
  // so an uncreated child cannot hide a junction into the working directory.
  for (let target = win32.normalize(path);;) {
    try { return !inside(root, canonical(target)); }
    catch (error) {
      const parent = win32.dirname(target);
      if (error.code !== 'ENOENT' || parent === target) return false;
      target = parent;
    }
  }
}

const jobClass = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class ClaudeCommandJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    public static void Bind() {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))
                || !AssignProcessToJobObject(job, GetCurrentProcess())) {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(error);
        }
        // Keep the unnamed, non-inheritable handle open until process exit.
    }
    public static void WatchOwner(TextReader pipe) {
        var watcher = new Thread(delegate() {
            try { while (pipe.Read() >= 0) {} }
            finally { Environment.Exit(1); }
        });
        watcher.IsBackground = true;
        watcher.Start();
    }
}
`;

export function spawnWindowsJob(cwd, script, extraTypes = '') {
  const bootstrap = Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @'
${jobClass}
${extraTypes}
'@
  [ClaudeCommandJob]::Bind()
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding = $encoding
  [Console]::OutputEncoding = $encoding
  $OutputEncoding = $encoding
  Set-Location -LiteralPath ([Environment]::CurrentDirectory)
  ${script}
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`, 'utf16le').toString('base64');
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => environmentNames.has(name.toUpperCase())));
  for (const [name, value] of Object.entries(env)) {
    const field = name.toUpperCase();
    if (field !== 'PSMODULEPATH' && field !== 'PSMODULEANALYSISCACHEPATH') continue;
    const paths = field === 'PSMODULEPATH' ? value.split(';').filter(Boolean) : [value];
    if (!paths.length || paths.some((path) => !windowsPowerShellHostPath(path, cwd))) delete env[name];
  }
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', bootstrap],
    { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}
