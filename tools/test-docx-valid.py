"""校验导出的 docx 是不是合法 OOXML（用 python-docx 解析）。"""
import io
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
import export as ex  # noqa: E402

from PIL import Image, ImageDraw  # noqa: E402

img = Image.new('RGB', (1200, 675), (30, 90, 160))
ImageDraw.Draw(img).rectangle([60, 60, 360, 240], fill=(250, 200, 60))
buf = io.BytesIO()
img.save(buf, 'JPEG', quality=80)

md = """# 导出校验

## 一、搜索问题 [01:30]

- 形式化：初始状态、动作、转移模型
- 目标测试：判断是否到达目标

![[课堂截图-测试.jpg]]
> 截图 01:35

## 二、启发式 [05:00]

- 曼哈顿距离可采纳
"""

images = {'课堂截图-测试.jpg': (buf.getvalue(), 'image/jpeg')}

with tempfile.TemporaryDirectory() as tmp:
    out = pathlib.Path(tmp) / 'test.docx'
    ex.md_to_docx(md, '导出校验', out, images)
    print('docx 大小:', out.stat().st_size, '字节')

    try:
        import docx  # python-docx
    except ImportError:
        print('没有 python-docx，跳过结构校验')
        raise SystemExit(0)

    doc = docx.Document(str(out))
    print('段落数:', len(doc.paragraphs))
    print('内嵌图片数:', len(doc.inline_shapes))
    for shape in doc.inline_shapes:
        print('  图片尺寸:', shape.width.cm, 'x', shape.height.cm, 'cm')
    print('第一段:', doc.paragraphs[0].text[:20])
    ok = len(doc.inline_shapes) == 1
    print('结论:', '通过' if ok else '图片没进去')

# HTML 也顺带校验
html = ex.md_to_html(md, '导出校验', images)
print('html 内嵌图:', html.count('data:image'), '| figure:', html.count('<figure>'))
print('grid 图尺寸解析:', ex.image_size(buf.getvalue()))
