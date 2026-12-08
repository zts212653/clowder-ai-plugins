import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROBE_MARKER = '@@UU_DISPLAY@@';
const DEFAULT_CACHE_TTL_MS = 1000;
const PROBE_TIMEOUT_MS = 4000;
const MAX_VISIBLE_WINDOWS = 50;

/*
 * Read-only Windows display/session probe.
 *
 * The C# worker is intentionally narrow:
 * - display topology from EnumDisplayDevicesW / EnumDisplaySettingsExW
 * - DPI from GetDpiForMonitor
 * - only GameViewer* / uuyc* process names and windows owned by those PIDs
 *
 * It never reads window titles, screen pixels, chat content, or network data.
 * A single probe is cached for 1000ms; concurrent callers share one process.
 */
const WINDOWS_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class UuDisplayProbe
{
    private const int EnumCurrentSettings = -1;
    private const uint DisplayDeviceAttachedToDesktop = 0x00000001;
    private const uint DisplayDevicePrimaryDevice = 0x00000004;
    private const uint MonitorDefaultToNearest = 2;
    private const int MdtEffectiveDpi = 0;
    private const int GaRoot = 2;
    private const int GwlExStyle = -20;
    private const long WsExTopmost = 0x00000008;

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

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DevMode
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion;
        public short dmDriverVersion;
        public short dmSize;
        public short dmDriverExtra;
        public int dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public int dmDisplayOrientation;
        public int dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel;
        public int dmPelsWidth;
        public int dmPelsHeight;
        public int dmDisplayFlags;
        public int dmDisplayFrequency;
        public int dmICMMethod;
        public int dmICMIntent;
        public int dmMediaType;
        public int dmDitherType;
        public int dmReserved1;
        public int dmReserved2;
        public int dmPanningWidth;
        public int dmPanningHeight;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplayDevicesW(string lpDevice, uint iDevNum, ref DisplayDevice lpDisplayDevice, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplaySettingsExW(string lpszDeviceName, int iModeNum, ref DevMode lpDevMode, uint dwFlags);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(Point pt, uint dwFlags);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out Rect lpRect);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);

    private static void EnsureDpiAwareness()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    private static double DpiScale(int left, int top, int width, int height)
    {
        try
        {
            var point = new Point { X = left + width / 2, Y = top + height / 2 };
            var monitor = MonitorFromPoint(point, MonitorDefaultToNearest);
            if (monitor == IntPtr.Zero) return 1.0;
            uint dpiX;
            uint dpiY;
            if (GetDpiForMonitor(monitor, MdtEffectiveDpi, out dpiX, out dpiY) != 0 || dpiX == 0) return 1.0;
            return dpiX / 96.0;
        }
        catch
        {
            return 1.0;
        }
    }

    private static int Logical(int value, double scale)
    {
        return (int)Math.Round(value / scale, MidpointRounding.AwayFromZero);
    }

    public static object Probe()
    {
        EnsureDpiAwareness();

        var displays = new List<object>();
        for (uint index = 0; ; index++)
        {
            var device = new DisplayDevice();
            device.cb = Marshal.SizeOf(typeof(DisplayDevice));
            if (!EnumDisplayDevicesW(null, index, ref device, 0)) break;
            if ((device.StateFlags & DisplayDeviceAttachedToDesktop) == 0) continue;

            var mode = new DevMode();
            mode.dmSize = (short)Marshal.SizeOf(typeof(DevMode));
            if (!EnumDisplaySettingsExW(device.DeviceName, EnumCurrentSettings, ref mode, 0)) continue;

            int width = Math.Max(0, mode.dmPelsWidth);
            int height = Math.Max(0, mode.dmPelsHeight);
            int left = mode.dmPositionX;
            int top = mode.dmPositionY;
            double scale = DpiScale(left, top, width, height);
            string adapterName = device.DeviceString ?? "";
            string deviceId = device.DeviceID ?? "";
            string deviceName = device.DeviceName ?? "";
            string haystack = adapterName + ' ' + deviceId + ' ' + deviceName;
            bool isGameViewer = haystack.IndexOf("GameViewer", StringComparison.OrdinalIgnoreCase) >= 0
                || haystack.IndexOf("uuyc", StringComparison.OrdinalIgnoreCase) >= 0;
            bool isPrimary = (device.StateFlags & DisplayDevicePrimaryDevice) != 0;
            string orientation = width > height ? "landscape" : (width < height ? "portrait" : "square");

            displays.Add(new
            {
                deviceName,
                adapterName,
                isGameViewer,
                attachedToDesktop = true,
                isPrimary,
                physicalBounds = new { left, top, width, height },
                dpiScale = Math.Round(scale, 4),
                logicalBounds = new
                {
                    left = Logical(left, scale),
                    top = Logical(top, scale),
                    width = Logical(width, scale),
                    height = Logical(height, scale)
                },
                orientation
            });
        }

        var allowedProcesses = new Dictionary<uint, string>();
        bool muxProcessActive = false;
        try
        {
            foreach (var process in Process.GetProcesses())
            {
                string name = process.ProcessName ?? "";
                if (name.StartsWith("GameViewer", StringComparison.OrdinalIgnoreCase)
                    || name.StartsWith("uuyc", StringComparison.OrdinalIgnoreCase))
                {
                    uint pid = (uint)process.Id;
                    allowedProcesses[pid] = name;
                    if (name.IndexOf("mux", StringComparison.OrdinalIgnoreCase) >= 0) muxProcessActive = true;
                }
            }
        }
        catch
        {
            // A process that exits during enumeration must not fail the probe.
        }

        var visibleWindows = new List<object>();
        try
        {
            EnumWindows((hWnd, lParam) =>
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string processName;
                if (!allowedProcesses.TryGetValue(pid, out processName)) return true;
                if (!IsWindowVisible(hWnd)) return true;
                if (GetAncestor(hWnd, GaRoot) != hWnd) return true;

                Rect rect;
                if (!GetWindowRect(hWnd, out rect)) return true;
                int width = Math.Max(0, rect.Right - rect.Left);
                int height = Math.Max(0, rect.Bottom - rect.Top);
                if (width == 0 || height == 0) return true;

                var className = new StringBuilder(256);
                GetClassNameW(hWnd, className, className.Capacity);
                long extendedStyle = GetWindowLongPtrW(hWnd, GwlExStyle).ToInt64();
                visibleWindows.Add(new
                {
                    processName,
                    className = className.ToString(),
                    width,
                    height,
                    topMost = (extendedStyle & WsExTopmost) != 0
                });
                return visibleWindows.Count < ${MAX_VISIBLE_WINDOWS};
            }, IntPtr.Zero);
        }
        catch
        {
            // Window enumeration is an optional auxiliary signal.
        }

        return new
        {
            supported = true,
            displays,
            uuRuntime = new
            {
                daemonRunning = allowedProcesses.Count > 0,
                muxProcessActive,
                visibleUuWindows = visibleWindows
            }
        };
    }
}
'@

try {
    $result = [UuDisplayProbe]::Probe()
    Write-Output ('@@UU_DISPLAY@@' + ($result | ConvertTo-Json -Compress -Depth 8))
} catch {
    Write-Output ('@@UU_DISPLAY@@' + (@{ supported = $false; error = 'display_probe_failed' } | ConvertTo-Json -Compress))
}
`;

function parseProbeOutput(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith(PROBE_MARKER));
  const line = lines.at(-1);
  if (!line) return { supported: false, error: 'display_probe_no_output' };
  try {
    return JSON.parse(line.slice(PROBE_MARKER.length));
  } catch {
    return { supported: false, error: 'display_probe_invalid_json' };
  }
}

function normalizeWindow(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    processName: String(value.processName ?? "").slice(0, 80),
    className: String(value.className ?? "").slice(0, 160),
    width: Math.max(0, Math.round(Number(value.width) || 0)),
    height: Math.max(0, Math.round(Number(value.height) || 0)),
    topMost: value.topMost === true,
  };
}

function normalizeProbe(raw, timestamp) {
  if (!raw || raw.supported !== true) {
    return {
      supported: false,
      timestamp,
      ...(raw && typeof raw.error === 'string' ? { error: raw.error.slice(0, 80) } : {}),
    };
  }
  const displays = Array.isArray(raw.displays)
    ? raw.displays
        .filter((display) => display && typeof display === 'object')
        .map((display) => ({
          deviceName: String(display.deviceName ?? "").slice(0, 80),
          adapterName: String(display.adapterName ?? "").slice(0, 160),
          isGameViewer: display.isGameViewer === true,
          attachedToDesktop: display.attachedToDesktop === true,
          isPrimary: display.isPrimary === true,
          physicalBounds: display.physicalBounds ?? null,
          dpiScale: Number.isFinite(Number(display.dpiScale)) ? Number(display.dpiScale) : 1,
          logicalBounds: display.logicalBounds ?? null,
          orientation: display.orientation === 'portrait' ? 'portrait' : 'landscape',
        }))
    : [];
  const runtime = raw.uuRuntime && typeof raw.uuRuntime === 'object' ? raw.uuRuntime : {};
  const windows = Array.isArray(runtime.visibleUuWindows)
    ? runtime.visibleUuWindows.map(normalizeWindow).filter(Boolean).slice(0, MAX_VISIBLE_WINDOWS)
    : [];
  return {
    supported: true,
    timestamp,
    displays,
    uuRuntime: {
      daemonRunning: runtime.daemonRunning === true,
      muxProcessActive: runtime.muxProcessActive === true,
      visibleUuWindows: windows,
    },
  };
}

/**
 * Run the read-only Win32 probe once. It writes a static PowerShell program to
 * stdin (avoiding cmd.exe command-line length limits), and accepts only the
 * marker-prefixed JSON from stdout.
 */
export async function runWindowsProbe() {
  if (process.platform !== 'win32') return { supported: false, error: 'unsupported_platform' };

  const powershell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  let tempDir = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'uu-display-probe-'));
    const scriptPath = join(tempDir, 'probe.ps1');
    await writeFile(scriptPath, WINDOWS_PROBE_SCRIPT, { mode: 0o600, encoding: 'utf8' });

    return await new Promise((resolve) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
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
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch {
        resolve({ supported: false, error: 'display_probe_spawn_failed' });
        return;
      }
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* best effort */
        }
        finish({ supported: false, error: 'display_probe_timeout' });
      }, PROBE_TIMEOUT_MS);
      timer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
      });
      child.on('error', () => finish({ supported: false, error: 'display_probe_process_failed' }));
      child.on('close', () => {
        if (process.env.UU_DISPLAY_PROBE_DEBUG === '1' && stderr) {
          process.stderr.write(stderr.slice(-2000));
        }
        const parsed = parseProbeOutput(stdout);
        finish(parsed.supported === true ? parsed : { supported: false, error: parsed.error ?? 'display_probe_failed' });
      });
    });
  } catch {
    return { supported: false, error: 'display_probe_failed' };
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function createDisplayProbe({
  platform = process.platform,
  now = Date.now,
  run = runWindowsProbe,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  let cached = null;
  let inFlight = null;
  const ttl = Math.max(0, Number(cacheTtlMs) || DEFAULT_CACHE_TTL_MS);

  return async function probe() {
    const startedAt = now();
    if (cached && startedAt - cached.at < ttl) return cached.value;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      if (platform !== 'win32') return { supported: false, timestamp: startedAt, error: 'unsupported_platform' };
      try {
        return normalizeProbe(await run(), startedAt);
      } catch {
        return { supported: false, timestamp: startedAt, error: 'display_probe_failed' };
      }
    })();
    try {
      const value = await inFlight;
      cached = { at: now(), value };
      return value;
    } finally {
      inFlight = null;
    }
  };
}

export const probeDisplayState = createDisplayProbe();
export { DEFAULT_CACHE_TTL_MS, PROBE_MARKER, WINDOWS_PROBE_SCRIPT };
