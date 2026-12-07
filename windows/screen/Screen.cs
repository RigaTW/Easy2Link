// Easy2Link 電腦螢幕擷取：Desktop Duplication 擷取主螢幕，顯示卡縮小（mipmap），
// 轉成 NV12 後交給 Media Foundation 的 H.264 編碼器（優先用顯示卡硬體編碼，沒有就用 Windows 內建的軟體編碼器）。
//
// 用法：
//   e2l-screen.exe stream <長邊上限，0＝原始> <fps> <位元率>
//     stdout：和 scrcpy 一樣的封包格式（12 位元組標頭 + H.264 Annex B）
//     stdin ：一行一個指令（見 HandleCommand）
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

    // ---------------- 擷取 ----------------
    class Capture : IDisposable
    {
        const int WAIT_TIMEOUT = unchecked((int)0x887A0027);
        const int ACCESS_LOST = unchecked((int)0x887A0026);

        IntPtr factory, adapter, output, output1, device, ctx, dup, mipTex, mipSrv, staging;
        public int ScreenW, ScreenH, Left, Top;
        public int OutW, OutH;
        int level, levelW, levelH;
        readonly int maxSize;

        // 游標
        public int CurX, CurY;
        public bool CurVisible;
        public byte[] CurBgra; public int CurW, CurH, HotX, HotY;
        byte[] shapeBuf = new byte[0];

        AcquireD acquire; NoArgD releaseFrame; ShapeD shape;
        MapD map; UnmapD unmap; CopySubD copySub; GenMipsD genMips;

        public Capture(int maxSize)
        {
            this.maxSize = maxSize;
            Open();
        }

        void Open()
        {
            Guid iid = G.IDXGIFactory1;
            Com.Check(Native.CreateDXGIFactory1(ref iid, out factory), "CreateDXGIFactory1");
            // 找主螢幕（桌面座標包含 0,0 的那個）
            var enumAdapters = Com.F<EnumD>(factory, 12);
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
                    if (d.Attached != 0 && d.Coords.L <= 0 && d.Coords.T <= 0 && d.Coords.R > 0 && d.Coords.B > 0)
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
            if (output == IntPtr.Zero) throw new Fail("找不到主螢幕");
            output1 = Com.QI(output, G.IDXGIOutput1, "IDXGIOutput1");

            int lvl;
            // D3D_DRIVER_TYPE_UNKNOWN（指定顯示卡時必須用這個）、BGRA 支援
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
                        if (level == 0) copySub(ctx, staging, 0, 0, 0, 0, tex, 0, IntPtr.Zero);
                        else
                        {
                            copySub(ctx, mipTex, 0, 0, 0, 0, tex, 0, IntPtr.Zero);
                            genMips(ctx, mipSrv);
                            copySub(ctx, staging, 0, 0, 0, 0, mipTex, (uint)level, IntPtr.Zero);
                        }
                    }
                    finally { Marshal.Release(tex); }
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
            }
            return result;
        }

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
            Com.Rel(ref dup); Com.Rel(ref staging); Com.Rel(ref mipSrv); Com.Rel(ref mipTex);
            Com.Rel(ref ctx); Com.Rel(ref device); Com.Rel(ref output1); Com.Rel(ref output);
            Com.Rel(ref adapter); Com.Rel(ref factory);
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

        public static void Mouse(Capture c, double nx, double ny, uint flags, uint data)
        {
            int vx = Native.GetSystemMetrics(76), vy = Native.GetSystemMetrics(77);
            int vw = Native.GetSystemMetrics(78), vh = Native.GetSystemMetrics(79);
            nx = Math.Max(0, Math.Min(1, nx)); ny = Math.Max(0, Math.Min(1, ny));
            double px = c.Left + nx * (c.ScreenW - 1), py = c.Top + ny * (c.ScreenH - 1);
            var i = new INPUT { Type = 0 };
            i.Dx = (int)Math.Round((px - vx) * 65535.0 / Math.Max(1, vw - 1));
            i.Dy = (int)Math.Round((py - vy) * 65535.0 / Math.Max(1, vh - 1));
            i.MouseData = data;
            i.MouseFlags = flags | 0x1 | 0x8000 | 0x4000; // MOVE | ABSOLUTE | VIRTUALDESK
            Send(i);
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
        static readonly object outLock = new object();
        static volatile bool keyRequested = true;
        static Capture cap;

        public static void Fatal(string msg)
        {
            try { Console.Error.WriteLine(msg); Console.Error.Flush(); } catch { }
            Environment.Exit(2);
        }

        static void DpiAware()
        {
            try { if (Native.SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch { }
            try { Native.SetProcessDPIAware(); } catch { }
        }

        static int Main(string[] args)
        {
            Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true });
            DpiAware();
            try
            {
                if (args.Length >= 1 && args[0] == "thumb") return Thumb(args.Length > 1 ? int.Parse(args[1]) : 320);
                if (args.Length >= 1 && args[0] == "stream")
                {
                    int maxSize = args.Length > 1 ? int.Parse(args[1]) : 1920;
                    int fps = args.Length > 2 ? int.Parse(args[2]) : 30;
                    int bitrate = args.Length > 3 ? int.Parse(args[3]) : 6000000;
                    bool hw = !(args.Length > 4 && args[4] == "sw");
                    return Stream(maxSize, Math.Max(1, Math.Min(60, fps)), bitrate, hw);
                }
                Console.Error.WriteLine("用法：e2l-screen stream <長邊> <fps> <位元率> [sw] | thumb <寬度>");
                return 1;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine(e.Message);
                return 2;
            }
        }

        static int Thumb(int width)
        {
            var b = System.Windows.Forms.Screen.PrimaryScreen.Bounds;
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

        static int Stream(int maxSize, int fps, int bitrate, bool hw)
        {
            Native.CoInitializeEx(IntPtr.Zero, 0); // MTA
            Com.Check(Native.MFStartup(0x00020070, 0), "MFStartup");
            stdout = Console.OpenStandardOutput();

            cap = new Capture(maxSize);
            int w = cap.OutW, h = cap.OutH;
            byte[] baseImg = new byte[w * h * 3 / 2];
            byte[] frame = new byte[baseImg.Length];
            // 黑畫面當起點（Y=16、UV=128）
            for (int i = 0; i < w * h; i++) baseImg[i] = 16;
            for (int i = w * h; i < baseImg.Length; i++) baseImg[i] = 128;
            var enc = new Encoder(w, h, fps, bitrate, hw);
            Console.Error.WriteLine("螢幕 " + cap.ScreenW + "x" + cap.ScreenH + " → " + w + "x" + h + " " + fps + "fps，編碼器：" + enc.Name + (enc.Async ? "（硬體）" : "（軟體）"));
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
                    Convert.DrawCursor(frame, w, h, cap);
                    if (key) keyRequested = false;
                    enc.Encode(frame, clock.ElapsedTicks * 10000000L / Stopwatch.Frequency, key);
                    lastEmit = now; dirty = false;
                    nextAt = now + interval;
                }
            }
        }

        static void ReadCommands()
        {
            var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string line;
            while ((line = stdin.ReadLine()) != null)
            {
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
        static void HandleCommand(string line)
        {
            if (line.Length == 0) return;
            if (line.StartsWith("t ")) { Input.Text(line.Substring(2)); return; }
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
                        uint f = b == 1 ? (down ? 0x8u : 0x10u) : b == 2 ? (down ? 0x20u : 0x40u) : (down ? 0x2u : 0x4u);
                        Input.Mouse(cap, D(p[2]), D(p[3]), f, 0);
                        break;
                    }
                case "w": Input.Mouse(cap, D(p[2]), D(p[3]), 0x800, (uint)int.Parse(p[1])); break;
                case "h": Input.Mouse(cap, D(p[2]), D(p[3]), 0x1000, (uint)int.Parse(p[1])); break;
                case "kd": Input.Key(int.Parse(p[1]), false); break;
                case "ku": Input.Key(int.Parse(p[1]), true); break;
            }
        }
    }
}
