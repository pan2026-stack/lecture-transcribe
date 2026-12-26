"""Exercise annotations through HTTP handlers and exports without a network."""
from contextlib import closing
import html
from html.parser import HTMLParser
import http.client
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
from test_audio_recovery import MemoryConnection


PRIVATE = "批注私有标记"
TEXT = ("  " + PRIVATE + ' **粗体** <img src="invalid" onerror="alert(1)">\n'
        "[00:09] ![](https://invalid.test/a.png) [链接](https://invalid.test/)\n> ~~~~~\n尾空格  \n")
ANNOTATION = {"id": "local-only-id", "offsetMs": 4500, "text": TEXT}
SEGMENTS = [{"time": "00:04", "text": "前段", "tr": "translation"},
            {"time": "00:05", "text": "后段"}]


class AnnotationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for attr, value in {
            "SESSIONS": root / "sessions",
            "AUDIO_DIR": root / "audio",
            "SESSION_INDEX_FILE": root / "index.json",
            "STATS_FILE": root / "stats.json",
            "LOGS": root / "logs",
            "LOG_PATH": root / "logs" / "server.log",
            "PROBLEM_LOG": root / "logs" / "problem.log",
        }.items():
            self.start_patch(patch.object(server, attr, value))
        cfg = dict(server.DEFAULT_CONFIG, obsidian_inbox="", notes_api_key="fake-key",
                   notes_base_url="http://provider.invalid")
        self.start_patch(patch.object(server, "load_config", return_value=cfg))
        self.start_patch(patch.object(server.urllib.request, "urlopen",
                                      side_effect=AssertionError("network prohibited")))
        self.requests = []
        self.start_patch(patch.object(server, "api_request", side_effect=self.fake_provider))

    def start_patch(self, patcher):
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def fake_provider(self, request, **_kwargs):
        self.requests.append(request.data.decode("utf-8"))
        content = "<<<ARTICLE>>>\n# 讲稿\n模型正文\n<<<NOTES>>>\n# 笔记\n模型笔记"
        return io.BytesIO(json.dumps({"choices": [{"message": {"content": content},
                                                  "finish_reason": "stop"}]}).encode())

    def post(self, path, **payload):
        body = json.dumps(payload).encode()
        headers = f"POST {path} HTTP/1.0\r\nContent-Length: {len(body)}\r\n\r\n"
        conn = MemoryConnection(headers.encode("ascii") + body)
        server.Handler(conn, ("127.0.0.1", 1), None)
        conn.input = io.BytesIO(conn.output.getvalue())
        with closing(http.client.HTTPResponse(conn)) as response:
            response.begin()
            return response.status, json.load(response)

    def save(self, **fields):
        payload = dict(title="批注假课程", session="S1790000000000", segments=SEGMENTS)
        status, result = self.post("/api/save", **(payload | fields))
        self.assertEqual(status, 200, result)
        return Path(result["path"])

    def assert_literal_export(self, path, text=TEXT):
        output = server.export_doc(str(path), "html")[0].decode()
        self.assertIn(html.escape(text), output)
        self.assertNotIn('<img ', output)
        with zipfile.ZipFile(io.BytesIO(server.export_doc(str(path), "docx")[0])) as docx:
            doc = ET.fromstring(docx.read("word/document.xml"))
        ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
        runs = ["".join(node.text or "" if node.tag == ns + "t" else
                        "\n" if node.tag == ns + "br" else "\t"
                        for node in run if node.tag in (ns + "t", ns + "br", ns + "tab"))
                for run in doc.iter(ns + "r")]
        self.assertIn(text, runs)

    def test_save_interleaves_and_resaves_one_copy(self):
        annotations = [dict(ANNOTATION, id="later", offsetMs=9000, text="晚批注"), ANNOTATION,
                       ANNOTATION, dict(ANNOTATION, id="zero", offsetMs=0, text="零批注")]
        path = self.save(annotations=annotations)
        self.assertEqual(path, self.save(annotations=annotations))
        self.assertEqual(path, self.save())  # Legacy resave preserves existing annotations.
        md = path.read_text(encoding="utf-8")
        positions = [md.find(s) for s in ("零批注", "[00:04] 前段", "↳ translation",
                                            PRIVATE, "[00:05] 后段", "晚批注", "## 纯文本")]
        self.assertEqual(positions, sorted(positions))
        self.assertNotIn(-1, positions)
        self.assertEqual(md.count(PRIVATE), 1)
        self.assertNotRegex(md, r"(?m)^\s*\[00:09\]")
        self.assertEqual(list(path.parent.glob("*转写稿.md")), [path])
        self.assert_literal_export(path)

    def test_notes_keep_literal_annotations_out_of_model_and_export_both_files(self):
        for _ in range(2):
            status, result = self.post("/api/notes", title="批注假课程", segments=SEGMENTS,
                                       annotations=[ANNOTATION, ANNOTATION])
            self.assertEqual(status, 200, result)
            for kind in ("article", "notes"):
                rendered = result[kind]
                self.assertEqual(rendered.count("## 我的批注"), 1)
                self.assertEqual(rendered.count(PRIVATE), 1)
                path = Path(result[kind + "_path"])
                self.assertEqual(path.read_text(encoding="utf-8").count(PRIVATE), 1)
                self.assert_literal_export(path)
        self.assertEqual(len(list(path.parent.glob("*.md"))), 2)
        self.assertEqual(len(self.requests), 2)
        for body in self.requests:
            self.assertIn("前段", body)
            self.assertNotIn(PRIVATE, body)
            self.assertNotIn("local-only-id", body)

    def test_regeneration_across_seconds_keeps_one_pair_for_a_long_title(self):
        title = "[假课]" + "课程" * 20
        strftime = time.strftime
        for second in ("01", "02"):
            with patch.object(server.time, "strftime", side_effect=lambda fmt, *args:
                              "20261121-1200" + second if fmt == "%Y%m%d-%H%M%S"
                              else strftime(fmt, *args)):
                status, result = self.post("/api/notes", title=title, segments=SEGMENTS,
                                           annotations=[ANNOTATION])
            self.assertEqual(status, 200, result)
        self.assertEqual(len(list(server.SESSIONS.glob("*.md"))), 2)

    def test_screenshot_backfill_keeps_exact_annotation_and_ignores_literal_image_name(self):
        text = "  before\r\n![](fake.png)\rafter\t  "
        path = self.save(annotations=[dict(ANNOTATION, text=text)])
        shot = path.parent / "fake.png"
        shot.write_bytes(b"fake shot")
        with patch.object(server, "shot_file", return_value=shot):
            status, result = self.post("/api/shot/backfill", paths=[str(path)], name=shot.name)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["updated"], [str(path)])
        self.assertIn(b">   before\r\n> ![](fake.png)\r> after\t  ", path.read_bytes())

    def test_history_uses_saved_source_and_never_sends_parsed_annotation_lines(self):
        path = self.save(annotations=[ANNOTATION])
        md = path.read_text(encoding="utf-8")
        parsed = [{"time": m[1], "text": m[2]} for m in
                  re.finditer(r"(?m)^\s*\[(\d+:\d\d)\]\s*(.+)$", md)]
        self.assertEqual(parsed, SEGMENTS_WITHOUT_TRANSLATIONS)
        # A stale history client can still submit a contaminated parse.
        parsed.append({"time": "00:09", "text": "泄漏候选 " + PRIVATE})
        status, result = self.post("/api/notes", source=str(path), segments=parsed)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["notes"].count(PRIVATE), 1)
        self.assertEqual(len(self.requests), 1)
        self.assertIn("[00:04] 前段", self.requests[0])
        self.assertNotIn(PRIVATE, self.requests[0])
        self.assertNotIn("泄漏候选", self.requests[0])

    def test_source_only_history_accepts_legacy_and_annotated_transcripts(self):
        for annotations in ([], [ANNOTATION]):
            with self.subTest(annotations=bool(annotations)):
                path = self.save(title="历史假课程", duration="00:20", annotations=annotations)
                status, result = self.post("/api/notes", source=str(path))
                self.assertEqual(status, 200, result)
                self.assertIn("历史假课程", Path(result["notes_path"]).name)
                self.assertIn("时长 00:20", self.requests[-1])
                self.assertIn("[00:04] 前段", self.requests[-1])
                self.assertNotIn(PRIVATE, self.requests[-1])
                self.assertEqual(result["notes"].count(PRIVATE), len(annotations))

    def test_legacy_timestamp_filename_is_readable_for_notes_but_not_reusable_for_save(self):
        path = server.SESSIONS / "20200102-030405-旧版假课.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        content = "# 旧版假课\n\n[00:02] 旧版假字幕\n"
        path.write_text(content, encoding="utf-8")
        self.assertIn(str(path), [item["path"] for item in server.list_history()
                                  if item["kind"] == "转写稿"])
        status, result = self.post("/api/notes", source=str(path))
        self.assertEqual(status, 200, result)
        self.assertIn("[00:02] 旧版假字幕", self.requests[-1])

        outside = path.parent.parent / path.name
        outside.write_text(content, encoding="utf-8")
        status, result = self.post("/api/notes", source=str(outside))
        self.assertEqual(status, 400, result)
        self.assertEqual(len(self.requests), 1)
        self.assertNotEqual(self.save(basePath=str(path), resume=True), path)
        self.assertEqual(path.read_text(encoding="utf-8"), content)

    @unittest.skipUnless(shutil.which("node"), "Node is required to run the application renderer")
    def test_app_preview_displays_annotation_as_literal_and_keeps_ordinary_images(self):
        path = self.save(annotations=[ANNOTATION])
        md = path.read_text(encoding="utf-8") + "\n![](ordinary.png)\n"
        script = """
const fs = require('node:fs');
const source = fs.readFileSync('app.js', 'utf8');
const start = source.indexOf('  function mdToHtml(md)');
const end = source.indexOf('  const notesNav', start);
const mdToHtml = new Function(source.slice(start, end) + '\\nreturn mdToHtml;')();
process.stdout.write(mdToHtml(fs.readFileSync(0, 'utf8')));
"""
        output = subprocess.run(["node", "-e", script], input=md, encoding="utf-8",
                                capture_output=True, check=True,
                                cwd=Path(__file__).resolve().parents[1]).stdout

        class Preview(HTMLParser):
            in_pre = False
            text = ""

            def handle_starttag(self, tag, attrs):
                if tag == "pre":
                    self.in_pre = True

            def handle_endtag(self, tag):
                if tag == "pre":
                    self.in_pre = False

            def handle_data(self, data):
                if self.in_pre:
                    self.text += data

        preview = Preview()
        preview.feed(output)
        self.assertEqual(preview.text, TEXT)
        self.assertEqual(output.count("<img "), 1)
        self.assertIn('src="ordinary.png"', output)
        self.assertNotIn("<a href=", output)
        self.assertNotIn('data-t="00:09"', output)
        self.assertIn('data-t="00:04"', output)
        self.assertNotIn("lecture-annotation", output)

    def test_long_notes_keep_annotations_out_of_every_model_request(self):
        segments = [{"time": f"00:0{i}", "text": "课堂正文" * 2300} for i in range(3)]
        status, result = self.post("/api/notes", segments=segments, annotations=[ANNOTATION])
        self.assertEqual(status, 200, result)
        self.assertGreaterEqual(len(self.requests), 3)
        self.assertTrue(all(PRIVATE not in body and "local-only-id" not in body
                            for body in self.requests))
        self.assertEqual(result["article"].count(PRIVATE), 1)
        self.assertEqual(result["notes"].count(PRIVATE), 1)

    def test_offsets_are_nonnegative_integer_milliseconds(self):
        for route in ("/api/save", "/api/notes"):
            for offset in (-1, True, 1.25, "3"):
                with self.subTest(route=route, offset=offset):
                    status, result = self.post(route, segments=SEGMENTS,
                                               annotations=[dict(ANNOTATION, offsetMs=offset)])
                    self.assertEqual(status, 400, result)
        self.assertEqual(self.requests, [])
        self.assertEqual(list(server.SESSIONS.glob("*.md")), [])

    def test_failed_replace_keeps_original_transcript_and_annotations_together(self):
        path = self.save(annotations=[ANNOTATION])
        before = path.read_bytes()
        with patch.object(server.os, "replace", side_effect=OSError("replace failed")):
            status, _ = self.post("/api/save", basePath=str(path), segments=SEGMENTS,
                                  annotations=[dict(ANNOTATION, text="new annotation")])
        self.assertEqual(status, 500)
        self.assertIn(PRIVATE.encode(), before)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(list(path.parent.glob("*.tmp-*")), [])

    def test_annotation_only_save_and_explicit_empty_list(self):
        path = self.save(segments=[], annotations=[ANNOTATION])
        self.assert_literal_export(path)
        status, result = self.post("/api/notes", segments=[], annotations=[ANNOTATION])
        self.assertEqual(status, 400, result)
        self.assertEqual(len(self.requests), 0)
        self.assertEqual(path, self.save(segments=[], annotations=[]))
        self.assertNotIn(PRIVATE, path.read_text(encoding="utf-8"))


SEGMENTS_WITHOUT_TRANSLATIONS = [{"time": "00:04", "text": "前段"},
                                 {"time": "00:05", "text": "后段"}]


if __name__ == "__main__":
    unittest.main(verbosity=2)
