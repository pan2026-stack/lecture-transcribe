"""快速版安装包：tar.gz 载荷 + C# 自解压壳。

xz 在这台机器上太慢（160MB 要 10 分钟以上），gzip 一分钟能压完、体积也够用。
"""
import pathlib
import shutil
import subprocess
import sys
import tarfile
import time

LIVE = pathlib.Path(r'D:\DSH-Data\workspace\lecture-transcribe')
BUILD = pathlib.Path(r'D:\DSH-Data\workspace\installer')
PAYLOAD = BUILD / 'payload'
VERSION = (LIVE / 'VERSION').read_text(encoding='utf-8').strip().lstrip('\ufeff') or '0.0.0'
OUT_EXE = BUILD / f'课堂转写-安装包-v{VERSION}.exe'
MARKER = b'##KBPAYLOAD##'
ARCHIVE = BUILD / 'payload.tar.gz'

print(f'=== 版本 {VERSION} ===')

# install.cmd 必须是最新模板
tpl = (BUILD / 'install-template.txt').read_text(encoding='utf-8')
text = tpl.replace('%VERSION%', VERSION)
assert 'payload.zip' not in text
(PAYLOAD / 'install.cmd').write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
print('  install.cmd 已更新')

# 打 tar.gz
print('  打包 tar.gz ...')
t0 = time.time()
if ARCHIVE.exists():
    ARCHIVE.unlink()
with tarfile.open(ARCHIVE, 'w:gz', compresslevel=6) as tf:
    for f in sorted(PAYLOAD.rglob('*')):
        if f.is_file():
            tf.add(f, arcname=str(f.relative_to(PAYLOAD)))
print(f'  {ARCHIVE.name} {ARCHIVE.stat().st_size / 1048576:.0f} MB，用时 {time.time()-t0:.0f}s')

# C# 壳（解压 -xzf）
CS = r'''using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class Installer
{
    static readonly byte[] Marker = Encoding.ASCII.GetBytes("##KBPAYLOAD##");

    static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        string self = Process.GetCurrentProcess().MainModule.FileName;
        Console.WriteLine();
        Console.WriteLine("  课堂转写 安装程序");
        Console.WriteLine();

        long start = FindPayloadOffset(self);
        if (start < 0) { Fail("安装包损坏（找不到内置载荷）"); return 1; }

        string work = Path.Combine(Path.GetTempPath(), "kb-setup-" + Guid.NewGuid().ToString("N").Substring(0, 8));
        Directory.CreateDirectory(work);
        string archive = Path.Combine(work, "payload.tar.gz");

        Console.WriteLine("  正在释放安装文件（大约 1 分钟，窗口别关）...");
        try
        {
            using (var src = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var dst = new FileStream(archive, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                src.Seek(start, SeekOrigin.Begin);
                byte[] buf = new byte[1 << 20];
                int n;
                while ((n = src.Read(buf, 0, buf.Length)) > 0) dst.Write(buf, 0, n);
            }

            Console.WriteLine("  正在解压...");
            var tar = Process.Start(new ProcessStartInfo("tar", "-xzf \"" + archive + "\" -C \"" + work + "\"")
            { UseShellExecute = false, CreateNoWindow = true });
            tar.WaitForExit();
            if (!File.Exists(Path.Combine(work, "install.cmd"))) { Fail("解压失败"); return 1; }

            var p = Process.Start(new ProcessStartInfo("cmd", "/c \"" + Path.Combine(work, "install.cmd") + "\"")
            { UseShellExecute = false, WorkingDirectory = work });
            p.WaitForExit();
            return p.ExitCode;
        }
        catch (Exception ex) { Fail(ex.Message); return 1; }
        finally { try { Directory.Delete(work, true); } catch { } }
    }

    static long FindPayloadOffset(string path)
    {
        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            const int Chunk = 4 << 20;
            long size = fs.Length;
            byte[] buf = new byte[Chunk + Marker.Length];
            long pos = Math.Max(0, size - Chunk - Marker.Length);
            while (pos >= 0)
            {
                fs.Seek(pos, SeekOrigin.Begin);
                int want = (int)Math.Min(buf.Length, size - pos);
                int read = 0;
                while (read < want) { int n = fs.Read(buf, read, want - read); if (n <= 0) break; read += n; }
                for (int i = read - Marker.Length; i >= 0; i--)
                {
                    bool hit = true;
                    for (int j = 0; j < Marker.Length; j++)
                        if (buf[i + j] != Marker[j]) { hit = false; break; }
                    if (hit) return pos + i + Marker.Length;
                }
                if (pos == 0) break;
                pos = Math.Max(0, pos - Chunk);
            }
        }
        return -1;
    }

    static void Fail(string msg)
    {
        Console.WriteLine("  [错误] " + msg);
        Console.WriteLine("  按任意键关闭...");
        try { Console.ReadKey(true); } catch { }
    }
}
'''
cs_path = BUILD / 'Installer.cs'
cs_path.write_text(CS, encoding='utf-8')
stub = BUILD / 'stub.exe'
csc = r'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
r = subprocess.run([csc, '/nologo', '/target:exe', f'/out:{stub}', str(cs_path)],
                   capture_output=True, text=True, encoding='utf-8', errors='ignore')
print('  csc:', r.returncode, (r.stdout or '').strip()[:200])
if not stub.exists():
    sys.exit(1)

with open(OUT_EXE, 'wb') as out, open(stub, 'rb') as s, open(ARCHIVE, 'rb') as p:
    shutil.copyfileobj(s, out)
    out.write(MARKER)
    shutil.copyfileobj(p, out)

print(f'\n生成成功：{OUT_EXE}（{OUT_EXE.stat().st_size / 1048576:.0f} MB）')
desk = pathlib.Path.home() / 'Desktop'
shutil.copy2(OUT_EXE, desk / OUT_EXE.name)
print('已复制到桌面')
