/*
 * FontDeck 安装器
 *
 * 目标：双击一个 exe，从 GitHub 取最新版装上，不需要 Node / Python / 命令行。
 *
 * 为什么是 .NET Framework 的 WinForms 而不是自己再塞一套运行时：
 * 这个东西本身就该尽量小（对面机器可能什么都没有），装完之后才由包里的
 * node + python 干活。Win10/11 自带 .NET Framework 4.8，csc 直接编译成单文件。
 *
 * 安装布局与 install.cmd 完全一致：
 *   %LOCALAPPDATA%\FontDeck\runtime\          node + 便携 Python（跨版本共享）
 *   %LOCALAPPDATA%\FontDeck\app\<版本>\        应用代码（每版一份）
 *   %LOCALAPPDATA%\FontDeck\current           当前生效目录的绝对路径
 *   %APPDATA%\Adobe\CEP\extensions\com.fontdeck.panel
 *
 * 命令行：
 *   FontDeck-Setup.exe                 自动取最新版并安装
 *   FontDeck-Setup.exe --zip <路径>     用本地安装包（离线 / 自测）
 *   FontDeck-Setup.exe --version 1.1.7  指定版本
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace FontDeckSetup
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            try
            {
                /* GitHub 只收 TLS 1.2+；.NET Framework 默认可能还是老协议 */
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
            }
            catch (Exception)
            {
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(args));
        }
    }

    internal sealed class ReleaseInfo
    {
        public string Version = "";
        public string ZipUrl = "";
        public string Digest = "";
        public long Size;
        public string LocalZip;
    }

    internal sealed class SetupForm : Form
    {
        private const string REPO = "woooo00/FontDeck";
        private const string SERVICE_PORT = "47615";

        private static readonly string LogPath =
            Path.Combine(Path.GetTempPath(), "FontDeckSetup", "setup.log");
        private static readonly object LogLockObj = new object();

        private readonly string argVersion;
        private readonly string argZip;

        private Label lblHead;
        private Label lblSub;
        private Label lblStatus;
        private ProgressBar bar;
        private TextBox txtLog;
        private Button btnMain;

        private bool finished;

        public SetupForm(string[] args)
        {
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i];
                    if (a == "--zip" && i + 1 < args.Length)
                    {
                        argZip = args[i + 1];
                        i++;
                    }
                    else if (a == "--version" && i + 1 < args.Length)
                    {
                        argVersion = args[i + 1];
                        i++;
                    }
                }
            }

            Text = "FontDeck 安装程序";
            ClientSize = new Size(500, 404);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            BackColor = Color.White;
            Font = new Font("Microsoft YaHei UI", 9f);

            lblHead = new Label();
            lblHead.Text = "FontDeck";
            lblHead.Font = new Font("Microsoft YaHei UI", 19f, FontStyle.Bold);
            lblHead.ForeColor = Color.FromArgb(24, 24, 32);
            lblHead.SetBounds(22, 16, 456, 38);
            Controls.Add(lblHead);

            lblSub = new Label();
            lblSub.Text = "Illustrator 字体管理插件 · 一键安装";
            lblSub.ForeColor = Color.FromArgb(120, 120, 132);
            lblSub.SetBounds(24, 56, 456, 20);
            Controls.Add(lblSub);

            lblStatus = new Label();
            lblStatus.Text = "正在准备…";
            lblStatus.ForeColor = Color.FromArgb(60, 60, 72);
            lblStatus.SetBounds(24, 92, 456, 22);
            Controls.Add(lblStatus);

            bar = new ProgressBar();
            bar.SetBounds(24, 118, 452, 16);
            bar.Minimum = 0;
            bar.Maximum = 100;
            Controls.Add(bar);

            txtLog = new TextBox();
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.BorderStyle = BorderStyle.FixedSingle;
            txtLog.BackColor = Color.FromArgb(248, 248, 251);
            txtLog.ForeColor = Color.FromArgb(70, 70, 82);
            txtLog.Font = new Font("Consolas", 8.5f);
            txtLog.SetBounds(24, 148, 452, 196);
            Controls.Add(txtLog);

            btnMain = new Button();
            btnMain.Text = "请稍候…";
            btnMain.Enabled = false;
            btnMain.SetBounds(376, 356, 100, 32);
            btnMain.Click += OnMainButton;
            Controls.Add(btnMain);

            Shown += OnShown;
            FormClosing += OnClosing;
        }

        private void OnShown(object sender, EventArgs e)
        {
            Task.Factory.StartNew(Work);
        }

        private void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (!finished)
            {
                DialogResult r = MessageBox.Show(
                    this,
                    "安装还没结束，现在就关掉吗？",
                    "FontDeck 安装程序",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning);
                if (r != DialogResult.Yes)
                {
                    e.Cancel = true;
                }
            }
        }

        private void OnMainButton(object sender, EventArgs e)
        {
            if (finished)
            {
                Close();
                return;
            }
        }

        /* ---------------- UI 线程小工具 ---------------- */

        private void Ui(Action a)
        {
            if (InvokeRequired)
            {
                Invoke(a);
            }
            else
            {
                a();
            }
        }

        private void Log(string s)
        {
            Ui(delegate
            {
                txtLog.AppendText(s + Environment.NewLine);
            });

            /* 同时落盘：用户贴图说不清的时候，让日志文件自己说话 */
            try
            {
                lock (LogLockObj)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(LogPath));
                    File.AppendAllText(
                        LogPath,
                        "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + s + "\r\n",
                        Encoding.UTF8);
                }
            }
            catch (Exception)
            {
            }
        }

        private void Status(string s)
        {
            Ui(delegate
            {
                lblStatus.Text = s;
            });
        }

        /** 把 0-100 的局部进度折算到 [lo, hi] 区间 */
        private void Bar(int lo, int hi, int pct)
        {
            if (pct < 0) pct = 0;
            if (pct > 100) pct = 100;
            int v = lo + (hi - lo) * pct / 100;
            Ui(delegate
            {
                if (v < bar.Minimum) v = bar.Minimum;
                if (v > bar.Maximum) v = bar.Maximum;
                bar.Value = v;
            });
        }

        /* ---------------- 主流程 ---------------- */

        private void Work()
        {
            try
            {
                ReleaseInfo rel = new ReleaseInfo();

                if (!string.IsNullOrEmpty(argZip))
                {
                    if (!File.Exists(argZip))
                    {
                        throw new Exception("找不到指定的安装包：" + argZip);
                    }
                    rel.LocalZip = Path.GetFullPath(argZip);
                    rel.Size = new FileInfo(rel.LocalZip).Length;
                    rel.Version = argVersion;
                    Status("使用本地安装包");
                    Log("本地安装包：" + rel.LocalZip);
                }
                else
                {
                    Status("正在检查最新版本…");
                    rel = FetchLatest();
                    Log("最新版本：v" + rel.Version + "（安装包 " + Mb(rel.Size) + "）");
                }

                string zip = rel.LocalZip;

                if (string.IsNullOrEmpty(zip))
                {
                    Status("正在下载…");
                    zip = Download(rel);
                }

                if (!string.IsNullOrEmpty(rel.Digest))
                {
                    Status("正在校验安装包…");
                    Verify(zip, rel.Digest);
                }
                else
                {
                    Log("发布信息里没有哈希，跳过完整性校验");
                }

                Status("正在解压…");
                string src = Extract(zip, rel.Version);

                /* 版本号一律以包内 VERSION 为准：--zip 离线安装时发布信息里没有版本 */
                string realVersion = File.ReadAllText(Path.Combine(src, "VERSION")).Trim();

                Install(src, realVersion);

                finished = true;
                bar.Value = 100;
                Status("安装完成");
                Log("");
                Log("下一步：完全退出 Illustrator（不是只关掉面板），再重新打开。");
                Log("面板入口：窗口 > 扩展功能 > FontDeck");
                Ui(delegate
                {
                    btnMain.Text = "完成";
                    btnMain.Enabled = true;
                });
            }
            catch (Exception ex)
            {
                finished = true;
                Status("安装失败");
                Log("");
                Log("失败原因：" + ex.Message);
                Log("");
                Log("日志已存到：" + LogPath);
                Ui(delegate
                {
                    btnMain.Text = "关闭";
                    btnMain.Enabled = true;
                });
                try
                {
                    MessageBox.Show(
                        this,
                        ex.Message,
                        "安装没有完成",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
                catch (Exception)
                {
                }
            }
        }

        /* ---------------- 取版本 ---------------- */

        private ReleaseInfo FetchLatest()
        {
            string url;
            if (!string.IsNullOrEmpty(argVersion))
            {
                url = "https://api.github.com/repos/" + REPO + "/releases/tags/v" + argVersion;
            }
            else
            {
                url = "https://api.github.com/repos/" + REPO + "/releases/latest";
            }

            string json = HttpGet(url);

            Match mv = Regex.Match(json, "\"tag_name\"\\s*:\\s*\"([^\"]+)\"");
            if (!mv.Success)
            {
                throw new Exception("没读到版本号。GitHub 返回的内容不对，可能是网络被拦截了。");
            }

            ReleaseInfo rel = new ReleaseInfo();
            rel.Version = mv.Groups[1].Value.Trim().TrimStart('v', 'V');

            string want = "FontDeck-" + rel.Version + ".zip";
            int at = json.IndexOf("\"" + want + "\"", StringComparison.Ordinal);
            if (at < 0)
            {
                throw new Exception("这个版本没有完整安装包（" + want + "），可能只发布了增量包。");
            }

            /* 同一 asset 对象里，下载地址 / 大小 / 哈希都排在 name 之后 */
            int len = Math.Min(json.Length - at, 4000);
            string chunk = json.Substring(at, len);

            Match mu = Regex.Match(chunk, "\"browser_download_url\"\\s*:\\s*\"([^\"]+)\"");
            if (!mu.Success)
            {
                throw new Exception("没找到安装包的下载地址。");
            }
            rel.ZipUrl = mu.Groups[1].Value.Replace("\\/", "/");

            Match md = Regex.Match(chunk, "\"digest\"\\s*:\\s*\"([^\"]+)\"");
            if (md.Success)
            {
                rel.Digest = md.Groups[1].Value;
            }

            Match ms = Regex.Match(chunk, "\"size\"\\s*:\\s*(\\d+)");
            if (ms.Success)
            {
                long.TryParse(ms.Groups[1].Value, out rel.Size);
            }

            return rel;
        }

        private string HttpGet(string url)
        {
            try
            {
                using (WebClient wc = new WebClient())
                {
                    wc.Headers.Add("User-Agent", "FontDeck-Setup");
                    wc.Headers.Add("Accept", "application/vnd.github+json");
                    wc.Encoding = Encoding.UTF8;
                    return wc.DownloadString(url);
                }
            }
            catch (WebException e)
            {
                throw new Exception(
                    "连不上 GitHub（" + e.Message + "）。\n" +
                    "如果这台机器上网需要代理，请先打开代理再运行安装器。");
            }
        }

        /* ---------------- 下载 ---------------- */

        /* 国内直连 GitHub Releases 实测只有 70 多 KB/s，150 MB 要下四十分钟。
           这里先用两个公共加速镜像，直连放最后兜底；镜像的内容不可信，
           所以下载完一定拿 Release 里的 sha256 校验。 */
        private static readonly string[] Mirrors = new string[]
        {
            "https://gh-proxy.com/",
            "https://ghfast.top/",
            ""
        };

        private string Download(ReleaseInfo rel)
        {
            string dir = Path.Combine(Path.GetTempPath(), "FontDeckSetup");
            Directory.CreateDirectory(dir);
            string zip = Path.Combine(dir, "FontDeck-" + rel.Version + ".zip");

            if (File.Exists(zip))
            {
                if (rel.Size > 0 && new FileInfo(zip).Length == rel.Size)
                {
                    Log("临时目录里已有完整的安装包，跳过下载");
                    return zip;
                }
                try
                {
                    File.Delete(zip);
                }
                catch (Exception)
                {
                }
            }

            string part = zip + ".part";
            List<string> urls = new List<string>();

            for (int i = 0; i < Mirrors.Length; i++)
            {
                urls.Add(Mirrors[i] + rel.ZipUrl);
            }

            string lastError = "";

            for (int i = 0; i < urls.Count; i++)
            {
                string host = i == urls.Count - 1 ? "GitHub 直连" : new Uri(urls[i]).Host;
                try
                {
                    bool rangeOk = false;
                    long total = Probe(urls[i], rel.Size, out rangeOk);

                    Log("下载源：" + host + "（" + Mb(total) + "，" + (rangeOk ? "分段" : "单线程") + "）");

                    Fetch(urls[i], part, total, rangeOk);

                    if (File.Exists(zip))
                    {
                        File.Delete(zip);
                    }
                    File.Move(part, zip);

                    Log("下载完成：" + Mb(new FileInfo(zip).Length));
                    return zip;
                }
                catch (Exception e)
                {
                    lastError = FirstLine(e.Message);
                    Log("  " + host + " 不行：" + lastError);
                    try
                    {
                        File.Delete(part);
                    }
                    catch (Exception)
                    {
                    }
                }
            }

            throw new Exception(
                "下载失败：几个下载源都不可用。\n" +
                "最后一次：" + lastError + "\n" +
                "可以打开代理后重跑，或者手动下载安装包再用 --zip 指定。");
        }

        /* 探一下这个源通不通、快不快：读 1.5 秒算速度，太慢就换下一个，
           免得用户盯着 40 KB/s 干等一小时。 */
        private long Probe(string url, long expect, out bool rangeOk)
        {
            rangeOk = false;

            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.UserAgent = "FontDeck-Setup";
            req.Timeout = 8000;
            req.ReadWriteTimeout = 8000;
            req.AddRange(0, 1048575);

            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            {
                long total = expect;

                if (resp.StatusCode == HttpStatusCode.PartialContent)
                {
                    rangeOk = true;
                }

                string cr = resp.Headers["Content-Range"];

                if (!string.IsNullOrEmpty(cr))
                {
                    int slash = cr.LastIndexOf('/');
                    if (slash > 0)
                    {
                        long v = 0;
                        if (long.TryParse(cr.Substring(slash + 1), out v) && v > 0)
                        {
                            total = v;
                        }
                    }
                }
                else if (resp.ContentLength > 0 && total <= 0)
                {
                    total = resp.ContentLength;
                }

                Stopwatch sw = Stopwatch.StartNew();
                long got = 0;
                byte[] buf = new byte[65536];

                using (Stream s = resp.GetResponseStream())
                {
                    while (sw.ElapsedMilliseconds < 1500)
                    {
                        int n = s.Read(buf, 0, buf.Length);
                        if (n <= 0)
                        {
                            break;
                        }
                        got += n;
                    }
                }

                /* 一次就读完了 —— 文件本身比 1.5 秒的探测还小 */
                if (total <= 0 || got >= total)
                {
                    return total;
                }

                double sec = Math.Max(0.001, sw.Elapsed.TotalSeconds);
                int kbs = (int)(got / 1024.0 / sec);

                if (kbs < 120)
                {
                    throw new Exception("太慢（" + kbs + " KB/s）");
                }

                return total;
            }
        }

        private void Fetch(string url, string path, long total, bool rangeOk)
        {
            if (total <= 0)
            {
                throw new Exception("服务器没给出安装包大小，没法下载。");
            }

            using (FileStream fs = new FileStream(path, FileMode.Create, FileAccess.Write))
            {
                fs.SetLength(total);
            }

            int threads = rangeOk ? 4 : 1;
            long chunk = (total + threads - 1) / threads;

            long[] acc = new long[threads];
            Exception[] errs = new Exception[threads];
            Thread[] ts = new Thread[threads];

            for (int i = 0; i < threads; i++)
            {
                int idx = i;
                long start = i * chunk;
                long end = Math.Min(total, start + chunk) - 1;

                if (start > end)
                {
                    continue;
                }

                ts[idx] = new Thread(delegate()
                {
                    try
                    {
                        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                        req.UserAgent = "FontDeck-Setup";
                        req.Timeout = 60000;
                        req.ReadWriteTimeout = 60000;

                        if (rangeOk)
                        {
                            req.AddRange(start, end);
                        }

                        using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                        using (Stream s = resp.GetResponseStream())
                        using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.Write))
                        {
                            fs.Seek(rangeOk ? start : 0, SeekOrigin.Begin);

                            long left = rangeOk ? end - start + 1 : total;
                            byte[] buf = new byte[131072];

                            while (left > 0)
                            {
                                int n = s.Read(buf, 0, (int)Math.Min(buf.Length, left));
                                if (n <= 0)
                                {
                                    break;
                                }

                                fs.Write(buf, 0, n);
                                left -= n;
                                acc[idx] += n;
                            }

                            if (left > 0)
                            {
                                throw new Exception("只收到 " + Mb(total - left) + " / " + Mb(total));
                            }
                        }
                    }
                    catch (Exception e)
                    {
                        errs[idx] = e;
                    }
                });

                ts[idx].IsBackground = true;
                ts[idx].Start();
            }

            while (true)
            {
                long sum = 0;
                bool alive = false;

                for (int i = 0; i < threads; i++)
                {
                    sum += acc[i];
                    if (ts[i] != null && ts[i].IsAlive)
                    {
                        alive = true;
                    }
                }

                Bar(0, 55, (int)Math.Min(100, sum * 100 / total));
                Status("正在下载… " + Mb(sum) + " / " + Mb(total));

                if (!alive)
                {
                    break;
                }

                Thread.Sleep(250);
            }

            for (int i = 0; i < threads; i++)
            {
                if (errs[i] != null)
                {
                    throw new Exception(errs[i].Message);
                }
            }
        }

        private static string FirstLine(string s)
        {
            if (string.IsNullOrEmpty(s))
            {
                return "未知错误";
            }

            int i = s.IndexOf('\n');
            return (i > 0 ? s.Substring(0, i) : s).Trim();
        }

        /* ---------------- 校验 ---------------- */

        private void Verify(string zip, string digest)
        {
            string want = digest.Trim();
            int idx = want.IndexOf(':');
            if (idx >= 0)
            {
                want = want.Substring(idx + 1);
            }
            want = want.Trim().ToLowerInvariant();

            if (want.Length != 64)
            {
                Log("发布信息里的哈希格式不认识，跳过校验");
                return;
            }

            string got = Sha256(zip);
            if (!string.Equals(got, want, StringComparison.Ordinal))
            {
                throw new Exception(
                    "安装包校验失败：下载到的文件和发布时的不一致，可能在传输中损坏了。\n" +
                    "请再运行一次安装器。");
            }

            Log("校验通过（sha256 " + got.Substring(0, 12) + "…）");
        }

        private static string Sha256(string file)
        {
            using (SHA256 sha = SHA256.Create())
            using (FileStream fs = File.OpenRead(file))
            {
                byte[] hash = sha.ComputeHash(fs);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++)
                {
                    sb.Append(hash[i].ToString("x2"));
                }
                return sb.ToString();
            }
        }

        /* ---------------- 解压 ---------------- */

        private string Extract(string zip, string version)
        {
            string root = Path.Combine(Path.GetTempPath(), "FontDeckSetup");
            string outDir = Path.Combine(root, "extract");

            /* 上次解压过就复用，省掉两分钟 —— 调试安装器时尤其有用 */
            if (Directory.Exists(outDir))
            {
                string[] cached = Directory.GetDirectories(outDir);
                for (int i = 0; i < cached.Length; i++)
                {
                    if (File.Exists(Path.Combine(cached[i], "VERSION")))
                    {
                        string cv = File.ReadAllText(Path.Combine(cached[i], "VERSION")).Trim();
                        if (string.IsNullOrEmpty(version) || cv == version)
                        {
                            Log("复用上次解压的目录：" + cv);
                            Bar(55, 70, 100);
                            return cached[i];
                        }
                    }
                }
                Directory.Delete(outDir, true);
            }
            Directory.CreateDirectory(outDir);

            Bar(55, 70, 0);
            Status("正在解压…");
            ZipFile.ExtractToDirectory(zip, outDir);
            Bar(55, 70, 100);

            /* 包内顶层是 FontDeck-<版本>/ */
            string inner = null;
            string[] dirs = Directory.GetDirectories(outDir);
            for (int i = 0; i < dirs.Length; i++)
            {
                if (File.Exists(Path.Combine(dirs[i], "VERSION")))
                {
                    inner = dirs[i];
                    break;
                }
            }
            if (inner == null)
            {
                throw new Exception("安装包里没有 VERSION 文件，包可能是坏的。");
            }

            string real = File.ReadAllText(Path.Combine(inner, "VERSION")).Trim();
            if (!string.IsNullOrEmpty(version) && real != version)
            {
                Log("注意：包内版本是 " + real + "，与发布信息 " + version + " 不一致，以包内为准");
            }
            Log("已解压：v" + real);
            return inner;
        }

        /* ---------------- 落地 ---------------- */

        private void Install(string src, string version)
        {
            if (string.IsNullOrEmpty(version))
            {
                throw new Exception("安装包里没有版本号（VERSION 是空的），这个包是坏的。");
            }

            Log("[0/4] 准备安装 v" + version);

            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);

            string fd = Path.Combine(local, "FontDeck");
            string appDir = Path.Combine(fd, "app", version);
            string runtime = Path.Combine(fd, "runtime");
            string panel = Path.Combine(roaming, "Adobe", "CEP", "extensions", "com.fontdeck.panel");

            Directory.CreateDirectory(fd);

            /* 覆盖安装时，旧服务正跑在 app 目录里，dll/exe 都被锁着。
               必须先让它退出，否则删旧目录会删一半就报错，旧版本直接废掉。 */
            KillPortService();
            WaitPortFree(3000);

            /* --- runtime 跨版本共享，已经有就不重铺（400 MB） --- */
            bool runtimeReady =
                File.Exists(Path.Combine(runtime, Path.Combine("node", "node.exe"))) &&
                File.Exists(Path.Combine(runtime, Path.Combine("python", "python.exe")));

            if (runtimeReady)
            {
                Log("[1/4] 运行时已存在，跳过");
                Bar(70, 100, 10);
            }
            else
            {
                Log("[1/4] 解压运行时（约 400 MB，只需一次）…");
                if (Directory.Exists(runtime))
                {
                    Directory.Delete(runtime, true);
                }
                CopyTree(Path.Combine(src, "runtime"), runtime, 70, 88, "runtime");
            }

            /* --- 应用代码 --- */
            Log("[2/4] 安装应用 v" + version + "…");
            string oldApp = MoveAside(appDir);
            try
            {
                CopyTree(Path.Combine(src, "app"), appDir, 88, 93, "app");
            }
            catch (Exception)
            {
                /* 新版没铺成，把旧的挪回来，别让面板指向一个空壳目录 */
                if (Directory.Exists(appDir))
                {
                    try
                    {
                        Directory.Delete(appDir, true);
                    }
                    catch (Exception)
                    {
                    }
                }
                if (!string.IsNullOrEmpty(oldApp) && !Directory.Exists(appDir))
                {
                    try
                    {
                        Directory.Move(oldApp, appDir);
                    }
                    catch (Exception)
                    {
                    }
                }
                throw;
            }
            DropAside(oldApp);

            /* 记住上一版，出问题能让用户回滚 */
            string currentFile = Path.Combine(fd, "current");
            try
            {
                if (File.Exists(currentFile))
                {
                    string old = File.ReadAllText(currentFile).Trim();
                    if (!string.IsNullOrEmpty(old) &&
                        !string.Equals(old, appDir, StringComparison.OrdinalIgnoreCase))
                    {
                        File.WriteAllText(Path.Combine(fd, "current.previous"), old);
                    }
                }
            }
            catch (Exception)
            {
            }
            File.WriteAllText(currentFile, appDir);
            Log("当前版本指向：" + appDir);

            /* --- 面板壳 --- */
            Log("[3/4] 安装 Illustrator 面板…");
            string extRoot = Path.Combine(roaming, "Adobe", "CEP", "extensions");
            Directory.CreateDirectory(extRoot);
            string oldPanel = MoveAside(panel);
            try
            {
                CopyTree(Path.Combine(src, "panel"), panel, 93, 98, "panel");
            }
            catch (Exception)
            {
                if (!string.IsNullOrEmpty(oldPanel) && !Directory.Exists(panel))
                {
                    try
                    {
                        Directory.Move(oldPanel, panel);
                    }
                    catch (Exception)
                    {
                    }
                }
                throw;
            }
            DropAside(oldPanel);

            /* --- CEP 调试模式：没有商业签名的面板不打开这个开关会显示空白 --- */
            Log("[4/4] 打开 CEP 调试模式…");
            EnableDebugMode();
            Log("        PlayerDebugMode 已写入 CSXS 9-13");

            Bar(70, 100, 100);
        }

        /* 挪开一个可能被占用的目录，而不是原地递归删除：
           原地删遇到锁文件会删掉一半然后抛错，旧版本就废了。
           挪不动（真被锁着）就给一句人话。 */
        private string MoveAside(string dir)
        {
            if (!Directory.Exists(dir))
            {
                return null;
            }

            string aside = dir + ".old-" + DateTime.Now.ToString("HHmmss");

            for (int i = 0; i < 3; i++)
            {
                try
                {
                    Directory.Move(dir, aside);
                    return aside;
                }
                catch (Exception)
                {
                    Thread.Sleep(400);
                }
            }

            throw new Exception(
                "旧版本目录删不掉：" + dir + "\n" +
                "多半是 Illustrator 或字体服务还占着文件。\n" +
                "请完全退出 Illustrator（不是只关面板），再运行安装器。");
        }

        private void DropAside(string aside)
        {
            if (string.IsNullOrEmpty(aside))
            {
                return;
            }

            try
            {
                Directory.Delete(aside, true);
            }
            catch (Exception)
            {
                /* 删不掉就留着，不影响新版本 —— 下次装的时候会被 .old- 前缀绕开 */
            }
        }

        /** 等服务真的放开端口：光 Kill 完立刻复制，文件可能还锁着 */
        private void WaitPortFree(int totalMs)
        {
            int waited = 0;

            while (waited < totalMs)
            {
                bool busy = false;

                try
                {
                    using (System.Net.Sockets.TcpClient c = new System.Net.Sockets.TcpClient())
                    {
                        IAsyncResult ar = c.BeginConnect(
                            "127.0.0.1",
                            int.Parse(SERVICE_PORT),
                            null,
                            null);

                        busy = ar.AsyncWaitHandle.WaitOne(300) && c.Connected;
                    }
                }
                catch (Exception)
                {
                }

                if (!busy)
                {
                    return;
                }

                Thread.Sleep(200);
                waited += 200;
            }
        }

        private void CopyTree(string src, string dst, int lo, int hi, string label)
        {
            if (!Directory.Exists(src))
            {
                throw new Exception("安装包里缺少 " + label + " 目录，包可能是坏的。");
            }

            List<string> files = new List<string>();
            CollectFiles(src, files);
            Directory.CreateDirectory(dst);

            for (int i = 0; i < files.Count; i++)
            {
                string rel = files[i].Substring(src.Length).TrimStart(Path.DirectorySeparatorChar);
                string target = Path.Combine(dst, rel);
                string parent = Path.GetDirectoryName(target);
                if (!string.IsNullOrEmpty(parent))
                {
                    Directory.CreateDirectory(parent);
                }
                File.Copy(files[i], target, true);

                if (i % 30 == 0 || i == files.Count - 1)
                {
                    Bar(lo, hi, (i + 1) * 100 / Math.Max(1, files.Count));
                }
            }

            Log("        " + label + "：" + files.Count + " 个文件");
        }

        private static void CollectFiles(string dir, List<string> into)
        {
            into.AddRange(Directory.GetFiles(dir));
            string[] subs = Directory.GetDirectories(dir);
            for (int i = 0; i < subs.Length; i++)
            {
                CollectFiles(subs[i], into);
            }
        }

        private void EnableDebugMode()
        {
            for (int i = 9; i <= 13; i++)
            {
                try
                {
                    using (RegistryKey k = Registry.CurrentUser.CreateSubKey("Software\\Adobe\\CSXS." + i))
                    {
                        if (k != null)
                        {
                            k.SetValue("PlayerDebugMode", "1", RegistryValueKind.String);
                        }
                    }
                }
                catch (Exception ex)
                {
                    Log("        CSXS." + i + " 写入失败：" + ex.Message);
                }
            }
        }

        /** 只杀占用 47615 的 node/python，别误伤用户自己的进程 */
        private void KillPortService()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("netstat", "-ano");
                psi.RedirectStandardOutput = true;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;

                string all;
                using (Process p = Process.Start(psi))
                {
                    all = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(5000);
                }

                string[] lines = all.Split('\n');
                for (int i = 0; i < lines.Length; i++)
                {
                    string line = lines[i];
                    if (line.IndexOf(":" + SERVICE_PORT, StringComparison.Ordinal) < 0)
                    {
                        continue;
                    }
                    if (line.IndexOf("LISTEN", StringComparison.OrdinalIgnoreCase) < 0)
                    {
                        continue;
                    }

                    string[] parts = line.Trim().Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length < 5)
                    {
                        continue;
                    }

                    int pid;
                    if (!int.TryParse(parts[parts.Length - 1], out pid) || pid <= 4)
                    {
                        continue;
                    }

                    try
                    {
                        Process proc = Process.GetProcessById(pid);
                        string name = proc.ProcessName.ToLowerInvariant();
                        if (name == "node" || name == "python" || name == "pythonw")
                        {
                            proc.Kill();
                            Log("        已停止旧服务：" + proc.ProcessName + "（pid " + pid + "）");
                        }
                    }
                    catch (Exception)
                    {
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        private static string Mb(long bytes)
        {
            if (bytes <= 0)
            {
                return "0 MB";
            }
            double mb = bytes / 1048576.0;
            if (mb >= 100)
            {
                return ((int)mb) + " MB";
            }
            return mb.ToString("0.0") + " MB";
        }
    }
}
