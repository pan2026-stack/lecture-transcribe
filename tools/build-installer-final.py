"""最终版安装包构建：tar（单文件）+ 流式 gzip + C# 壳。

为什么这样：
- 直接 tarfile(w:gz) 会逐个文件压缩，8000 多个小文件被杀软逐个扫，慢到不可用
- 先打成单个 tar，再对单个大文件流式 gzip，速度 16-60MB/s，几十秒搞定
"""
import pathlib
import shutil
import subprocess
import sys
import tarfile
import time
import zlib

LIVE = pathlib.Path(r'D:\DSH-Data\workspace\lecture-transcribe')
BUILD = pathlib.Path(r'D:\DSH-Data\workspace\installer')
PAYLOAD = BUILD / 'payload'
VERSION = (LIVE / 'VERSION').read_text(encoding='utf-8').strip().lstrip('\ufeff') or '0.0.0'
OUT_EXE = BUILD / f'课堂转写-安装包-v{VERSION}.exe'
MARKER = b'##KBPAYLOAD##'
TAR = BUILD / 'payload.tar'
GZ = BUILD / 'payload.tar.gz'

print(f'=== 版本 {VERSION} ===')

# 1) 用最新模板生成 install.cmd
tpl = (BUILD / 'install-template.txt').read_text(encoding='utf-8')
text = tpl.replace('%VERSION%', VERSION)
assert 'payload.zip' not in text and 'SRCQ' in text
(PAYLOAD / 'install.cmd').write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
print('  install.cmd 已更新（含 SRCQ 修正）')

# 1.5) 把程序文件 + 本地识别资源同步进 payload
#      （local_asr.py / vendor/sherpa / models/sensevoice 漏一个，装出来的就是旧版
#       或没有本地识别；payload_sync 里有断言，缺文件直接退出）
sys.path.insert(0, str(LIVE / 'tools'))
import payload_sync                      # noqa: E402
info = payload_sync.sync(LIVE, PAYLOAD)
print(f"  已同步 {len(info['files'])} 项（新增 {info['bytes'] / 1048576:.1f} MB："
      f"local_asr.py + vendor/sherpa + models/sensevoice）")

# 2) tar
print('  打 tar（用系统 tar，比 Python 逐文件快一个数量级）...')
t0 = time.time()
if TAR.exists():
    TAR.unlink()
r = subprocess.run(['tar', '-cf', str(TAR), '-C', str(PAYLOAD), '.'], capture_output=True)
if r.returncode != 0 or not TAR.exists():
    print('  系统 tar 失败，回退 Python ...')
    with tarfile.open(TAR, 'w') as tf:
        for f in sorted(PAYLOAD.rglob('*')):
            if f.is_file():
                tf.add(f, arcname=str(f.relative_to(PAYLOAD)))
print(f'  tar {TAR.stat().st_size / 1048576:.0f} MB，{time.time()-t0:.0f}s')

# 3) 流式 gzip（单文件，快）
print('  流式 gzip ...')
t0 = time.time()
if GZ.exists():
    GZ.unlink()
comp = zlib.compressobj(6, zlib.DEFLATED, 31)   # 31 = gzip 头
with open(TAR, 'rb') as src, open(GZ, 'wb') as dst:
    while True:
        chunk = src.read(8 << 20)
        if not chunk:
            break
        dst.write(comp.compress(chunk))
    dst.write(comp.flush())
print(f'  tar.gz {GZ.stat().st_size / 1048576:.0f} MB，{time.time()-t0:.0f}s')

# 4) C# 壳（每次重写，避免用到旧版本）
CS = pathlib.Path(BUILD / 'Installer.cs')
CS.write_text(r'''using System;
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
''', encoding='utf-8')
print('  Installer.cs 已重写')
stub = BUILD / 'stub.exe'
csc = r'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
r = subprocess.run([csc, '/nologo', '/target:exe', f'/out:{stub}', str(CS)],
                   capture_output=True, text=True, encoding='utf-8', errors='ignore')
print('  csc:', r.returncode, (r.stdout or '').strip()[:200])

# 启动器：带图标，安装后的快捷方式指向它
launcher_cs = LIVE / 'tools' / 'launcher.cs'
launcher_exe = LIVE / '课堂转写.exe'
if launcher_cs.exists():
    r2 = subprocess.run([csc, '/nologo', '/target:winexe', f'/win32icon:{LIVE / "app.ico"}',
                         f'/out:{launcher_exe}', str(launcher_cs)],
                        capture_output=True, text=True, encoding='utf-8', errors='ignore')
    print('  启动器:', 'OK' if launcher_exe.exists() else (r2.stdout or '')[:120])
if not stub.exists():
    sys.exit(1)

# 5) 拼接
with open(OUT_EXE, 'wb') as out, open(stub, 'rb') as s, open(GZ, 'rb') as p:
    shutil.copyfileobj(s, out)
    out.write(MARKER)
    shutil.copyfileobj(p, out)

print(f'\n生成成功：{OUT_EXE}（{OUT_EXE.stat().st_size / 1048576:.0f} MB）')
desk = pathlib.Path.home() / 'Desktop'
shutil.copy2(OUT_EXE, desk / OUT_EXE.name)
print('已复制到桌面')
