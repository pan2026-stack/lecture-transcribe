"""Exercise recovery through the real HTTP handlers with fake WAVs and no upstream."""
import concurrent.futures
from contextlib import closing
import http.client
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import server


SID = "S1790000000000"
OTHER_SID = "S1790000000001"
TEXT = "isolated recognition result"


class RecoveryHandler(server.Handler):
    drop_response = False

    def _json(self, code, data):
        if self.path == "/api/transcribe-file" and self.drop_response:
            type(self).drop_response = False
            return
        return super()._json(code, data)


class MemoryConnection:
    def __init__(self, request):
        self.input = io.BytesIO(request)
        self.output = io.BytesIO()

    def makefile(self, *_):
        return self.input

    def sendall(self, data):
        self.output.write(data)


class AudioRecoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.audio_dir = root / "sessions" / "_audio"
        self.config = dict(server.DEFAULT_CONFIG, keep_audio=False)
        for attr, value in {
            "SESSIONS": root / "sessions",
            "AUDIO_DIR": self.audio_dir,
            "SESSION_INDEX_FILE": root / "session-index.json",
            "STATS_FILE": root / "stats.json",
            "LOGS": root / "logs",
            "LOG_PATH": root / "logs" / "server.log",
            "PROBLEM_LOG": root / "logs" / "problem.log",
        }.items():
            self.start_patch(patch.object(server, attr, value))
        self.start_patch(patch.object(server, "load_config", return_value=self.config))
        self.start_patch(patch.object(server.urllib.request, "urlopen",
                                      side_effect=AssertionError("upstream prohibited")))
        self.asr = self.start_patch(patch.object(server, "transcribe", return_value=TEXT))
        RecoveryHandler.drop_response = False

    def start_patch(self, patcher):
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def call(self, path, payload=None):
        method = "GET" if payload is None else "POST"
        if isinstance(payload, bytes):
            body = payload
        else:
            body = b"" if payload is None else json.dumps(payload).encode("utf-8")
        headers = f"{method} {path} HTTP/1.0\r\nContent-Length: {len(body)}\r\n\r\n"
        conn = MemoryConnection(headers.encode("ascii") + body)
        RecoveryHandler(conn, ("127.0.0.1", 1), None)
        conn.input = io.BytesIO(conn.output.getvalue())
        with closing(http.client.HTTPResponse(conn)) as response:
            response.begin()
            return response.status, json.loads(response.read())

    def seed(self, seq=1, sid=SID, audio=b"fake WAV"):
        return Path(server.save_segment(sid, seq, audio))

    def recognize(self, seq=1, sid=SID, lang="zh"):
        return self.call("/api/transcribe-file", {"session": sid, "seq": seq, "lang": lang})

    def save(self, segments, sid=SID, **kwargs):
        return self.call("/api/save", {"session": sid, "title": "isolated test",
                                       "segments": segments, **kwargs})

    def segment(self, seq=1, text=TEXT):
        return {"seq": seq, "time": "00:00", "text": text}

    def test_audio_only_upload_ack_is_discoverable_before_asr_in_each_session(self):
        for sid, wav in ((SID, b"current WAV"), (OTHER_SID, b"background WAV")):
            status, ack = self.call(f"/api/segment?session={sid}&seq=1", wav)
            self.assertEqual(status, 200, ack)
            self.assertEqual(Path(ack["path"]).read_bytes(), wav)
        self.assertEqual(list(server.SESSIONS.glob("*.md")), [])
        self.asr.assert_not_called()

        # New requests, with only the session IDs carried over from before refresh.
        for sid in (SID, OTHER_SID):
            status, orphans = self.call(f"/api/orphans?session={sid}")
            self.assertEqual((status, orphans["session"]), (200, sid))
            self.assertEqual([f["seq"] for f in orphans["files"]], [1])
            self.assertEqual(self.call(f"/api/segments?session={sid}"), (200, {"seqs": [1]}))
        self.asr.assert_not_called()
        print("audio-only ACK: both sessions discoverable before ASR; no transcript or ASR calls")

    def test_lost_response_remains_discoverable_and_retry_uses_disk_result(self):
        wav = self.seed()
        RecoveryHandler.drop_response = True
        with self.assertRaises(http.client.RemoteDisconnected):
            self.recognize()
        status, orphans = self.call(f"/api/orphans?session={SID}")
        self.assertEqual((status, [f["seq"] for f in orphans["files"]]), (200, [1]))
        self.assertTrue(wav.is_file())
        self.assertEqual(self.call(f"/api/segments?session={SID}"), (200, {"seqs": [1]}))
        result = json.loads(wav.with_suffix(".asr.json").read_text(encoding="utf-8"))
        self.assertEqual(result["texts"]["zh"], TEXT)
        self.assertEqual(self.recognize(), (200, {"text": TEXT}))
        self.asr.assert_called_once_with(b"fake WAV", "zh")
        print("lost response: orphan seqs=[1], disk result present, retry ASR calls=1")

    def test_recognition_cache_checks_language_and_replaced_audio(self):
        self.seed()
        self.assertEqual(self.recognize(), (200, {"text": TEXT}))
        self.asr.return_value = "english result"
        self.assertEqual(self.recognize(lang="en"), (200, {"text": "english result"}))
        self.assertEqual(self.recognize(), (200, {"text": TEXT}))
        self.seed(audio=b"replacement WAV")
        self.asr.return_value = "replacement result"
        self.assertEqual(self.recognize(), (200, {"text": "replacement result"}))
        self.assertEqual(self.asr.call_count, 3)

    def test_concurrent_retries_share_one_recognition(self):
        self.seed()
        self.asr.side_effect = lambda *_: (time.sleep(.10) or TEXT)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            replies = [pool.submit(self.recognize) for _ in range(2)]
            self.assertEqual([r.result() for r in replies], [(200, {"text": TEXT})] * 2)
        self.asr.assert_called_once()

    def test_asr_failure_keeps_wav_retryable(self):
        wav = self.seed()
        self.asr.side_effect = [RuntimeError("fake ASR failure"), TEXT]
        self.assertEqual(self.recognize()[0], 400)
        self.assertTrue(wav.is_file())
        self.assertEqual(self.recognize(), (200, {"text": TEXT}))
        self.assertTrue(wav.is_file())
        self.assertEqual(self.asr.call_count, 2)

    def test_failed_transcript_or_sidecar_save_keeps_wav(self):
        wav = self.seed()
        self.assertEqual(self.recognize()[0], 200)
        for fn in ("save_session", "save_shots_sidecar"):
            with self.subTest(fn=fn), patch.object(server, fn, side_effect=OSError("fake disk failure")):
                status, data = self.save([self.segment()], shots=[])
                self.assertEqual(status, 500, data)
                self.assertTrue(wav.is_file())
                print(f"{fn} failure: HTTP {status}, WAV retained")
        self.assertEqual(self.recognize(), (200, {"text": TEXT}))
        self.asr.assert_called_once()

    def test_transcript_replace_failure_keeps_old_document_and_wav(self):
        status, data = self.save([self.segment(text="previous transcript")])
        self.assertEqual(status, 200)
        path = Path(data["path"])
        previous = path.read_bytes()
        wav = self.seed()
        self.assertEqual(self.recognize()[0], 200)
        replace = os.replace

        def fail_transcript_replace(src, dst):
            if dst == path:
                raise OSError("fake transcript commit failure")
            return replace(src, dst)

        with patch.object(server.os, "replace", side_effect=fail_transcript_replace):
            self.assertEqual(self.save([self.segment()])[0], 500)
        self.assertEqual(path.read_bytes(), previous)
        self.assertTrue(wav.is_file())
        self.assertEqual(list(path.parent.glob(f"{path.name}.tmp-*")), [])

        self.assertEqual(self.save([self.segment()]), (200, {"path": str(path)}))
        self.assertIn(TEXT, path.read_text(encoding="utf-8"))
        self.assertFalse(wav.exists())
        print("atomic save: replace failure kept old transcript and WAV; successful retry removed WAV")

    def test_concurrent_atomic_writes_use_unique_temporary_paths(self):
        server.SESSIONS.mkdir()
        path = server.SESSIONS / "concurrent.md"
        replace = os.replace
        sources = []
        ready = threading.Barrier(2)
        commit = threading.Lock()

        def concurrent_replace(src, dst):
            sources.append(src)
            ready.wait(timeout=3)
            with commit:
                return replace(src, dst)

        with patch.object(server.os, "replace", side_effect=concurrent_replace):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                for _ in pool.map(lambda text: server._atomic_write_text(path, text), ("one", "two")):
                    pass
        self.assertEqual(len(set(sources)), 2)
        self.assertIn(path.read_text(encoding="utf-8"), {"one", "two"})
        self.assertEqual(list(path.parent.glob(f"{path.name}.tmp-*")), [])
        print("concurrent atomic writes: 2 distinct temporary paths, both writes committed")

    def test_cleanup_failure_does_not_change_successful_save_response(self):
        wav = self.seed()
        self.assertEqual(self.recognize()[0], 200)
        with patch.object(server, "_cleanup_saved_audio", side_effect=OSError("fake cleanup failure")):
            status, data = self.save([self.segment()])
        self.assertEqual(status, 200, data)
        self.assertIn(TEXT, Path(data["path"]).read_text(encoding="utf-8"))
        self.assertTrue(wav.is_file())
        print("cleanup failure: HTTP 200, transcript readable, WAV retained for retry")

    def test_successful_save_cleans_only_matching_recovered_seq_in_session(self):
        wav = self.seed()
        other = self.seed(sid=OTHER_SID)
        not_saved = self.seed(seq=2)
        unrecognized = self.seed(seq=3)
        for seq, sid in ((1, SID), (1, OTHER_SID), (2, SID)):
            self.assertEqual(self.recognize(seq, sid)[0], 200)
        status, data = self.save([self.segment(), self.segment(seq=3)], shots=[])
        self.assertEqual(status, 200, data)
        self.assertIn(TEXT, Path(data["path"]).read_text(encoding="utf-8"))
        self.assertFalse(wav.exists())
        self.assertTrue(all(p.is_file() for p in (other, not_saved, unrecognized)))
        self.assertEqual(self.call(f"/api/segments?session={SID}"), (200, {"seqs": [2, 3]}))
        self.assertEqual(self.recognize(), (200, {"text": TEXT}))
        self.assertEqual(self.asr.call_count, 3)
        print("successful save: WAV 1 removed; same-session seqs 2/3 and other-session seq 1 retained")

    def test_empty_legacy_temporary_and_conflicting_saves_keep_audio(self):
        wav = self.seed()
        self.assertEqual(self.recognize()[0], 200)
        for segments, kwargs in [
            ([], {}),
            ([self.segment(text=" ")], {}),
            ([{"time": "00:00", "text": TEXT}], {}),
            ([self.segment()], {"temporary": True}),
            ([self.segment()], {"draft": True}),
            ([dict(self.segment(), fromDraft=True)], {}),
            ([self.segment(text="different content")], {}),
            ([self.segment(), self.segment(text="different content")], {}),
        ]:
            with self.subTest(segments=segments, kwargs=kwargs):
                self.assertEqual(self.save(segments, **kwargs)[0], 200)
                self.assertTrue(wav.is_file())

    def test_age_sweep_preserves_unconfirmed_wavs_and_empty_asr_result(self):
        wav = self.seed()
        unrecognized = self.seed(seq=2)
        old = time.time() - 10 * 86400
        for p in (wav, unrecognized):
            os.utime(p, (old, old))
        self.asr.return_value = ""
        self.assertEqual(self.recognize(), (200, {"text": ""}))
        self.assertEqual(server.sweep_audio(), 0)
        self.assertEqual(self.call(f"/api/segments?session={SID}"), (200, {"seqs": [1, 2]}))
        self.assertEqual(self.recognize(), (200, {"text": ""}))
        self.asr.assert_called_once()

    def test_keep_audio_survives_successful_save_and_sweep(self):
        self.config["keep_audio"] = True
        wav = self.seed()
        self.assertEqual(self.recognize()[0], 200)
        self.assertEqual(self.save([self.segment()])[0], 200)
        old = time.time() - 10 * 86400
        os.utime(wav, (old, old))
        self.assertEqual(server.sweep_audio(), 0)
        self.assertTrue(wav.is_file())
        print("keep_audio: confirmed WAV survived save and startup sweep")


if __name__ == "__main__":
    unittest.main()
