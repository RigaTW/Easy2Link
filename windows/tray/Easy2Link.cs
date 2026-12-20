using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Easy2Link")]
[assembly: System.Reflection.AssemblyProduct("Easy2Link")]
[assembly: System.Reflection.AssemblyVersion("0.9.64.0")]
[assembly: System.Reflection.AssemblyFileVersion("0.9.64.0")]

namespace Easy2Link
{
    static class L
    {
        // 控制台的設定選了語言就用選的；沒選就跟隨 Windows 顯示語言：中文顯示中文，其他語言顯示英文
        static readonly bool SystemZh = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
        static volatile bool zh = SystemZh;
        public static bool Zh { get { return zh; } }

        /// <summary>重新讀取設定檔裡選的語言（程式啟動、打開工作列選單時）。</summary>
        public static void Load()
        {
            try
            {
                var m = System.Text.RegularExpressions.Regex.Match(
                    File.ReadAllText(Path.Combine(TrayContext.DataDir, "config.json")), "\"lang\"\\s*:\\s*\"(zh|en|system)\"");
                zh = m.Success && m.Groups[1].Value != "system" ? m.Groups[1].Value == "zh" : SystemZh;
            }
            catch { }
        }

        public static string T(string zh, string en) { return Zh ? zh : en; }
    }

    static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [STAThread]
        static void Main(string[] args)
        {
            L.Load();
            bool created;
            using (var mutex = new Mutex(true, "Easy2Link.Tray.SingleInstance", out created))
            {
                if (!created)
                {
                    // 已經在執行：請它開控制台
                    try
                    {
                        using (var ev = EventWaitHandle.OpenExisting(TrayContext.OpenEventName)) ev.Set();
                    }
                    catch { TrayContext.OpenConsoleInBrowser(); }
                    return;
                }
                // 每個螢幕各自的 DPI（高畫質觀看程式也是，嵌在一起才不會模糊或對不準）
                try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext(args.Contains("--silent")));
            }
        }
    }

    class TrayContext : ApplicationContext
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string AppName = "Easy2Link";
        // 服務的埠記在設定檔（8780 被 Windows 保留時，服務會自己換一個）
        public static string ConsoleUrl
        {
            get
            {
                try
                {
                    var m = System.Text.RegularExpressions.Regex.Match(
                        File.ReadAllText(Path.Combine(DataDir, "config.json")), "\"port\"\\s*:\\s*(\\d{1,5})\\s*[,}]");
                    if (m.Success) return "http://localhost:" + m.Groups[1].Value + "/";
                }
                catch { }
                return "http://localhost:8780/";
            }
        }
        public const string OpenEventName = "Easy2Link.Tray.OpenConsole";

        static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
        internal static readonly string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Easy2Link");
        static readonly string LogFile = Path.Combine(DataDir, "agent.log");

        readonly NotifyIcon icon;
        readonly ToolStripMenuItem autoStartItem;
        readonly ToolStripMenuItem statusItem;
        string statusZh = "啟動中…", statusEn = "Starting…";
        Process agent;
        System.Threading.Timer restartTimer;
        bool exiting;
        int crashCount;
        DateTime lastStart;
        StreamWriter log;
        readonly object logLock = new object();
        readonly Control ui = new Control();
        ConsoleForm console;
        EventWaitHandle openEvent;

        public TrayContext(bool silent)
        {
            Directory.CreateDirectory(DataDir);

            statusItem = new ToolStripMenuItem(L.T(statusZh, statusEn)) { Enabled = false };
            autoStartItem = new ToolStripMenuItem("", null, (s, e) => ToggleAutoStart());
            var openItem = new ToolStripMenuItem("", null, (s, e) => OpenConsole()) { Font = new Font(SystemFonts.MenuFont, FontStyle.Bold) };
            var restartItem = new ToolStripMenuItem("", null, (s, e) => RestartAgent());
            var logItem = new ToolStripMenuItem("", null, (s, e) => OpenLog());
            var exitItem = new ToolStripMenuItem("", null, (s, e) => Exit());
            Action label = () =>
            {
                openItem.Text = L.T("開啟控制台", "Open console");
                statusItem.Text = L.T(statusZh, statusEn);
                autoStartItem.Text = L.T("開機時自動啟動", "Start when Windows starts");
                restartItem.Text = L.T("重新啟動服務", "Restart service");
                logItem.Text = L.T("查看記錄檔", "View log");
                exitItem.Text = L.T("結束 Easy2Link", "Exit Easy2Link");
            };
            label();
            var menu = new ContextMenuStrip();
            menu.Items.Add(openItem);
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(autoStartItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(logItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);
            menu.Opening += (s, e) =>
            {
                L.Load(); // 控制台可能剛換過語言
                label();
                autoStartItem.Checked = IsAutoStart();
            };

            icon = new NotifyIcon
            {
                Icon = LoadIcon(),
                Text = "Easy2Link",
                ContextMenuStrip = menu,
                Visible = true,
            };
            icon.DoubleClick += (s, e) => OpenConsole();

            // 再執行一次 Easy2Link（例如按桌面捷徑）：開控制台
            ui.CreateControl();
            var h = ui.Handle;
            openEvent = new EventWaitHandle(false, EventResetMode.AutoReset, OpenEventName);
            var t = new Thread(() =>
            {
                while (true)
                {
                    openEvent.WaitOne();
                    try { ui.BeginInvoke((Action)OpenConsole); } catch { return; }
                }
            }) { IsBackground = true };
            t.Start();

            KillOrphans();
            StartAgent();
            if (!silent)
            {
                icon.ShowBalloonTip(4000, L.T("Easy2Link 已在背景執行", "Easy2Link is running in the background"),
                    L.T("雙擊工作列右下角的圖示可以開啟控制台。", "Double-click the icon in the notification area to open the console."), ToolTipIcon.Info);
            }
        }

        static Icon LoadIcon()
        {
            // 直接讀程式內嵌的 .ico，選工作列需要的尺寸（不經過 Windows 圖示快取，換圖示後馬上生效）
            try
            {
                using (var s = typeof(TrayContext).Assembly.GetManifestResourceStream("Easy2Link.ico"))
                    if (s != null) return new Icon(s, SystemInformation.SmallIconSize);
            }
            catch { }
            try { return Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { return SystemIcons.Application; }
        }

        string NodePath { get { return Path.Combine(BaseDir, "runtime", "node.exe"); } }
        string ServerScript { get { return Path.Combine(BaseDir, "agent", "src", "server.js"); } }

        void KillOrphans()
        {
            foreach (var p in Process.GetProcessesByName("node"))
            {
                try
                {
                    if (string.Equals(p.MainModule.FileName, NodePath, StringComparison.OrdinalIgnoreCase))
                        p.Kill();
                }
                catch { }
            }
        }

        void Log(string line)
        {
            lock (logLock)
            {
                try
                {
                    if (log == null)
                    {
                        if (File.Exists(LogFile) && new FileInfo(LogFile).Length > 5 * 1024 * 1024)
                            File.Delete(LogFile);
                        log = new StreamWriter(LogFile, true, new UTF8Encoding(false)) { AutoFlush = true };
                    }
                    log.WriteLine("[" + DateTime.Now.ToString("MM-dd HH:mm:ss") + "] " + line);
                }
                catch { }
            }
        }

        void StartAgent()
        {
            if (!File.Exists(NodePath) || !File.Exists(ServerScript))
            {
                MessageBox.Show(L.T("找不到程式檔案，請重新安裝 Easy2Link。\n", "Program files are missing. Reinstall Easy2Link.\n") + NodePath, AppName,
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                Exit();
                return;
            }
            var psi = new ProcessStartInfo(NodePath, "\"" + ServerScript + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
                WorkingDirectory = Path.Combine(BaseDir, "agent"),
            };
            psi.EnvironmentVariables["EMU_REMOTE_DATA"] = DataDir;
            agent = new Process { StartInfo = psi, EnableRaisingEvents = true };
            agent.OutputDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
            agent.ErrorDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
            agent.Exited += OnAgentExited;
            lastStart = DateTime.Now;
            agent.Start();
            agent.BeginOutputReadLine();
            agent.BeginErrorReadLine();
            SetStatus("服務執行中", "Service running");
        }

        void OnAgentExited(object sender, EventArgs e)
        {
            if (exiting) return;
            var code = agent.ExitCode;
            Log("服務結束，代碼 " + code);
            if ((DateTime.Now - lastStart).TotalSeconds < 30) crashCount++; else crashCount = 0;
            if (code == 2 || crashCount >= 5)
            {
                SetStatus("服務已停止（請查看記錄檔）", "Service stopped (see the log)");
                icon.ShowBalloonTip(6000, L.T("Easy2Link 服務停止", "Easy2Link service stopped"),
                    code == 2 ? L.T("Easy2Link 要用的連接埠都被佔用了，請查看記錄檔。", "All the ports Easy2Link uses are taken. See the log.") : L.T("服務一直重啟失敗，請查看記錄檔。", "The service keeps failing to restart. See the log."), ToolTipIcon.Error);
                return;
            }
            SetStatus("服務重新啟動中…", "Restarting service…");
            restartTimer = new System.Threading.Timer(_ => StartAgent(), null, 2000 * (crashCount + 1), Timeout.Infinite);
        }

        void SetStatus(string zh, string en)
        {
            statusZh = zh;
            statusEn = en;
            var text = L.T(zh, en);
            var menu = icon.ContextMenuStrip;
            if (menu.InvokeRequired) menu.BeginInvoke((Action)(() => statusItem.Text = text));
            else statusItem.Text = text;
        }

        void RestartAgent()
        {
            crashCount = 0;
            if (agent != null && !agent.HasExited)
            {
                agent.Kill(); // Exited 事件會自動重新啟動
            }
            else StartAgent();
        }

        // 控制台：Easy2Link 自己的視窗（WebView2）；這台沒有 WebView2 執行環境才用 Edge 開
        void OpenConsole()
        {
            if (console != null && !console.IsDisposed)
            {
                console.BringUp();
                return;
            }
            if (!ConsoleForm.Available())
            {
                OpenConsoleInBrowser();
                return;
            }
            console = new ConsoleForm(Path.Combine(DataDir, "webview"), ConsoleUrl);
            console.Show();
        }

        // 控制台的「在新視窗開啟」：每個畫面一個視窗，已經開著就跳到那個視窗
        static readonly System.Collections.Generic.Dictionary<string, ConsoleForm> views = new System.Collections.Generic.Dictionary<string, ConsoleForm>();
        public static void OpenView(string url)
        {
            ConsoleForm f;
            if (views.TryGetValue(url, out f) && !f.IsDisposed) { f.BringUp(); return; }
            f = new ConsoleForm(Path.Combine(DataDir, "webview"), url, true);
            views[url] = f;
            f.FormClosed += (s, e) => views.Remove(url);
            f.Show();
        }

        public static void OpenConsoleInBrowser()
        {
            var edge = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                @"Microsoft\Edge\Application\msedge.exe");
            try
            {
                if (File.Exists(edge))
                    Process.Start(edge, "--app=" + ConsoleUrl + " --window-size=1100,760");
                else
                    Process.Start(ConsoleUrl);
            }
            catch (Exception ex)
            {
                MessageBox.Show(L.T("無法開啟控制台：", "Couldn't open the console: ") + ex.Message, AppName);
            }
        }

        void OpenLog()
        {
            if (File.Exists(LogFile)) Process.Start("notepad.exe", "\"" + LogFile + "\"");
        }

        static bool IsAutoStart()
        {
            using (var k = Registry.CurrentUser.OpenSubKey(RunKey))
                return k != null && k.GetValue(AppName) != null;
        }

        void ToggleAutoStart()
        {
            using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (IsAutoStart()) k.DeleteValue(AppName, false);
                else k.SetValue(AppName, "\"" + Application.ExecutablePath + "\" --silent");
            }
        }

        void Exit()
        {
            exiting = true;
            try { if (console != null && !console.IsDisposed) console.ForceClose(); } catch { }
            try { if (agent != null && !agent.HasExited) agent.Kill(); } catch { }
            icon.Visible = false;
            Application.Exit();
        }
    }
}

namespace Easy2Link
{
    // 控制台視窗：用 WebView2 顯示本機的控制台網頁。
    // 「區網高畫質」的觀看程式會把串流畫面嵌在 hqPanel 裡（網頁把 hqPanel 的視窗代碼交給服務，服務再交給觀看程式）。
    // 每個視窗上次的大小和位置，存在資料夾的 windows.txt（一行一個：代號、x、y、寬、高、是否最大化）
    static class WindowMemory
    {
        static string FilePath { get { return Path.Combine(TrayContext.DataDir, "windows.txt"); } }

        // 用電腦和裝置代號認視窗，改名字或換連接埠都不影響
        public static string KeyOf(string url)
        {
            try
            {
                var q = Uri.UnescapeDataString(url.Substring(url.IndexOf("?view=", StringComparison.Ordinal) + 6));
                var h = System.Text.RegularExpressions.Regex.Match(q, "\"host\":\"([^\"]*)\"").Groups[1].Value;
                var d = System.Text.RegularExpressions.Regex.Match(q, "\"device\":\"([^\"]*)\"").Groups[1].Value;
                return (h + "|" + d).Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ');
            }
            catch { return "view"; }
        }

        public static bool Load(string key, out Rectangle b, out bool max)
        {
            b = Rectangle.Empty; max = false;
            try
            {
                if (!File.Exists(FilePath)) return false;
                foreach (var line in File.ReadAllLines(FilePath))
                {
                    var p = line.Split('\t');
                    if (p.Length != 6 || p[0] != key) continue;
                    var r = new Rectangle(int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]), int.Parse(p[4]));
                    if (r.Width < 200 || r.Height < 150) return false;
                    // 那個螢幕已經拔掉、標題列抓不到就不用舊位置
                    var bar = new Rectangle(r.X, r.Y, r.Width, 40);
                    foreach (var s in Screen.AllScreens)
                    {
                        var i = Rectangle.Intersect(s.WorkingArea, bar);
                        if (i.Width >= 120 && i.Height >= 20) { b = r; max = p[5] == "1"; return true; }
                    }
                    return false;
                }
            }
            catch { }
            return false;
        }

        public static void Save(string key, Rectangle b, bool max)
        {
            try
            {
                var lines = new System.Collections.Generic.List<string>();
                if (File.Exists(FilePath))
                    foreach (var line in File.ReadAllLines(FilePath))
                        if (line.Length > 0 && !line.StartsWith(key + "\t", StringComparison.Ordinal)) lines.Add(line);
                lines.Add(string.Join("\t", new[] { key, b.X.ToString(), b.Y.ToString(), b.Width.ToString(), b.Height.ToString(), max ? "1" : "0" }));
                if (lines.Count > 200) lines.RemoveRange(0, lines.Count - 200);
                File.WriteAllLines(FilePath, lines.ToArray());
            }
            catch { }
        }
    }

    class ConsoleForm : Form
    {
        [DllImport("user32.dll")] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
        [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hgt, bool repaint);
        [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr h);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int RegisterWindowMessage(string name);
        [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref RECT r, int n);
        [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }

        const int WM_CLOSE = 0x0010;
        static readonly int ViewerRequest = RegisterWindowMessage("Easy2Link.ViewerRequest");

        readonly WebView2 web;
        readonly Panel hqPanel;
        readonly System.Windows.Forms.Timer timer;
        readonly string dataDir;
        bool fullScreen;
        FormWindowState savedState;
        Rectangle savedBounds;
        bool closeWhenViewerGone;
        IntPtr focused;
        bool forceClose;
        bool placed;

        public static bool Available()
        {
            try { return !string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()); }
            catch { return false; }
        }

        readonly string startUrl;
        readonly bool view;          // 只看一個畫面的視窗
        readonly string memoryKey;
        bool startMaximized, loaded;
        FormWindowState lastState = FormWindowState.Normal;
        static int cascade;          // 新視窗錯開一點，才不會剛好疊在一起

        public ConsoleForm(string dataDir, string startUrl, bool view = false)
        {
            this.dataDir = dataDir;
            this.startUrl = startUrl;
            this.view = view;
            memoryKey = view ? WindowMemory.KeyOf(startUrl) : "console";
            Text = view ? "Easy2Link" : L.T("Easy2Link 控制台", "Easy2Link console");
            try
            {
                using (var s = typeof(ConsoleForm).Assembly.GetManifestResourceStream("Easy2Link.ico"))
                    if (s != null) Icon = new Icon(s);
            }
            catch { }
            BackColor = Color.FromArgb(15, 17, 23);
            StartPosition = FormStartPosition.CenterScreen;

            hqPanel = new Panel { Dock = DockStyle.Fill, BackColor = Color.Black, Visible = false };
            web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
            Controls.Add(hqPanel);
            Controls.Add(web);
            hqPanel.CreateControl();
            var ignored = hqPanel.Handle;   // 先建立好，網頁一載入就能拿到代碼
            hqPanel.Resize += (s, e) => FitViewer();

            timer = new System.Windows.Forms.Timer { Interval = 300 };
            timer.Tick += (s, e) => WatchViewer();
            timer.Start();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // 視窗大小照這個螢幕的縮放比例
            float k = 1;
            try { k = GetDpiForWindow(Handle) / 96f; } catch { }
            var area = Screen.FromHandle(Handle).WorkingArea;
            var w = Math.Min((int)(1100 * k), area.Width);
            var h = Math.Min((int)(760 * k), area.Height);
            if (fullScreen || placed) return;
            var dx = 0;
            Rectangle saved;
            if (WindowMemory.Load(memoryKey, out saved, out startMaximized))
            {
                placed = true;
                Bounds = saved;
                if (Bounds != saved) Bounds = saved;   // 換到縮放比例不同的螢幕時，Windows 會先改一次大小
                return;
            }
            if (view)
            {
                w = Math.Min((int)(1000 * k), area.Width);
                h = Math.Min((int)(640 * k), area.Height);
                cascade = cascade % 6 + 1;
                dx = (int)(34 * k) * cascade;
            }
            placed = true;
            Bounds = new Rectangle(
                Math.Min(area.Left + (area.Width - w) / 2 + dx, area.Right - w),
                Math.Min(area.Top + (area.Height - h) / 2 + dx, area.Bottom - h), w, h);
        }

        // 記住這個視窗的大小和位置（全螢幕時記的是進全螢幕之前的）
        void Remember()
        {
            if (!loaded) return;
            var max = fullScreen ? savedState == FormWindowState.Maximized : lastState == FormWindowState.Maximized;
            var b = fullScreen ? savedBounds : WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            WindowMemory.Save(memoryKey, b, max);
        }

        // 最大化、還原不會觸發 OnResizeEnd；縮到工作列不算，保留之前的狀態
        protected override void OnSizeChanged(EventArgs e)
        {
            base.OnSizeChanged(e);
            if (WindowState == FormWindowState.Minimized || WindowState == lastState) return;
            lastState = WindowState;
            Remember();
        }

        protected override void OnResizeEnd(EventArgs e)
        {
            base.OnResizeEnd(e);
            Remember();
        }

        protected override async void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            if (startMaximized) WindowState = FormWindowState.Maximized;
            loaded = true;
            try
            {
                var env = await CoreWebView2Environment.CreateAsync(null, dataDir);
                if (Gone) return;   // 還沒載入完就被關掉
                await web.EnsureCoreWebView2Async(env);
                if (Gone) return;
                var core = web.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.IsZoomControlEnabled = true;
                await core.AddScriptToExecuteOnDocumentCreatedAsync(
                    "window.e2lEmbed = " + hqPanel.Handle.ToInt64() + ";");
                if (Gone) return;
                core.DocumentTitleChanged += (s, a) => Text = string.IsNullOrEmpty(core.DocumentTitle) ? L.T("Easy2Link 控制台", "Easy2Link console") : core.DocumentTitle;
                // 外部連結用預設瀏覽器開
                core.NewWindowRequested += (s, a) =>
                {
                    a.Handled = true;
                    if (a.Uri.StartsWith(TrayContext.ConsoleUrl + "?view=", StringComparison.OrdinalIgnoreCase)) TrayContext.OpenView(a.Uri);
                    else OpenExternal(a.Uri);
                };
                core.NavigationStarting += (s, a) =>
                {
                    if (!a.Uri.StartsWith(TrayContext.ConsoleUrl, StringComparison.OrdinalIgnoreCase))
                    {
                        a.Cancel = true;
                        OpenExternal(a.Uri);
                    }
                };
                // 控制台自己的網頁：通知、讀剪貼簿不用再問
                core.PermissionRequested += (s, a) =>
                {
                    if (a.Uri.StartsWith(TrayContext.ConsoleUrl, StringComparison.OrdinalIgnoreCase) &&
                        (a.PermissionKind == CoreWebView2PermissionKind.Notifications ||
                         a.PermissionKind == CoreWebView2PermissionKind.ClipboardRead))
                        a.State = CoreWebView2PermissionState.Allow;
                };
                // 網頁要求關閉（關掉畫面）、全螢幕
                core.WindowCloseRequested += (s, a) => { if (view) BeginInvoke((Action)Close); };
                core.ContainsFullScreenElementChanged += (s, a) => { if (core.ContainsFullScreenElement != fullScreen) ToggleFullScreen(); };
                core.Navigate(startUrl);
            }
            catch (Exception ex)
            {
                if (Gone) return;
                MessageBox.Show(L.T("無法開啟控制台視窗，改用瀏覽器開啟。\n", "Couldn't open the console window, opening it in the browser instead.\n") + ex.Message, "Easy2Link");
                TrayContext.OpenConsoleInBrowser();
                ForceClose();
            }
        }

        static void OpenExternal(string uri)
        {
            if (uri != null && (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase)))
            {
                try { Process.Start(uri); } catch { }
            }
        }

        // 視窗正在關閉或已經關閉：hqPanel 不能再用
        bool Gone { get { return IsDisposed || Disposing || hqPanel.IsDisposed || hqPanel.Disposing; } }

        // 計時器不會跟著視窗自動停，沒停的話會繼續去用已經銷毀的 hqPanel
        protected override void Dispose(bool disposing)
        {
            if (disposing && timer != null) timer.Dispose();
            base.Dispose(disposing);
        }

        // 觀看程式嵌進來的視窗（連線中的畫面、串流畫面，可能同時有好幾個）
        System.Collections.Generic.List<IntPtr> ViewerWindows()
        {
            var list = new System.Collections.Generic.List<IntPtr>();
            if (Gone) return list;
            var h = IntPtr.Zero;
            while ((h = FindWindowEx(hqPanel.Handle, h, null, null)) != IntPtr.Zero) list.Add(h);
            return list;
        }

        // 要拿鍵盤焦點的那個：看得到的（串流畫面優先，它比較晚嵌進來、排在最前面）
        IntPtr Viewer
        {
            get
            {
                var all = ViewerWindows();
                foreach (var h in all) if (IsWindowVisible(h)) return h;
                return all.Count > 0 ? all[0] : IntPtr.Zero;
            }
        }

        // 觀看程式把畫面嵌進來就切到串流畫面；結束了就回到控制台
        void WatchViewer()
        {
            if (Gone) return;
            var v = Viewer;
            if (v != IntPtr.Zero && !hqPanel.Visible)
            {
                hqPanel.Visible = true;
                hqPanel.BringToFront();
                web.Visible = false;   // 不然視窗切回來時焦點會被網頁拿走
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                FitViewer();
                SetFocus(v);
            }
            else if (v == IntPtr.Zero && hqPanel.Visible)
            {
                if (fullScreen) ToggleFullScreen();
                web.Visible = true;
                hqPanel.Visible = false;
                web.BringToFront();
                web.Focus();
            }
            else if (v != IntPtr.Zero)
            {
                FitViewer();
                if (v != focused && IsWindowVisible(v) && Form.ActiveForm == this) SetFocus(v);
            }
            focused = v;
            if (v == IntPtr.Zero && closeWhenViewerGone) ForceClose();
        }

        void FitViewer()
        {
            if (Gone) return;
            RECT p;
            GetClientRect(hqPanel.Handle, out p);
            foreach (var v in ViewerWindows())
            {
                RECT c;
                GetWindowRect(v, out c);
                MapWindowPoints(IntPtr.Zero, hqPanel.Handle, ref c, 2);
                if (c.Left != 0 || c.Top != 0 || c.Right != p.Right || c.Bottom != p.Bottom)
                    MoveWindow(v, 0, 0, p.Right, p.Bottom, true);
            }
        }

        void ToggleFullScreen()
        {
            if (!fullScreen)
            {
                savedState = WindowState;
                if (WindowState == FormWindowState.Maximized) WindowState = FormWindowState.Normal;
                savedBounds = Bounds;
                FormBorderStyle = FormBorderStyle.None;
                Bounds = Screen.FromHandle(Handle).Bounds;
                fullScreen = true;
            }
            else
            {
                FormBorderStyle = FormBorderStyle.Sizable;
                Bounds = savedBounds;
                WindowState = savedState;
                fullScreen = false;
            }
            FitViewer();
        }

        protected override void OnActivated(EventArgs e)
        {
            base.OnActivated(e);
            var v = Viewer;
            if (v != IntPtr.Zero) SetFocus(v);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == ViewerRequest && ViewerRequest != 0)
            {
                var what = m.WParam.ToInt32();
                if (what == 1) ToggleFullScreen();
                else if (what == 2) WindowState = FormWindowState.Minimized;
                return;
            }
            base.WndProc(ref m);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            Remember();
            // 正在看高畫質：先請觀看程式結束，畫面消失後再關
            var all = ViewerWindows();
            if (!forceClose && all.Count > 0)
            {
                e.Cancel = true;
                closeWhenViewerGone = true;
                Hide();
                foreach (var v in all) PostMessage(v, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                return;
            }
            base.OnFormClosing(e);
        }

        public void ForceClose()
        {
            forceClose = true;
            timer.Stop();
            foreach (var v in ViewerWindows()) PostMessage(v, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            Close();
        }

        public void BringUp()
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }
    }
}
