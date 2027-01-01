# Cache Tax for Codex CLI

You come back to a long thread with a quick question. How much more could it cost if Codex has to read the whole context again? The status line gives you an estimate before you send. After you send, it shows how much of the first request it recorded came from cache.

## Install

Use [Codex CLI 0.178.0](https://github.com/openai/codex/releases/tag/rust-v0.178.0) or later on macOS or Linux, with Python 3.9+ and SQLite support. No pip packages or API key needed by the plugin.

```sh
codex plugin marketplace add karanb192/cache-tax
codex plugin add cache-tax@cache-tax
```

1. Start a fresh Codex CLI session. Review the [request hook](hooks/hooks.json) and its [launcher](hooks/record.sh) before trusting it at startup or in `/hooks`. The launcher runs `bin/cache-tax-record` when installed and Python otherwise. If Codex flags a hook update, review it again. Until the hook runs, the footer can keep showing an old receipt.
2. In `/statusline`, pick **Choose a status line provider**, then **Cache Tax**. This replaces the built-in footer. On narrow terminals Codex may cut off fields on the right, including the model and remaining plan limits.
3. Send a normal request. Until the first observation, the footer can show a price for known context but has no receipt. If it keeps saying “awaiting request”, check hook trust and whether your organization permits [plugin hooks](https://learn.chatgpt.com/docs/hooks).

## Use the optional Rust recorder

By default, each request starts Python to record usage. To skip that Python startup, build the [Rust recorder](recorder/src/main.rs) once. The [footer](cache_tax.py) still needs Python.

You'll need [Rust 1.89 or later](recorder/Cargo.toml), Cargo and a C compiler for bundled SQLite. Cargo downloads any [locked dependencies](recorder/Cargo.lock) missing from its cache during the build.

Close Codex. To locate installed copies, run

```sh
find "${CODEX_HOME:-$HOME/.codex}/plugins" -name cache_tax.py -print
```

Go to the directory containing the active plugin's `cache_tax.py`, `plugin.json` and `hooks/record.sh`. Build there with

```sh
cargo install --locked --path recorder --root "$PWD" --no-track --target-dir "$(mktemp -d)"
```

The [launcher](hooks/record.sh) looks only for `bin/cache-tax-record` in that plugin directory. You can ignore Cargo's PATH warning. If the binary is missing or cannot start, the hook runs the Python recorder. Both write the same database.

The recorder expects one JSON event on standard input. Invalid JSON and busy databases silently skip a write. Once the recorder reads the event, the launcher cannot replay it.

To switch back, remove just `bin/cache-tax-record`. A plugin update can replace the directory or leave an old binary in place. After an update, review the [launcher](hooks/record.sh), remove any old binary and rebuild from the updated source to keep using Rust.

## Read the footer

| Field | Meaning |
| --- | --- |
| `6h ago` | Time since the last completed model call observed in this thread. Tool follow-ups reset the clock. |
| `New task? /new` | Six hours have passed and the current context is at least 50,000 tokens. Start a new thread for unrelated work. Continue here if you need the history. |
| `Cold +19.00 std cr` | For 100,000 context tokens on GPT-6.3 Astra, zero reuse would cost 19 more Standard credits than full reuse. |
| `First seen 20,000/100,000 cached` | The first completed call recorded for this turn read 20,000 of its 100,000 input tokens from cache. Even if a later tool call hits 99%, the receipt stays until the next turn gets a result. |
| `100,000 ctx` | Current context size reported by Codex. It can differ from the first call's input. |

The warning is a reminder. Codex supplies [counts for each attempt](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/hooks/schema/generated/model-request.command.input.schema.json) but no expiry time. A low read can also reflect new input or a changed prefix. Failed attempts, subagents and compaction requests do not generate receipts. Missing usage shows as unknown.

The hook has no sequence number within a turn. A skipped write or out-of-order delivery can make a tool follow-up the first call recorded. A duplicate of a middle call can reset the clock. If the hook stops running, the last observation can go stale.

The price compares two scenarios for the current context at [Standard credit rates](https://learn.chatgpt.com/docs/pricing). For Astra above, 0.1 million tokens × (200 − 10) credits per million = 19 credits. It excludes new input, output, tools and speed multipliers. A model switch updates the estimate while the receipt still describes the earlier call. Models outside the [rate table](cache_tax.py) show token counts only. This estimate cannot tell you the actual charge, savings or percentage of a subscription.

## Change the reminder

Optionally save either or both positive integers in `~/.config/cache-tax/codex.json` and restart Codex. These are the defaults.

```json
{
  "warn_after_minutes": 360,
  "warn_tokens": 50000
}
```

An invalid file restores both defaults. Cache Tax never blocks a send, warms a cache or calls a model.

## Local data and removal

The [hook](hooks/record.sh) and [status provider](cache_tax.py) use the plugin data directory that Codex supplies. The hook receives request metadata and usage. The provider receives [status line state](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/skills/src/assets/samples/create-statusline/references/statusline.d.ts). Only hashed thread, turn and request identifiers, the last observation time and first input and cache counts go into `receipts.sqlite3`. It keeps the latest receipt for up to 512 threads. The plugin skips a write if the database stays busy. It reads no transcripts, saves no prompts or paths and makes no network requests.

Choose the built-in provider in `/statusline` before removing the plugin.

```sh
codex plugin remove cache-tax@cache-tax
codex plugin marketplace remove cache-tax
```

The optional settings file is yours to delete. To clear receipts, close Codex and remove only Cache Tax's `receipts.sqlite3` under the Codex home directory's `plugins/data/agent-plugins/` subtree.
