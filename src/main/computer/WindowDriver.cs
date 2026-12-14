// Windows .NET Framework 4.x. One JSON request over stdin per short-lived process.
// No desktop capture, clipboard, global input, script evaluation or shell commands.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

class WindowDriver {
    const string User = "user32.dll";
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    delegate bool Visitor(IntPtr hwnd, IntPtr unused);
    [DllImport(User)] static extern bool EnumWindows(Visitor visit, IntPtr unused);
    [DllImport(User)] static extern bool IsWindowVisible(IntPtr h);
    [DllImport(User)] static extern bool IsWindowEnabled(IntPtr h);
    [DllImport(User)] static extern bool IsIconic(IntPtr h);
    [DllImport(User)] static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport(User)] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport(User, CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int count);
    [DllImport(User, CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int count);
    [DllImport(User)] static extern bool GetClientRect(IntPtr h, out Rect rect);
    [DllImport(User)] static extern bool ClientToScreen(IntPtr h, ref Point p);
    [DllImport(User)] static extern bool ScreenToClient(IntPtr h, ref Point p);
    [DllImport(User)] static extern IntPtr ChildWindowFromPointEx(IntPtr h, Point p, uint flags);
    [DllImport(User)] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport(User)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport(User)] static extern int GetWindowLongW(IntPtr h, int index);
    [DllImport(User, CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr wp, IntPtr lp, uint flags, uint ms, out IntPtr result);

    public class Request {
        public string action, id, text, key;
        public int excludePid, x, y, toX, toY, width, height, ticks;
    }
    public class Target { public string id, app, title; }
    static IntPtr root;
    static int owner;
    static Request req;

    static string ClassName(IntPtr h) {
        var name = new StringBuilder(256);
        GetClassName(h, name, name.Capacity);
        return name.ToString();
    }

    static Target Describe(IntPtr h) {
        if (!IsWindowVisible(h) || IsIconic(h) || !IsWindowEnabled(h)) return null;
        int pid; GetWindowThreadProcessId(h, out pid);
        if (pid <= 0 || pid == req.excludePid) return null;
        var title = new StringBuilder(300);
        if (GetWindowText(h, title, title.Capacity) == 0) return null;
        string cls = ClassName(h);
        if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd") return null;
        using (var proc = Process.GetProcessById(pid)) {
            return new Target {
                id = h.ToInt64() + ":" + pid + ":" + proc.StartTime.ToUniversalTime().Ticks + ":" + cls,
                app = proc.ProcessName, title = title.ToString()
            };
        }
    }

    static Rect Validate() {
        var current = Describe(root);
        if (current == null || current.id != req.id) throw new Exception("Window closed, disabled, minimized or replaced.");
        Rect r;
        if (!GetClientRect(root, out r) || r.right < 1 || r.bottom < 1 || r.right > 12000 ||
            r.bottom > 12000 || (long)r.right * r.bottom > 32000000) throw new Exception("Unsupported window size.");
        if (req.width != 0 && (req.width != r.right || req.height != r.bottom))
            throw new Exception("Window resized. Take another snapshot.");
        return r;
    }

    // A child control can be in a separate process. Never send input across that boundary.
    static void CheckChild(IntPtr h) {
        int pid;
        if ((h != root && !IsChild(root, h)) || GetWindowThreadProcessId(h, out pid) == 0 ||
            pid != owner || !IsWindowEnabled(h) || !IsWindowVisible(h)) throw new Exception("Target control changed or is not available.");
    }
    static Point ToScreen(int x, int y) {
        var p = new Point { x=x, y=y };
        if (!ClientToScreen(root, ref p)) throw new Exception("Cannot locate the selected window.");
        return p;
    }
    static Point Local(IntPtr h, Point p) {
        if (!ScreenToClient(h, ref p)) throw new Exception("Cannot map window coordinates.");
        return p;
    }
    static IntPtr ChildAt(Point screen) {
        IntPtr h = root;
        for (int i=0; i<20; i++) {
            IntPtr child = ChildWindowFromPointEx(h, Local(h,screen), 7);
            if (child == IntPtr.Zero || child == h) break;
            CheckChild(child);
            h = child;
        }
        return h;
    }
    static int Pack(Point p) { return (p.x & 65535) | (p.y << 16); }
    static void Send(IntPtr h, uint msg, int w, int l) {
        CheckChild(h);
        IntPtr result;
        if (SendMessageTimeout(h, msg, new IntPtr(w), new IntPtr(l), 0x22, 650, out result) == IntPtr.Zero)
            throw new Exception("Window did not accept the input. Check the result manually.");
    }
    static void CheckPoint(int x, int y) {
        if (x < 0 || y < 0 || x >= req.width || y >= req.height) throw new Exception("Outside selected window.");
    }
    static void Act() {
        Validate();
        CheckPoint(req.x, req.y);
        var screen = ToScreen(req.x, req.y);
        var h = ChildAt(screen);
        var p = Local(h,screen);
        int pos = Pack(p);
        if (req.action == "scroll") {
            Send(h,0x20A,(req.ticks * 120) << 16,Pack(screen));
            return;
        }
        if (req.action == "type" || req.action == "key") {
            // Deliberately target the indicated control, not whichever app has keyboard focus.
            if (ClassName(h).ToLowerInvariant().Contains("edit") && (GetWindowLongW(h,-16) & 0x20) != 0)
                throw new Exception("Password inputs require manual operation.");
            var element = AutomationElement.FromHandle(h);
            if (element == null || element.Current.ProcessId != owner || element.Current.IsPassword)
                throw new Exception("Protected control.");
            Validate();
            if (req.action == "type") {
                foreach (char c in req.text) Send(h,0x102,c,1);
            } else {
                var keys = new Dictionary<string,int> { {"Enter",13}, {"Tab",9}, {"Backspace",8},
                    {"Escape",27}, {"Left",37}, {"Up",38}, {"Right",39}, {"Down",40},
                    {"Home",36}, {"End",35}, {"Delete",46}, {"Space",32} };
                int vk = keys[req.key];
                if (vk == 8 || vk == 9 || vk == 13 || vk == 32) Send(h,0x102,vk,1);
                else { Send(h,0x100,vk,1); Send(h,0x101,vk,unchecked((int)0xc0000001)); }
            }
            return;
        }
        if (req.action == "drag") {
            CheckPoint(req.toX,req.toY);
            Point end = Local(h,ToScreen(req.toX,req.toY));
            Send(h,0x201,1,pos);
            try {
                for (int i=1; i<=12; i++) {
                    Point next = new Point { x=p.x+(end.x-p.x)*i/12, y=p.y+(end.y-p.y)*i/12 };
                    Send(h,0x200,1,Pack(next));
                    Thread.Sleep(10);
                }
            } finally { Send(h,0x202,0,Pack(end)); }
            return;
        }
        if (req.action != "click" && req.action != "double_click") throw new Exception("Unknown action.");
        Send(h,0x201,1,pos);
        Send(h,0x202,0,pos);
        if (req.action == "double_click") { Send(h,0x203,1,pos); Send(h,0x202,0,pos); }
    }

    static List<string> Controls(int width, int height, double scale) {
        var labels = new List<string>();
        try {
            var clock = Stopwatch.StartNew();
            var origin = ToScreen(0,0);
            var tree = TreeWalker.ControlViewWalker;
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(AutomationElement.FromHandle(root));
            int visited = 0;
            while (queue.Count > 0 && visited < 140 && labels.Count < 48 && clock.ElapsedMilliseconds < 900) {
                var node = tree.GetFirstChild(queue.Dequeue());
                while (node != null && visited++ < 140 && labels.Count < 48 && clock.ElapsedMilliseconds < 900) {
                    var props = node.Current;
                    if (props.ProcessId == owner && !props.IsPassword && !props.IsOffscreen) {
                        queue.Enqueue(node);
                        var box = props.BoundingRectangle;
                        int x = (int)((box.X + box.Width/2 - origin.x)*scale);
                        int y = (int)((box.Y + box.Height/2 - origin.y)*scale);
                        if (!box.IsEmpty && x >= 0 && y >= 0 && x < width && y < height && props.IsEnabled) {
                            string label = props.Name ?? "";
                            if (label.Length > 80) label = label.Substring(0,80);
                            labels.Add(x + "," + y + " " + props.ControlType.ProgrammaticName.Replace("ControlType.","") + " " + label);
                        }
                    }
                    node = tree.GetNextSibling(node);
                }
            }
        } catch { /* A slow or incomplete accessibility provider need not prevent a window-only screenshot. */ }
        return labels;
    }

    static object Capture() {
        req.width = req.height = 0;
        var rect = Validate();
        int w = rect.right, h = rect.bottom;
        // A resize during capture invalidates both the image and its UIA coordinates.
        req.width = w;
        req.height = h;
        double scale = Math.Min(1.0, 1500.0 / Math.Max(w,h));
        int width = Math.Max(1,(int)Math.Round(w*scale)), height = Math.Max(1,(int)Math.Round(h*scale));
        using (var raw = new Bitmap(w,h,PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(raw)) {
                IntPtr dc = g.GetHdc();
                try {
                    // Client area only. Never fall back to a screenshot of the whole desktop.
                    if (!PrintWindow(root,dc,3) && !PrintWindow(root,dc,1)) throw new Exception("Window capture failed.");
                } finally { g.ReleaseHdc(dc); }
            }
            using (var image = new Bitmap(raw,width,height))
            using (var buffer = new MemoryStream()) {
                image.Save(buffer,ImageFormat.Png);
                var controls = Controls(width,height,scale);
                Validate();
                return new { width, height, clientWidth=w, clientHeight=h, controls,
                    png=Convert.ToBase64String(buffer.ToArray()) };
            }
        }
    }

    static object Run() {
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
        var list = new List<Target>();
        EnumWindows(delegate(IntPtr handle, IntPtr unused) {
            try {
                // Once a window is chosen, never fetch metadata from another window.
                if (req.action != "list" && (String.IsNullOrEmpty(req.id) ||
                    !req.id.StartsWith(handle.ToInt64() + ":", StringComparison.Ordinal))) return true;
                var t = Describe(handle);
                if (t == null) return true;
                if (req.action == "list") list.Add(t);
                else if (t.id == req.id) {
                    root = handle;
                    GetWindowThreadProcessId(root, out owner);
                    return false;
                }
            } catch { }
            return true;
        }, IntPtr.Zero);
        if (req.action == "list") return list;
        if (root == IntPtr.Zero) throw new Exception("Window unavailable. Restore it or select it again.");
        if (req.action != "snapshot") { Act(); Thread.Sleep(230); }
        return Capture();
    }

    [STAThread] static int Main() {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            var json = new JavaScriptSerializer { MaxJsonLength=24*1024*1024 };
            req = json.Deserialize<Request>(Console.In.ReadToEnd());
            Console.WriteLine(json.Serialize(Run()));
            return 0;
        } catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
    }
}
