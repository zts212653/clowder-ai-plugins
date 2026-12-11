import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROBE_MARKER = '@@UU_DISPLAY@@';
const READY_MARKER = '@@UU_DISPLAY_READY@@';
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

    [StructLayout(LayoutKind.Sequential)]
    private struct Msg
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PowerBroadcastSetting
    {
        public Guid PowerSetting;
        public uint DataLength;
        public byte Data;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WtsInfoExLevel1
    {
        public int SessionId;
        public int SessionState;
        public int SessionFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 33)] public string WinStationName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string UserName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 18)] public string DomainName;
        public long LogonTime;
        public long ConnectTime;
        public long DisconnectTime;
        public long LastInputTime;
        public long CurrentTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WtsInfoEx
    {
        public int Level;
        public WtsInfoExLevel1 Level1;
    }

    private delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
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

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSQuerySessionInformationW(IntPtr hServer, int sessionId, int wtsInfoClass, out IntPtr ppBuffer, out int pBytesReturned);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr pMemory);

    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowExW(uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle, int x, int y, int nWidth, int nHeight, IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DefWindowProcW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowLongPtrW(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr RegisterPowerSettingNotification(IntPtr hRecipient, ref Guid powerSettingGuid, uint flags);

    [DllImport("user32.dll")]
    private static extern bool PeekMessageW(out Msg lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref Msg lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessageW(ref Msg lpMsg);

    private const int WtsSessionInfoEx = 25;
    private const int UoiName = 2;
    private const uint DesktopsAllAccess = 0x01FF;
    private static readonly IntPtr HwndMessage = new IntPtr(-3);
    private static readonly Guid ConsoleDisplayStateGuid = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47");
    private static IntPtr _powerWindow = IntPtr.Zero;
    private static IntPtr _powerNotification = IntPtr.Zero;
    private static int _consoleDisplayState = 1;
    private static int _powerStateReliable = 0;
    private static readonly WndProcDelegate _powerWndProc = PowerWndProc;

    private static IntPtr PowerWndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == 0x0218 && wParam.ToInt64() == 0x8013)
        {
            try
            {
                var setting = (PowerBroadcastSetting)Marshal.PtrToStructure(lParam, typeof(PowerBroadcastSetting));
                if (setting.PowerSetting == ConsoleDisplayStateGuid && setting.DataLength >= 1)
                {
                    _consoleDisplayState = setting.Data;
                    _powerStateReliable = 1;
                }
            }
            catch { }
        }
        return DefWindowProcW(hWnd, msg, wParam, lParam);
    }

    private static void EnsurePowerWindow()
    {
        if (_powerWindow != IntPtr.Zero) return;
        try
        {
            IntPtr hwnd = CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, HwndMessage, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
            if (hwnd == IntPtr.Zero) return;
            SetWindowLongPtrW(hwnd, -4, Marshal.GetFunctionPointerForDelegate(_powerWndProc));
            Guid guid = ConsoleDisplayStateGuid;
            _powerNotification = RegisterPowerSettingNotification(hwnd, ref guid, 0);
            _powerWindow = hwnd;
        }
        catch { }
    }

    private static void PumpPowerMessages()
    {
        EnsurePowerWindow();
        if (_powerWindow == IntPtr.Zero) return;
        Msg message;
        while (PeekMessageW(out message, _powerWindow, 0, 0, 1))
        {
            TranslateMessage(ref message);
            DispatchMessageW(ref message);
        }
    }

    private static bool QueryWorkstationLocked()
    {
        IntPtr buffer = IntPtr.Zero;
        int bytes = 0;
        try
        {
            uint sessionId = WTSGetActiveConsoleSessionId();
            if (sessionId == 0xFFFFFFFF) return false;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, (int)sessionId, WtsSessionInfoEx, out buffer, out bytes)) return false;
            var info = (WtsInfoEx)Marshal.PtrToStructure(buffer, typeof(WtsInfoEx));
            if (info.Level != 1) return false;
            return info.Level1.SessionFlags == 0;
        }
        catch
        {
            return false;
        }
        finally
        {
            if (buffer != IntPtr.Zero) WTSFreeMemory(buffer);
        }
    }

    private static bool InputDesktopIsWinlogon()
    {
        IntPtr desktop = IntPtr.Zero;
        try
        {
            desktop = OpenInputDesktop(0, false, DesktopsAllAccess);
            if (desktop == IntPtr.Zero) return false;
            var name = new StringBuilder(64);
            int needed;
            if (!GetUserObjectInformationW(desktop, UoiName, name, name.Capacity, out needed)) return false;
            return string.Equals(name.ToString(), "Winlogon", StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
        finally
        {
            if (desktop != IntPtr.Zero) CloseDesktop(desktop);
        }
    }

    private static bool IsWorkstationLocked()
    {
        if (QueryWorkstationLocked()) return true;
        try
        {
            if (Process.GetProcessesByName("LogonUI").Length > 0) return true;
        }
        catch { }
        return InputDesktopIsWinlogon();
    }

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
        bool hasPhysicalDisplay = false;
        bool hasAttachedDesktopDisplay = false;
        bool hasGameViewerDisplay = false;
        for (uint index = 0; ; index++)
        {
            var device = new DisplayDevice();
            device.cb = Marshal.SizeOf(typeof(DisplayDevice));
            if (!EnumDisplayDevicesW(null, index, ref device, 0)) break;
            if ((device.StateFlags & DisplayDeviceAttachedToDesktop) == 0) continue;

            string adapterName = device.DeviceString ?? "";
            string deviceId = device.DeviceID ?? "";
            string deviceName = device.DeviceName ?? "";
            string haystack = adapterName + ' ' + deviceId + ' ' + deviceName;
            bool isGameViewer = haystack.IndexOf("GameViewer", StringComparison.OrdinalIgnoreCase) >= 0
                || haystack.IndexOf("uuyc", StringComparison.OrdinalIgnoreCase) >= 0;
            bool isPrimary = (device.StateFlags & DisplayDevicePrimaryDevice) != 0;
            // Any attached non-GameViewer screen keeps the PC desktop in play, even
            // when EnumDisplaySettingsExW later fails to enumerate its current mode.
            // The other presence flags keep their original post-enumeration timing.
            if (!isGameViewer) hasAttachedDesktopDisplay = true;

            var mode = new DevMode();
            mode.dmSize = (short)Marshal.SizeOf(typeof(DevMode));
            if (!EnumDisplaySettingsExW(device.DeviceName, EnumCurrentSettings, ref mode, 0)) continue;

            if (isGameViewer) hasGameViewerDisplay = true;
            else if (isPrimary) hasPhysicalDisplay = true;

            int width = Math.Max(0, mode.dmPelsWidth);
            int height = Math.Max(0, mode.dmPelsHeight);
            int left = mode.dmPositionX;
            int top = mode.dmPositionY;
            double scale = DpiScale(left, top, width, height);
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

        PumpPowerMessages();
        bool workstationLocked = IsWorkstationLocked();
        bool uuSessionActive = hasGameViewerDisplay || muxProcessActive || visibleWindows.Count > 0;
        bool consoleDisplayKnown = _powerStateReliable == 1;
        bool localScreenOpen = hasPhysicalDisplay && consoleDisplayKnown && _consoleDisplayState != 0;
        bool anyScreenUnlockedAndOpen = !workstationLocked && (localScreenOpen || uuSessionActive);

        return new
        {
            supported = true,
            displays,
            hasAttachedDesktopDisplay,
            uuRuntime = new
            {
                daemonRunning = allowedProcesses.Count > 0,
                muxProcessActive,
                visibleUuWindows = visibleWindows
            },
            presence = new
            {
                supported = true,
                workstationLocked,
                consoleDisplayState = consoleDisplayKnown ? _consoleDisplayState : (int?)null,
                uuSessionActive,
                hasPhysicalDisplay,
                anyScreenUnlockedAndOpen
            }
        };
    }
}
'@

Write-Output '@@UU_DISPLAY_READY@@{"ready":true}'
while (($line = [Console]::In.ReadLine()) -ne $null) {
    if ($line.Trim().ToLowerInvariant() -eq 'exit') { break }
    try {
        $result = [UuDisplayProbe]::Probe()
        Write-Output ('@@UU_DISPLAY@@' + ($result | ConvertTo-Json -Compress -Depth 8))
    } catch {
        Write-Output ('@@UU_DISPLAY@@' + (@{ supported = $false; error = 'display_probe_failed' } | ConvertTo-Json -Compress))
    }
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
  const rawPresence = raw.presence && typeof raw.presence === 'object' ? raw.presence : null;
  const presence = rawPresence
    ? {
        supported: rawPresence.supported === true,
        workstationLocked: rawPresence.workstationLocked === true,
        consoleDisplayState: Number.isInteger(rawPresence.consoleDisplayState)
          ? rawPresence.consoleDisplayState
          : null,
        uuSessionActive: rawPresence.uuSessionActive === true,
        hasPhysicalDisplay: rawPresence.hasPhysicalDisplay === true,
        anyScreenUnlockedAndOpen: rawPresence.anyScreenUnlockedAndOpen === true,
      }
    : null;
  return {
    supported: true,
    timestamp,
    displays,
    hasAttachedDesktopDisplay: raw.hasAttachedDesktopDisplay === true,
    uuRuntime: {
      daemonRunning: runtime.daemonRunning === true,
      muxProcessActive: runtime.muxProcessActive === true,
      visibleUuWindows: windows,
    },
    presence,
  };
}

/**
 * Persistent PowerShell worker.
 *
 * Add-Type runs once when the worker boots. Each probe is one stdin line and
 * one stdout JSON line, so the 2.5s auto-rotate poll does not pay for a new
 * powershell.exe process or a fresh C# compile.
 */
export class WindowsDisplayProbeWorker {
  #platform;
  #powershell;
  #probeTimeoutMs;
  #bootTimeoutMs;
  #child = null;
  #boot = null;
  #pending = null;
  #buffer = '';
  #queue = Promise.resolve();
  #closed = false;
  #tempDir = null;
  #spawnImpl;

  constructor(options = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#spawnImpl = options.spawnImpl ?? spawn;
    this.#powershell =
      options.powershell ??
      join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
    this.#probeTimeoutMs = Math.max(500, Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS);
    this.#bootTimeoutMs = Math.max(1000, Number(options.bootTimeoutMs) || 10_000);
  }

  async probe() {
    if (this.#platform !== 'win32') {
      return { supported: false, error: 'unsupported_platform' };
    }
    if (this.#closed) return { supported: false, error: 'display_probe_closed' };

    const run = this.#queue.then(() => this.#sendProbe());
    this.#queue = run.catch(() => {});
    try {
      return await run;
    } catch (error) {
      return {
        supported: false,
        error: String(error?.message || error || 'display_probe_failed').slice(0, 80),
      };
    }
  }

  close() {
    this.#closed = true;
    this.#cleanupChild('display_probe_closed');
  }

  dispose() {
    this.close();
  }

  async #ensureWorker() {
    if (this.#closed) throw new Error('display_probe_closed');
    if (this.#child && !this.#boot) return;

    let tempDir = null;
    let scriptPath = null;
    try {
      tempDir = await mkdtemp(join(tmpdir(), 'uu-display-probe-'));
      scriptPath = join(tempDir, 'probe.ps1');
      await writeFile(scriptPath, WINDOWS_PROBE_SCRIPT, { mode: 0o600, encoding: 'utf8' });
    } catch {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw new Error('display_probe_temp_failed');
    }

    if (this.#closed) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw new Error('display_probe_closed');
    }

    this.#tempDir = tempDir;
    let child;
    try {
      child = this.#spawnImpl(
        this.#powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
      );
    } catch {
      this.#cleanupChild('display_probe_spawn_failed');
      throw new Error('display_probe_spawn_failed');
    }
    this.#child = child;
    this.#buffer = '';

    const boot = { resolve: null, reject: null, timer: null };
    boot.promise = new Promise((resolve, reject) => {
      boot.resolve = resolve;
      boot.reject = reject;
    });
    this.#boot = boot;
    boot.timer = setTimeout(() => {
      this.#cleanupChild('display_probe_start_timeout');
    }, this.#bootTimeoutMs);
    boot.timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onData(chunk));
    child.once('error', () => {
      this.#cleanupChild('display_probe_process_failed');
    });
    child.once('exit', () => {
      this.#cleanupChild('display_probe_process_exited');
    });

    await boot.promise;
  }

  async #sendProbe() {
    await this.#ensureWorker();
    const child = this.#child;
    if (!child?.stdin?.writable) {
      this.#cleanupChild('display_probe_process_exited');
      await this.#ensureWorker();
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.#pending?.timer === timer) this.#pending = null;
        this.#cleanupChild('display_probe_timeout');
        resolve({ supported: false, error: 'display_probe_timeout' });
      }, this.#probeTimeoutMs);
      timer.unref?.();

      this.#pending = {
        timer,
        resolve: (payload) => {
          clearTimeout(timer);
          resolve(payload);
        },
      };

      try {
        this.#child.stdin.write('probe\n', 'utf8');
      } catch {
        this.#cleanupChild('display_probe_write_failed');
        resolve({ supported: false, error: 'display_probe_write_failed' });
      }
    });
  }

  #onData(chunk) {
    this.#buffer += chunk;
    if (this.#buffer.length > 2_000_000) this.#buffer = this.#buffer.slice(-1_000_000);
    let index = this.#buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      this.#onLine(line);
      index = this.#buffer.indexOf('\n');
    }
  }

  #onLine(line) {
    if (!line) return;
    if (line.startsWith(READY_MARKER)) {
      this.#resolveBoot();
      return;
    }
    if (!line.startsWith(PROBE_MARKER)) return;
    let payload;
    try {
      payload = JSON.parse(line.slice(PROBE_MARKER.length));
    } catch {
      payload = { supported: false, error: 'display_probe_invalid_json' };
    }
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    pending.resolve(payload);
  }

  #resolveBoot() {
    const boot = this.#boot;
    if (!boot) return;
    this.#boot = null;
    clearTimeout(boot.timer);
    boot.resolve();
  }

  #cleanupChild(reason = 'display_probe_process_exited') {
    const child = this.#child;
    const boot = this.#boot;
    const pending = this.#pending;
    this.#child = null;
    this.#boot = null;
    this.#pending = null;
    this.#buffer = '';
    if (boot) {
      clearTimeout(boot.timer);
      boot.reject(new Error(reason));
    }
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve({ supported: false, error: reason });
    }
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    const tempDir = this.#tempDir;
    this.#tempDir = null;
    if (tempDir) void rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** One-shot compatibility helper used by diagnostics/tests; production uses the persistent worker. */
export async function runWindowsProbe() {
  const worker = new WindowsDisplayProbeWorker();
  try {
    return await worker.probe();
  } finally {
    worker.close();
  }
}

export function createDisplayProbe({
  platform = process.platform,
  now = Date.now,
  run = null,
  worker = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  let cached = null;
  let inFlight = null;
  const ttl = Math.max(0, Number(cacheTtlMs) || DEFAULT_CACHE_TTL_MS);
  const activeWorker = worker ?? (run ? null : new WindowsDisplayProbeWorker({ platform }));
  const execute = run ?? (() => activeWorker.probe());

  const probe = async function probe() {
    const startedAt = now();
    if (cached && startedAt - cached.at < ttl) return cached.value;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      if (platform !== 'win32') return { supported: false, timestamp: startedAt, error: 'unsupported_platform' };
      try {
        return normalizeProbe(await execute(), startedAt);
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

  probe.dispose = () => {
    if (typeof activeWorker?.dispose === 'function') activeWorker.dispose();
    else if (typeof activeWorker?.close === 'function') activeWorker.close();
  };
  return probe;
}

export const probeDisplayState = createDisplayProbe();
export { DEFAULT_CACHE_TTL_MS, PROBE_MARKER, READY_MARKER, WINDOWS_PROBE_SCRIPT };
