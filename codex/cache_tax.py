"""Cache Tax for Codex CLI. The hook writes one receipt per thread, the footer reads it."""

import hashlib
import json
import math
import os
import sqlite3
import sys
import time
from contextlib import closing
from pathlib import Path

URI = "ui://cache-tax/footer"
DEFAULTS = {"warn_after_minutes": 360, "warn_tokens": 50_000}
# Standard credits per million input tokens (ordinary, cached).
# https://learn.chatgpt.com/docs/pricing, 2026-12-22
RATES = {
    "gpt-6.3-astra": (200, 10),
    "gpt-6.2-astra": (200, 10),
    "gpt-6-astra": (250, 25),
    "gpt-6.2-sol": (50, 2.5),
    "gpt-6.1-sol": (50, 2.5),
    "gpt-6-sol": (50, 5),
    "gpt-6.1-terra": (25, 1.25),
    "gpt-6-luna": (2.5, 0.25),
    "gpt-5.6-sol": (125, 12.5),
    "gpt-5.6-terra": (50, 5),
    "gpt-5.6-luna": (5, 0.5),
}


def key(value):
    if not isinstance(value, str) or not value:
        raise ValueError("Missing identifier")
    return hashlib.sha256(value.encode()).digest()


def count(value):
    return type(value) is int and 0 <= value < 2**63


def database():
    root = Path(os.environ["PLUGIN_DATA"])
    if not root.is_absolute():
        raise ValueError("Missing data directory")
    return root / "receipts.sqlite3"


def record(event, now):
    if (event.get("hook_event_name") != "PostModelRequest"
            or event.get("status") != "completed" or event.get("kind") != "sampling"
            or event.get("agent_id") or event.get("agent_type")):
        return
    thread = key(event.get("thread_id"))
    turn = key(event.get("turn_id"))
    request = key(event.get("request_id"))
    usage = event.get("token_usage") or {}
    total, cached = usage.get("input_tokens"), usage.get("cached_input_tokens")
    if not (isinstance(total, int) and isinstance(cached, int)
            and count(total) and count(cached) and cached <= total and total > 0):
        total = cached = None

    with closing(sqlite3.connect(database(), timeout=0.25)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS receipts (
            thread BLOB PRIMARY KEY, turn BLOB, first_request BLOB, last_request BLOB,
            observed INTEGER, total INTEGER, cached INTEGER)""")
        previous = db.execute(
            "SELECT turn, first_request, last_request, observed FROM receipts WHERE thread=?",
            (thread,),
        ).fetchone()
        if previous and (previous[3] >= now or request in previous[1:3]):
            return
        if previous and previous[0] == turn:
            # A tool follow-up moves the clock but must not overwrite the first sample.
            db.execute("UPDATE receipts SET last_request=?, observed=? WHERE thread=?",
                       (request, now, thread))
        else:
            db.execute("INSERT OR REPLACE INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (thread, turn, request, request, now, total, cached))
            db.execute("""DELETE FROM receipts WHERE thread IN
                (SELECT thread FROM receipts ORDER BY observed DESC LIMIT -1 OFFSET 512)""")


def receipt(thread_id):
    if not thread_id:
        return None
    path = database()
    if not path.exists():
        return None
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
        return db.execute("SELECT observed, total, cached FROM receipts WHERE thread=?",
                          (key(thread_id),)).fetchone()


def settings():
    path = Path.home() / ".config" / "cache-tax" / "codex.json"
    try:
        options = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(options, dict) and all(
            k in DEFAULTS and count(v) and v > 0 for k, v in options.items()
        ):
            return {**DEFAULTS, **options}
    except FileNotFoundError:
        return DEFAULTS
    except (OSError, ValueError):
        pass
    return None


def age_label(seconds):
    if seconds < 60:
        return "<1m"
    if seconds < 3600:
        return f"{seconds // 60}m"
    if seconds >= 48 * 3600:
        return f"{seconds // 86400}d"
    return f"{seconds // 3600}h"


def text(label, color="primary"):
    return {"type": "text", "props": {"color": color}, "children": [label]}


def headroom(account):
    for snapshot in account.get("rate_limits") or []:
        if not isinstance(snapshot, dict) or snapshot.get("limit_id") != "codex":
            continue
        for window in (snapshot.get("primary_limit"), snapshot.get("secondary_limit")):
            if not isinstance(window, dict) or window.get("window_minutes") not in (300, 10080):
                continue
            used = window.get("used_percent")
            if not isinstance(used, (int, float)) or isinstance(used, bool) or used < 0:
                continue
            if isinstance(used, float) and not math.isfinite(used):
                continue
            name = "5h" if window["window_minutes"] == 300 else "week"
            yield text(f"{name} {max(0, 100 - used):.0f}% left", "status-limit")
        break


def footer(state, now, options):
    thread = state.get("thread") or {}
    model = thread.get("model") or {}
    usage = thread.get("usage") or {}
    tokens = (usage.get("context") or {}).get("used_tokens")
    used = tokens if isinstance(tokens, int) and count(tokens) else None
    parts = []
    try:
        row = receipt(thread.get("id"))
    except (KeyError, OSError, ValueError, sqlite3.Error):
        row = None
        parts.append(text("Cache Tax unavailable", "yellow"))
    else:
        if not row:
            parts.append(text("Cache Tax · awaiting request (/hooks)", "status-metadata"))
    if row:
        observed, total, cached = row
        elapsed = (now - observed) // 1_000_000_000
        age = age_label(elapsed) + " ago" if elapsed >= 0 else "time unknown"
        limits = options or DEFAULTS
        if (elapsed >= limits["warn_after_minutes"] * 60
                and used is not None and used >= limits["warn_tokens"]):
            parts.append(text(f"{age} · New task? /new", "yellow"))
        else:
            parts.append(text(age, "status-metadata"))
        if total is None:
            parts.append(text("First seen · reuse unknown"))
        else:
            parts.append(text(f"First seen {cached:,}/{total:,} cached", "cyan"))
    if used is not None:
        parts.append(text(f"{used:,} ctx", "status-usage"))
        model_id = model.get("id")
        rates = RATES.get(model_id) if isinstance(model_id, str) else None
        if rates and used:
            extra = used * (rates[0] - rates[1]) / 1_000_000
            amount = f"+{extra:.2f}" if extra >= 0.01 else "<0.01"
            parts.insert(1, text(f"Cold {amount} std cr"))
    if options is None:
        parts.append(text("Check codex.json · using defaults", "yellow"))
    parts.append(text(model.get("display_name") or "Codex", "status-model"))
    parts.extend(headroom(state.get("account") or {}))
    return {"type": "row", "props": {"gap": 2, "rowGap": 0, "wrap": "wrap"},
            "children": parts}


class UnknownMethod(Exception):
    pass


def version():
    try:
        manifest = json.loads(Path(__file__).with_name("plugin.json").read_text(encoding="utf-8"))
        value = manifest.get("version") if isinstance(manifest, dict) else None
        return value if isinstance(value, str) and value else "unknown"
    except (OSError, ValueError, RecursionError):
        return "unknown"


def respond(method, params, options):
    if method == "initialize":
        return {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}, "resources": {}},
                "serverInfo": {"name": "cache-tax", "version": version()}}
    if method == "ping":
        return {}
    if method == "tools/list":
        entry = {"type": "statusline", "resourceUri": URI}
        return {"tools": [{
            "name": "statusline", "title": "Cache Tax",
            "description": "Codex CLI status line only. Do not call from the model.",
            "inputSchema": {"type": "object", "properties": {}},
            "_meta": {"openai/ui": {"entrypoints": [entry]}},
        }]}
    if method == "tools/call" and params.get("name") == "statusline":
        return {"content": [{"type": "text", "text": "Choose Cache Tax in /statusline."}]}
    resource = {"uri": URI, "mimeType": "application/json"}
    if method == "resources/list":
        return {"resources": [{"name": "Cache Tax", **resource}]}
    if method == "resources/templates/list":
        return {"resourceTemplates": []}
    if method == "resources/read" and params.get("uri") == URI:
        state = (params.get("_meta") or {}).get("com.openai/codex-statusline-state")
        tree = footer(state or {}, time.time_ns(), options)
        return {"contents": [{**resource, "text": json.dumps(tree)}]}
    raise UnknownMethod


def serve():
    options = settings()
    for line in sys.stdin.buffer:
        reply = {"jsonrpc": "2.0", "id": None}
        try:
            message = json.loads(line)
            if not isinstance(message, dict) or not isinstance(message.get("method"), str):
                reply["error"] = {"code": -32600, "message": "Invalid request"}
            elif "id" not in message:
                continue
            else:
                reply["id"] = message["id"]
                reply["result"] = respond(message["method"], message.get("params", {}), options)
        except json.JSONDecodeError:
            reply["error"] = {"code": -32700, "message": "Parse error"}
        except UnknownMethod:
            reply["error"] = {"code": -32601, "message": "Unknown method or resource"}
        except (ValueError, TypeError, AttributeError, LookupError, OverflowError, RecursionError):
            reply["error"] = {"code": -32602, "message": "Invalid parameters"}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["record"]:
        os.umask(0o077)
        try:
            record(json.load(sys.stdin), time.time_ns())
        except (KeyError, ValueError, OSError, sqlite3.Error, TypeError, AttributeError):
            pass  # A missing receipt must never interrupt a send.
    elif sys.argv[1:] == ["statusline"]:
        serve()
