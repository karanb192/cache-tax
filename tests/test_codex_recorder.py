import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from codex import cache_tax as tax
from test_codex import EVENT, state

PLUGIN = Path(tax.__file__).parent


class Recorder(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        root = Path(temp.name)
        target = os.environ.get("CARGO_TARGET_DIR", root / "target")
        subprocess.run(
            ["cargo", "install", "--locked", "--path", "recorder", "--root", root,
             "--no-track", "--target-dir", target], cwd=PLUGIN, check=True)
        cls.binary = root / "bin/cache-tax-record"
        hooks = json.loads((PLUGIN / "hooks/hooks.json").read_text())
        cls.command = hooks["hooks"]["PostModelRequest"][0]["hooks"][0]["command"]

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plugin = self.root / "plugin with spaces"
        shutil.copytree(PLUGIN / "hooks", self.plugin / "hooks")
        shutil.copyfile(tax.__file__, self.plugin / "cache_tax.py")
        self.exe = self.plugin / "bin/cache-tax-record"
        self.exe.parent.mkdir()
        shutil.copy2(self.binary, self.exe)
        env = patch.dict(os.environ, HOME=temp.name, PLUGIN_ROOT=str(self.plugin),
                         PLUGIN_DATA=temp.name)
        env.start()
        self.addCleanup(env.stop)

    def hook(self, event, fallback=False, **env):
        # No Python on PATH in native tests. A silent fallback would mask a broken launcher.
        if not fallback:
            env["PATH"] = str(self.root / "empty")
        payload = event if isinstance(event, str) else json.dumps(event)
        result = subprocess.run(["/bin/sh", "-c", self.command], cwd=self.root,
                                env={**os.environ, **env}, input=payload,
                                text=True, capture_output=True, timeout=2)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_private_database_and_python_footer(self):
        event = dict(EVENT, thread_id="thread-β", cwd="private-data", transcript_path="secret")
        start = time.time_ns()
        self.hook(event)
        end = time.time_ns()
        db = tax.database()
        self.assertEqual(db.stat().st_mode & 0o077, 0)
        for value in ["private-data", "secret", "thread-β", "turn-A", "request-A"]:
            self.assertNotIn(value.encode(), db.read_bytes())
        with closing(sqlite3.connect(db)) as conn:
            row = conn.execute("SELECT * FROM receipts").fetchone()
        self.assertEqual(row[:4], tuple(map(tax.key, ["thread-β", "turn-A", "request-A", "request-A"])))
        self.assertTrue(start <= row[4] <= end)
        self.assertEqual(row[5:], (100000, 20000))
        params = {"uri": tax.URI, "_meta": {"com.openai/codex-statusline-state": state(thread="thread-β")}}
        result = tax.respond("resources/read", params, tax.DEFAULTS)
        self.assertIn("First seen 20,000/100,000 cached", result["contents"][0]["text"])

    def test_python_and_rust_alternate_on_one_thread(self):
        tax.record(dict(EVENT, token_usage=None), 1)
        follow = dict(EVENT, request_id="follow")
        self.hook(follow)
        row = tax.receipt("thread-A")
        self.assertGreater(row[0], 1)
        self.assertEqual(row[1:], (None, None))
        for duplicate in [EVENT, follow]:
            self.hook(duplicate)
            self.assertEqual(tax.receipt("thread-A"), row)
        self.hook(dict(EVENT, turn_id="next", request_id="new"))
        observed, total, cached = tax.receipt("thread-A")
        self.assertGreater(observed, row[0])
        self.assertEqual((total, cached), (100000, 20000))
        tax.record(dict(EVENT, turn_id="next", request_id="tool", token_usage=None), observed + 1)
        self.assertEqual(tax.receipt("thread-A"), (observed + 1, 100000, 20000))

    def test_fallback_when_missing_not_executable_or_unlaunchable(self):
        self.exe.unlink()
        for i in range(3):
            if i == 1:
                self.exe.write_text("#!/no/such/interpreter\n")
            if i == 2:
                self.exe.chmod(0o700)
            self.hook(dict(EVENT, thread_id=str(i)), fallback=True)
            self.assertEqual(tax.receipt(str(i))[1:], (100000, 20000))

    def test_rejected_events_do_not_open_database(self):
        for fields in [dict(status="failed"), dict(status="cancelled"), dict(kind="compaction"),
                       dict(agent_id="child"), dict(agent_type="worker"),
                       dict(hook_event_name="PreModelRequest"), dict(thread_id=None),
                       dict(turn_id=""), dict(request_id=3), dict(token_usage="bad")]:
            self.hook({**EVENT, **fields})
        for payload in ["{", "null", "[]", "{}{}"]:
            self.hook(payload)
        self.hook(EVENT, PLUGIN_DATA=".")
        with patch.dict(os.environ):
            del os.environ["PLUGIN_DATA"]
            self.hook(EVENT)
        self.assertFalse(tax.database().exists())

    def test_usage_matches_python(self):
        maximum = 2**63 - 1
        for i, (total, cached) in enumerate([
            (10, 0), (maximum, maximum), (maximum + 1, 1), (10, 11), (0, 0),
            (10, -1), (True, 0), (10, False), (1.0, 0), (10, "1"), (None, 1),
        ]):
            with self.subTest(total=total, cached=cached):
                usage = dict(input_tokens=total, cached_input_tokens=cached)
                event = dict(EVENT, token_usage=usage, thread_id=str(i))
                reference = f"ref-{i}"
                tax.record(dict(event, thread_id=reference), i)
                self.hook(event)
                self.assertEqual(tax.receipt(str(i))[1:], tax.receipt(reference)[1:])

    def test_json_integer_boundaries_do_not_drop_the_receipt(self):
        for i, token in enumerate(["-0", "-0.0", "0e0", "9" * 350]):
            with self.subTest(token=token):
                usage = dict(input_tokens=10, cached_input_tokens="count")
                event = dict(EVENT, thread_id=str(i), token_usage=usage)
                payload = json.dumps(event).replace('"count"', token)
                reference = f"ref-{i}"
                tax.record(dict(json.loads(payload), thread_id=reference), 1)
                self.hook(payload)
                self.assertIsNotNone(tax.receipt(str(i)))
                self.assertEqual(tax.receipt(str(i))[1:], tax.receipt(reference)[1:])

    def test_busy_and_corrupt_database(self):
        tax.record(EVENT, 1)
        with closing(sqlite3.connect(tax.database())) as db:
            db.execute("BEGIN IMMEDIATE")
            self.hook(dict(EVENT, request_id="busy"))
        self.assertEqual(tax.receipt("thread-A"), (1, 100000, 20000))
        tax.database().write_bytes(b"broken")
        self.hook(EVENT)
        self.assertEqual(tax.database().read_bytes(), b"broken")

    def test_retention_across_writers(self):
        for i in range(512):
            tax.record(dict(EVENT, thread_id=str(i)), i)
        self.hook(EVENT)
        self.assertIsNone(tax.receipt("0"))
        self.assertIsNotNone(tax.receipt("1"))
        self.assertIsNotNone(tax.receipt("thread-A"))
