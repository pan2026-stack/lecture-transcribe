"""排查 IExpress：自定义 SED 能否headless 打包小包。"""
import pathlib
import shutil
import subprocess

B = pathlib.Path(r'D:\DSH-Data\workspace\installer\_probe')
if B.exists():
    shutil.rmtree(B)
B.mkdir(parents=True)

(B / 'install.cmd').write_bytes(b'@echo off\r\necho hello from installer\r\npause\r\n')
(B / 'data.txt').write_text('payload', encoding='utf-8')


def sed_text(target: str, files: list[str]) -> str:
    strings = '\r\n'.join(f'FILE{i}={n}' for i, n in enumerate(files))
    entries = '\r\n'.join(f'%FILE{i}%=' for i in range(len(files)))
    return (
        '[Version]\r\n'
        'Class=IEXPRESS\r\n'
        'SEDVersion=3\r\n'
        '[Options]\r\n'
        'PackagePurpose=InstallApp\r\n'
        'ShowInstallProgramWindow=1\r\n'
        'HideExtractAnimation=0\r\n'
        'UseLongFileName=1\r\n'
        'InsideCompressed=0\r\n'
        'CAB_FixedSize=0\r\n'
        'CAB_ResvCodeSigning=0\r\n'
        'RebootMode=N\r\n'
        'InstallPrompt=\r\n'
        'DisplayLicense=\r\n'
        'FinishMessage=\r\n'
        f'TargetName={target}\r\n'
        'FriendlyName=probe\r\n'
        'AppLaunched=install.cmd\r\n'
        'PostInstallCmd=<None>\r\n'
        'AdminQuietInstCmd=\r\n'
        'UserQuietInstCmd=\r\n'
        'SourceFiles=SourceFiles\r\n'
        '[Strings]\r\n'
        f'{strings}\r\n'
        '[SourceFiles]\r\n'
        f'SourceFiles0={B}\\\r\n'
        '[SourceFiles0]\r\n'
        f'{entries}\r\n'
    )


def build(name: str, files: list[str]) -> None:
    sed = B / f'{name}.sed'
    sed.write_text(sed_text(str(B / f'out-{name}.exe'), files), encoding='gbk', errors='replace')
    r = subprocess.run([r'C:\Windows\System32\iexpress.exe', '/N', '/Q', str(sed)],
                       capture_output=True, text=True, encoding='utf-8', errors='ignore',
                       timeout=180)
    out = B / f'out-{name}.exe'
    print(f'{name}: 退出码 {r.returncode} | 产物 {out.exists()} '
          f'({out.stat().st_size if out.exists() else 0} 字节)')
    for stream, text in (('stdout', r.stdout), ('stderr', r.stderr)):
        if text and text.strip():
            print(f'   {stream}: {text.strip()[:300]}')


build('ascii', ['install.cmd', 'data.txt'])
build('cn', ['install.cmd', 'data.txt'])
