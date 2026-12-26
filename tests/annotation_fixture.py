from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
if not ROOT.is_relative_to(Path(tempfile.gettempdir()).resolve()):
    raise SystemExit("Run this fixture in an isolated copy under the system temp directory.")

from browser_fixture import Handler, server


requests = []


def mock_notes(_config, messages, _max_tokens, *_):
    requests.append(messages)
    if Path(sys.argv[1]).name == "test_time_anchor_integration.cjs":
        return ("<<<ARTICLE>>>\n## 完整讲稿 [00:42]\n假课程内容。\n<<<NOTES>>>\n"
                "## 摘要\n假课程结论。[00:42]\n"
                + "\n".join("假摘要段落。" for _ in range(24))
                + "\n## 原文\n假引用\n"
                + "\n".join("假引用段落。" for _ in range(24))
                + "\n## 相关\n假延伸阅读")
    return "<<<ARTICLE>>>\n## 完整讲稿\n假课程内容。\n<<<NOTES>>>\n## 结构化笔记\n假课程结论。"


class FixtureHandler(Handler):
    def do_GET(self):
        if self.path == "/__annotation_test/requests":
            return self._json(200, {"requests": requests})
        return super().do_GET()


def main():
    assert ROOT == server.BASE == server.DATA
    with tempfile.TemporaryDirectory(prefix="annotation-fake-") as directory:
        data = Path(directory)
        server.DATA = data
        server.CONFIG_PATH = data / "config.json"
        server.SESSIONS = data / "sessions"
        server.AUDIO_DIR = server.SESSIONS / "_audio"
        server.SESSION_INDEX_FILE = server.SESSIONS / ".session-index.json"
        server.STATS_FILE = server.SESSIONS / "stats.json"
        server._default_inbox = lambda: data / "inbox"
        config = dict(server.DEFAULT_CONFIG, api_key="fixture-asr", notes_api_key="fixture-notes",
                      asr_mode="cloud", obsidian_inbox="", segment_seconds=3)
        server.load_config = lambda: dict(config)
        server.transcribe = lambda audio, language: "假课程转写"
        server._notes_chat_full = mock_notes
        server.chatter = lambda payload: {"line": ""}
        server.health = lambda: {"asr": {"ok": True}, "notes": {"ok": True}}
        server._probe_outbound = lambda: False
        server._schedule_client_close = lambda: None
        server._start_wake_thread = lambda: None
        server.save_session({
            "title": "Synthetic smoke lesson", "session": "synthetic-smoke",
            "duration": "00:15", "segments": [{"seq": 1, "time": "00:00", "text": "假课程内容"}],
        })
        address = "http://127.0.0.1:8898"
        extra = sys.argv[2:]
        if extra[:1] == ["--fixture-url-qa"]:
            address += "/?qa=1"
            extra = extra[1:]
        command = [sys.executable if sys.argv[1].endswith(".py") else "node",
                   sys.argv[1], address, *extra]
        with ThreadingHTTPServer(("127.0.0.1", 8898), FixtureHandler) as http:
            worker = threading.Thread(target=http.serve_forever, daemon=True)
            worker.start()
            try:
                return subprocess.run(command, cwd=ROOT, timeout=150).returncode
            finally:
                http.shutdown()
                worker.join()


if __name__ == "__main__":
    sys.exit(main())
