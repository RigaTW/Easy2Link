// Easy2Link 電腦螢幕擷取：Desktop Duplication 擷取螢幕，顯示卡縮放並轉成 NV12（D3D11 Video Processor；
// 不支援時改用 mipmap＋CPU），交給 Media Foundation 的 H.264 編碼器（優先用顯示卡硬體編碼，沒有就用 Windows 內建的軟體編碼器）。
// 另外處理：電腦或單一程式的聲音（WASAPI loopback／process loopback）、剪貼簿同步、多螢幕。
//
// 用法：
//   e2l-screen.exe stream <長邊上限，0＝原始> <fps> <位元率>
//     stdout：和 scrcpy 一樣的封包格式（12 位元組標頭 + H.264 Annex B）
//     stdin ：一行一個指令（見 HandleCommand）
//   e2l-screen.exe stream <長邊> <fps> <位元率> [hw|sw] [視窗代碼]
//     指定視窗代碼時改用 Windows Graphics Capture 擷取那個視窗（被擋住也看得到）
//   e2l-screen.exe serve
//     系統管理員模式：由排程工作（最高權限）啟動，到 %APPDATA%\Easy2Link\screen-req 領一個請求，
//     連回 Easy2Link 的本機連接埠，之後和 stream 一樣（才能操作雷電模擬器這類系統管理員權限的視窗）
//   參數 audio：一起傳聲音（視窗只傳那個程式的）；mon=N：第 N 個螢幕；cpuconv：不用顯示卡轉換
//   e2l-screen.exe windows
//     stdout：可以擷取的視窗清單（JSON）
//   e2l-screen.exe monitors
//     stdout：螢幕清單（JSON）
//   e2l-screen.exe brand <pid> <標題> [圖示.ico]
//     區網高畫質：把那個程式（Moonlight）的視窗換成 Easy2Link 的標題和圖示，程式結束就跟著結束
//   e2l-screen.exe hqhost <sunshine.exe> <設定檔>
//     區網高畫質（被看的電腦）：由「最高權限」的排程工作啟動，不開主控台視窗執行 Sunshine，
//     Sunshine 才能操作系統管理員權限的視窗。這個程式被結束（schtasks /end）時 Sunshine 跟著結束（Job Object）
//   e2l-screen.exe thumb <寬度>
//     stdout：主螢幕縮圖（JPEG，base64）
//
// 用 .NET Framework 內建的 csc 編譯（C# 5）：見 windows/build.ps1。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Easy2Link.Screen
{
    class Fail : Exception
    {
        public Fail(string what, int hr) : base(what + " 失敗（0x" + hr.ToString("X8") + "）") { }
        public Fail(string what) : base(what) { }
    }

    static class Com
    {
        public static IntPtr Fn(IntPtr obj, int slot)
        {
            return Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), slot * IntPtr.Size);
        }
        public static T F<T>(IntPtr obj, int slot) where T : class
        {
            return (T)(object)Marshal.GetDelegateForFunctionPointer(Fn(obj, slot), typeof(T));
        }
        public static void Check(int hr, string what) { if (hr < 0) throw new Fail(what, hr); }
        public static void Rel(ref IntPtr p) { if (p != IntPtr.Zero) { Marshal.Release(p); p = IntPtr.Zero; } }
        public static IntPtr QI(IntPtr p, Guid iid, string what)
        {
            IntPtr o;
            Check(Marshal.QueryInterface(p, ref iid, out o), what);
            return o;
        }
    }

    // ---------------- 結構 ----------------
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct SIZEI { public int W, H; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct OUTPUT_DESC
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
        public RECT Coords;
        public int Attached;
        public int Rotation;
        public IntPtr Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FRAME_INFO
    {
        public long LastPresentTime, LastMouseUpdateTime;
        public uint AccumulatedFrames;
        public int RectsCoalesced, ProtectedContentMaskedOut;
        public POINT PointerPos;
        public int PointerVisible;
        public uint TotalMetadataBufferSize, PointerShapeBufferSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SHAPE_INFO { public uint Type, Width, Height, Pitch; public POINT HotSpot; }

    [StructLayout(LayoutKind.Sequential)]
    struct TEX2D_DESC
    {
        public uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage, BindFlags, CPUAccessFlags, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MAPPED { public IntPtr Data; public uint RowPitch, DepthPitch; }

    [StructLayout(LayoutKind.Sequential)]
    struct OUT_STREAM_INFO { public uint Flags, Size, Alignment; }

    [StructLayout(LayoutKind.Sequential)]
    struct OUT_BUFFER { public uint StreamID; public IntPtr Sample; public uint Status; public IntPtr Events; }

    [StructLayout(LayoutKind.Sequential)]
    struct TYPE_INFO { public Guid Major, Sub; }

    // ---------------- 函式指標 ----------------
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumD(IntPtr s, uint i, out IntPtr o);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutDescD(IntPtr s, out OUTPUT_DESC d);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int DupD(IntPtr s, IntPtr dev, out IntPtr dup);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AcquireD(IntPtr s, uint ms, out FRAME_INFO fi, out IntPtr res);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ShapeD(IntPtr s, uint size, IntPtr buf, out uint req, out SHAPE_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int NoArgD(IntPtr s);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateTexD(IntPtr s, ref TEX2D_DESC d, IntPtr init, out IntPtr tex);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateSrvD(IntPtr s, IntPtr res, IntPtr desc, out IntPtr srv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void TexDescD(IntPtr s, out TEX2D_DESC d);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MapD(IntPtr s, IntPtr res, uint sub, int type, uint flags, out MAPPED m);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void UnmapD(IntPtr s, IntPtr res, uint sub);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void CopySubD(IntPtr s, IntPtr dst, uint dsub, uint x, uint y, uint z, IntPtr src, uint ssub, IntPtr box);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GenMipsD(IntPtr s, IntPtr srv);
    // Media Foundation
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetU32D(IntPtr s, ref Guid k, uint v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetU64D(IntPtr s, ref Guid k, ulong v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetGuidD(IntPtr s, ref Guid k, ref Guid v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetBlobSizeD(IntPtr s, ref Guid k, out uint size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetBlobD(IntPtr s, ref Guid k, byte[] buf, uint size, out uint got);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetStringD(IntPtr s, ref Guid k, StringBuilder buf, uint size, out uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ActivateD(IntPtr s, ref Guid iid, out IntPtr o);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetAttrsD(IntPtr s, out IntPtr a);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetTypeD(IntPtr s, uint stream, IntPtr type, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetTypeD(IntPtr s, uint stream, out IntPtr type);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AvailTypeD(IntPtr s, uint stream, uint index, out IntPtr type);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int StreamInfoD(IntPtr s, uint stream, out OUT_STREAM_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MessageD(IntPtr s, int msg, IntPtr param);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int InputD(IntPtr s, uint stream, IntPtr sample, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutputD(IntPtr s, uint flags, uint count, ref OUT_BUFFER buf, out uint status);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetEventD(IntPtr s, uint flags, out IntPtr ev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EvTypeD(IntPtr s, out uint t);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetTimeD(IntPtr s, long t);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AddBufD(IntPtr s, IntPtr buf);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ContigD(IntPtr s, out IntPtr buf);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int LockD(IntPtr s, out IntPtr p, out uint max, out uint cur);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetLenD(IntPtr s, uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CodecSetD(IntPtr s, ref Guid api, IntPtr variant);
    // Windows Graphics Capture（WinRT，直接呼叫 vtable）
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ForWindowD(IntPtr s, IntPtr hwnd, ref Guid iid, out IntPtr item);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SizeD(IntPtr s, out SIZEI size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int PoolCreateD(IntPtr s, IntPtr dev, int fmt, int n, long size, out IntPtr pool);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int PoolRecreateD(IntPtr s, IntPtr dev, int fmt, int n, long size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutPtrD(IntPtr s, out IntPtr o);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SessionD(IntPtr s, IntPtr item, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int PutBoolD(IntPtr s, byte v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetIfaceD(IntPtr s, ref Guid iid, out IntPtr o);
    delegate bool EnumWinD(IntPtr hwnd, IntPtr l);

    static class Native
    {
        [DllImport("dxgi.dll")] public static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr f);
        [DllImport("d3d11.dll")]
        public static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr sw, uint flags, IntPtr levels, uint n, uint sdk, out IntPtr dev, out int level, out IntPtr ctx);
        [DllImport("mfplat.dll")] public static extern int MFStartup(uint version, uint flags);
        [DllImport("mfplat.dll")] public static extern int MFCreateMediaType(out IntPtr t);
        [DllImport("mfplat.dll")] public static extern int MFCreateSample(out IntPtr s);
        [DllImport("mfplat.dll")] public static extern int MFCreateMemoryBuffer(uint len, out IntPtr b);
        [DllImport("mfplat.dll")]
        public static extern int MFTEnumEx(Guid category, uint flags, IntPtr input, ref TYPE_INFO output, out IntPtr activates, out uint count);
        [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr p);
        [DllImport("ole32.dll")] public static extern int CoInitializeEx(IntPtr r, uint model);

        [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);

        [DllImport("combase.dll")] public static extern int RoInitialize(int type);
        [DllImport("combase.dll", CharSet = CharSet.Unicode)] public static extern int WindowsCreateString(string s, int len, out IntPtr h);
        [DllImport("combase.dll")] public static extern int WindowsDeleteString(IntPtr h);
        [DllImport("combase.dll")] public static extern int RoGetActivationFactory(IntPtr cls, ref Guid iid, out IntPtr f);
        [DllImport("d3d11.dll")] public static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr inspectable);

        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWinD cb, IntPtr l);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowText(IntPtr h, string s);
        [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
        [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetInt(IntPtr h, int attr, out int v, int size);

        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr p, int flags, StringBuilder sb, ref int size);
        [DllImport("advapi32.dll")] public static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
        [DllImport("advapi32.dll")] public static extern bool GetTokenInformation(IntPtr t, int cls, out int v, int len, out int ret);
        [DllImport("iphlpapi.dll")] public static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int af, int cls, uint reserved);
        [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr p, int cls, IntPtr buf, int len, out int ret);
    }

    /// <summary>剪貼簿同步：這台電腦複製文字時通知觀看端；觀看端貼上時先設定這裡的剪貼簿。只處理文字。</summary>
    static class ClipSync
    {
        [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
        const int MaxChars = 100000;
        static readonly object gate = new object();
        static string pending;          // 等待設定的文字
        static uint ownSeq;             // 自己設定後的序號（不要再通知回去）
        static Action<string> onCopy;

        public static void Start(Action<string> copied)
        {
            onCopy = copied;
            var t = new Thread(Loop) { IsBackground = true, Name = "clipboard" };
            t.SetApartmentState(ApartmentState.STA); // 剪貼簿要在 STA 執行緒操作
            t.Start();
        }

        public static void Set(string text)
        {
            if (text == null || text.Length > MaxChars) return;
            var done = new ManualResetEvent(false);
            lock (gate) { pending = text; pendingDone = done; Monitor.PulseAll(gate); }
            done.WaitOne(1500); // 設定好才處理接下來的指令（通常是 Ctrl+V）
        }
        static ManualResetEvent pendingDone;

        static void Loop()
        {
            uint last = GetClipboardSequenceNumber(); // 開始前已經在剪貼簿的內容不送出
            while (true)
            {
                string todo;
                ManualResetEvent done;
                lock (gate)
                {
                    if (pending == null) Monitor.Wait(gate, 400);
                    todo = pending; pending = null;
                    done = pendingDone; pendingDone = null;
                }
                if (todo != null)
                {
                    for (int i = 0; i < 5; i++) // 剪貼簿可能被別的程式佔用，重試幾次
                    {
                        try { System.Windows.Forms.Clipboard.SetText(todo.Length == 0 ? " " : todo); break; }
                        catch { Thread.Sleep(50); }
                    }
                    ownSeq = last = GetClipboardSequenceNumber();
                    if (done != null) done.Set();
                    continue;
                }
                uint seq = GetClipboardSequenceNumber();
                if (seq == last) continue;
                last = seq;
                if (seq == ownSeq) continue;
                Thread.Sleep(80); // 讓複製的程式寫完
                try
                {
                    if (!System.Windows.Forms.Clipboard.ContainsText()) continue;
                    string s = System.Windows.Forms.Clipboard.GetText();
                    last = GetClipboardSequenceNumber();
                    if (!string.IsNullOrEmpty(s) && s.Length <= MaxChars && onCopy != null) onCopy(s);
                }
                catch { }
            }
        }
    }

    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct INPUT
    {
        [FieldOffset(0)] public uint Type;
        // MOUSEINPUT
        [FieldOffset(8)] public int Dx;
        [FieldOffset(12)] public int Dy;
        [FieldOffset(16)] public uint MouseData;
        [FieldOffset(20)] public uint MouseFlags;
        // KEYBDINPUT（和 MOUSEINPUT 共用同一塊記憶體）
        [FieldOffset(8)] public ushort Vk;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint KeyFlags;
    }

    static class G
    {
        public static readonly Guid IDXGIFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        public static readonly Guid IDXGIOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
        public static readonly Guid ID3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
        public static readonly Guid IMFTransform = new Guid("bf94c121-5b05-4e6f-8000-ba598961414d");
        public static readonly Guid IMFMediaEventGenerator = new Guid("2cd0bd52-bcd5-4b89-b62c-eadc0c031e7d");
        public static readonly Guid ICodecAPI = new Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");
        public static readonly Guid IDXGIDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
        public static readonly Guid IDirect3DDevice = new Guid("a37624ab-8d5f-4650-9d3e-9eae3d9bc670");
        public static readonly Guid IDxgiInterfaceAccess = new Guid("a9b3d012-3df2-4ee3-b8d1-8695f457d3c1");
        public static readonly Guid IGraphicsCaptureItemInterop = new Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356");
        public static readonly Guid IGraphicsCaptureItem = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
        public static readonly Guid IFramePoolStatics2 = new Guid("589b103f-6bbc-5df5-a991-02e28b3b66d5");
        public static readonly Guid IGraphicsCaptureSession3 = new Guid("f2cdd966-22ae-5ea1-9596-3a289344c3be");
        public static readonly Guid IClosable = new Guid("30d5a829-7fa4-4026-83bb-d75bae4ea99e");

        public static readonly Guid MT_MAJOR_TYPE = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f");
        public static readonly Guid MT_SUBTYPE = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
        public static readonly Guid MT_FRAME_SIZE = new Guid("1652c33d-d6b2-4012-b834-72030849a37d");
        public static readonly Guid MT_FRAME_RATE = new Guid("c459a2e8-3d2c-4e44-b132-fee5156c7bb0");
        public static readonly Guid MT_AVG_BITRATE = new Guid("20332624-fb0d-4d9e-bd0d-cbf6786c102e");
        public static readonly Guid MT_INTERLACE_MODE = new Guid("e2724bb8-e676-4806-b4b2-a8d6efb44ccd");
        public static readonly Guid MT_PIXEL_ASPECT_RATIO = new Guid("c6376a1e-8d0a-4027-be45-6d9a0ad39bb6");
        public static readonly Guid MT_MPEG2_PROFILE = new Guid("ad76a80b-2d5c-4e0b-b375-64e520137036");
        public static readonly Guid MT_MPEG_SEQUENCE_HEADER = new Guid("3c036de7-3ad0-4c9e-9216-ee6d6ac21cb3");
        public static readonly Guid TRANSFORM_ASYNC_UNLOCK = new Guid("e5666d6b-3422-4eb6-a421-da7db1f8e207");
        public static readonly Guid LOW_LATENCY = new Guid("9c27891a-ed7a-40e1-88e8-b22727a024ee");
        public static readonly Guid FRIENDLY_NAME = new Guid("314ffbae-5b41-4c95-9c19-4e7d586face3");
        public static readonly Guid CATEGORY_VIDEO_ENCODER = new Guid("f79eac7d-e545-4387-bdee-d647d7bde42a");
        public static readonly Guid Video = new Guid("73646976-0000-0010-8000-00aa00389b71");
        public static readonly Guid NV12 = new Guid("3231564e-0000-0010-8000-00aa00389b71");
        public static readonly Guid H264 = new Guid("34363248-0000-0010-8000-00aa00389b71");

        public static readonly Guid RateControlMode = new Guid("1c0608e9-370c-4710-8a58-cb6181c42423");
        public static readonly Guid MeanBitRate = new Guid("f7222374-2144-4815-b550-a37f8e12ee52");
        public static readonly Guid ForceKeyFrame = new Guid("398c1b98-8353-475a-9ef2-8f265d260345");
        public static readonly Guid GopSize = new Guid("95f31b26-95a4-41aa-9303-246a7fc6eef1");
        public static readonly Guid QualityVsSpeed = new Guid("98332df8-03cd-476b-89fa-3f9e442dec9f");
    }

    // ---------------- 顯示卡縮放＋顏色轉換（D3D11 Video Processor）----------------
    [StructLayout(LayoutKind.Sequential)]
    struct VP_CONTENT_DESC { public int InputFrameFormat; public uint InRateN, InRateD, InputWidth, InputHeight, OutRateN, OutRateD, OutputWidth, OutputHeight; public int Usage; }
    [StructLayout(LayoutKind.Sequential)]
    struct VP_IN_VIEW_DESC { public uint FourCC; public int ViewDimension; public uint MipSlice, ArraySlice; }
    [StructLayout(LayoutKind.Sequential)]
    struct VP_OUT_VIEW_DESC { public int ViewDimension; public uint MipSlice, FirstArraySlice, ArraySize; }
    [StructLayout(LayoutKind.Sequential)]
    struct VP_STREAM
    {
        public int Enable; public uint OutputIndex, InputFrameOrField, PastFrames, FutureFrames;
        public IntPtr PastSurfaces, InputSurface, FutureSurfaces, PastSurfacesRight, InputSurfaceRight, FutureSurfacesRight;
    }
    [StructLayout(LayoutKind.Sequential)] struct RGBAF { public float R, G, B, A; }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VpEnumD(IntPtr s, ref VP_CONTENT_DESC d, out IntPtr e);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VpCreateD(IntPtr s, IntPtr e, uint rate, out IntPtr vp);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VpInViewD(IntPtr s, IntPtr res, IntPtr e, ref VP_IN_VIEW_DESC d, out IntPtr v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VpOutViewD(IntPtr s, IntPtr res, IntPtr e, ref VP_OUT_VIEW_DESC d, out IntPtr v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VpFormatD(IntPtr s, uint fmt, out uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void VpRectD(IntPtr s, IntPtr vp, int enable, ref RECT r);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void VpBgD(IntPtr s, IntPtr vp, int ycbcr, ref RGBAF c);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void VpOutCsD(IntPtr s, IntPtr vp, ref uint cs);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void VpStreamIntD(IntPtr s, IntPtr vp, uint stream, int v);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void VpStreamCsD(IntPtr s, IntPtr vp, uint stream, ref uint cs);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void VpStreamRectD(IntPtr s, IntPtr vp, uint stream, int enable, ref RECT r);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int VpBltD(IntPtr s, IntPtr vp, IntPtr outView, uint frame, uint count, ref VP_STREAM st);

    /// <summary>
    /// 在顯示卡上把 BGRA 畫面縮放並轉成 NV12，CPU 只要把結果複製出來。
    /// 4K 原始畫質時 CPU 轉換一張要十幾毫秒，改用顯示卡後可以到 60fps。
    /// </summary>
    class GpuNV12 : IDisposable
    {
        static readonly Guid IID_VideoDevice = new Guid("10ec4d5b-975a-4689-b9e4-d0aac30fe333");
        static readonly Guid IID_VideoContext = new Guid("61f21c45-3c0e-4a74-9cea-67100d9ad5e4");
        IntPtr vdev, vctx, venum, vproc, inTex, inView, outTex, outView, staging;
        readonly IntPtr ctx;
        readonly int outW, outH;
        readonly CopySubD copySub; readonly MapD map; readonly UnmapD unmap;
        readonly VpBltD blt;
        VP_STREAM stream;

        /// <param name="dest">輸出畫面裡放影像的範圍（其他地方補黑）</param>
        public GpuNV12(IntPtr device, IntPtr ctx, int inW, int inH, int outW, int outH, RECT dest)
        {
            this.ctx = ctx; this.outW = outW; this.outH = outH;
            copySub = Com.F<CopySubD>(ctx, 46); map = Com.F<MapD>(ctx, 14); unmap = Com.F<UnmapD>(ctx, 15);
            try
            {
                vdev = Com.QI(device, IID_VideoDevice, "ID3D11VideoDevice");
                vctx = Com.QI(ctx, IID_VideoContext, "ID3D11VideoContext");
                var cd = new VP_CONTENT_DESC { InputFrameFormat = 0, InRateN = 60, InRateD = 1, InputWidth = (uint)inW, InputHeight = (uint)inH, OutRateN = 60, OutRateD = 1, OutputWidth = (uint)outW, OutputHeight = (uint)outH, Usage = 1 };
                Com.Check(Com.F<VpEnumD>(vdev, 10)(vdev, ref cd, out venum), "CreateVideoProcessorEnumerator");
                uint fin, fout;
                Com.Check(Com.F<VpFormatD>(venum, 8)(venum, 87, out fin), "CheckVideoProcessorFormat(BGRA)");
                Com.Check(Com.F<VpFormatD>(venum, 8)(venum, 103, out fout), "CheckVideoProcessorFormat(NV12)");
                if ((fin & 1) == 0 || (fout & 2) == 0) throw new Fail("顯示卡不支援 BGRA→NV12 轉換");
                Com.Check(Com.F<VpCreateD>(vdev, 4)(vdev, venum, 0, out vproc), "CreateVideoProcessor");

                var createTex = Com.F<CreateTexD>(device, 5);
                var id = new TEX2D_DESC { Width = (uint)inW, Height = (uint)inH, MipLevels = 1, ArraySize = 1, Format = 87, SampleCount = 1, BindFlags = 0x20 | 0x8 };
                Com.Check(createTex(device, ref id, IntPtr.Zero, out inTex), "CreateTexture2D(vp in)");
                var od = new TEX2D_DESC { Width = (uint)outW, Height = (uint)outH, MipLevels = 1, ArraySize = 1, Format = 103, SampleCount = 1, BindFlags = 0x20 };
                Com.Check(createTex(device, ref od, IntPtr.Zero, out outTex), "CreateTexture2D(vp out)");
                var sd = new TEX2D_DESC { Width = (uint)outW, Height = (uint)outH, MipLevels = 1, ArraySize = 1, Format = 103, SampleCount = 1, Usage = 3, CPUAccessFlags = 0x20000 };
                Com.Check(createTex(device, ref sd, IntPtr.Zero, out staging), "CreateTexture2D(vp staging)");

                var ivd = new VP_IN_VIEW_DESC { FourCC = 0, ViewDimension = 1 };
                Com.Check(Com.F<VpInViewD>(vdev, 8)(vdev, inTex, venum, ref ivd, out inView), "CreateVideoProcessorInputView");
                var ovd = new VP_OUT_VIEW_DESC { ViewDimension = 1 };
                Com.Check(Com.F<VpOutViewD>(vdev, 9)(vdev, outTex, venum, ref ovd, out outView), "CreateVideoProcessorOutputView");

                // 顏色：來源是全範圍 RGB；輸出 BT.601、16～235（和 CPU 轉換一樣）
                uint inCs = 0, outCs = 1u << 4;
                var full = new RECT { L = 0, T = 0, R = outW, B = outH };
                var src = new RECT { L = 0, T = 0, R = inW, B = inH };
                var black = new RGBAF { R = 0, G = 0, B = 0, A = 1 };
                Com.F<VpRectD>(vctx, 13)(vctx, vproc, 1, ref full);
                Com.F<VpBgD>(vctx, 14)(vctx, vproc, 0, ref black);
                Com.F<VpOutCsD>(vctx, 15)(vctx, vproc, ref outCs);
                Com.F<VpStreamIntD>(vctx, 27)(vctx, vproc, 0, 0); // 逐行掃描
                Com.F<VpStreamCsD>(vctx, 28)(vctx, vproc, 0, ref inCs);
                Com.F<VpStreamRectD>(vctx, 30)(vctx, vproc, 0, 1, ref src);
                Com.F<VpStreamRectD>(vctx, 31)(vctx, vproc, 0, 1, ref dest);
                Com.F<VpStreamIntD>(vctx, 37)(vctx, vproc, 0, 0); // 不要自動畫質處理（銳利化等）
                blt = Com.F<VpBltD>(vctx, 53);
                stream = new VP_STREAM { Enable = 1, InputSurface = inView };
            }
            catch { Dispose(); throw; }
        }

        /// <summary>來源材質（BGRA）→ nv12。box：只複製來源的這一塊（IntPtr.Zero＝整張）。</summary>
        public void Process(IntPtr srcTex, IntPtr box, byte[] nv12)
        {
            copySub(ctx, inTex, 0, 0, 0, 0, srcTex, 0, box);
            Com.Check(blt(vctx, vproc, outView, 0, 1, ref stream), "VideoProcessorBlt");
            copySub(ctx, staging, 0, 0, 0, 0, outTex, 0, IntPtr.Zero);
            MAPPED m;
            Com.Check(map(ctx, staging, 0, 1, 0, out m), "Map(nv12)");
            try
            {
                int pitch = (int)m.RowPitch;
                if (pitch == outW) Marshal.Copy(m.Data, nv12, 0, outW * outH * 3 / 2);
                else
                {
                    for (int y = 0; y < outH; y++) Marshal.Copy(m.Data + y * pitch, nv12, y * outW, outW);
                    IntPtr uv = m.Data + pitch * outH;
                    for (int y = 0; y < outH / 2; y++) Marshal.Copy(uv + y * pitch, nv12, outW * outH + y * outW, outW);
                }
            }
            finally { unmap(ctx, staging, 0); }
        }

        public void Dispose()
        {
            Com.Rel(ref outView); Com.Rel(ref inView); Com.Rel(ref staging); Com.Rel(ref outTex); Com.Rel(ref inTex);
            Com.Rel(ref vproc); Com.Rel(ref venum); Com.Rel(ref vctx); Com.Rel(ref vdev);
        }
    }

    // ---------------- 擷取 ----------------
    /// <summary>畫面來源：整個主螢幕（Capture）或單一視窗（WindowCapture）。</summary>
    interface ISource : IDisposable
    {
        int OutW { get; }
        int OutH { get; }
        string Describe { get; }
        /// <summary>等下一張畫面。0＝沒變化、1＝只有游標變了、2＝畫面變了（已寫進 nv12）。</summary>
        int Next(int timeoutMs, byte[] nv12);
        void DrawCursor(byte[] frame);
        /// <summary>畫面上的比例位置 → 螢幕像素座標。</summary>
        bool ToScreen(double nx, double ny, out double px, out double py);
        /// <summary>按下滑鼠或鍵盤前：把要操作的視窗拉到最前面。</summary>
        void Activate();
    }

    class Capture : ISource
    {
        const int WAIT_TIMEOUT = unchecked((int)0x887A0027);
        const int ACCESS_LOST = unchecked((int)0x887A0026);

        IntPtr factory, adapter, output, output1, device, ctx, dup, mipTex, mipSrv, staging;
        public int ScreenW, ScreenH, Left, Top;
        public int OutW { get; private set; }
        public int OutH { get; private set; }
        public string Describe { get { return "螢幕 " + ScreenW + "x" + ScreenH + (gpu != null ? "（顯示卡轉換）" : ""); } }
        /// <summary>可以用顯示卡縮放和轉換顏色（參數 cpuconv 可以關掉，用來比較）</summary>
        public static bool AllowGpu = true;
        public static long ConvTicks, ConvCount; // 測試用：轉換花的時間
        GpuNV12 gpu;
        int level, levelW, levelH;
        readonly int maxSize, monitor;

        // 游標
        public int CurX, CurY;
        public bool CurVisible;
        public byte[] CurBgra; public int CurW, CurH, HotX, HotY;
        byte[] shapeBuf = new byte[0];

        AcquireD acquire; NoArgD releaseFrame; ShapeD shape;
        MapD map; UnmapD unmap; CopySubD copySub; GenMipsD genMips;

        /// <param name="monitor">第幾個螢幕（Monitors() 的順序）；-1＝主螢幕</param>
        public Capture(int maxSize, int monitor = -1)
        {
            this.maxSize = maxSize;
            this.monitor = monitor;
            Open();
        }

        /// <summary>所有螢幕：JSON [{ index, name, width, height, left, top, primary }]。</summary>
        // 螢幕更新率（Hz）：高畫質用來決定每秒幾張
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DEVMODE
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
            public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
            public int dmFields, dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
            public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
            public short dmLogPixels;
            public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
            public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
        }
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE dm);
        static int RefreshRate(string device)
        {
            try
            {
                var dm = new DEVMODE();
                dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                if (EnumDisplaySettings(device, -1, ref dm) && dm.dmDisplayFrequency > 1) return dm.dmDisplayFrequency;
            }
            catch { }
            return 60;
        }

        public static string Monitors()
        {
            IntPtr f;
            Guid iid = G.IDXGIFactory1;
            Com.Check(Native.CreateDXGIFactory1(ref iid, out f), "CreateDXGIFactory1");
            var sb = new StringBuilder("[");
            int idx = 0;
            try
            {
                var enumAdapters = Com.F<EnumD>(f, 12);
                for (uint a = 0; ; a++)
                {
                    IntPtr ad;
                    if (enumAdapters(f, a, out ad) < 0) break;
                    var enumOutputs = Com.F<EnumD>(ad, 7);
                    for (uint o = 0; ; o++)
                    {
                        IntPtr op;
                        if (enumOutputs(ad, o, out op) < 0) break;
                        OUTPUT_DESC d;
                        Com.F<OutDescD>(op, 7)(op, out d);
                        Marshal.Release(op);
                        if (d.Attached == 0) continue;
                        bool primary = d.Coords.L <= 0 && d.Coords.T <= 0 && d.Coords.R > 0 && d.Coords.B > 0;
                        if (idx > 0) sb.Append(',');
                        sb.Append("{\"index\":").Append(idx).Append(",\"name\":").Append(WindowCapture.Json((d.Name ?? "").Replace(@"\\.\", "")))
                          .Append(",\"width\":").Append(d.Coords.R - d.Coords.L).Append(",\"height\":").Append(d.Coords.B - d.Coords.T)
                          .Append(",\"left\":").Append(d.Coords.L).Append(",\"top\":").Append(d.Coords.T)
                          .Append(",\"primary\":").Append(primary ? "true" : "false")
                          .Append(",\"hz\":").Append(RefreshRate(d.Name)).Append('}');
                        idx++;
                    }
                    Marshal.Release(ad);
                }
            }
            finally { Marshal.Release(f); }
            return sb.Append(']').ToString();
        }

        void Open()
        {
            Guid iid = G.IDXGIFactory1;
            Com.Check(Native.CreateDXGIFactory1(ref iid, out factory), "CreateDXGIFactory1");
            // 找主螢幕（桌面座標包含 0,0 的那個），或指定的第幾個螢幕（只算有接上的）
            var enumAdapters = Com.F<EnumD>(factory, 12);
            int idx = 0;
            for (uint a = 0; output == IntPtr.Zero; a++)
            {
                IntPtr ad;
                if (enumAdapters(factory, a, out ad) < 0) break;
                var enumOutputs = Com.F<EnumD>(ad, 7);
                for (uint o = 0; ; o++)
                {
                    IntPtr op;
                    if (enumOutputs(ad, o, out op) < 0) break;
                    OUTPUT_DESC d;
                    Com.F<OutDescD>(op, 7)(op, out d);
                    bool match = d.Attached != 0 && (monitor < 0
                        ? d.Coords.L <= 0 && d.Coords.T <= 0 && d.Coords.R > 0 && d.Coords.B > 0
                        : idx == monitor);
                    if (d.Attached != 0) idx++;
                    if (match)
                    {
                        adapter = ad; output = op;
                        Left = d.Coords.L; Top = d.Coords.T;
                        ScreenW = d.Coords.R - d.Coords.L; ScreenH = d.Coords.B - d.Coords.T;
                        break;
                    }
                    Marshal.Release(op);
                }
                if (output == IntPtr.Zero) Marshal.Release(ad);
            }
            if (output == IntPtr.Zero) throw new Fail(monitor < 0 ? "找不到主螢幕" : "找不到這個螢幕（可能已經拔掉）");
            output1 = Com.QI(output, G.IDXGIOutput1, "IDXGIOutput1");

            int lvl;
            // D3D_DRIVER_TYPE_UNKNOWN（指定顯示卡時必須用這個）、BGRA 支援
            // BGRA 支援＋影像處理（顯示卡顏色轉換要用）；舊顯示卡不支援影像處理就只開 BGRA
            if (Native.D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x820, IntPtr.Zero, 0, 7, out device, out lvl, out ctx) < 0)
                Com.Check(Native.D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out lvl, out ctx), "D3D11CreateDevice");
            map = Com.F<MapD>(ctx, 14);
            unmap = Com.F<UnmapD>(ctx, 15);
            copySub = Com.F<CopySubD>(ctx, 46);
            genMips = Com.F<GenMipsD>(ctx, 54);

            // 輸出大小：長邊不超過 maxSize，維持比例，寬高都是偶數
            double scale = 1;
            int longEdge = Math.Max(ScreenW, ScreenH);
            if (maxSize > 0 && longEdge > maxSize) scale = (double)maxSize / longEdge;
            OutW = Math.Max(2, (int)Math.Round(ScreenW * scale) & ~1);
            OutH = Math.Max(2, (int)Math.Round(ScreenH * scale) & ~1);

            if (AllowGpu)
            {
                try { gpu = new GpuNV12(device, ctx, ScreenW, ScreenH, OutW, OutH, new RECT { L = 0, T = 0, R = OutW, B = OutH }); }
                catch (Exception e) { gpu = null; Program.Info("顯示卡顏色轉換無法使用，改用 CPU：" + e.Message); }
            }

            // 顯示卡先用 mipmap 縮到「剛好不小於輸出大小」的那一層，剩下的由 CPU 縮
            level = 0;
            while ((ScreenW >> (level + 1)) >= OutW && (ScreenH >> (level + 1)) >= OutH) level++;
            levelW = Math.Max(1, ScreenW >> level); levelH = Math.Max(1, ScreenH >> level);

            var createTex = Com.F<CreateTexD>(device, 5);
            if (level > 0)
            {
                var md = new TEX2D_DESC { Width = (uint)ScreenW, Height = (uint)ScreenH, MipLevels = (uint)(level + 1), ArraySize = 1, Format = 87, SampleCount = 1, Usage = 0, BindFlags = 0x20 | 0x8, MiscFlags = 0x1 };
                Com.Check(createTex(device, ref md, IntPtr.Zero, out mipTex), "CreateTexture2D(mip)");
                Com.Check(Com.F<CreateSrvD>(device, 7)(device, mipTex, IntPtr.Zero, out mipSrv), "CreateShaderResourceView");
            }
            var sd = new TEX2D_DESC { Width = (uint)levelW, Height = (uint)levelH, MipLevels = 1, ArraySize = 1, Format = 87, SampleCount = 1, Usage = 3, CPUAccessFlags = 0x20000 };
            Com.Check(createTex(device, ref sd, IntPtr.Zero, out staging), "CreateTexture2D(staging)");
            OpenDup();
        }

        void OpenDup()
        {
            Com.Rel(ref dup);
            Com.Check(Com.F<DupD>(output1, 22)(output1, device, out dup), "DuplicateOutput");
            acquire = Com.F<AcquireD>(dup, 8);
            shape = Com.F<ShapeD>(dup, 11);
            releaseFrame = Com.F<NoArgD>(dup, 14);
        }

        /// <summary>等下一張畫面。回傳：0＝沒變化、1＝只有游標變了、2＝畫面變了（已寫進 nv12）。</summary>
        public int Next(int timeoutMs, byte[] nv12)
        {
            if (dup == IntPtr.Zero)
            {
                try { OpenDup(); }
                catch { Thread.Sleep(Math.Min(timeoutMs, 500)); return 0; }
            }
            FRAME_INFO fi;
            IntPtr res;
            int hr = acquire(dup, (uint)timeoutMs, out fi, out res);
            if (hr == WAIT_TIMEOUT) return 0;
            if (hr == ACCESS_LOST || hr < 0)
            {
                // 解析度改變、切到 UAC 畫面、鎖定畫面等：重新開始擷取
                Com.Rel(ref dup);
                if (hr != ACCESS_LOST) Thread.Sleep(200);
                CheckSize();
                return 0;
            }
            int result = 0;
            long t0 = Stopwatch.GetTimestamp();
            try
            {
                if (fi.LastMouseUpdateTime != 0)
                {
                    CurVisible = fi.PointerVisible != 0;
                    CurX = fi.PointerPos.X; CurY = fi.PointerPos.Y;
                    result = 1;
                }
                if (fi.PointerShapeBufferSize > 0) ReadShape(fi.PointerShapeBufferSize);
                if (fi.LastPresentTime != 0 && fi.AccumulatedFrames > 0)
                {
                    IntPtr tex = Com.QI(res, G.ID3D11Texture2D, "ID3D11Texture2D");
                    try
                    {
                        if (gpu != null)
                        {
                            try { gpu.Process(tex, IntPtr.Zero, nv12); result = 3; }
                            catch (Exception e) { gpu.Dispose(); gpu = null; Program.Info("顯示卡顏色轉換失敗，改用 CPU：" + e.Message); }
                        }
                        if (result == 3) { }
                        else if (level == 0) copySub(ctx, staging, 0, 0, 0, 0, tex, 0, IntPtr.Zero);
                        else
                        {
                            copySub(ctx, mipTex, 0, 0, 0, 0, tex, 0, IntPtr.Zero);
                            genMips(ctx, mipSrv);
                            copySub(ctx, staging, 0, 0, 0, 0, mipTex, (uint)level, IntPtr.Zero);
                        }
                    }
                    finally { Marshal.Release(tex); }
                    if (result == 3) { ConvTicks += Stopwatch.GetTimestamp() - t0; ConvCount++; return 2; }
                    result = 2;
                }
            }
            finally
            {
                Marshal.Release(res);
                releaseFrame(dup);
            }
            if (result == 2)
            {
                MAPPED m;
                Com.Check(map(ctx, staging, 0, 1, 0, out m), "Map");
                try { Convert.ToNV12(m.Data, (int)m.RowPitch, levelW, levelH, nv12, OutW, OutH); }
                finally { unmap(ctx, staging, 0); }
                ConvTicks += Stopwatch.GetTimestamp() - t0; ConvCount++;
            }
            return result;
        }

        public void DrawCursor(byte[] frame) { Convert.DrawCursor(frame, OutW, OutH, this); }

        public bool ToScreen(double nx, double ny, out double px, out double py)
        {
            px = Left + nx * (ScreenW - 1); py = Top + ny * (ScreenH - 1);
            return true;
        }

        public void Activate() { }

        void CheckSize()
        {
            OUTPUT_DESC d;
            Com.F<OutDescD>(output, 7)(output, out d);
            if (d.Coords.R - d.Coords.L != ScreenW || d.Coords.B - d.Coords.T != ScreenH)
                throw new Fail("螢幕解析度改變了");
        }

        void ReadShape(uint size)
        {
            if (shapeBuf.Length < size) shapeBuf = new byte[size];
            var h = GCHandle.Alloc(shapeBuf, GCHandleType.Pinned);
            try
            {
                uint req; SHAPE_INFO si;
                if (shape(dup, (uint)shapeBuf.Length, h.AddrOfPinnedObject(), out req, out si) < 0) return;
                HotX = si.HotSpot.X; HotY = si.HotSpot.Y;
                int w = (int)si.Width, hgt = (int)si.Height, pitch = (int)si.Pitch;
                if (si.Type == 1) hgt /= 2; // 單色游標：上半是 AND 遮罩、下半是 XOR
                var bgra = new byte[w * hgt * 4];
                for (int y = 0; y < hgt; y++)
                    for (int x = 0; x < w; x++)
                    {
                        int o = (y * w + x) * 4;
                        if (si.Type == 1)
                        {
                            int bit = 0x80 >> (x & 7);
                            bool and = (shapeBuf[y * pitch + x / 8] & bit) != 0;
                            bool xor = (shapeBuf[(y + hgt) * pitch + x / 8] & bit) != 0;
                            if (and && !xor) continue; // 透明
                            byte c = (byte)(!and && xor ? 255 : 0); // 白；反相的部分畫成黑色
                            bgra[o] = bgra[o + 1] = bgra[o + 2] = c; bgra[o + 3] = 255;
                        }
                        else
                        {
                            int s = y * pitch + x * 4;
                            byte a = shapeBuf[s + 3];
                            if (si.Type == 4) // 有遮罩的彩色游標：alpha 0＝直接顯示，0xFF＝和畫面 XOR（這裡只畫非黑色的點）
                            {
                                bool show = a == 0 || (shapeBuf[s] | shapeBuf[s + 1] | shapeBuf[s + 2]) != 0;
                                if (!show) continue;
                                a = 255;
                            }
                            bgra[o] = shapeBuf[s]; bgra[o + 1] = shapeBuf[s + 1]; bgra[o + 2] = shapeBuf[s + 2]; bgra[o + 3] = a;
                        }
                    }
                CurBgra = bgra; CurW = w; CurH = hgt;
            }
            finally { h.Free(); }
        }

        public void Dispose()
        {
            if (gpu != null) { gpu.Dispose(); gpu = null; }
            Com.Rel(ref dup); Com.Rel(ref staging); Com.Rel(ref mipSrv); Com.Rel(ref mipTex);
            Com.Rel(ref ctx); Com.Rel(ref device); Com.Rel(ref output1); Com.Rel(ref output);
            Com.Rel(ref adapter); Com.Rel(ref factory);
        }
    }

    // ---------------- 單一視窗（Windows Graphics Capture）----------------
    // 視窗被其他視窗擋住也擷取得到；視窗大小改變時，輸出大小不變，等比例縮放、上下或左右補黑邊。
    class WindowCapture : ISource
    {
        readonly IntPtr hwnd;
        IntPtr device, ctx, rtDevice, item, pool, session, mipTex, mipSrv, staging, box;
        int poolW, poolH, cw, ch, rw, rh, ox, oy, level, levelW, levelH;
        byte[] tmp;
        bool clear = true;
        public int OutW { get; private set; }
        public int OutH { get; private set; }
        public string Describe { get { return "視窗 " + poolW + "x" + poolH + (Capture.AllowGpu ? "（顯示卡轉換）" : ""); } }
        GpuNV12 gpu;

        MapD map; UnmapD unmap; CopySubD copySub; GenMipsD genMips; OutPtrD tryNext; PoolRecreateD recreate;

        static IntPtr Factory(string cls, Guid iid)
        {
            IntPtr hs, f;
            Com.Check(Native.WindowsCreateString(cls, cls.Length, out hs), "WindowsCreateString");
            try { Com.Check(Native.RoGetActivationFactory(hs, ref iid, out f), "RoGetActivationFactory(" + cls + ")"); }
            finally { Native.WindowsDeleteString(hs); }
            return f;
        }

        static long Pack(int w, int h) { return ((long)h << 32) | (uint)w; }

        public WindowCapture(IntPtr hwnd, int maxSize)
        {
            this.hwnd = hwnd;
            if (!Native.IsWindow(hwnd)) throw new Fail("找不到這個視窗（可能已經關閉）");
            if (Native.IsIconic(hwnd)) { Native.ShowWindow(hwnd, 9); Thread.Sleep(400); } // 縮到最小的視窗沒有畫面：先還原
            Native.RoInitialize(1);

            int lvl;
            if (Native.D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x820, IntPtr.Zero, 0, 7, out device, out lvl, out ctx) < 0)
                Com.Check(Native.D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out lvl, out ctx), "D3D11CreateDevice");
            map = Com.F<MapD>(ctx, 14);
            unmap = Com.F<UnmapD>(ctx, 15);
            copySub = Com.F<CopySubD>(ctx, 46);
            genMips = Com.F<GenMipsD>(ctx, 54);

            IntPtr dxgi = Com.QI(device, G.IDXGIDevice, "IDXGIDevice"), insp;
            try { Com.Check(Native.CreateDirect3D11DeviceFromDXGIDevice(dxgi, out insp), "CreateDirect3D11DeviceFromDXGIDevice"); }
            finally { Marshal.Release(dxgi); }
            try { rtDevice = Com.QI(insp, G.IDirect3DDevice, "IDirect3DDevice"); } finally { Marshal.Release(insp); }

            IntPtr interop = Factory("Windows.Graphics.Capture.GraphicsCaptureItem", G.IGraphicsCaptureItemInterop);
            try
            {
                Guid iid = G.IGraphicsCaptureItem;
                Com.Check(Com.F<ForWindowD>(interop, 3)(interop, hwnd, ref iid, out item), "擷取這個視窗");
            }
            finally { Marshal.Release(interop); }
            SIZEI sz;
            Com.Check(Com.F<SizeD>(item, 7)(item, out sz), "視窗大小");
            poolW = Math.Max(2, sz.W); poolH = Math.Max(2, sz.H);

            IntPtr statics = Factory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", G.IFramePoolStatics2);
            try { Com.Check(Com.F<PoolCreateD>(statics, 6)(statics, rtDevice, 87, 2, Pack(poolW, poolH), out pool), "CreateFreeThreaded"); }
            finally { Marshal.Release(statics); }
            recreate = Com.F<PoolRecreateD>(pool, 6);
            tryNext = Com.F<OutPtrD>(pool, 7);
            Com.Check(Com.F<SessionD>(pool, 10)(pool, item, out session), "CreateCaptureSession");
            // Windows 11 會在被擷取的視窗加黃框；能關就關（舊版 Windows 沒有這個設定）
            try { IntPtr s3 = Com.QI(session, G.IGraphicsCaptureSession3, "Session3"); Com.F<PutBoolD>(s3, 7)(s3, 0); Marshal.Release(s3); } catch { }
            Com.Check(Com.F<NoArgD>(session, 6)(session), "StartCapture");

            double scale = 1;
            int edge = Math.Max(poolW, poolH);
            if (maxSize > 0 && edge > maxSize) scale = (double)maxSize / edge;
            OutW = Math.Max(64, (int)Math.Round(poolW * scale) & ~1);
            OutH = Math.Max(64, (int)Math.Round(poolH * scale) & ~1);
            box = Marshal.AllocHGlobal(24);
        }

        void Setup(int w, int h)
        {
            cw = w; ch = h;
            double s = Math.Min((double)OutW / w, (double)OutH / h);
            rw = Math.Min(OutW, Math.Max(2, (int)(w * s) & ~1));
            rh = Math.Min(OutH, Math.Max(2, (int)(h * s) & ~1));
            ox = ((OutW - rw) / 2) & ~1; oy = ((OutH - rh) / 2) & ~1;
            level = 0;
            while ((cw >> (level + 1)) >= rw && (ch >> (level + 1)) >= rh) level++;
            levelW = Math.Max(1, cw >> level); levelH = Math.Max(1, ch >> level);
            Com.Rel(ref staging); Com.Rel(ref mipSrv); Com.Rel(ref mipTex);
            var createTex = Com.F<CreateTexD>(device, 5);
            if (level > 0)
            {
                var md = new TEX2D_DESC { Width = (uint)cw, Height = (uint)ch, MipLevels = (uint)(level + 1), ArraySize = 1, Format = 87, SampleCount = 1, BindFlags = 0x20 | 0x8, MiscFlags = 0x1 };
                Com.Check(createTex(device, ref md, IntPtr.Zero, out mipTex), "CreateTexture2D(mip)");
                Com.Check(Com.F<CreateSrvD>(device, 7)(device, mipTex, IntPtr.Zero, out mipSrv), "CreateShaderResourceView");
            }
            var sd = new TEX2D_DESC { Width = (uint)levelW, Height = (uint)levelH, MipLevels = 1, ArraySize = 1, Format = 87, SampleCount = 1, Usage = 3, CPUAccessFlags = 0x20000 };
            Com.Check(createTex(device, ref sd, IntPtr.Zero, out staging), "CreateTexture2D(staging)");
            tmp = new byte[rw * rh * 3 / 2];
            clear = true;
            if (gpu != null) { gpu.Dispose(); gpu = null; }
            if (Capture.AllowGpu)
            {
                try { gpu = new GpuNV12(device, ctx, w, h, OutW, OutH, new RECT { L = ox, T = oy, R = ox + rw, B = oy + rh }); }
                catch (Exception e) { gpu = null; Program.Info("顯示卡顏色轉換無法使用，改用 CPU：" + e.Message); }
            }
        }

        static void CloseFrame(IntPtr f)
        {
            try { IntPtr c = Com.QI(f, G.IClosable, "IClosable"); Com.F<NoArgD>(c, 6)(c); Marshal.Release(c); } catch { }
            Marshal.Release(f);
        }

        public int Next(int timeoutMs, byte[] nv12)
        {
            var sw = Stopwatch.StartNew();
            IntPtr frame = IntPtr.Zero;
            while (true)
            {
                IntPtr f;
                if (tryNext(pool, out f) >= 0 && f != IntPtr.Zero)
                {
                    if (frame != IntPtr.Zero) CloseFrame(frame); // 只要最新的一張
                    frame = f;
                    continue;
                }
                if (frame != IntPtr.Zero) break;
                if (!Native.IsWindow(hwnd)) throw new Fail("視窗已經關閉");
                if (sw.ElapsedMilliseconds >= timeoutMs) return 0;
                Thread.Sleep(2);
            }
            bool gpuDone = false;
            try
            {
                SIZEI cs;
                Com.Check(Com.F<SizeD>(frame, 8)(frame, out cs), "ContentSize");
                int w = Math.Max(2, cs.W), h = Math.Max(2, cs.H);
                if (w != poolW || h != poolH)
                {
                    poolW = w; poolH = h;
                    recreate(pool, rtDevice, 87, 2, Pack(w, h));
                }
                if (w != cw || h != ch) Setup(w, h);
                IntPtr surf;
                Com.Check(Com.F<OutPtrD>(frame, 6)(frame, out surf), "Surface");
                try
                {
                    IntPtr acc = Com.QI(surf, G.IDxgiInterfaceAccess, "IDirect3DDxgiInterfaceAccess"), tex;
                    try { Guid t = G.ID3D11Texture2D; Com.Check(Com.F<GetIfaceD>(acc, 3)(acc, ref t, out tex), "GetInterface"); }
                    finally { Marshal.Release(acc); }
                    try
                    {
                        TEX2D_DESC td;
                        Com.F<TexDescD>(tex, 10)(tex, out td);
                        int[] b = { 0, 0, 0, (int)Math.Min((uint)cw, td.Width), (int)Math.Min((uint)ch, td.Height), 1 };
                        Marshal.Copy(b, 0, box, 6);
                        if (gpu != null)
                        {
                            try { gpu.Process(tex, box, nv12); gpuDone = true; }
                            catch (Exception e) { gpu.Dispose(); gpu = null; Program.Info("顯示卡顏色轉換失敗，改用 CPU：" + e.Message); }
                        }
                        if (gpuDone) { }
                        else if (level == 0) copySub(ctx, staging, 0, 0, 0, 0, tex, 0, box);
                        else
                        {
                            copySub(ctx, mipTex, 0, 0, 0, 0, tex, 0, box);
                            genMips(ctx, mipSrv);
                            copySub(ctx, staging, 0, 0, 0, 0, mipTex, (uint)level, IntPtr.Zero);
                        }
                    }
                    finally { Marshal.Release(tex); }
                }
                finally { Marshal.Release(surf); }
            }
            finally { CloseFrame(frame); }
            if (gpuDone) return 2;

            MAPPED m;
            Com.Check(map(ctx, staging, 0, 1, 0, out m), "Map");
            try { Convert.ToNV12(m.Data, (int)m.RowPitch, levelW, levelH, tmp, rw, rh); }
            finally { unmap(ctx, staging, 0); }
            if (clear)
            {
                for (int i = 0; i < OutW * OutH; i++) nv12[i] = 16;
                for (int i = OutW * OutH; i < nv12.Length; i++) nv12[i] = 128;
                clear = false;
            }
            for (int y = 0; y < rh; y++) Buffer.BlockCopy(tmp, y * rw, nv12, (oy + y) * OutW + ox, rw);
            for (int y = 0; y < rh / 2; y++) Buffer.BlockCopy(tmp, rw * rh + y * rw, nv12, OutW * OutH + (oy / 2 + y) * OutW + ox, rw);
            return 2;
        }

        public void DrawCursor(byte[] frame) { } // 視窗擷取自己會畫游標

        public bool ToScreen(double nx, double ny, out double px, out double py)
        {
            px = py = 0;
            if (rw == 0) return false;
            double fx = Math.Max(0, Math.Min(1, (nx * OutW - ox) / rw));
            double fy = Math.Max(0, Math.Min(1, (ny * OutH - oy) / rh));
            RECT r;
            if (Native.DwmGetWindowAttribute(hwnd, 9, out r, 16) != 0 && !Native.GetWindowRect(hwnd, out r)) return false;
            px = r.L + fx * Math.Max(0, r.R - r.L - 1);
            py = r.T + fy * Math.Max(0, r.B - r.T - 1);
            return true;
        }

        public void Activate()
        {
            if (Native.GetForegroundWindow() == hwnd) return;
            if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9);
            if (Native.SetForegroundWindow(hwnd)) return;
            // Windows 不讓背景程式搶前景：先按一下 Alt 再試
            Input.Key(0x12, false); Input.Key(0x12, true);
            Native.SetForegroundWindow(hwnd);
        }

        public void Dispose()
        {
            if (session != IntPtr.Zero) { try { IntPtr c = Com.QI(session, G.IClosable, "IClosable"); Com.F<NoArgD>(c, 6)(c); Marshal.Release(c); } catch { } }
            if (pool != IntPtr.Zero) { try { IntPtr c = Com.QI(pool, G.IClosable, "IClosable"); Com.F<NoArgD>(c, 6)(c); Marshal.Release(c); } catch { } }
            Com.Rel(ref session); Com.Rel(ref pool); Com.Rel(ref item); Com.Rel(ref rtDevice);
            if (gpu != null) { gpu.Dispose(); gpu = null; }
            Com.Rel(ref staging); Com.Rel(ref mipSrv); Com.Rel(ref mipTex); Com.Rel(ref ctx); Com.Rel(ref device);
            if (box != IntPtr.Zero) { Marshal.FreeHGlobal(box); box = IntPtr.Zero; }
        }

        // ---------- 視窗清單 ----------
        public static string Json(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        public static string ProcessName(uint pid)
        {
            IntPtr p = Native.OpenProcess(0x1000, false, pid);
            if (p == IntPtr.Zero) return "";
            try
            {
                var sb = new StringBuilder(1024); int n = sb.Capacity;
                return Native.QueryFullProcessImageName(p, 0, sb, ref n) ? Path.GetFileName(sb.ToString()) : "";
            }
            finally { Native.CloseHandle(p); }
        }

        public static string List()
        {
            uint self = (uint)Process.GetCurrentProcess().Id;
            var items = new List<string>();
            Native.EnumWindows((h, l) =>
            {
                if (!Native.IsWindowVisible(h) || Native.GetWindow(h, 4) != IntPtr.Zero) return true; // 隱藏、有擁有者（對話框）
                long ex = Native.GetWindowLongPtr(h, -20).ToInt64();
                if ((ex & 0x80) != 0) return true; // 工具視窗
                int cloaked;
                if (Native.DwmGetInt(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // 其他虛擬桌面、UWP 背景
                var title = new StringBuilder(512);
                Native.GetWindowText(h, title, title.Capacity);
                if (title.Length == 0) return true;
                var cls = new StringBuilder(256);
                Native.GetClassName(h, cls, cls.Capacity);
                string c = cls.ToString();
                if (c == "Progman" || c == "WorkerW" || c == "Shell_TrayWnd") return true;
                RECT r;
                if (Native.DwmGetWindowAttribute(h, 9, out r, 16) != 0) Native.GetWindowRect(h, out r);
                bool min = Native.IsIconic(h);
                if (!min && (r.R - r.L < 120 || r.B - r.T < 80)) return true;
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                if (pid == self) return true;
                items.Add("{\"id\":\"" + h.ToInt64() + "\",\"title\":" + Json(title.ToString()) + ",\"exe\":" + Json(ProcessName(pid)) +
                    ",\"width\":" + (r.R - r.L) + ",\"height\":" + (r.B - r.T) + ",\"minimized\":" + (min ? "true" : "false") +
                    ",\"elevated\":" + (Program.ProcessElevated(pid) ? "true" : "false") + "}");
                return true;
            }, IntPtr.Zero);
            return "[" + string.Join(",", items) + "]";
        }
    }

    // ---------------- 聲音（WASAPI loopback：錄下這台電腦正在播放的聲音）----------------
    // 轉成 48kHz、立體聲、16 位元，每 20ms（960 個取樣）一包交給 Easy2Link 編成 Opus。
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int DefaultEndpointD(IntPtr s, int flow, int role, out IntPtr dev);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ActivateDevD(IntPtr s, ref Guid iid, uint ctx, IntPtr p, out IntPtr o);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AcInitD(IntPtr s, int mode, uint flags, long buffer, long period, IntPtr fmt, IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetMixD(IntPtr s, out IntPtr fmt);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ServiceD(IntPtr s, ref Guid iid, out IntPtr o);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CapGetD(IntPtr s, out IntPtr data, out uint frames, out uint flags, out ulong pos, out ulong qpc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CapRelD(IntPtr s, uint frames);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CapNextD(IntPtr s, out uint frames);

    static class AudioNative
    {
        [DllImport("ole32.dll")] public static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint ctx, ref Guid iid, out IntPtr o);
        public static readonly Guid CLSID_MMDeviceEnumerator = new Guid("bcde0395-e52f-467c-8e3d-c4579291692e");
        public static readonly Guid IMMDeviceEnumerator = new Guid("a95664d2-9614-4f35-a746-de8db63617e6");
        public static readonly Guid IAudioClient = new Guid("1cb9ad4c-dbfa-4c32-b178-c2f568a703b2");
        public static readonly Guid IAudioCaptureClient = new Guid("c8adbd64-e71e-48a0-a4de-185c395cd317");
        public static readonly Guid SubFloat = new Guid("00000003-0000-0010-8000-00aa00389b71");
    }

    // 只錄某個程式的聲音（Windows 10 2004 以後的 process loopback）
    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceAsyncOperation { [PreserveSig] int GetActivateResult(out int hr, out IntPtr iface); }
    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceCompletionHandler { [PreserveSig] int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op); }
    [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject { }

    class ActivateHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public int Hr = -1;
        public IntPtr Client;
        public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op)
        {
            try { int hr; IntPtr c; op.GetActivateResult(out hr, out c); Hr = hr; Client = c; }
            catch (Exception e) { Hr = Marshal.GetHRForException(e); }
            Done.Set();
            return 0;
        }
    }

    static unsafe class AudioLoop
    {
        const int OUT_RATE = 48000, FRAME = 960;
        public static Action<byte[]> OnPacket;
        /// <summary>只錄這個程式（和它的子程式）的聲音；0＝整台電腦</summary>
        public static uint ProcessId;

        [DllImport("Mmdevapi.dll", CharSet = CharSet.Unicode)]
        static extern int ActivateAudioInterfaceAsync(string path, ref Guid riid, IntPtr prop, IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation op);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetEventD(IntPtr s, IntPtr h);

        static IntPtr ProcessClient(uint pid)
        {
            // AUDIOCLIENT_ACTIVATION_PARAMS：類型 1（process loopback）、程式代碼、0＝包含子程式
            IntPtr prm = Marshal.AllocHGlobal(12), prop = Marshal.AllocHGlobal(24);
            try
            {
                Marshal.WriteInt32(prm, 0, 1); Marshal.WriteInt32(prm, 4, (int)pid); Marshal.WriteInt32(prm, 8, 0);
                for (int i = 0; i < 24; i += 4) Marshal.WriteInt32(prop, i, 0);
                Marshal.WriteInt16(prop, 0, 65); // VT_BLOB
                Marshal.WriteInt32(prop, 8, 12);
                Marshal.WriteIntPtr(prop, 16, prm);
                var h = new ActivateHandler();
                Guid ac = AudioNative.IAudioClient;
                IActivateAudioInterfaceAsyncOperation op;
                Com.Check(ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref ac, prop, h, out op), "ActivateAudioInterfaceAsync");
                if (!h.Done.WaitOne(5000)) throw new Fail("錄製程式聲音沒有回應");
                Com.Check(h.Hr, "錄製程式聲音");
                GC.KeepAlive(op);
                return h.Client;
            }
            finally { Marshal.FreeHGlobal(prm); Marshal.FreeHGlobal(prop); }
        }

        public static void Start()
        {
            var t = new Thread(() =>
            {
                Native.CoInitializeEx(IntPtr.Zero, 0);
                while (true)
                {
                    try { Run(); }
                    catch (Exception e)
                    {
                        Console.Error.WriteLine("聲音：" + e.Message);
                        if (ProcessId != 0)
                        {
                            // 舊版 Windows（2004 以前）不支援只錄一個程式。不改錄整台電腦：
                            // 視窗可能是分享給朋友的，不能讓對方聽到電腦上其他程式的聲音
                            Program.Info("這台電腦的 Windows 不支援只錄單一視窗的聲音（要 Windows 10 2004 以後），這個視窗不傳聲音：" + e.Message);
                            return;
                        }
                    }
                    Thread.Sleep(2000); // 沒有喇叭、換了預設輸出裝置等：等一下重來
                }
            }) { IsBackground = true, Name = "audio" };
            t.Start();
        }

        static void Run()
        {
            IntPtr en = IntPtr.Zero, dev = IntPtr.Zero, client = IntPtr.Zero, cap = IntPtr.Zero, fmt = IntPtr.Zero;
            AutoResetEvent ready = null;
            try
            {
                if (ProcessId != 0) { RunProcess(ref client, ref fmt, out ready); }
                else {
                Guid clsid = AudioNative.CLSID_MMDeviceEnumerator, iid = AudioNative.IMMDeviceEnumerator;
                Com.Check(AudioNative.CoCreateInstance(ref clsid, IntPtr.Zero, 0x17, ref iid, out en), "MMDeviceEnumerator");
                Com.Check(Com.F<DefaultEndpointD>(en, 4)(en, 0, 0, out dev), "預設的播放裝置");
                Guid ac = AudioNative.IAudioClient;
                Com.Check(Com.F<ActivateDevD>(dev, 3)(dev, ref ac, 0x17, IntPtr.Zero, out client), "IAudioClient");
                Com.Check(Com.F<GetMixD>(client, 8)(client, out fmt), "GetMixFormat");
                {
                    int b0 = Marshal.ReadInt16(fmt, 14);
                    if (b0 != 16 && b0 != 32) throw new Fail("不支援的聲音格式（" + b0 + " 位元）");
                }
                // 共用模式 + LOOPBACK：錄下送到喇叭的聲音；緩衝 100ms
                Com.Check(Com.F<AcInitD>(client, 3)(client, 0, 0x00020000, 1000000, 0, fmt, IntPtr.Zero), "IAudioClient.Initialize");
                }
                int tag = Marshal.ReadInt16(fmt, 0), ch = Marshal.ReadInt16(fmt, 2), rate = Marshal.ReadInt32(fmt, 4);
                int align = Marshal.ReadInt16(fmt, 12), bits = Marshal.ReadInt16(fmt, 14);
                bool isFloat = tag == 3;
                if (tag == unchecked((short)0xFFFE))
                {
                    var sub = new byte[16];
                    Marshal.Copy(fmt + 24, sub, 0, 16);
                    isFloat = new Guid(sub) == AudioNative.SubFloat;
                }
                Guid cc = AudioNative.IAudioCaptureClient;
                Com.Check(Com.F<ServiceD>(client, 14)(client, ref cc, out cap), "IAudioCaptureClient");
                var getBuf = Com.F<CapGetD>(cap, 3);
                var relBuf = Com.F<CapRelD>(cap, 4);
                var next = Com.F<CapNextD>(cap, 5);
                Com.Check(Com.F<NoArgD>(client, 10)(client), "IAudioClient.Start");

                var outBuf = new short[FRAME * 2];
                int outN = 0;
                double step = (double)rate / OUT_RATE, pos = 0; // 重新取樣（線性內插）
                float prevL = 0, prevR = 0;
                while (true)
                {
                    uint n;
                    Com.Check(next(cap, out n), "GetNextPacketSize");
                    if (n == 0) { if (ready != null) ready.WaitOne(20); else Thread.Sleep(5); continue; }
                    IntPtr data; uint frames, flags; ulong p1, p2;
                    Com.Check(getBuf(cap, out data, out frames, out flags, out p1, out p2), "GetBuffer");
                    try
                    {
                        bool silent = (flags & 0x2) != 0;
                        byte* b = (byte*)data;
                        for (int i = 0; i < frames; i++)
                        {
                            float l = 0, r = 0;
                            if (!silent)
                            {
                                byte* f = b + i * align;
                                if (isFloat) { l = ((float*)f)[0]; r = ch > 1 ? ((float*)f)[1] : l; }
                                else if (bits == 16) { l = ((short*)f)[0] / 32768f; r = ch > 1 ? ((short*)f)[1] / 32768f : l; }
                                else { l = ((int*)f)[0] / 2147483648f; r = ch > 1 ? ((int*)f)[1] / 2147483648f : l; }
                            }
                            // 輸出取樣落在 prev 和這一點之間的，都內插出來
                            while (pos <= 1)
                            {
                                float a = (float)pos;
                                outBuf[outN * 2] = Clip(prevL + (l - prevL) * a);
                                outBuf[outN * 2 + 1] = Clip(prevR + (r - prevR) * a);
                                pos += step;
                                if (++outN == FRAME)
                                {
                                    var pkt = new byte[FRAME * 4];
                                    Buffer.BlockCopy(outBuf, 0, pkt, 0, pkt.Length);
                                    if (OnPacket != null) OnPacket(pkt);
                                    outN = 0;
                                }
                            }
                            pos -= 1;
                            prevL = l; prevR = r;
                        }
                    }
                    finally { relBuf(cap, frames); }
                }
            }
            finally
            {
                if (fmt != IntPtr.Zero) Native.CoTaskMemFree(fmt);
                Com.Rel(ref cap); Com.Rel(ref client); Com.Rel(ref dev); Com.Rel(ref en);
                if (ready != null) ready.Dispose();
            }
        }

        /// <summary>只錄一個程式：格式要自己指定（48kHz 立體聲 16 位元），用事件通知有新的聲音。</summary>
        static void RunProcess(ref IntPtr client, ref IntPtr fmt, out AutoResetEvent ready)
        {
            client = ProcessClient(ProcessId);
            fmt = Marshal.AllocCoTaskMem(18);
            Marshal.WriteInt16(fmt, 0, 1); Marshal.WriteInt16(fmt, 2, 2); Marshal.WriteInt32(fmt, 4, OUT_RATE);
            Marshal.WriteInt32(fmt, 8, OUT_RATE * 4); Marshal.WriteInt16(fmt, 12, 4); Marshal.WriteInt16(fmt, 14, 16); Marshal.WriteInt16(fmt, 16, 0);
            // LOOPBACK、EVENTCALLBACK、AUTOCONVERTPCM、SRC_DEFAULT_QUALITY；緩衝 100ms
            Com.Check(Com.F<AcInitD>(client, 3)(client, 0, 0x88060000u, 1000000, 0, fmt, IntPtr.Zero), "IAudioClient.Initialize(程式)");
            ready = new AutoResetEvent(false);
            Com.Check(Com.F<SetEventD>(client, 13)(client, ready.SafeWaitHandle.DangerousGetHandle()), "SetEventHandle");
        }

        static short Clip(float v)
        {
            int x = (int)Math.Round(v * 32767);
            return (short)(x > 32767 ? 32767 : x < -32768 ? -32768 : x);
        }
    }

    // ---------------- 顏色轉換（BGRA → NV12，BT.601 limited range）----------------
    static unsafe class Convert
    {
        public static void ToNV12(IntPtr src, int pitch, int sw, int sh, byte[] dst, int dw, int dh)
        {
            // 每個輸出點對應來源的位置（16.16 定點數，雙線性內插）
            int[] xi = new int[dw], xf = new int[dw];
            for (int x = 0; x < dw; x++)
            {
                double fx = (x + 0.5) * sw / dw - 0.5;
                if (fx < 0) fx = 0;
                int i = (int)fx; if (i > sw - 2) i = Math.Max(0, sw - 2);
                xi[x] = i; xf[x] = (int)((fx - i) * 256); if (xf[x] > 256) xf[x] = 256;
            }
            bool same = sw == dw && sh == dh;
            Parallel.For(0, dh / 2, pair =>
            {
                byte* s = (byte*)src;
                fixed (byte* d = dst)
                {
                    byte* yp = d;
                    byte* uvp = d + dw * dh + pair * dw;
                    for (int x = 0; x < dw; x += 2)
                    {
                        int rr = 0, gg = 0, bb = 0;
                        for (int k = 0; k < 4; k++)
                        {
                            int yy = pair * 2 + (k >> 1), xx = x + (k & 1);
                            int b, g, r;
                            if (same)
                            {
                                byte* p = s + yy * pitch + xx * 4;
                                b = p[0]; g = p[1]; r = p[2];
                            }
                            else
                            {
                                double fy = (yy + 0.5) * sh / dh - 0.5; if (fy < 0) fy = 0;
                                int iy = (int)fy; if (iy > sh - 2) iy = Math.Max(0, sh - 2);
                                int wy = (int)((fy - iy) * 256); if (wy > 256) wy = 256;
                                int ix = xi[xx], wx = xf[xx];
                                byte* p0 = s + iy * pitch + ix * 4;
                                byte* p1 = p0 + (sh > 1 ? pitch : 0);
                                int dx = sw > 1 ? 4 : 0;
                                int w00 = (256 - wx) * (256 - wy), w01 = wx * (256 - wy), w10 = (256 - wx) * wy, w11 = wx * wy;
                                b = (p0[0] * w00 + p0[dx] * w01 + p1[0] * w10 + p1[dx] * w11) >> 16;
                                g = (p0[1] * w00 + p0[dx + 1] * w01 + p1[1] * w10 + p1[dx + 1] * w11) >> 16;
                                r = (p0[2] * w00 + p0[dx + 2] * w01 + p1[2] * w10 + p1[dx + 2] * w11) >> 16;
                            }
                            yp[yy * dw + xx] = (byte)(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
                            rr += r; gg += g; bb += b;
                        }
                        rr >>= 2; gg >>= 2; bb >>= 2;
                        uvp[x] = (byte)(((-38 * rr - 74 * gg + 112 * bb + 128) >> 8) + 128);
                        uvp[x + 1] = (byte)(((112 * rr - 94 * gg - 18 * bb + 128) >> 8) + 128);
                    }
                }
            });
        }

        /// <summary>把游標畫到 NV12 畫面上（座標是螢幕像素，依縮放比例換算）。</summary>
        public static void DrawCursor(byte[] dst, int dw, int dh, Capture c)
        {
            if (!c.CurVisible || c.CurBgra == null) return;
            double sx = (double)dw / c.ScreenW, sy = (double)dh / c.ScreenH;
            int cw = Math.Max(1, (int)Math.Round(c.CurW * sx)), ch = Math.Max(1, (int)Math.Round(c.CurH * sy));
            int ox = (int)Math.Round(c.CurX * sx), oy = (int)Math.Round(c.CurY * sy);
            fixed (byte* d = dst)
            {
                byte* uv = d + dw * dh;
                for (int y = 0; y < ch; y++)
                {
                    int ty = oy + y; if (ty < 0 || ty >= dh) continue;
                    int syy = Math.Min(c.CurH - 1, (int)(y / sy));
                    for (int x = 0; x < cw; x++)
                    {
                        int tx = ox + x; if (tx < 0 || tx >= dw) continue;
                        int sxx = Math.Min(c.CurW - 1, (int)(x / sx));
                        int o = (syy * c.CurW + sxx) * 4;
                        int a = c.CurBgra[o + 3];
                        if (a == 0) continue;
                        int b = c.CurBgra[o], g = c.CurBgra[o + 1], r = c.CurBgra[o + 2];
                        int yv = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
                        byte* py = d + ty * dw + tx;
                        *py = (byte)((yv * a + *py * (255 - a)) / 255);
                        if (((tx | ty) & 1) == 0)
                        {
                            byte* pu = uv + (ty / 2) * dw + tx;
                            int u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                            int v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
                            pu[0] = (byte)((u * a + pu[0] * (255 - a)) / 255);
                            pu[1] = (byte)((v * a + pu[1] * (255 - a)) / 255);
                        }
                    }
                }
            }
        }
    }

    // ---------------- H.264 編碼 ----------------
    class Encoder : IDisposable
    {
        const int NEED_MORE_INPUT = unchecked((int)0xC00D6D72);
        const int STREAM_CHANGE = unchecked((int)0xC00D6D61);

        IntPtr mft, codec, events;
        public string Name = "";
        public bool Async;
        readonly int w, h, fps, bitrate;
        bool providesSamples;
        uint outSize;
        public Action<byte[], long> OnOutput; // 資料、時間（100ns）
        byte[] seqHeader;

        InputD processInput; OutputD processOutput; MessageD message;

        // 非同步（硬體）編碼器：最新一張等著送進去的畫面
        readonly object slotLock = new object();
        byte[] slot; long slotTime; bool slotKey;
        Thread eventThread;
        volatile bool stopping;

        public Encoder(int w, int h, int fps, int bitrate, bool allowHardware)
        {
            this.w = w; this.h = h; this.fps = fps; this.bitrate = bitrate;
            Exception last = null;
            foreach (bool hw in allowHardware ? new[] { true, false } : new[] { false })
            {
                foreach (var act in Enum(hw))
                {
                    try
                    {
                        if (mft == IntPtr.Zero) Open(act, hw);
                    }
                    catch (Exception e)
                    {
                        last = e;
                        Console.Error.WriteLine("編碼器「" + Name + "」無法使用：" + e.Message);
                        Close();
                    }
                    finally { Marshal.Release(act); }
                }
                if (mft != IntPtr.Zero) return;
            }
            throw new Fail("沒有可用的 H.264 編碼器" + (last != null ? "：" + last.Message : ""));
        }

        static List<IntPtr> Enum(bool hw)
        {
            var output = new TYPE_INFO { Major = G.Video, Sub = G.H264 };
            IntPtr arr; uint n;
            uint flags = hw ? (0x4u | 0x40u) : (0x1u | 0x40u);
            var list = new List<IntPtr>();
            if (Native.MFTEnumEx(G.CATEGORY_VIDEO_ENCODER, flags, IntPtr.Zero, ref output, out arr, out n) < 0) return list;
            for (int i = 0; i < n; i++) list.Add(Marshal.ReadIntPtr(arr, i * IntPtr.Size));
            if (arr != IntPtr.Zero) Native.CoTaskMemFree(arr);
            return list;
        }

        static string AttrString(IntPtr attrs, Guid key)
        {
            var sb = new StringBuilder(256); uint len;
            return Com.F<GetStringD>(attrs, 3 + 9)(attrs, ref key, sb, 256, out len) >= 0 ? sb.ToString() : "";
        }

        static void SetU32(IntPtr a, Guid k, uint v) { Com.Check(Com.F<SetU32D>(a, 21)(a, ref k, v), "SetUINT32"); }
        static void SetU64(IntPtr a, Guid k, ulong v) { Com.Check(Com.F<SetU64D>(a, 22)(a, ref k, v), "SetUINT64"); }
        static void SetGuid(IntPtr a, Guid k, Guid v) { Com.Check(Com.F<SetGuidD>(a, 24)(a, ref k, ref v), "SetGUID"); }

        IntPtr VideoType(Guid sub, bool output)
        {
            IntPtr t;
            Com.Check(Native.MFCreateMediaType(out t), "MFCreateMediaType");
            SetGuid(t, G.MT_MAJOR_TYPE, G.Video);
            SetGuid(t, G.MT_SUBTYPE, sub);
            SetU64(t, G.MT_FRAME_SIZE, ((ulong)w << 32) | (uint)h);
            SetU64(t, G.MT_FRAME_RATE, ((ulong)fps << 32) | 1);
            SetU64(t, G.MT_PIXEL_ASPECT_RATIO, (1UL << 32) | 1);
            SetU32(t, G.MT_INTERLACE_MODE, 2); // progressive
            if (output)
            {
                SetU32(t, G.MT_AVG_BITRATE, (uint)bitrate);
                SetU32(t, G.MT_MPEG2_PROFILE, 66); // Baseline：瀏覽器、手機都能解
            }
            return t;
        }

        void Open(IntPtr act, bool hw)
        {
            Name = AttrString(act, G.FRIENDLY_NAME);
            Guid iid = G.IMFTransform;
            Com.Check(Com.F<ActivateD>(act, 33)(act, ref iid, out mft), "ActivateObject");
            IntPtr attrs;
            if (Com.F<GetAttrsD>(mft, 8)(mft, out attrs) >= 0 && attrs != IntPtr.Zero)
            {
                if (hw) SetU32(attrs, G.TRANSFORM_ASYNC_UNLOCK, 1);
                try { SetU32(attrs, G.LOW_LATENCY, 1); } catch { }
                Marshal.Release(attrs);
            }
            Async = hw;

            Guid ciid = G.ICodecAPI;
            if (Marshal.QueryInterface(mft, ref ciid, out codec) < 0) codec = IntPtr.Zero;
            // 先設定編碼參數（有些編碼器要在設定格式之前）
            SetCodec(G.RateControlMode, 0, false);          // CBR
            SetCodec(G.MeanBitRate, (uint)bitrate, false);
            SetCodec(G.GopSize, (uint)(fps * 2), false);
            SetCodec(G.LOW_LATENCY, 1, true);
            SetCodec(G.QualityVsSpeed, 50, false);

            IntPtr ot = VideoType(G.H264, true);
            try { Com.Check(Com.F<SetTypeD>(mft, 16)(mft, 0, ot, 0), "SetOutputType"); }
            finally { Marshal.Release(ot); }
            IntPtr it = VideoType(G.NV12, false);
            try { Com.Check(Com.F<SetTypeD>(mft, 15)(mft, 0, it, 0), "SetInputType"); }
            finally { Marshal.Release(it); }
            ReadSeqHeader();

            OUT_STREAM_INFO si;
            Com.Check(Com.F<StreamInfoD>(mft, 7)(mft, 0, out si), "GetOutputStreamInfo");
            providesSamples = (si.Flags & 0x300) != 0;
            outSize = Math.Max(si.Size, (uint)(w * h * 3 / 2));

            processInput = Com.F<InputD>(mft, 24);
            processOutput = Com.F<OutputD>(mft, 25);
            message = Com.F<MessageD>(mft, 23);
            message(mft, 0x10000000, IntPtr.Zero); // NOTIFY_BEGIN_STREAMING
            message(mft, 0x10000003, IntPtr.Zero); // NOTIFY_START_OF_STREAM

            if (Async)
            {
                Guid eiid = G.IMFMediaEventGenerator;
                events = Com.QI(mft, eiid, "IMFMediaEventGenerator");
                eventThread = new Thread(EventLoop) { IsBackground = true, Name = "encoder-events" };
                eventThread.Start();
            }
        }

        void ReadSeqHeader()
        {
            IntPtr t;
            if (Com.F<GetTypeD>(mft, 18)(mft, 0, out t) < 0) return;
            try
            {
                Guid k = G.MT_MPEG_SEQUENCE_HEADER; uint size;
                if (Com.F<GetBlobSizeD>(t, 3 + 11)(t, ref k, out size) < 0 || size == 0) return;
                var buf = new byte[size]; uint got;
                if (Com.F<GetBlobD>(t, 3 + 12)(t, ref k, buf, size, out got) >= 0) seqHeader = buf;
            }
            finally { Marshal.Release(t); }
        }

        bool SetCodec(Guid api, uint value, bool isBool)
        {
            if (codec == IntPtr.Zero) return false;
            IntPtr v = Marshal.AllocHGlobal(24);
            try
            {
                for (int i = 0; i < 24; i += 4) Marshal.WriteInt32(v, i, 0);
                if (isBool) { Marshal.WriteInt16(v, 0, 11); Marshal.WriteInt16(v, 8, (short)(value != 0 ? -1 : 0)); }
                else { Marshal.WriteInt16(v, 0, 19); Marshal.WriteInt32(v, 8, (int)value); }
                return Com.F<CodecSetD>(codec, 9)(codec, ref api, v) >= 0;
            }
            finally { Marshal.FreeHGlobal(v); }
        }

        /// <summary>送一張 NV12 畫面去編碼。time：100ns。</summary>
        public void Encode(byte[] nv12, long time, bool forceKey)
        {
            if (Async)
            {
                lock (slotLock)
                {
                    if (slot == null || slot.Length != nv12.Length) slot = new byte[nv12.Length];
                    Buffer.BlockCopy(nv12, 0, slot, 0, nv12.Length);
                    slotTime = time; slotKey |= forceKey; slotReady = true;
                    Monitor.PulseAll(slotLock);
                }
                return;
            }
            Feed(nv12, time, forceKey);
            Drain();
        }

        bool slotReady;

        void Feed(byte[] nv12, long time, bool forceKey)
        {
            if (forceKey) SetCodec(G.ForceKeyFrame, 1, false);
            IntPtr sample, buf;
            Com.Check(Native.MFCreateSample(out sample), "MFCreateSample");
            try
            {
                Com.Check(Native.MFCreateMemoryBuffer((uint)nv12.Length, out buf), "MFCreateMemoryBuffer");
                try
                {
                    IntPtr p; uint max, cur;
                    Com.Check(Com.F<LockD>(buf, 3)(buf, out p, out max, out cur), "Lock");
                    Marshal.Copy(nv12, 0, p, nv12.Length);
                    Com.F<NoArgD>(buf, 4)(buf);
                    Com.F<SetLenD>(buf, 6)(buf, (uint)nv12.Length);
                    Com.Check(Com.F<AddBufD>(sample, 42)(sample, buf), "AddBuffer");
                }
                finally { Marshal.Release(buf); }
                Com.F<SetTimeD>(sample, 36)(sample, time);
                Com.F<SetTimeD>(sample, 38)(sample, 10000000L / fps);
                Com.Check(processInput(mft, 0, sample, 0), "ProcessInput");
            }
            finally { Marshal.Release(sample); }
        }

        /// <summary>拿出所有已編好的資料。回傳是否拿到。</summary>
        bool Drain()
        {
            bool any = false;
            while (true)
            {
                var ob = new OUT_BUFFER();
                IntPtr mySample = IntPtr.Zero;
                if (!providesSamples)
                {
                    IntPtr buf;
                    Com.Check(Native.MFCreateSample(out mySample), "MFCreateSample");
                    Com.Check(Native.MFCreateMemoryBuffer(outSize, out buf), "MFCreateMemoryBuffer");
                    Com.F<AddBufD>(mySample, 42)(mySample, buf);
                    Marshal.Release(buf);
                    ob.Sample = mySample;
                }
                uint status;
                int hr = processOutput(mft, 0, 1, ref ob, out status);
                try
                {
                    if (hr == NEED_MORE_INPUT) return any;
                    if (hr == STREAM_CHANGE)
                    {
                        IntPtr t;
                        if (Com.F<AvailTypeD>(mft, 14)(mft, 0, 0, out t) >= 0)
                        {
                            Com.F<SetTypeD>(mft, 16)(mft, 0, t, 0);
                            Marshal.Release(t);
                        }
                        ReadSeqHeader();
                        continue;
                    }
                    Com.Check(hr, "ProcessOutput");
                    if (ob.Sample != IntPtr.Zero) Emit(ob.Sample);
                    any = true;
                    if (Async) return any; // 非同步模式：一次 HaveOutput 拿一份
                }
                finally
                {
                    if (ob.Sample != IntPtr.Zero && ob.Sample != mySample) Marshal.Release(ob.Sample);
                    if (mySample != IntPtr.Zero) Marshal.Release(mySample);
                    if (ob.Events != IntPtr.Zero) Marshal.Release(ob.Events);
                }
            }
        }

        void Emit(IntPtr sample)
        {
            IntPtr buf;
            Com.Check(Com.F<ContigD>(sample, 41)(sample, out buf), "ConvertToContiguousBuffer");
            try
            {
                IntPtr p; uint max, cur;
                Com.Check(Com.F<LockD>(buf, 3)(buf, out p, out max, out cur), "Lock");
                var data = new byte[cur];
                Marshal.Copy(p, data, 0, (int)cur);
                Com.F<NoArgD>(buf, 4)(buf);
                long t = 0;
                // GetSampleTime（slot 35）
                var getTime = (GetTimeD)Marshal.GetDelegateForFunctionPointer(Com.Fn(sample, 35), typeof(GetTimeD));
                getTime(sample, out t);
                OnOutput(data, t);
            }
            finally { Marshal.Release(buf); }
        }

        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetTimeD(IntPtr s, out long t);

        public byte[] SeqHeader { get { return seqHeader; } }

        void EventLoop()
        {
            var getEvent = Com.F<GetEventD>(events, 3);
            try
            {
                while (!stopping)
                {
                    IntPtr ev;
                    int hr = getEvent(events, 0, out ev);
                    if (hr < 0) { if (stopping) return; throw new Fail("GetEvent", hr); }
                    uint type;
                    Com.F<EvTypeD>(ev, 33)(ev, out type);
                    Marshal.Release(ev);
                    if (type == 601) // METransformNeedInput
                    {
                        byte[] frame; long time; bool key;
                        lock (slotLock)
                        {
                            while (!slotReady && !stopping) Monitor.Wait(slotLock, 500);
                            if (stopping) return;
                            frame = slot; time = slotTime; key = slotKey;
                            slot = null; slotReady = false; slotKey = false;
                        }
                        Feed(frame, time, key);
                    }
                    else if (type == 602) Drain(); // METransformHaveOutput
                }
            }
            catch (Exception e)
            {
                Program.Fatal("編碼器錯誤：" + e.Message);
            }
        }

        void Close()
        {
            stopping = true;
            lock (slotLock) Monitor.PulseAll(slotLock);
            Com.Rel(ref events); Com.Rel(ref codec); Com.Rel(ref mft);
            stopping = false;
        }

        public void Dispose()
        {
            stopping = true;
            lock (slotLock) Monitor.PulseAll(slotLock);
        }
    }

    // ---------------- 輸入（滑鼠、鍵盤）----------------
    static class Input
    {
        static void Send(INPUT i)
        {
            Native.SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void Mouse(ISource c, double nx, double ny, uint flags, uint data)
        {
            int vx = Native.GetSystemMetrics(76), vy = Native.GetSystemMetrics(77);
            int vw = Native.GetSystemMetrics(78), vh = Native.GetSystemMetrics(79);
            nx = Math.Max(0, Math.Min(1, nx)); ny = Math.Max(0, Math.Min(1, ny));
            double px, py;
            if (!c.ToScreen(nx, ny, out px, out py)) return;
            var i = new INPUT { Type = 0 };
            i.Dx = (int)Math.Round((px - vx) * 65535.0 / Math.Max(1, vw - 1));
            i.Dy = (int)Math.Round((py - vy) * 65535.0 / Math.Max(1, vh - 1));
            i.MouseData = data;
            i.MouseFlags = flags | 0x1 | 0x8000 | 0x4000; // MOVE | ABSOLUTE | VIRTUALDESK
            Send(i);
        }

        // 遊戲大多每一幀才讀一次游標和按鍵：移動和按下擠在同一個事件、或按下馬上放開，常常收不到。
        // 所以先移動、等一下再按下；放開前保證至少按住一小段時間（跟真的按一下一樣）。
        const int SettleMs = 25, HoldMs = 60;
        static readonly long[] downAt = new long[3]; // 各滑鼠鍵按下的時間（Stopwatch），0＝沒按著

        /// <summary>滑鼠鍵按下／放開（b：0 左、1 右、2 中）。</summary>
        public static void Button(ISource c, int b, bool down, double nx, double ny)
        {
            if (b < 0 || b > 2) b = 0;
            uint f = b == 1 ? (down ? 0x8u : 0x10u) : b == 2 ? (down ? 0x20u : 0x40u) : (down ? 0x2u : 0x4u);
            Mouse(c, nx, ny, 0, 0);
            if (down) Thread.Sleep(SettleMs);
            else if (downAt[b] != 0)
            {
                long held = (Stopwatch.GetTimestamp() - downAt[b]) * 1000 / Stopwatch.Frequency;
                if (held < HoldMs) Thread.Sleep((int)(HoldMs - held));
            }
            Send(new INPUT { Type = 0, MouseFlags = f }); // 只有按鍵，位置就是游標目前的位置
            downAt[b] = down ? Stopwatch.GetTimestamp() : 0;
        }

        static readonly HashSet<int> Extended = new HashSet<int> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0xA3, 0xA5, 0x6F, 0x90 };

        public static void Key(int vk, bool up)
        {
            var i = new INPUT { Type = 1 };
            i.Vk = (ushort)vk;
            i.Scan = (ushort)Native.MapVirtualKey((uint)vk, 0);
            i.KeyFlags = (up ? 0x2u : 0) | (Extended.Contains(vk) ? 0x1u : 0);
            Send(i);
        }

        public static void Text(string s)
        {
            foreach (char ch in s)
            {
                foreach (bool up in new[] { false, true })
                {
                    var i = new INPUT { Type = 1 };
                    i.Scan = ch;
                    i.KeyFlags = 0x4u | (up ? 0x2u : 0); // UNICODE
                    Send(i);
                }
            }
        }
    }

    static class Program
    {
        static Stream stdout;
        static TextReader stdin;
        static bool serving; // 系統管理員模式（經由本機連線，不是 stdin/stdout）
        static readonly object outLock = new object();
        static volatile bool keyRequested = true;
        static ISource cap;

        public static void Fatal(string msg)
        {
            Report(msg);
            Environment.Exit(2);
        }

        /// <summary>錯誤訊息：寫到 stderr；系統管理員模式下也用通知封包送回去。</summary>
        static void Report(string msg)
        {
            try { Console.Error.WriteLine(msg); Console.Error.Flush(); } catch { }
            if (serving && stdout != null) Notice("error " + msg);
        }

        public static void Info(string msg)
        {
            try { Console.Error.WriteLine(msg); } catch { }
            if (serving) Notice("log " + msg);
        }

        /// <summary>文字通知封包：第一個位元組 0x40，長度放在 8～11，後面是 UTF-8 文字。</summary>
        static void Notice(string text)
        {
            try
            {
                var data = Encoding.UTF8.GetBytes(text);
                var head = new byte[12];
                head[0] = 0x40;
                BE32(head, 8, (uint)data.Length);
                lock (outLock) { stdout.Write(head, 0, 12); stdout.Write(data, 0, data.Length); stdout.Flush(); }
            }
            catch { }
        }

        static int selfElevated = -1;
        public static bool SelfElevated
        {
            get { if (selfElevated < 0) selfElevated = TokenElevated(Native.GetCurrentProcess()) ? 1 : 0; return selfElevated == 1; }
        }

        static bool TokenElevated(IntPtr proc)
        {
            IntPtr t;
            if (!Native.OpenProcessToken(proc, 8, out t)) return false;
            try { int v, r; return Native.GetTokenInformation(t, 20, out v, 4, out r) && v != 0; }
            finally { Native.CloseHandle(t); }
        }

        public static bool ProcessElevated(uint pid)
        {
            IntPtr p = Native.OpenProcess(0x1000, false, pid);
            if (p == IntPtr.Zero) return false;
            try { return TokenElevated(p); }
            finally { Native.CloseHandle(p); }
        }

        // 一般權限的程式不能操作系統管理員權限的視窗（Windows 的 UIPI）：前景是這種視窗時通知觀看端
        static string lastBlocked = "";
        static void CheckBlocked()
        {
            if (SelfElevated) return;
            uint pid;
            Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out pid);
            string now = pid != 0 && ProcessElevated(pid) ? "blocked 1 " + WindowCapture.ProcessName(pid) : "blocked 0";
            if (now == lastBlocked) return;
            lastBlocked = now;
            Notice(now);
        }

        // 焦點是不是在輸入框（網頁搜尋欄、對話框的文字欄…）：是的話通知觀看端，手機就跳出鍵盤。
        // 放開滑鼠或 Tab 之後查一次；UI Automation 遇到沒回應的程式可能會卡住，所以最多等 1.5 秒。
        static int focusSeq;
        static string lastIme = "";
        static void ScheduleFocusCheck()
        {
            int seq = Interlocked.Increment(ref focusSeq);
            Task.Run(async () =>
            {
                await Task.Delay(350);
                if (seq != Volatile.Read(ref focusSeq)) return;
                bool edit;
                try
                {
                    var t = Task.Run(() => FocusIsEditable());
                    if (!t.Wait(1500)) return;
                    edit = t.Result;
                }
                catch { return; }
                string now = edit ? "ime 1" : "ime 0";
                if (now == lastIme) return;
                lastIme = now;
                Notice(now);
            });
        }

        static bool FocusIsEditable()
        {
            try
            {
                var el = System.Windows.Automation.AutomationElement.FocusedElement;
                if (el == null) return false;
                var ct = el.Current.ControlType;
                bool edit = ct == System.Windows.Automation.ControlType.Edit;
                if (!edit && ct != System.Windows.Automation.ControlType.Document && ct != System.Windows.Automation.ControlType.ComboBox) return false;
                object vp;
                if (el.TryGetCurrentPattern(System.Windows.Automation.ValuePattern.Pattern, out vp))
                    return !((System.Windows.Automation.ValuePattern)vp).Current.IsReadOnly;
                return edit;
            }
            catch { return false; }
        }

        static void DpiAware()
        {
            try { if (Native.SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch { }
            try { Native.SetProcessDPIAware(); } catch { }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attr, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int len);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic;
            public IO_COUNTERS Io;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        /// <summary>區網高畫質：不開視窗執行 Sunshine，自己被結束時 Sunshine 也一起結束。</summary>
        // Ctrl+Alt+Del（安全注意序列）：程式模擬的按鍵送不出來，只能由系統權限的程式呼叫 SendSAS。
        // 由區網高畫質的「Easy2Link\HQ-SAS」排程工作（系統帳戶）執行。
        [System.Runtime.InteropServices.DllImport("sas.dll")] static extern void SendSAS(bool asUser);
        static int SendSas()
        {
            try { SendSAS(false); return 0; }
            catch { return 1; }
        }

        static int HqHost(string exe, string conf)
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
            var psi = new ProcessStartInfo(exe, "\"" + conf + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetDirectoryName(exe),
            };
            var p = Process.Start(psi);
            AssignProcessToJobObject(job, p.Handle);
            p.WaitForExit();
            return p.ExitCode;
        }

        /// <summary>區網高畫質：Moonlight 的視窗改用 Easy2Link 的標題和圖示（它切換全螢幕時可能改回來，所以一直盯著）。</summary>
        static int Brand(int pid, string title, string ico)
        {
            Process proc;
            try { proc = Process.GetProcessById(pid); } catch { return 0; }
            Icon big = null, small = null;
            if (ico != null && File.Exists(ico))
            {
                try { big = new Icon(ico, 32, 32); small = new Icon(ico, 16, 16); } catch { }
            }
            var iconed = new HashSet<IntPtr>();
            var sb = new StringBuilder(512);
            while (!proc.HasExited)
            {
                Native.EnumWindows((h, l) =>
                {
                    uint wp;
                    Native.GetWindowThreadProcessId(h, out wp);
                    if (wp != (uint)pid || !Native.IsWindowVisible(h)) return true;
                    if (Native.GetWindow(h, 4) != IntPtr.Zero) return true; // 有擁有者的（對話框、提示）不動
                    sb.Length = 0;
                    Native.GetWindowText(h, sb, sb.Capacity);
                    if (sb.ToString() != title) Native.SetWindowText(h, title);
                    if (big != null && iconed.Add(h))
                    {
                        Native.SendMessage(h, 0x80, new IntPtr(1), big.Handle);   // WM_SETICON ICON_BIG
                        Native.SendMessage(h, 0x80, IntPtr.Zero, small.Handle);   // ICON_SMALL
                    }
                    return true;
                }, IntPtr.Zero);
                proc.WaitForExit(400);
            }
            return 0;
        }

        static int Main(string[] args)
        {
            Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true });
            DpiAware();
            try
            {
                if (args.Length >= 1 && args[0] == "thumb") return Thumb(args.Length > 1 ? int.Parse(args[1]) : 320, args.Length > 2 ? args[2] : null);
                if (args.Length >= 1 && args[0] == "windows")
                {
                    var o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                    o.Write(WindowCapture.List()); o.Flush();
                    return 0;
                }
                if (args.Length >= 1 && args[0] == "serve") return Serve();
                if (args.Length >= 3 && args[0] == "hqhost") return HqHost(args[1], args[2]);
                if (args.Length >= 1 && args[0] == "sas") return SendSas();
                if (args.Length >= 3 && args[0] == "brand") return Brand(int.Parse(args[1]), args[2], args.Length > 3 ? args[3] : null);
                if (args.Length >= 2 && args[0] == "bench")
                {
                    // 測試用：bench <長邊> [cpuconv]：量轉換時間、印出畫面中央和平均的 Y/U/V
                    if (Array.IndexOf(args, "cpuconv") > 0) Capture.AllowGpu = false;
                    var c = new Capture(int.Parse(args[1]));
                    var buf = new byte[c.OutW * c.OutH * 3 / 2];
                    var sw = Stopwatch.StartNew();
                    while (sw.ElapsedMilliseconds < 4000) c.Next(50, buf);
                    long ySum = 0, uSum = 0, vSum = 0; int n = c.OutW * c.OutH;
                    for (int i = 0; i < n; i++) ySum += buf[i];
                    for (int i = n; i < buf.Length; i += 2) { uSum += buf[i]; vSum += buf[i + 1]; }
                    int uvN = (buf.Length - n) / 2;
                    var o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                    o.Write(c.Describe + " out " + c.OutW + "x" + c.OutH + " frames " + Capture.ConvCount + " avg " +
                        (Capture.ConvCount > 0 ? (Capture.ConvTicks * 1000.0 / Stopwatch.Frequency / Capture.ConvCount).ToString("F2") : "-") + " ms; mean YUV " +
                        (ySum / (double)n).ToString("F1") + " " + (uSum / (double)uvN).ToString("F1") + " " + (vSum / (double)uvN).ToString("F1"));
                    o.Flush();
                    c.Dispose();
                    return 0;
                }
                if (args.Length >= 1 && args[0] == "monitors")
                {
                    var o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                    o.Write(Capture.Monitors()); o.Flush();
                    return 0;
                }
                if (args.Length >= 2 && args[0] == "checkport")
                {
                    // 測試用：在這個連接埠等待連線的程式是不是 Easy2Link
                    string why = CheckRequester(int.Parse(args[1]));
                    var o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                    o.Write(why ?? "ok"); o.Flush();
                    return why == null ? 0 : 1;
                }
                if (args.Length >= 1 && args[0] == "stream")
                {
                    stdout = Console.OpenStandardOutput();
                    stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
                    return RunStream(args);
                }
                Console.Error.WriteLine("用法：e2l-screen stream <長邊> <fps> <位元率> [hw|sw] [視窗] [audio] [mon=N] [sysaudio] [cpuconv] | serve | windows | monitors | thumb <寬度> [DISPLAY1] | bench <長邊> | checkport <埠>");
                return 1;
            }
            catch (Exception e)
            {
                Report(e.Message);
                return 2;
            }
        }

        static int RunStream(string[] all)
        {
            // audio：另外錄下電腦的聲音（可以放在任何位置）
            var list = new List<string>(all);
            bool audio = list.Remove("audio");
            if (list.Remove("cpuconv")) Capture.AllowGpu = false;
            // 個別視窗預設只傳那個程式的聲音；sysaudio：改傳整台電腦的聲音
            bool sysAudio = list.Remove("sysaudio");
            // mon=N：擷取第 N 個螢幕
            int monitor = -1;
            string mon = list.Find(x => x.StartsWith("mon="));
            if (mon != null) { list.Remove(mon); monitor = int.Parse(mon.Substring(4)); }
            string[] args = list.ToArray();
            int maxSize = args.Length > 1 ? int.Parse(args[1]) : 1920;
            int fps = args.Length > 2 ? int.Parse(args[2]) : 30;
            int bitrate = args.Length > 3 ? int.Parse(args[3]) : 6000000;
            bool hw = !(args.Length > 4 && args[4] == "sw");
            long hwnd = args.Length > 5 ? long.Parse(args[5]) : 0;
            if (audio && hwnd != 0 && !sysAudio)
            {
                uint pid;
                Native.GetWindowThreadProcessId(new IntPtr(hwnd), out pid);
                AudioLoop.ProcessId = pid;
            }
            return Stream(maxSize, Math.Max(1, Math.Min(60, fps)), bitrate, hw, new IntPtr(hwnd), audio, monitor);
        }

        // 系統管理員模式：排程工作啟動這個程式，領一個請求檔（連接埠、密語、參數），連回 Easy2Link
        static int Serve()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Easy2Link", "screen-req");
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < 10000)
            {
                string[] files = Directory.Exists(dir) ? Directory.GetFiles(dir, "*.req") : new string[0];
                Array.Sort(files, StringComparer.Ordinal); // 檔名開頭是時間，先來的先處理
                foreach (var f in files)
                {
                    string taken = f + "." + Process.GetCurrentProcess().Id;
                    try { File.Move(f, taken); } catch { continue; } // 被別的執行個體領走了
                    string text = File.ReadAllText(taken).Trim();
                    try { File.Delete(taken); } catch { }
                    var parts = text.Split(' ');
                    if (parts.Length < 3) continue;
                    int port;
                    if (!int.TryParse(parts[0], out port) || port <= 0 || port > 65535) continue;
                    // 只接受 Easy2Link 本身（安裝資料夾裡的 node.exe 執行 server.js）開的連接埠，
                    // 其他一般權限的程式不能借這個程式操作系統管理員權限的視窗
                    string why = CheckRequester(port);
                    if (why != null) { LogDenied(why); continue; }
                    var tcp = new TcpClient();
                    tcp.NoDelay = true;
                    tcp.Connect(IPAddress.Loopback, port);
                    var ns = tcp.GetStream();
                    var hello = Encoding.ASCII.GetBytes(parts[1] + "\n");
                    ns.Write(hello, 0, hello.Length);
                    stdout = ns;
                    stdin = new StreamReader(ns, new UTF8Encoding(false));
                    serving = true;
                    var rest = new string[parts.Length - 2];
                    Array.Copy(parts, 2, rest, 0, rest.Length);
                    return RunStream(rest);
                }
                Thread.Sleep(100);
            }
            return 3;
        }

        static void LogDenied(string why)
        {
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Easy2Link");
                File.AppendAllText(Path.Combine(dir, "screen-denied.log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + why + "\r\n");
            }
            catch { }
        }

        /// <summary>檢查在 127.0.0.1:port 等待連線的程式是不是 Easy2Link；是就回傳 null，不是就回傳原因。</summary>
        static string CheckRequester(int port)
        {
            uint pid = ListenerPid(port);
            if (pid == 0) return "找不到連接埠 " + port + " 的程式";
            string baseDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Easy2Link");
            string node = Path.Combine(baseDir, "runtime", "node.exe");
            string script = Path.Combine(baseDir, "agent", "src", "server.js");
            IntPtr p = Native.OpenProcess(0x1000, false, pid);
            if (p == IntPtr.Zero) return "無法開啟程式 " + pid;
            try
            {
                var sb = new StringBuilder(1024);
                int n = sb.Capacity;
                if (!Native.QueryFullProcessImageName(p, 0, sb, ref n)) return "讀不到程式路徑 " + pid;
                string image = sb.ToString();
                if (!string.Equals(Path.GetFullPath(image), Path.GetFullPath(node), StringComparison.OrdinalIgnoreCase))
                    return "不是 Easy2Link 的程式：" + image;
                string cmd = CommandLine(p);
                if (cmd == null) return "讀不到命令列 " + pid;
                string expect1 = "\"" + node + "\" \"" + script + "\"";
                string expect2 = node + " \"" + script + "\"";
                cmd = cmd.Trim();
                if (!string.Equals(cmd, expect1, StringComparison.OrdinalIgnoreCase) && !string.Equals(cmd, expect2, StringComparison.OrdinalIgnoreCase))
                    return "命令列不符：" + cmd;
                return null;
            }
            finally { Native.CloseHandle(p); }
        }

        static uint ListenerPid(int port)
        {
            int size = 0;
            Native.GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0); // AF_INET、TCP_TABLE_OWNER_PID_LISTENER
            for (int tries = 0; tries < 3; tries++)
            {
                IntPtr buf = Marshal.AllocHGlobal(size + 256);
                try
                {
                    int s = size + 256;
                    uint r = Native.GetExtendedTcpTable(buf, ref s, false, 2, 3, 0);
                    if (r == 122) { size = s; continue; } // 緩衝區太小
                    if (r != 0) return 0;
                    int count = Marshal.ReadInt32(buf);
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr row = buf + 4 + i * 24; // state, localAddr, localPort, remoteAddr, remotePort, pid
                        uint addr = (uint)Marshal.ReadInt32(row, 4);
                        int lp = Marshal.ReadInt32(row, 8);
                        int rowPort = ((lp & 0xff) << 8) | ((lp >> 8) & 0xff);
                        if (rowPort == port && (addr == 0x0100007f || addr == 0)) return (uint)Marshal.ReadInt32(row, 20);
                    }
                    return 0;
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            return 0;
        }

        static string CommandLine(IntPtr p)
        {
            int len = 0;
            Native.NtQueryInformationProcess(p, 60, IntPtr.Zero, 0, out len); // ProcessCommandLineInformation
            if (len <= 0 || len > 1 << 20) return null;
            IntPtr buf = Marshal.AllocHGlobal(len);
            try
            {
                if (Native.NtQueryInformationProcess(p, 60, buf, len, out len) != 0) return null;
                int chars = (ushort)Marshal.ReadInt16(buf) / 2;
                IntPtr str = Marshal.ReadIntPtr(buf, IntPtr.Size); // UNICODE_STRING.Buffer
                return Marshal.PtrToStringUni(str, chars);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        /// <param name="display">螢幕名稱（Monitors() 的 name，例如 DISPLAY2）；null＝主螢幕</param>
        static int Thumb(int width, string display)
        {
            var screen = System.Windows.Forms.Screen.PrimaryScreen;
            if (display != null)
            {
                screen = Array.Find(System.Windows.Forms.Screen.AllScreens,
                    x => string.Equals(x.DeviceName.TrimEnd('\0').Replace(@"\\.\", ""), display, StringComparison.OrdinalIgnoreCase));
                if (screen == null) throw new Exception("找不到螢幕 " + display);
            }
            var b = screen.Bounds;
            using (var full = new Bitmap(b.Width, b.Height, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(full)) g.CopyFromScreen(b.Left, b.Top, 0, 0, b.Size);
                int h = (int)Math.Round((double)b.Height * width / b.Width);
                using (var small = new Bitmap(width, h))
                {
                    using (var g = Graphics.FromImage(small))
                    {
                        g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                        g.DrawImage(full, 0, 0, width, h);
                    }
                    ImageCodecInfo jpeg = null;
                    foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpeg = c;
                    var p = new EncoderParameters(1);
                    p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
                    using (var ms = new MemoryStream())
                    {
                        small.Save(ms, jpeg, p);
                        Console.Out.Write(System.Convert.ToBase64String(ms.ToArray()));
                    }
                }
            }
            return 0;
        }

        static void WriteHeader(byte[] head)
        {
            lock (outLock) { stdout.Write(head, 0, head.Length); stdout.Flush(); }
        }

        static void BE32(byte[] b, int o, uint v) { b[o] = (byte)(v >> 24); b[o + 1] = (byte)(v >> 16); b[o + 2] = (byte)(v >> 8); b[o + 3] = (byte)v; }

        static void WritePacket(byte[] data, long timeUs, bool key)
        {
            var head = new byte[12];
            ulong pf = (ulong)Math.Max(0, timeUs) | (key ? 1UL << 61 : 0);
            for (int i = 0; i < 8; i++) head[i] = (byte)(pf >> (56 - i * 8));
            BE32(head, 8, (uint)data.Length);
            lock (outLock)
            {
                stdout.Write(head, 0, 12);
                stdout.Write(data, 0, data.Length);
                stdout.Flush();
            }
        }

        // 找出 NAL 類型；關鍵畫格沒有附 SPS/PPS 的話補上
        static bool HasNal(byte[] d, int type, out bool hasIdr)
        {
            bool found = false; hasIdr = false;
            for (int i = 0; i + 3 < d.Length; i++)
            {
                if (d[i] == 0 && d[i + 1] == 0 && (d[i + 2] == 1 || (d[i + 2] == 0 && i + 4 < d.Length && d[i + 3] == 1)))
                {
                    int s = d[i + 2] == 1 ? i + 3 : i + 4;
                    if (s >= d.Length) break;
                    int t = d[s] & 0x1f;
                    if (t == type) found = true;
                    if (t == 5) hasIdr = true;
                    i = s;
                }
            }
            return found;
        }

        static int Stream(int maxSize, int fps, int bitrate, bool hw, IntPtr hwnd, bool audio, int monitor)
        {
            Native.CoInitializeEx(IntPtr.Zero, 0); // MTA
            Com.Check(Native.MFStartup(0x00020070, 0), "MFStartup");

            cap = hwnd != IntPtr.Zero ? (ISource)new WindowCapture(hwnd, maxSize) : new Capture(maxSize, monitor);
            int w = cap.OutW, h = cap.OutH;
            byte[] baseImg = new byte[w * h * 3 / 2];
            byte[] frame = new byte[baseImg.Length];
            // 黑畫面當起點（Y=16、UV=128）
            for (int i = 0; i < w * h; i++) baseImg[i] = 16;
            for (int i = w * h; i < baseImg.Length; i++) baseImg[i] = 128;
            var enc = new Encoder(w, h, fps, bitrate, hw);
            Info(cap.Describe + " → " + w + "x" + h + " " + fps + "fps，編碼器：" + enc.Name + (enc.Async ? "（硬體）" : "（軟體）"));
            enc.OnOutput = (data, t100) =>
            {
                bool idr;
                bool hasSps = HasNal(data, 7, out idr);
                byte[] cfg = enc.SeqHeader;
                if (idr && !hasSps && cfg != null)
                {
                    var both = new byte[cfg.Length + data.Length];
                    Buffer.BlockCopy(cfg, 0, both, 0, cfg.Length);
                    Buffer.BlockCopy(data, 0, both, cfg.Length, data.Length);
                    data = both;
                }
                WritePacket(data, t100 / 10, idr);
            };

            var size = new byte[12];
            size[0] = 0x80;
            BE32(size, 4, (uint)w); BE32(size, 8, (uint)h);
            WriteHeader(size);

            if (audio)
            {
                // 聲音封包：第一個位元組 0x10，長度放在 8～11，內容是 48kHz 立體聲 16 位元 PCM
                AudioLoop.OnPacket = (pcm) =>
                {
                    var head = new byte[12];
                    head[0] = 0x10;
                    BE32(head, 8, (uint)pcm.Length);
                    try { lock (outLock) { stdout.Write(head, 0, 12); stdout.Write(pcm, 0, pcm.Length); stdout.Flush(); } } catch { }
                };
                AudioLoop.Start();
            }

            ClipSync.Start((text) => Notice("clip " + System.Convert.ToBase64String(Encoding.UTF8.GetBytes(text))));

            var reader = new Thread(ReadCommands) { IsBackground = true, Name = "stdin" };
            reader.Start();

            var clock = Stopwatch.StartNew();
            long interval = 1000 / fps;
            long nextAt = 0, lastEmit = -100000;
            bool dirty = true;
            while (true)
            {
                long now = clock.ElapsedMilliseconds;
                if (now < nextAt) Thread.Sleep((int)(nextAt - now));
                int r = cap.Next(dirty ? 1 : 100, baseImg);
                if (r > 0) dirty = true;
                now = clock.ElapsedMilliseconds;
                bool key = keyRequested;
                // 畫面沒變時：要求關鍵畫格、或超過 1 秒沒送，就重送目前畫面
                if (dirty || key || now - lastEmit >= 1000)
                {
                    Buffer.BlockCopy(baseImg, 0, frame, 0, baseImg.Length);
                    cap.DrawCursor(frame);
                    if (key) keyRequested = false;
                    enc.Encode(frame, clock.ElapsedTicks * 10000000L / Stopwatch.Frequency, key);
                    lastEmit = now; dirty = false;
                    nextAt = now + interval;
                }
            }
        }

        static void ReadCommands()
        {
            string line;
            while (true)
            {
                try { line = stdin.ReadLine(); } catch { line = null; }
                if (line == null) break;
                try { HandleCommand(line); }
                catch (Exception e) { Console.Error.WriteLine("指令錯誤：" + e.Message); }
            }
            Environment.Exit(0); // 主程式關掉 stdin＝結束
        }

        static double D(string s) { return double.Parse(s, System.Globalization.CultureInfo.InvariantCulture); }

        // 指令：
        //   k                 要求關鍵畫格
        //   m x y             滑鼠移動（x、y 是 0～1 的比例）
        //   d b x y / u b x y 滑鼠按下／放開（b：0 左、1 右、2 中）
        //   w dy x y          滾輪（dy：120＝往上一格）
        //   h dx x y          水平滾輪
        //   kd vk / ku vk     鍵盤按下／放開（Windows 虛擬鍵碼）
        //   t 文字            輸入文字（UTF-8）
        //   cs base64         設定這台電腦的剪貼簿（UTF-8 文字）
        static void HandleCommand(string line)
        {
            if (line.Length == 0) return;
            if (line.StartsWith("cs ")) { ClipSync.Set(Encoding.UTF8.GetString(System.Convert.FromBase64String(line.Substring(3)))); return; }
            if (line.StartsWith("t ")) { cap.Activate(); CheckBlocked(); Input.Text(line.Substring(2)); return; }
            var p = line.Split(' ');
            switch (p[0])
            {
                case "k": keyRequested = true; break;
                case "m": Input.Mouse(cap, D(p[1]), D(p[2]), 0, 0); break;
                case "d":
                case "u":
                    {
                        int b = int.Parse(p[1]);
                        bool down = p[0] == "d";
                        if (down) { cap.Activate(); CheckBlocked(); }
                        Input.Button(cap, b, down, D(p[2]), D(p[3]));
                        if (!down && b == 0) ScheduleFocusCheck();
                        break;
                    }
                case "w": Input.Mouse(cap, D(p[2]), D(p[3]), 0x800, (uint)int.Parse(p[1])); break;
                case "h": Input.Mouse(cap, D(p[2]), D(p[3]), 0x1000, (uint)int.Parse(p[1])); break;
                case "kd": cap.Activate(); CheckBlocked(); Input.Key(int.Parse(p[1]), false); break;
                case "ku": Input.Key(int.Parse(p[1]), true); if (p[1] == "9") ScheduleFocusCheck(); break;
            }
        }
    }
}
