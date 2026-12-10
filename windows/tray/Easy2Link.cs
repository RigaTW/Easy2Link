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
[assembly: System.Reflection.AssemblyVersion("0.9.37.0")]
[assembly: System.Reflection.AssemblyFileVersion("0.9.37.0")]

namespace Easy2Link
{
    static class Program
    {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [STAThread]
        static void Main(string[] args)
        {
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
        public const string ConsoleUrl = "http://localhost:8780/";
        public const string OpenEventName = "Easy2Link.Tray.OpenConsole";

        static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
        static readonly string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Easy2Link");
        static readonly string LogFile = Path.Combine(DataDir, "agent.log");

        readonly NotifyIcon icon;
        readonly ToolStripMenuItem autoStartItem;
        readonly ToolStripMenuItem statusItem;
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

            statusItem = new ToolStripMenuItem("啟動中…") { Enabled = false };
            autoStartItem = new ToolStripMenuItem("開機時自動啟動", null, (s, e) => ToggleAutoStart());
            var menu = new ContextMenuStrip();
            menu.Items.Add(new ToolStripMenuItem("開啟控制台", null, (s, e) => OpenConsole()) { Font = new Font(SystemFonts.MenuFont, FontStyle.Bold) });
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(autoStartItem);
            menu.Items.Add(new ToolStripMenuItem("重新啟動服務", null, (s, e) => RestartAgent()));
            menu.Items.Add(new ToolStripMenuItem("查看記錄檔", null, (s, e) => OpenLog()));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("結束 Easy2Link", null, (s, e) => Exit()));
            menu.Opening += (s, e) => autoStartItem.Checked = IsAutoStart();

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
                icon.ShowBalloonTip(4000, "Easy2Link 已在背景執行",
                    "雙擊工作列右下角的圖示可以開啟控制台。", ToolTipIcon.Info);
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
                MessageBox.Show("找不到程式檔案，請重新安裝 Easy2Link。\n" + NodePath, AppName,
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
            SetStatus("服務執行中");
        }

        void OnAgentExited(object sender, EventArgs e)
        {
            if (exiting) return;
            var code = agent.ExitCode;
            Log("服務結束，代碼 " + code);
            if ((DateTime.Now - lastStart).TotalSeconds < 30) crashCount++; else crashCount = 0;
            if (code == 2 || crashCount >= 5)
            {
                SetStatus("服務已停止（請查看記錄檔）");
                icon.ShowBalloonTip(6000, "Easy2Link 服務停止",
                    code == 2 ? "連接埠 8780 被其他程式佔用。" : "服務一直重啟失敗，請查看記錄檔。", ToolTipIcon.Error);
                return;
            }
            SetStatus("服務重新啟動中…");
            restartTimer = new System.Threading.Timer(_ => StartAgent(), null, 2000 * (crashCount + 1), Timeout.Infinite);
        }

        void SetStatus(string text)
        {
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
            console = new ConsoleForm(Path.Combine(DataDir, "webview"));
            console.Show();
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
                MessageBox.Show("無法開啟控制台：" + ex.Message, AppName);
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

        public static bool Available()
        {
            try { return !string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()); }
            catch { return false; }
        }

        public ConsoleForm(string dataDir)
        {
            this.dataDir = dataDir;
            Text = "Easy2Link 控制台";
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
            Bounds = new Rectangle(area.Left + (area.Width - w) / 2, area.Top + (area.Height - h) / 2, w, h);
        }

        protected override async void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            try
            {
                var env = await CoreWebView2Environment.CreateAsync(null, dataDir);
                await web.EnsureCoreWebView2Async(env);
                var core = web.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.IsZoomControlEnabled = true;
                await core.AddScriptToExecuteOnDocumentCreatedAsync(
                    "window.e2lEmbed = " + hqPanel.Handle.ToInt64() + ";");
                core.DocumentTitleChanged += (s, a) => Text = string.IsNullOrEmpty(core.DocumentTitle) ? "Easy2Link 控制台" : core.DocumentTitle;
                // 外部連結用預設瀏覽器開
                core.NewWindowRequested += (s, a) =>
                {
                    a.Handled = true;
                    OpenExternal(a.Uri);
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
                core.Navigate(TrayContext.ConsoleUrl);
            }
            catch (Exception ex)
            {
                MessageBox.Show("無法開啟控制台視窗，改用瀏覽器開啟。\n" + ex.Message, "Easy2Link");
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

        // 觀看程式嵌進來的視窗（連線中的畫面、串流畫面，可能同時有好幾個）
        System.Collections.Generic.List<IntPtr> ViewerWindows()
        {
            var list = new System.Collections.Generic.List<IntPtr>();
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
