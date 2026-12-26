using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

class Launcher
{
    [STAThread]
    static void Main()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
        string bat = Path.Combine(dir, "课堂转写.bat");
        if (!File.Exists(bat))
        {
            MessageBox.Show("找不到「课堂转写.bat」。\n请把这个程序和它放在同一个文件夹里。",
                "课堂转写", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = bat,
                WorkingDirectory = dir,
                UseShellExecute = true,
            });
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动失败：" + ex.Message, "课堂转写",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
