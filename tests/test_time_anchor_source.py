"""Transcript-source HTTP regressions with isolated fake documents and model output."""
from contextlib import closing
import http.client
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from urllib.parse import urlencode
from unittest.mock import patch

import server
from test_audio_recovery import MemoryConnection


class TranscriptSourceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.sessions = self.root / "sessions"
        self.inbox = self.root / "vault" / "inbox"
        self.inbox.mkdir(parents=True)
        self.messages = []
        for name, value in {
            "SESSIONS": self.sessions,
            "LOGS": self.root / "logs",
            "PROBLEM_LOG": self.root / "logs" / "problem.log",
            "load_config": lambda: dict(server.DEFAULT_CONFIG, obsidian_inbox=str(self.inbox),
                                        notes_api_key="fake-key"),
            "_notes_chat_full": self.fake_model,
        }.items():
            patcher = patch.object(server, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def fake_model(self, cfg, messages, max_tokens):
        self.messages.extend(msg["content"] for msg in messages)
        return "<<<ARTICLE>>>\n## 假讲稿\n甲。\n<<<NOTES>>>\n## 假笔记\n乙。"

    def request(self, path, payload=None):
        body = json.dumps(payload).encode() if payload is not None else b""
        method = "POST" if payload is not None else "GET"
        head = f"{method} {path} HTTP/1.0\r\nContent-Length: {len(body)}\r\n\r\n"
        connection = MemoryConnection(head.encode("ascii") + body)
        server.Handler(connection, ("127.0.0.1", 1), None)
        connection.input = io.BytesIO(connection.output.getvalue())
        with closing(http.client.HTTPResponse(connection)) as response:
            response.begin()
            data = response.read()
            self.assertIn("application/json", response.getheader("Content-Type", ""),
                          f"HTTP {response.status}")
            return response.status, json.loads(data)

    def locate(self, path):
        return self.request("/api/transcript-source?" + urlencode({"path": str(path)}))

    def put(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def transcript(self, day, folder=None, suffix="-转写稿"):
        return self.put((folder or self.sessions) / f"202601{day:02}-030405-假课程{suffix}.md",
                        f"# 假课程\n\n- 时间：2026-01-{day:02} 03:04:05\n"
                        "- 时长：00:42\n- 片段数：1\n\n## 转写原文（带时间戳）\n\n"
                        "[00:42] 文件里保存的假转写。\n")

    def assert_source(self, doc, source):
        self.assertEqual(self.locate(doc), (200, {"path": str(source)}))
        print(f"HTTP 200 {Path(doc).name} -> {source.name}")

    def assert_saved_source(self, doc, source):
        lines = Path(doc).read_text(encoding="utf-8").split("---", 2)[1].splitlines()
        stored = [line.removeprefix("transcript_source: ") for line in lines
                  if line.startswith("transcript_source: ")]
        self.assertEqual([json.loads(value) for value in stored], [str(source)])
        self.assert_source(doc, source)

    def assert_error(self, doc, status):
        actual, result = self.locate(doc)
        self.assertEqual(actual, status, result)
        self.assertTrue(result.get("error"))
        self.assertNotIn("path", result)
        print(f"HTTP {actual} {Path(doc).name}: {result['error']}" if doc
              else f"HTTP {actual}: {result['error']}")

    def test_history_regeneration_persists_legacy_source_for_both_outputs(self):
        source = self.transcript(1, suffix="")
        self.transcript(2)
        status, result = self.request("/api/notes", {"source": str(source)})
        self.assertEqual(status, 200, result)
        self.assertIn("[00:42] 文件里保存的假转写。", "\n".join(self.messages))
        for key in ("article_path", "notes_path"):
            with self.subTest(key=key):
                self.assert_saved_source(result[key], source)
        self.assert_source(source, source)

    def test_transcript_source_uses_payload_text_and_survives_moving_the_note(self):
        source = self.transcript(1)
        status, result = self.request("/api/notes", {
            "title": "假课程", "transcriptSource": str(source),
            "segments": [{"time": "00:42", "text": "当前请求的假转写。"}],
        })
        self.assertEqual(status, 200, result)
        text = "\n".join(self.messages)
        self.assertIn("当前请求的假转写。", text)
        self.assertNotIn("文件里保存的假转写。", text)
        self.assertNotIn(str(source), text)
        self.assertNotIn("transcriptSource", text)
        self.assert_saved_source(result["article_path"], source)
        self.assert_saved_source(result["notes_path"], source)
        moved = Path(result["notes_path"]).rename(self.inbox.parent / "归档-假笔记.md")
        self.assert_source(moved, source)

    def test_local_fallback_writes_both_associations(self):
        source = self.transcript(1)
        self.inbox.rmdir()
        status, result = self.request("/api/notes", {"source": str(source)})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["where"], "sessions")
        for key in ("article_path", "notes_path"):
            self.assert_saved_source(result[key], source)

    def test_legacy_explicit_links_take_priority_over_course_metadata(self):
        source = self.transcript(1, self.inbox)
        self.transcript(2)
        article = self.put(self.inbox / "旧假讲稿.md",
                           f"# 假课程\n\n> 对应转写稿：[[{source.stem}]]\n")
        note = self.put(self.inbox / "旧假笔记.md",
                        f"# 假课程\n\n> 对应原文：[[{article.stem}]]\n"
                        "- 时间：2026-01-02 03:04:05\n")
        self.assert_source(note, source)
        self.put(self.inbox.parent / "归档" / article.name, article.read_text(encoding="utf-8"))
        self.assert_error(note, 409)

    def test_legacy_matches_exact_recording_time_and_title_only_when_unique(self):
        source = self.transcript(1)
        self.transcript(2)
        note = self.put(self.inbox / "旧假笔记.md",
                        "# 假课程\n\n- 时间：2026-01-01 03:04:05\n")
        self.assert_source(note, source)
        self.transcript(1, self.inbox)
        self.assert_error(note, 409)

    def test_title_only_never_selects_a_transcript(self):
        self.transcript(1)
        note = self.put(self.inbox / "旧假笔记.md", "# 假课程\n")
        self.assert_error(note, 404)
        self.transcript(2)
        self.assert_error(note, 404)

    def test_rejects_missing_exact_document_and_paths_outside_roots(self):
        source = self.transcript(1)
        outside = self.transcript(1, self.root / "sessions-other")
        self.assert_error("", 400)
        self.assert_error(outside, 400)
        self.assert_error(self.sessions / "归档" / source.name, 404)
        self.assert_error(self.put(self.sessions / "假文件.txt", "# 假课程\n"), 400)
        alias = self.sessions / "链接-转写稿.md"
        if os.name == "nt":
            import _winapi
            junction = self.sessions / "目录链接"
            _winapi.CreateJunction(str(outside.parent), str(junction))
            self.addCleanup(junction.rmdir)
            alias = junction / outside.name
        else:
            os.symlink(outside, alias)
        self.assert_error(alias, 400)

    def test_invalid_explicit_reference_stops_before_legacy_matching(self):
        self.transcript(1)
        outside = self.transcript(1, self.root / "outside")
        note = self.put(self.inbox / "旧假笔记.md",
                        f"# 假课程\n\n> 对应转写稿：[{outside.name}](<{outside}>)\n"
                        "- 时间：2026-01-01 03:04:05\n")
        self.assert_error(note, 400)

    def test_invalid_or_conflicting_post_source_stops_before_model(self):
        source = self.transcript(1)
        other = self.transcript(2)
        outside = self.transcript(1, self.root / "outside")
        for extra in ({"transcriptSource": str(outside)},
                      {"source": str(source), "transcriptSource": str(other)}):
            with self.subTest(extra=list(extra)):
                status, result = self.request("/api/notes", {
                    "segments": [{"time": "00:00", "text": "假转写"}], **extra,
                })
                self.assertEqual(status, 400, result)
                self.assertTrue(result.get("error"))
        self.assertFalse(self.messages, "无效来源不应触发模型请求")
