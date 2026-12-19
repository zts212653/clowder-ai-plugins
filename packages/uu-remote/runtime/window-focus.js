import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FOCUS_MARKER = '@@UU_FOCUS@@';
const FOCUS_TIMEOUT_MS = 4000;

const BROWSER_PROCESS_NAMES = new Set([
  'msedge',
  'chrome',
  'brave',
  'firefox',
  'vivaldi',
  'opera',
  'clowder ai',
  'clowder-ai',
  'clowder',
  'cat-cafe',
  'catcafe',
]);

/*
 * Narrow Windows-only helper: find a visible browser window whose title
 * contains the Clowder brand, restore it if minimized, and bring it forward.
 *
 * Window titles are inspected only for browser processes and are never
 * returned to the page, logged, or included in the RPC result.
 */
const WINDOWS_FOCUS_SCRIPT = String.raw`
param([switch]$Maximize)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class ClowderWindowFocus
{
    private const int SwRestore = 9;
    private const int SwMaximize = 3;

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MonitorInfo
    {
        public int cbSize;
        public Rect rcMonitor;
        public Rect rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DisplayDevice
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MonitorInfo lpmi);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplayDevicesW(string lpDevice, uint iDevNum, ref DisplayDevice lpDisplayDevice, uint dwFlags);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    private static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    private static readonly HashSet<string> BrowserNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "msedge", "chrome", "brave", "firefox", "vivaldi", "opera",
        "clowder ai", "clowder-ai", "clowder", "cat-cafe", "catcafe"
    };

    private static HashSet<string> GameViewerMonitorDevices()
    {
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (uint index = 0; ; index++)
        {
            var device = new DisplayDevice();
            device.cb = Marshal.SizeOf(typeof(DisplayDevice));
            if (!EnumDisplayDevicesW(null, index, ref device, 0)) break;
            if ((device.StateFlags & 0x00000001) == 0) continue;
            string haystack = (device.DeviceName ?? "") + " " + (device.DeviceString ?? "") + " " + (device.DeviceID ?? "");
            if (haystack.IndexOf("GameViewer", StringComparison.OrdinalIgnoreCase) >= 0
                || haystack.IndexOf("uuyc", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                result.Add(device.DeviceName ?? "");
            }
        }
        return result;
    }

    private static int MonitorPriority(IntPtr hWnd, HashSet<string> gameViewerDevices)
    {
        try
        {
            var info = new MonitorInfo();
            info.cbSize = Marshal.SizeOf(typeof(MonitorInfo));
            IntPtr monitor = MonitorFromWindow(hWnd, 2);
            if (monitor == IntPtr.Zero || !GetMonitorInfoW(monitor, ref info)) return 0;
            if (gameViewerDevices.Contains(info.szDevice ?? "")) return 3;
            if ((info.dwFlags & 0x00000001) == 0) return 2;
            return 1;
        }
        catch
        {
            return 0;
        }
    }

    private static bool ForceForeground(IntPtr hWnd)
    {
        IntPtr foregroundWindow = GetForegroundWindow();
        uint foregroundPid;
        uint foregroundThread = GetWindowThreadProcessId(foregroundWindow, out foregroundPid);
        uint currentThread = GetCurrentThreadId();
        bool attached = false;
        try
        {
            if (foregroundThread != 0 && foregroundThread != currentThread)
            {
                attached = AttachThreadInput(currentThread, foregroundThread, true);
            }
            SetForegroundWindow(hWnd);
            BringWindowToTop(hWnd);
            SwitchToThisWindow(hWnd, true);
            return GetForegroundWindow() == hWnd;
        }
        finally
        {
            if (attached)
            {
                AttachThreadInput(currentThread, foregroundThread, false);
            }
        }
    }

    public static object Focus(bool maximize, string titleHint)
    {
        if (titleHint == null) titleHint = "";
        var candidates = new List<IntPtr>();
        var desktopClients = new HashSet<IntPtr>();
        var hintMatches = new Dictionary<IntPtr, bool>();
        var brandMatches = new Dictionary<IntPtr, bool>();
        try
        {
            EnumWindows((hWnd, lParam) =>
            {
                if (!IsWindowVisible(hWnd)) return true;
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0) return true;
                string processName;
                try
                {
                    processName = Process.GetProcessById((int)pid).ProcessName ?? "";
                }
                catch
                {
                    return true;
                }
                if (!BrowserNames.Contains(processName)) return true;
                int length = GetWindowTextLengthW(hWnd);
                if (length <= 0) return true;
                var title = new StringBuilder(length + 1);
                GetWindowTextW(hWnd, title, title.Capacity);
                string titleText = title.ToString();
                bool matchesBrand = titleText.IndexOf("Clowder AI", StringComparison.OrdinalIgnoreCase) >= 0;
                bool matchesHint = titleHint.Length >= 8 && titleText.IndexOf(titleHint, StringComparison.OrdinalIgnoreCase) >= 0;
                if (!matchesBrand && !matchesHint) return true;
                if (String.Equals(processName, "Clowder AI", StringComparison.OrdinalIgnoreCase)
                    || String.Equals(processName, "clowder-ai", StringComparison.OrdinalIgnoreCase))
                    desktopClients.Add(hWnd);
                candidates.Add(hWnd);
                hintMatches[hWnd] = matchesHint;
                brandMatches[hWnd] = matchesBrand;
                return true;
            }, IntPtr.Zero);
        }
        catch
        {
            return new { supported = true, focused = false, reason = "enum_failed" };
        }

        if (candidates.Count == 0) {
            return new { supported = true, focused = false, reason = "not_found" };
        }

        var gameViewerDevices = GameViewerMonitorDevices();
        Func<int, bool, bool, int> priorityOf = (monitorPriority, hinted, branded) =>
            monitorPriority * 100 + (hinted ? 10 : 0) + (branded ? 1 : 0);
        IntPtr target = IntPtr.Zero;
        bool canMaximize = maximize;
        int bestPriority = -1;
        foreach (IntPtr candidate in candidates)
        {
            bool hinted = false;
            hintMatches.TryGetValue(candidate, out hinted);
            bool branded = false;
            brandMatches.TryGetValue(candidate, out branded);
            int monitorPriority = MonitorPriority(candidate, gameViewerDevices);
            // A maximize is only meaningful on the UU virtual display; resizing a
            // desktop window the phone cannot see would just disturb the desktop.
            if (maximize && monitorPriority < 3) continue;
            int priority = priorityOf(monitorPriority, hinted, branded) + (desktopClients.Contains(candidate) ? 20 : 0);
            if (priority > bestPriority)
            {
                bestPriority = priority;
                target = candidate;
            }
        }
        if (target == IntPtr.Zero && maximize)
        {
            canMaximize = false;
            foreach (IntPtr candidate in candidates)
            {
                bool hinted = false;
                hintMatches.TryGetValue(candidate, out hinted);
                bool branded = false;
                brandMatches.TryGetValue(candidate, out branded);
                int priority = priorityOf(MonitorPriority(candidate, gameViewerDevices), hinted, branded) + (desktopClients.Contains(candidate) ? 20 : 0);
                if (priority > bestPriority)
                {
                    bestPriority = priority;
                    target = candidate;
                }
            }
        }
        if (target == IntPtr.Zero)
        {
            return new { supported = true, focused = false, reason = "not_found" };
        }
        try
        {
            if (IsIconic(target)) {
                ShowWindowAsync(target, SwRestore);
                for (int i = 0; i < 12 && IsIconic(target); i++) System.Threading.Thread.Sleep(25);
            }
            if (canMaximize) ShowWindowAsync(target, SwMaximize);
            if (GetForegroundWindow() != target) ForceForeground(target);
            // Restore/maximize and the foreground switch are asynchronous.
            System.Threading.Thread.Sleep(150);
            bool foreground = GetForegroundWindow() == target && !IsIconic(target);
            return new
            {
                supported = true,
                focused = foreground,
                maximized = IsZoomed(target),
                foreground,
                alreadyForeground = GetForegroundWindow() == target
            };
        }
        catch
        {
            return new { supported = true, focused = false, reason = "focus_failed" };
        }
    }
}
'@

try {
    $result = [ClowderWindowFocus]::Focus($Maximize.IsPresent, $env:UU_FOCUS_TITLE)
    Write-Output ('@@UU_FOCUS@@' + ($result | ConvertTo-Json -Compress -Depth 4))
} catch {
    Write-Output ('@@UU_FOCUS@@' + (@{ supported = $true; focused = $false; reason = 'focus_failed' } | ConvertTo-Json -Compress))
}
`;

function parseFocusOutput(stdout) {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .filter((entry) => entry.startsWith(FOCUS_MARKER))
    .at(-1);
  if (!line) return { supported: false, focused: false, reason: 'focus_no_output' };
  try {
    return JSON.parse(line.slice(FOCUS_MARKER.length));
  } catch {
    return { supported: false, focused: false, reason: 'focus_invalid_json' };
  }
}

export function isClowderBrowserWindow(processName, title) {
  const process = String(processName ?? '').toLowerCase();
  const windowTitle = String(title ?? '');
  return BROWSER_PROCESS_NAMES.has(process) && /clowder ai/i.test(windowTitle);
}

export async function focusClowderWindow(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { supported: false, focused: false, reason: 'unsupported_platform' };

  const powershell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  let tempDir = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'uu-window-focus-'));
    const scriptPath = join(tempDir, 'focus.ps1');
    await writeFile(scriptPath, WINDOWS_FOCUS_SCRIPT, { mode: 0o600, encoding: 'utf8' });
    return await new Promise((resolve) => {
      let settled = false;
      let stdout = '';
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      let child;
      try {
        child = spawn(
          powershell,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath].concat(
            options.maximize ? ['-Maximize'] : [],
          ),
          {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, UU_FOCUS_TITLE: options.title ? String(options.title) : '' },
          },
        );
      } catch {
        resolve({ supported: false, focused: false, reason: 'focus_spawn_failed' });
        return;
      }
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* best effort */
        }
        finish({ supported: false, focused: false, reason: 'focus_timeout' });
      }, FOCUS_TIMEOUT_MS);
      timer.unref?.();
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('error', () => finish({ supported: false, focused: false, reason: 'focus_process_failed' }));
      child.on('close', () => finish(parseFocusOutput(stdout)));
    });
  } catch {
    return { supported: false, focused: false, reason: 'focus_failed' };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function maximizeClowderWindow(options = {}) {
  return focusClowderWindow({ ...options, maximize: true });
}

export { FOCUS_MARKER, WINDOWS_FOCUS_SCRIPT };
