import { spawn } from 'node:child_process';

const LINE_PREFIX = '@@UU_KBD@@';

const PS_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

[ComImport, Guid("D5120AA3-46BA-44C5-822D-CA8092C1FC72")]
public class UuFrameworkInputPane {}

[ComImport, Guid("5752238B-24F0-495A-82F1-2FD593056796"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUuFrameworkInputPane {
    int Advise([MarshalAs(UnmanagedType.IUnknown)] object pWindow, [MarshalAs(UnmanagedType.IUnknown)] object pHandler, out uint pdwCookie);
    int AdviseWithHWND(IntPtr hwnd, [MarshalAs(UnmanagedType.IUnknown)] object pHandler, out uint pdwCookie);
    int Unadvise(uint dwCookie);
    int Location(out UuRect prcInputPaneScreenLocation);
}

[ComImport, Guid("4ce576fa-83dc-4f88-951c-9d0782b4e376")]
public class UuUIHostNoLaunch {}

[ComImport, Guid("37c994e7-432b-4834-a2f7-dce1f13b834b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUuTipInvocation {
    void Toggle(IntPtr hwnd);
}

[StructLayout(LayoutKind.Sequential)]
public struct UuRect {
    public int left;
    public int top;
    public int right;
    public int bottom;
}

public static class UuTouchKeyboard {
    [DllImport("user32.dll", SetLastError = false)]
    private static extern IntPtr GetDesktopWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = false)]
    private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", SetLastError = false)]
    private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    private const uint WM_SYSCOMMAND = 0x0112;
    private static readonly IntPtr SC_CLOSE = new IntPtr(0xF060);

    public static UuRect GetRect() {
        UuRect rc = new UuRect();
        object raw = null;
        try {
            raw = new UuFrameworkInputPane();
            var pane = (IUuFrameworkInputPane)raw;
            pane.Location(out rc);
        } catch {
        } finally {
            if (raw != null) Marshal.ReleaseComObject(raw);
        }
        return rc;
    }

    public static bool IsVisible(out UuRect rc) {
        rc = GetRect();
        return (rc.bottom - rc.top) > 20 && (rc.right - rc.left) > 40;
    }

    private static void EnsureTabTipProcess() {
        string tabTip = @"C:\\Program Files\\Common Files\\microsoft shared\\ink\\TabTip.exe";
        if (File.Exists(tabTip)) {
            try {
                Process.Start(new ProcessStartInfo {
                    FileName = tabTip,
                    UseShellExecute = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                });
            } catch {}
        }
    }

    private static void RawToggle() {
        object host = null;
        try {
            host = new UuUIHostNoLaunch();
            var tip = (IUuTipInvocation)host;
            tip.Toggle(GetDesktopWindow());
        } catch {
            EnsureTabTipProcess();
            Thread.Sleep(240);
            object retryHost = null;
            try {
                retryHost = new UuUIHostNoLaunch();
                var tip = (IUuTipInvocation)retryHost;
                tip.Toggle(GetDesktopWindow());
            } finally {
                if (retryHost != null) Marshal.ReleaseComObject(retryHost);
            }
        } finally {
            if (host != null) Marshal.ReleaseComObject(host);
        }
    }

    public static UuRect Show(out bool changed) {
        UuRect rc;
        if (IsVisible(out rc)) {
            changed = false;
            return rc;
        }
        EnsureTabTipProcess();
        RawToggle();
        for (int i = 0; i < 6; i++) {
            Thread.Sleep(55);
            if (IsVisible(out rc)) {
                changed = true;
                return rc;
            }
        }
        changed = true;
        return GetRect();
    }

    public static UuRect Hide(out bool changed) {
        UuRect rc;
        if (!IsVisible(out rc)) {
            changed = false;
            return rc;
        }
        RawToggle();
        for (int i = 0; i < 5; i++) {
            Thread.Sleep(50);
            if (!IsVisible(out rc)) {
                changed = true;
                return rc;
            }
        }
        IntPtr hwnd = FindWindow("IPTip_Main_Window", null);
        if (hwnd != IntPtr.Zero) {
            PostMessage(hwnd, WM_SYSCOMMAND, SC_CLOSE, IntPtr.Zero);
            Thread.Sleep(80);
        }
        changed = true;
        return GetRect();
    }
}
'@

Write-Output '${LINE_PREFIX}{"ready":true}'
while (($line = [Console]::In.ReadLine()) -ne $null) {
    $cmd = $line.Trim().ToLowerInvariant()
    if (-not $cmd) { continue }
    try {
        $changed = $false
        $rc = $null
        if ($cmd -eq 'show') {
            $rc = [UuTouchKeyboard]::Show([ref]$changed)
        } elseif ($cmd -eq 'hide') {
            $rc = [UuTouchKeyboard]::Hide([ref]$changed)
        } elseif ($cmd -eq 'toggle') {
            $cur = [UuTouchKeyboard]::GetRect()
            if (($cur.bottom - $cur.top) -gt 20) {
                $rc = [UuTouchKeyboard]::Hide([ref]$changed)
            } else {
                $rc = [UuTouchKeyboard]::Show([ref]$changed)
            }
        } else {
            $rc = [UuTouchKeyboard]::GetRect()
        }
        $w = [Math]::Max(0, $rc.right - $rc.left)
        $h = [Math]::Max(0, $rc.bottom - $rc.top)
        $vis = ($h -gt 20 -and $w -gt 40)
        $json = @{
            ok = $true
            supported = $true
            changed = $changed
            visible = $vis
            rect = @{
                left = $rc.left
                top = $rc.top
                right = $rc.right
                bottom = $rc.bottom
                width = $w
                height = $h
            }
        } | ConvertTo-Json -Compress
        Write-Output ('${LINE_PREFIX}' + $json)
    } catch {
        $errJson = @{
            ok = $false
            supported = $true
            visible = $false
            error = $_.Exception.Message
        } | ConvertTo-Json -Compress
        Write-Output ('${LINE_PREFIX}' + $errJson)
    }
}
`;

function encodePowerShellScript(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export class WindowsTouchKeyboardController {
  #platform;
  #child = null;
  #bootPromise = null;
  #pendingResolve = null;
  #buffer = '';
  #queue = Promise.resolve();
  #closed = false;

  constructor(options = {}) {
    this.#platform = options.platform ?? process.platform;
  }

  async execute(action = 'status') {
    const cleanAction = ['status', 'show', 'hide', 'toggle'].includes(action) ? action : 'status';
    if (this.#platform !== 'win32') {
      return {
        ok: false,
        supported: false,
        visible: false,
        rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
        message: '仅在 Windows 10/11 主机上支持调用系统触摸键盘',
      };
    }

    const run = this.#queue.then(() => this.#sendCommand(cleanAction));
    this.#queue = run.catch(() => {});
    return run;
  }

  close() {
    this.#closed = true;
    this.#cleanupChild();
  }

  #cleanupChild() {
    const child = this.#child;
    this.#child = null;
    this.#bootPromise = null;
    this.#buffer = '';
    if (this.#pendingResolve) {
      const resolve = this.#pendingResolve;
      this.#pendingResolve = null;
      resolve({ ok: false, supported: true, visible: false, error: '触摸键盘辅助进程已退出' });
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
  }

  async #ensureWorker() {
    if (this.#closed) throw new Error('触摸键盘控制器已关闭');
    if (this.#child && this.#bootPromise) {
      await this.#bootPromise;
      return;
    }

    const encoded = encodePowerShellScript(PS_WORKER_SCRIPT);
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
    this.#child = child;
    this.#buffer = '';

    this.#bootPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#cleanupChild();
        reject(new Error('初始化 Windows 触摸键盘组件超时'));
      }, 10_000);

      this.#pendingResolve = (msg) => {
        clearTimeout(timer);
        if (msg?.ready) resolve();
        else reject(new Error(msg?.error || '初始化 Windows 触摸键盘失败'));
      };

      child.once('error', (err) => {
        clearTimeout(timer);
        this.#cleanupChild();
        reject(err);
      });

      child.once('exit', () => {
        clearTimeout(timer);
        this.#cleanupChild();
      });
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.#buffer += chunk;
      let idx = this.#buffer.indexOf('\n');
      while (idx >= 0) {
        const rawLine = this.#buffer.slice(0, idx).trim();
        this.#buffer = this.#buffer.slice(idx + 1);
        if (rawLine.startsWith(LINE_PREFIX) && this.#pendingResolve) {
          const resolver = this.#pendingResolve;
          this.#pendingResolve = null;
          try {
            resolver(JSON.parse(rawLine.slice(LINE_PREFIX.length)));
          } catch {
            resolver({ ok: false, supported: true, visible: false, error: '解析触摸键盘状态失败' });
          }
        }
        idx = this.#buffer.indexOf('\n');
      }
    });

    await this.#bootPromise;
  }

  async #sendCommand(cmd) {
    await this.#ensureWorker();
    if (!this.#child?.stdin?.writable) {
      this.#cleanupChild();
      await this.#ensureWorker();
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.#pendingResolve) this.#pendingResolve = null;
        this.#cleanupChild();
        resolve({ ok: false, supported: true, visible: false, error: '调用 Windows 触摸键盘超时' });
      }, 4500);

      this.#pendingResolve = (payload) => {
        clearTimeout(timer);
        resolve(payload);
      };

      this.#child.stdin.write(`${cmd}\n`, 'utf8');
    });
  }
}
