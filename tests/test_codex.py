import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from codex import cache_tax as tax

SECOND = 10**9
BREAK = 6 * 3600 * SECOND
EVENT = dict(hook_event_name="PostModelRequest", thread_id="thread-A", turn_id="turn-A",
             request_id="request-A", attempt_number=1, kind="sampling", status="completed",
             token_usage=dict(input_tokens=100000, cached_input_tokens=20000))


def state(size=100000, model="gpt-6.3-astra", thread="thread-A"):
    return {"thread": {"id": thread, "model": {"id": model, "display_name": model},
                       "usage": {"context": {"used_tokens": size}}}}


class CacheTax(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        env = patch.dict(os.environ, PLUGIN_DATA=temp.name, HOME=temp.name)
        env.start()
        self.addCleanup(env.stop)

    def show(self, now=0, options=tax.DEFAULTS, **kwargs):
        tree = tax.footer(state(**kwargs), now, options)
        return "  ".join(node["children"][0] for node in tree["children"])

    def test_no_history_or_unknown_context(self):
        self.assertIn("awaiting request", self.show())
        self.assertIn("+19.00 std cr", self.show())
        self.assertNotIn("Cold", self.show(size=None))
        self.assertFalse(tax.database().exists())

    def test_first_call_back_survives_tools_then_resets(self):
        tax.record(EVENT, 0)
        first = dict(EVENT, turn_id="back", request_id="first",
                     token_usage=dict(input_tokens=120000, cached_input_tokens=0))
        tax.record(first, BREAK)
        tax.record(dict(EVENT, turn_id="back", request_id="tool"), BREAK + SECOND)
        self.assertEqual(tax.receipt("thread-A"), (BREAK + SECOND, 120000, 0))
        self.assertIn("First seen 0/120,000 cached", self.show(BREAK + SECOND))
        tax.record(dict(EVENT, turn_id="next", request_id="next"), BREAK + 2 * SECOND)
        self.assertIn("First seen 20,000/100,000 cached", self.show(BREAK + 2 * SECOND))

    def test_warning_boundaries_and_clock_rollback(self):
        tax.record(EVENT, 0)
        for now, size, expected in [(BREAK - 1, 50000, False), (BREAK, 49999, False),
                                    (BREAK, 50000, True), (BREAK + 1, 50001, True)]:
            with self.subTest(now=now, size=size):
                self.assertEqual("/new" in self.show(now, size=size), expected)
        self.assertIn("time unknown", self.show(-1))
        self.assertIn("2d ago", self.show(48 * 3600 * SECOND))
        self.assertNotIn("/new", self.show(BREAK, size=None))

    def test_new_model_and_context_drive_scenario_only(self):
        tax.record(EVENT, 0)
        self.assertIn("+4.75 std cr", self.show(model="gpt-6.2-sol"))
        self.assertIn("+2.38 std cr", self.show(model="gpt-6.2-sol", size=50000))
        self.assertNotIn("Cold", self.show(model="unpriced"))
        for model, amount in [("gpt-6-sol", "4.50"), ("gpt-6-luna", "0.23"), ("gpt-5.6-sol", "11.25"),
                              ("gpt-5.6-terra", "4.50"), ("gpt-5.6-luna", "0.45")]:
            with self.subTest(model=model):
                self.assertIn(f"+{amount} std cr", self.show(model=model))
        self.assertIn("20,000/100,000", self.show(size=0))
        self.assertNotIn("Cold", self.show(size=0))
        self.assertIn("<0.01", self.show(size=1))

    def test_other_threads_and_non_samples_cannot_move_clock(self):
        tax.record(EVENT, 0)
        for fields in [dict(status="cancelled"), dict(status="failed"),
                       dict(kind="foreground_compaction"), dict(kind="background_compaction"),
                       dict(agent_id="child"), dict(agent_type="worker"),
                       dict(hook_event_name="PreModelRequest"), dict(thread_id="thread-B")]:
            tax.record({**EVENT, "turn_id": "next", "request_id": "b", **fields}, BREAK)
        self.assertIn("/new", self.show(BREAK))
        self.assertNotIn("/new", self.show(BREAK, thread="thread-B"))
        self.assertNotIn("First", self.show(BREAK, thread="thread-C"))

    def test_successful_retry_and_duplicate_delivery(self):
        tax.record(dict(EVENT, status="failed", token_usage=None), 0)
        tax.record(dict(EVENT, attempt_number=2), SECOND)
        tax.record(dict(EVENT, attempt_number=2), BREAK)
        self.assertEqual(tax.receipt("thread-A"), (SECOND, 100000, 20000))

    def test_stale_writer_in_both_orders(self):
        old = (EVENT, 0)
        new = (dict(EVENT, request_id="B", turn_id="B", token_usage=None), SECOND)
        for order in [(old, new), (new, old)]:
            for event, now in order:
                tax.record(event, now)
            self.assertEqual(tax.receipt("thread-A"), (SECOND, None, None))
            tax.database().unlink()

    def test_unknown_first_usage_is_not_replaced_by_a_warm_followup(self):
        for usage in [None, {}, dict(input_tokens=10, cached_input_tokens=11),
                      dict(input_tokens=9, cached_input_tokens=-1),
                      dict(input_tokens=True, cached_input_tokens=0)]:
            tax.record(dict(EVENT, token_usage=usage), 0)
            tax.record(dict(EVENT, request_id="B"), 1)
            self.assertIn("reuse unknown", self.show(1))
            tax.database().unlink()

    def test_uncommitted_update_is_invisible(self):
        tax.record(EVENT, 0)
        with closing(sqlite3.connect(tax.database())) as writer:
            writer.execute("UPDATE receipts SET observed=?", (BREAK,))
            self.assertIn("/new", self.show(BREAK))
            writer.commit()
            self.assertNotIn("/new", self.show(BREAK))

    def test_retention(self):
        for i in range(513):
            tax.record(dict(EVENT, thread_id=str(i)), i)
        self.assertIsNone(tax.receipt("0"))
        self.assertIsNotNone(tax.receipt("1"))
        self.assertIsNotNone(tax.receipt("512"))

    def test_settings(self):
        self.assertEqual(tax.settings(), tax.DEFAULTS)
        path = self.root / ".config/cache-tax/codex.json"
        path.parent.mkdir(parents=True)
        tax.record(EVENT, 0)
        path.write_text('{"warn_after_minutes":1,"warn_tokens":10}')
        self.assertIn("/new", self.show(60 * SECOND, tax.settings(), size=10))
        for bad in ["{", "[]", '{"warn_tokens":false}', '{"warn_tokens":-1}', '{"typo":1}']:
            path.write_text(bad)
            self.assertIsNone(tax.settings())
            self.assertIn("using defaults", self.show(options=tax.settings()))

    def test_lost_write_labels_only_the_first_observation(self):
        tax.record(EVENT, 0)
        with closing(sqlite3.connect(tax.database())) as writer:
            writer.execute("BEGIN IMMEDIATE")
            event = dict(EVENT, request_id="lost", turn_id="next", token_usage=None)
            self.assertEqual(self.invoke("record", json.dumps(event)), "")
        tax.record(dict(EVENT, request_id="follow-up", turn_id="next"), SECOND)
        self.assertIn("First seen 20,000/100,000 cached", self.show(SECOND))

    def test_missing_state_fields_do_not_break_resource_reads(self):
        tax.record(EVENT, 0)
        for data in [{"thread": None}, {"thread": {"model": None, "usage": None}},
                     {"thread": {"usage": {"context": None}}}, {"account": None},
                     {"account": {"rate_limits": None}}]:
            params = {"uri": tax.URI, "_meta": {"com.openai/codex-statusline-state": data}}
            result = tax.respond("resources/read", params, tax.DEFAULTS)
            self.assertIn("awaiting request", result["contents"][0]["text"])
        for data in [{"thread": {"id": "thread-A", "usage": None}},
                     {"thread": {"id": "thread-A", "model": {"id": []},
                                 "usage": {"context": {"used_tokens": 1}}}},
                     {**state(), "account": {"rate_limits": ["invalid"]}}]:
            self.assertIn("20,000/100,000 cached", json.dumps(tax.footer(data, 0, tax.DEFAULTS)))
        for window in [dict(window_minutes=300), dict(window_minutes=300, used_percent=None)]:
            data = state()
            data["account"] = {"rate_limits": [dict(limit_id="codex", primary_limit=window)]}
            result = json.dumps(tax.footer(data, 0, tax.DEFAULTS))
            self.assertIn("20,000/100,000 cached", result)
            self.assertNotIn("% left", result)

    def test_plan_headroom(self):
        data = state()
        data["account"] = {"rate_limits": [
            dict(limit_id="other", primary_limit=dict(window_minutes=300, used_percent=1)),
            dict(limit_id="codex", primary_limit=dict(window_minutes=300, used_percent=37),
                 secondary_limit=dict(window_minutes=10080, used_percent=101))]}
        result = json.dumps(tax.footer(data, 0, tax.DEFAULTS))
        self.assertIn("5h 63% left", result)
        self.assertIn("week 0% left", result)
        self.assertNotIn("99% left", result)

    def invoke(self, mode, payload):
        p = subprocess.run([sys.executable, "-I", "-B", tax.__file__, mode],
                           input=payload, text=True, check=True, capture_output=True)
        self.assertEqual(p.stderr, "")
        return p.stdout

    def test_manifest_unavailable_during_update(self):
        script = self.root / "cache_tax.py"
        shutil.copyfile(tax.__file__, script)
        with patch.object(tax, "__file__", str(script)):
            for contents in [None, "{", "{}", "[]", '{"version":false}']:
                if contents is not None:
                    (self.root / "plugin.json").write_text(contents)
                self.assertEqual(self.invoke("record", json.dumps(EVENT)), "")
                reply = self.invoke("statusline", '{"method":"initialize","id":1}')
                self.assertEqual(json.loads(reply)["result"]["serverInfo"]["version"], "unknown")
                row = tax.receipt("thread-A")
                self.assertEqual(row and row[1:], (100000, 20000))
                tax.database().unlink()

    def test_private_storage_and_fail_open(self):
        event = dict(EVENT, cwd="sensitive", error="sensitive", transcript_path="sensitive")
        self.assertEqual(self.invoke("record", json.dumps(event)), "")
        db = tax.database()
        self.assertEqual(db.stat().st_mode & 0o077, 0)
        for value in [b"sensitive", b"thread-A", b"turn-A", b"request-A"]:
            self.assertNotIn(value, db.read_bytes())
        db.write_bytes(b"broken")
        self.assertEqual(self.invoke("record", json.dumps(EVENT)), "")
        self.assertEqual(self.invoke("record", "{"), "")
        self.assertIn("unavailable", self.show())

    def test_stdio_discovery_notification_read_and_recovery(self):
        tax.record(EVENT, 0)
        params = {"uri": tax.URI, "_meta": {"com.openai/codex-statusline-state": state()}}
        calls = [("initialize", {}), ("tools/list", {}), ("resources/read", params),
                 ("tools/call", {"name": "statusline"}), ("ping", {})]
        lines = ['{"method":"notifications/initialized"}', "{"] + [
            json.dumps(dict(jsonrpc="2.0", id=i, method=m, params=p))
            for i, (m, p) in enumerate(calls)]
        replies = [json.loads(s) for s in self.invoke("statusline", "\n".join(lines)).splitlines()]
        self.assertEqual([r["id"] for r in replies], [None, 0, 1, 2, 3, 4])
        self.assertEqual(replies[0]["error"]["code"], -32700)
        meta = replies[2]["result"]["tools"][0]["_meta"]["openai/ui"]
        self.assertEqual(meta["entrypoints"], [{"type": "statusline", "resourceUri": tax.URI}])
        self.assertIn("20,000/100,000", replies[3]["result"]["contents"][0]["text"])
        self.assertNotIn("20,000", str(replies[4]))
        self.assertEqual(replies[5]["result"], {})
