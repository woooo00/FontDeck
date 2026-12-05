using System;
using System.Drawing;
using System.Runtime.InteropServices;

internal static class Shot
{
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hwnd, out RECT r);

    private static void Main(string[] args)
    {
        IntPtr h = new IntPtr(long.Parse(args[0]));
        RECT r;
        if (!GetWindowRect(h, out r))
        {
            Console.WriteLine("no rect");
            return;
        }
        int w = r.Right - r.Left;
        int hh = r.Bottom - r.Top;
        using (Bitmap b = new Bitmap(w, hh))
        using (Graphics g = Graphics.FromImage(b))
        {
            IntPtr dc = g.GetHdc();
            PrintWindow(h, dc, 2);
            g.ReleaseHdc(dc);
            b.Save(args[1], System.Drawing.Imaging.ImageFormat.Png);
        }
        Console.WriteLine(w + "x" + hh);
    }
}
