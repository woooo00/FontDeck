/**
 * 提权执行器：只为一件事存在 —— 卸载系统字体。
 *
 * 为什么非要提权：实测这台机器 427 个系统字体文件，Administrators 组在 ACL 里
 * 只有 ReadAndExecute（0x1200a9），**一个都没有 DELETE 位**。所有者是
 * NT SERVICE\TrustedInstaller（165 个）或 NT AUTHORITY\SYSTEM（197 个）。
 * 所以「管理员直接删」这条路根本不存在，必须 拿所有权 → 授 FullControl → 再删，
 * 也就是微软自己在「设置 → 字体」里干的那套。
 *
 * 架构上刻意不做「整个服务以管理员运行」：
 *   - 那意味着开机常驻一个提权进程，且它监听 127.0.0.1 的 HTTP 端口；
 *   - 任何本机进程都能调它的接口，等于开了个提权后门。
 * 改成按需提权：只有用户点卸载时，才起一个一次性的提权 PowerShell，
 * 干完就退。代价是每次要过一次 UAC —— 这是 Windows 的硬规则，绕不过去。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ElevFileResult {
  path: string;
  ok: boolean;
  backupPath?: string;
  error?: string;
}

export interface ElevResult {
  ok: boolean;
  /** UAC 被用户点了「否」 */
  cancelled?: boolean;
  error?: string;
  files: ElevFileResult[];
}

/*
 * 提权后跑的脚本。整体只有三步：备份 → 摘登记 → 拿所有权后删。
 * 参数全部走环境变量（FD_FONT_PATHS / FD_BACKUP_DIR / FD_RESULT_FILE），
 * 不走命令行 —— 字体路径里有中文、空格、括号，拼引号迟早出事。
 */
const ELEVATED_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# 路径一行一个。不用 JSON：ConvertFrom-Json 返回的数组在 @() 里
# 会被当成「一个对象」不展开，逐个 GetFullPath 时就变成把数组转字符串了。
$paths  = @($env:FD_FONT_PATHS -split "\r?\n" | Where-Object { $_ -and $_.Trim() })
$backup = [string]$env:FD_BACKUP_DIR
$out    = [string]$env:FD_RESULT_FILE
# FD_WIN_FONTS 只给自动化测试用：把「系统字体目录」指到一个临时目录，
# 好在不提权的前提下把整段流程跑一遍。生产环境永远走 %WINDIR%\Fonts。
$winFonts = if ($env:FD_WIN_FONTS) { [IO.Path]::GetFullPath($env:FD_WIN_FONTS) }
            else { [IO.Path]::GetFullPath((Join-Path $env:WINDIR 'Fonts')) }

$results = New-Object System.Collections.ArrayList

# 任何没被下面 try/catch 接住的异常，也尽量写回 result.json，
# 这样服务端能报出具体原因，而不是只剩一句「退出码 1：没有输出」。
trap {
    try {
        if ($out) {
            $msg = "提权脚本异常：" + $_.Exception.Message
            [IO.File]::WriteAllText($out, (@{ ok = $false; error = $msg; files = @() } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
        }
    } catch {}
    exit 1
}

function Save-Result {
    $payload = [ordered]@{
        ok    = (@($results | Where-Object { $_.ok }).Count -gt 0)
        files = @($results)
        error = $null
    }
    $failed = @($results | Where-Object { -not $_.ok })
    if ($failed.Count -gt 0) {
        $payload.error = (($failed | ForEach-Object { "$([IO.Path]::GetFileName($_.path))（$($_.error)）" }) -join '；')
    }
    [IO.File]::WriteAllText($out, ($payload | ConvertTo-Json -Depth 6 -Compress), (New-Object Text.UTF8Encoding($false)))
}

try {
    Add-Type -Namespace FDWin -Name Gdi -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("gdi32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int RemoveFontResource(string lpFileName);
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.IntPtr wParam, System.IntPtr lParam, uint fuFlags, uint uTimeout, out System.IntPtr lpdwResult);
'@ -ErrorAction Stop
}
catch {
    [IO.File]::WriteAllText($out, (@{ ok = $false; error = "提权进程里加载 gdi32 失败：$($_.Exception.Message)"; files = @() } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
    exit 1
}

$HKLM = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts'
$HKCU = 'HKCU:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts'

foreach ($p in $paths) {
    $item = @{ path = $p; ok = $false; backupPath = $null; error = $null }
    try {
        $full = [IO.Path]::GetFullPath([string]$p)
        if (-not $full.StartsWith($winFonts, [StringComparison]::OrdinalIgnoreCase)) {
            throw "不在系统字体目录内"
        }
        if (-not (Test-Path -LiteralPath $full)) { throw "文件不存在" }

        # 1) 先备份。删之前必须有一份能拿回来的
        if (-not (Test-Path -LiteralPath $backup)) { New-Item -ItemType Directory -Force -Path $backup | Out-Null }
        $stamp = Get-Date -Format 'yyyy-MM-ddTHH-mm-ss'
        $bak = Join-Path $backup ("{0}_sys_{1}" -f $stamp, [IO.Path]::GetFileName($full))
        Copy-Item -LiteralPath $full -Destination $bak -Force
        $item.backupPath = $bak

        # 2) 摘注册表登记。系统字体存的常常是裸文件名，要拼回完整路径再比
        foreach ($key in @($HKLM, $HKCU)) {
            if (-not (Test-Path $key)) { continue }
            $k = Get-Item $key
            foreach ($n in @($k.GetValueNames())) {
                $v = [string]$k.GetValue($n)
                if ([string]::IsNullOrWhiteSpace($v)) { continue }
                $resolved = $v
                if ($v -notmatch '[\\/]') { $resolved = Join-Path $winFonts $v }
                if ([string]::Equals($resolved, $full, [StringComparison]::OrdinalIgnoreCase)) {
                    Remove-ItemProperty -Path $key -Name $n -ErrorAction SilentlyContinue
                }
            }
        }

        # 3) 从当前会话摘掉
        [void][FDWin.Gdi]::RemoveFontResource($full)

        # 4) 拿所有权 + 给 Administrators 完全控制，然后才删得动。
        #    takeown/icacls 是外部 exe，失败时只往 stderr 吐一行；这里必须吞掉，
        #    否则 EAP=Stop 会把它当异常抛出，整个文件被判失败。
        #    FD_NO_ACL_FIX 只给自动化测试用（临时目录本来就不需要改 ACL）。
        if (-not $env:FD_NO_ACL_FIX) {
            $takeown = Join-Path $env:WINDIR 'System32\takeown.exe'
            $icacls  = Join-Path $env:WINDIR 'System32\icacls.exe'
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                if (Test-Path $takeown) { & $takeown /f $full /a 2>&1 | Out-Null }
                if (Test-Path $icacls)  { & $icacls $full /grant '*S-1-5-32-544:(F)' 2>&1 | Out-Null }
            }
            finally { $ErrorActionPreference = $prevEap }
        }

        Remove-Item -LiteralPath $full -Force -ErrorAction Stop

        # 5) 通知所有窗口字体变了
        $r = [IntPtr]::Zero
        [void][FDWin.Gdi]::SendMessageTimeout([IntPtr]0xffff, 0x001D, [IntPtr]::Zero, [IntPtr]::Zero, 2, 1000, [ref]$r)

        $item.ok = $true
    }
    catch {
        $item.error = $_.Exception.Message
    }
    [void]$results.Add([pscustomobject]$item)
}

Save-Result
exit 0
`;

/** 只在自动化测试里用：把同一份脚本以当前权限跑一遍，验证备份/删除/结果回传 */
export const ELEVATED_SCRIPT_TEXT = ELEVATED_SCRIPT;

/**
 * 组装最终交给提权 PowerShell 执行的脚本：参数内嵌在脚本开头，
 * 不依赖子进程继承 FD_* 环境变量。
 */
export function buildElevatedScript(opts: {
  fontPaths: string[];
  backupDir: string;
  resultPath: string;
}): string {
  const b64 = (s: string) => Buffer.from(String(s), "utf8").toString("base64");
  const paramLines = [
    `$env:FD_FONT_PATHS = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(opts.fontPaths.join("\n"))}'))`,
    `$env:FD_BACKUP_DIR = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(opts.backupDir)}'))`,
    `$env:FD_RESULT_FILE = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(opts.resultPath)}'))`,
  ];
  if (process.env.FD_WIN_FONTS) {
    paramLines.push(
      `$env:FD_WIN_FONTS = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(process.env.FD_WIN_FONTS)}'))`
    );
  }
  if (process.env.FD_NO_ACL_FIX) {
    paramLines.push(
      `$env:FD_NO_ACL_FIX = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(process.env.FD_NO_ACL_FIX)}'))`
    );
  }
  return paramLines.join("\r\n") + "\r\n" + ELEVATED_SCRIPT;
}

/**
 * PowerShell 的绝对路径。
 *
 * 不能直接 spawn('powershell.exe')：服务进程的 PATH 里不一定有 System32
 * （不是由开机启动器拉起时就是这样），那样 spawn 直接 ENOENT，
 * 用户看到的是一句没头没脑的「卸载失败」。
 */
function powershellPath(): string {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const abs = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(abs) ? abs : "powershell.exe";
}

/**
 * 起一个提权 PowerShell 干活，等它结束。
 *
 * UAC 被拒时 Start-Process 抛错、退出码非 0，这里翻译成 cancelled，
 * 让面板能说「你取消了授权」而不是一句 Failed。
 */
export async function runElevatedUninstall(opts: {
  fontPaths: string[];
  backupDir: string;
  timeoutMs?: number;
}): Promise<ElevResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fd-elev-"));
  const scriptPath = path.join(dir, "uninstall.ps1");
  const resultPath = path.join(dir, "result.json");
  /*
   * UAC 提权启动的子进程不保证继承父进程的自定义环境变量。
   * 之前把字体路径/备份目录/结果文件路径放在 FD_* 环境变量里传，
   * 提权后变量变空：脚本跑完 Save-Result 往空路径写结果时抛异常退出 1，
   * 服务端读不到 result.json，只能报「提权进程没有正常返回（退出码 1）：没有输出」。
   * 现在参数用 Base64(UTF-8) 直接写进脚本开头（见 buildElevatedScript）。
   */
  /*
   * 必须带 BOM。Windows PowerShell 5.1 读无 BOM 的 .ps1 时按系统 ANSI 解码，
   * 脚本里的中文（throw "文件不存在" 之类）会变成乱码，连引号一起崩掉，
   * 报一堆「表达式缺少右 )」这种看不懂的错。
   */
  fs.writeFileSync(
    scriptPath,
    "\uFEFF" + buildElevatedScript({
      fontPaths: opts.fontPaths,
      backupDir: opts.backupDir,
      resultPath,
    }),
    "utf-8"
  );

  const timeoutMs = opts.timeoutMs ?? 180000;

  const ps = powershellPath();
  const launcher =
    "$p = Start-Process -FilePath '" + ps.replace(/'/g, "''") + "' -Verb RunAs -PassThru -Wait " +
    "-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File','" +
    scriptPath.replace(/'/g, "''") +
    "'); exit $p.ExitCode";

  const env = {
    ...process.env,
    FD_FONT_PATHS: opts.fontPaths.join("\n"),
    FD_BACKUP_DIR: opts.backupDir,
    FD_RESULT_FILE: resultPath,
  };

  return new Promise<ElevResult>((resolve) => {
    let settled = false;
    const done = (r: ElevResult) => {
      if (settled) return;
      settled = true;
      /* 临时目录里的脚本含完整字体路径，别留在 %TEMP% */
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      resolve(r);
    };

    const child = spawn(
      ps,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", launcher],
      { env, windowsHide: true }
    );

    let stderr = "";
    child.stderr?.on("data", (b) => {
      stderr += String(b);
    });

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      done({
        ok: false,
        error: `提权进程 ${Math.round(timeoutMs / 1000)} 秒没结束，可能卡在 UAC 上`,
        files: [],
      });
    }, timeoutMs);

    child.on("error", (e: any) => {
      clearTimeout(timer);
      done({ ok: false, error: `起不来提权进程：${e?.message ?? e}`, files: [] });
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      let parsed: any = null;
      try {
        if (fs.existsSync(resultPath)) {
          parsed = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
        }
      } catch {
        /* 落到下面的兜底 */
      }

      if (parsed && Array.isArray(parsed.files)) {
        done({
          ok: !!parsed.ok,
          error: parsed.error ?? undefined,
          files: parsed.files,
        });
        return;
      }

      const cancelled = /canceled|cancelled|操作已被用户取消|被用户取消/i.test(stderr);
      done({
        ok: false,
        cancelled,
        error: cancelled
          ? "你在 UAC 授权框里点了「否」。要卸载系统字体必须同意这一次提权。"
          : `提权进程没有正常返回（退出码 ${code}）：${stderr.trim().slice(0, 200) || "没有输出"}`,
        files: [],
      });
    });
  });
}
