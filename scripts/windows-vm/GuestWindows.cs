using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class GuestWindows
{
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left, Top, Right, Bottom; }

    public sealed class Window
    {
        public long Handle;
        public long Owner;
        public string Title;
        public string ClassName;
        public bool Visible;
        public int X, Y, Width, Height;
    }

    private delegate bool EnumWindow(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindow callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    public static Window[] List(int pid)
    {
        var results = new List<Window>();
        EnumWindows(delegate(IntPtr handle, IntPtr unused) {
            int ownerPid;
            GetWindowThreadProcessId(handle, out ownerPid);
            if (ownerPid != pid) return true;
            Rect bounds;
            if (!GetWindowRect(handle, out bounds)) return true;
            var title = new StringBuilder(256);
            var className = new StringBuilder(256);
            GetWindowText(handle, title, title.Capacity);
            GetClassName(handle, className, className.Capacity);
            results.Add(new Window { Handle = handle.ToInt64(), Owner = GetWindow(handle, 4).ToInt64(),
                Title = title.ToString(), ClassName = className.ToString(), Visible = IsWindowVisible(handle),
                X = bounds.Left, Y = bounds.Top, Width = bounds.Right - bounds.Left, Height = bounds.Bottom - bounds.Top });
            return true;
        }, IntPtr.Zero);
        return results.ToArray();
    }

    public static void Click(int x, int y, bool right)
    {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(35);
        mouse_event(right ? 8u : 2u, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(40);
        mouse_event(right ? 16u : 4u, 0, 0, 0, UIntPtr.Zero);
    }

    public static void Drag(int x, int y, int endX, int endY)
    {
        SetCursorPos(x, y);
        mouse_event(2, 0, 0, 0, UIntPtr.Zero);
        for (int step = 1; step <= 18; step++) {
            SetCursorPos(x + (endX - x) * step / 18, y + (endY - y) * step / 18);
            System.Threading.Thread.Sleep(25);
        }
        mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    }

    public static void Escape()
    {
        keybd_event(27, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(15);
        keybd_event(27, 0, 2, UIntPtr.Zero);
    }

    public static void Resize(long window, int x, int y, int width, int height)
    {
        SetWindowPos(new IntPtr(window), IntPtr.Zero, x, y, width, height, 0x14);
    }
}
