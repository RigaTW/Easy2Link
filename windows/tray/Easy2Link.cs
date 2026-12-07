using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Easy2Link")]
[assembly: System.Reflection.AssemblyProduct("Easy2Link")]
[assembly: System.Reflection.AssemblyVersion("0.9.13.0")]
[assembly: System.Reflection.AssemblyFileVersion("0.9.13.0")]

namespace Easy2Link
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            bool created;
            using (var mutex = new Mutex(true, "Easy2Link.Tray.SingleInstance", out created))
            {
                if (!created)
                {
                    // 已經在執行：直接開控制台。
                    TrayContext.OpenConsole();
                    return;
                }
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
        const string ConsoleUrl = "http://localhost:8780/";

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

        public static void OpenConsole()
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
            try { if (agent != null && !agent.HasExited) agent.Kill(); } catch { }
            icon.Visible = false;
            Application.Exit();
        }
    }
}
