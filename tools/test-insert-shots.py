"""审查修复后的回归：截图全链路 + 导出 + 旁挂 + 章节归属。"""
import io
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
import server  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

BASE = 'http://127.0.0.1:8899'

print('=== 1) 单测：章节乱序 / 行尾后缀 / 早于首章 ===')
md = '''# 笔记
## 摘要
摘要正文
## 一、后讲的内容 [10:00]
A 段
## 二、先讲的内容 [05:00]（重点）
B 段
## 三、结论 [1:05:52] 补充
C 段
'''
out = server.insert_shots(md, [])
print('空 shots 原样返回:', out == md)

# 造两张真实图片文件，让 insert_shots 的“文件必须存在”校验通过
import tempfile
tmpdir = pathlib.Path(tempfile.mkdtemp())
for name in ('t-a.jpg', 't-b.jpg', 't-c.jpg'):
    Image.new('RGB', (320, 180), (30, 90, 160)).save(tmpdir / name, 'JPEG')
orig_shot_file = server.shot_file
server.shot_file = lambda n: (tmpdir / n) if (tmpdir / n).exists() else None
try:
    out = server.insert_shots(md, [
        {'sec': 360, 'name': 't-a.jpg'},   # 05:60 应归「二、先讲的内容 [05:00]」
        {'sec': 640, 'name': 't-b.jpg'},   # 10:40 应归「一、后讲的内容 [10:00]」
        {'sec': 60, 'name': 't-c.jpg'},    # 01:00 早于所有带时间章节 → 放第一个带时间章节前
    ])
finally:
    server.shot_file = orig_shot_file

lines = out.splitlines()
def where(name):
    idx = next((i for i, l in enumerate(lines) if name in l), -1)
    head = ''
    for j in range(idx, -1, -1):
        if lines[j].startswith('## '):
            head = lines[j]
            break
    return head

print('05:60 的图归属:', where('t-a.jpg'))
print('10:40 的图归属:', where('t-b.jpg'))
print('01:00 的图归属:', where('t-c.jpg'))

ok_a = '先讲' in where('t-a.jpg')
ok_b = '后讲' in where('t-b.jpg')
ok_c = where('t-c.jpg') == '## 课堂截图'
print('乱序章节归属正确:', ok_a and ok_b)
print('早于首章进附录:', ok_c)
