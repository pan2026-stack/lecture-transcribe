"""生成单文件安装包：C# 自解压壳 + tar.xz 载荷。

比逐文件 LZMA 快很多，体积也小。
"""
import lzma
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
TAR_XZ = BUILD / 'payload.tar.xz'

print(f'=== 版本 {VERSION} ===')
if not (PAYLOAD / 'server.py').exists():
    print('[error] payload 不完整')
    sys.exit(1)

# ---------- 1) install.cmd ----------
INSTALL = (BUILD / 'install-template.txt')
if not INSTALL.exists():
    print('[error] 缺少 install-template.txt（安装脚本模板）')
    sys.exit(1)
text = INSTALL.read_text(encoding='utf-8').replace('%VERSION%', VERSION)
(PAYLOAD / 'install.cmd').write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
print('  已写入 install.cmd')

# ---------- 2) tar + xz ----------
tar_path = BUILD / 'payload.tar'
print('  打 tar ...')
t0 = time.time()
with tarfile.open(tar_path, 'w') as tf:
    for f in sorted(PAYLOAD.rglob('*')):
        if f.is_file():
            tf.add(f, arcname=str(f.relative_to(PAYLOAD)))
print(f'  tar {tar_path.stat().st_size / 1048576:.0f} MB，{time.time()-t0:.0f}s')

print('  压缩 xz（preset 3）...')
t0 = time.time()
if TAR_XZ.exists():
    TAR_XZ.unlink()
with open(tar_path, 'rb') as src, lzma.open(TAR_XZ, 'wb', preset=3) as dst:
    shutil.copyfileobj(src, dst, 4 << 20)
print(f'  tar.xz {TAR_XZ.stat().st_size / 1048576:.0f} MB，{time.time()-t0:.0f}s')

# ---------- 3) C# 壳 ----------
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
        if (start < 0)
        {
            Console.WriteLine("  [错误] 安装包损坏（找不到内置载荷）");
            Pause();
            return 1;
        }

        string work = Path.Combine(Path.GetTempPath(), "kb-setup-" + Guid.NewGuid().ToString("N").Substring(0, 8));
        Directory.CreateDirectory(work);
        string archive = Path.Combine(work, "payload.tar.xz");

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
            var tar = Process.Start(new ProcessStartInfo("tar", "-xJf \"" + archive + "\" -C \"" + work + "\"")
            { UseShellExecute = false, CreateNoWindow = true });
            tar.WaitForExit();
            if (!File.Exists(Path.Combine(work, "install.cmd")))
            {
                Console.WriteLine("  [错误] 解压失败");
                Pause();
                return 1;
            }

            var p = Process.Start(new ProcessStartInfo("cmd", "/c \"" + Path.Combine(work, "install.cmd") + "\"")
            { UseShellExecute = false, WorkingDirectory = work });
            p.WaitForExit();
            return p.ExitCode;
        }
        catch (Exception ex)
        {
            Console.WriteLine("  [错误] " + ex.Message);
            Pause();
            return 1;
        }
        finally
        {
            try { Directory.Delete(work, true); } catch { }
        }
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
                while (read < want)
                {
                    int n = fs.Read(buf, read, want - read);
                    if (n <= 0) break;
                    read += n;
                }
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

    static void Pause()
    {
        Console.WriteLine();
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

# ---------- 4) 拼装 ----------
with open(OUT_EXE, 'wb') as out, open(stub, 'rb') as s, open(TAR_XZ, 'rb') as p:
    shutil.copyfileobj(s, out)
    out.write(MARKER)
    shutil.copyfileobj(p, out)
print(f'\n生成成功：{OUT_EXE}（{OUT_EXE.stat().st_size / 1048576:.0f} MB）')

desk = pathlib.Path.home() / 'Desktop'
shutil.copy2(OUT_EXE, desk / OUT_EXE.name)
print('已复制到桌面')
