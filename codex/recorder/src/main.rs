use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::env;
use std::io;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Key = [u8; 32];

fn key(id: &Value) -> Option<Key> {
    let id = id.as_str().filter(|s| !s.is_empty())?;
    Some(Sha256::digest(id.as_bytes()).into())
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

fn counts(usage: &Value) -> Option<(i64, i64)> {
    let total = usage["input_tokens"].as_i64()?;
    let cached = usage["cached_input_tokens"].as_i64()?;
    (total > 0 && (0..=total).contains(&cached)).then_some((total, cached))
}

fn record(root: &Path, event: &Value, now: i64) -> rusqlite::Result<()> {
    if !root.is_absolute()
        || event["hook_event_name"] != "PostModelRequest"
        || event["status"] != "completed"
        || event["kind"] != "sampling"
        || truthy(&event["agent_id"])
        || truthy(&event["agent_type"])
    {
        return Ok(());
    }
    let (Some(thread), Some(turn), Some(request)) = (
        key(&event["thread_id"]),
        key(&event["turn_id"]),
        key(&event["request_id"]),
    ) else {
        return Ok(());
    };
    let usage = &event["token_usage"];
    if !usage.is_object() && truthy(usage) {
        return Ok(());
    }
    let mut conn = Connection::open(root.join("receipts.sqlite3"))?;
    conn.busy_timeout(Duration::from_millis(250))?;
    write(&mut conn, thread, turn, request, now, counts(usage))
}

fn write(
    conn: &mut Connection,
    thread: Key,
    turn: Key,
    request: Key,
    now: i64,
    usage: Option<(i64, i64)>,
) -> rusqlite::Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "CREATE TABLE IF NOT EXISTS receipts (
            thread BLOB PRIMARY KEY, turn BLOB, first_request BLOB, last_request BLOB,
            observed INTEGER, total INTEGER, cached INTEGER)",
        [],
    )?;
    let previous: Option<(Key, Key, Key, i64)> = tx
        .query_row(
            "SELECT turn, first_request, last_request, observed FROM receipts WHERE thread=?",
            [thread],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    match previous {
        Some((_, first, last, at)) if at >= now || request == first || request == last => (),
        Some((old_turn, ..)) if old_turn == turn => {
            tx.execute(
                "UPDATE receipts SET last_request=?, observed=? WHERE thread=?",
                params![request, now, thread],
            )?;
        }
        _ => {
            let (total, cached) = usage.unzip();
            tx.execute(
                "INSERT OR REPLACE INTO receipts VALUES (?, ?, ?, ?, ?, ?, ?)",
                params![thread, turn, request, request, now, total, cached],
            )?;
            tx.execute(
                "DELETE FROM receipts WHERE thread IN
                    (SELECT thread FROM receipts ORDER BY observed DESC LIMIT -1 OFFSET 512)",
                [],
            )?;
        }
    }
    tx.commit()
}

fn main() {
    rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    let Ok(event) = serde_json::from_reader(io::stdin().lock()) else {
        return;
    };
    // Date the observation before waiting for a competing writer.
    let Ok(elapsed) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return;
    };
    if let (Some(root), Ok(now)) = (
        env::var_os("PLUGIN_DATA"),
        i64::try_from(elapsed.as_nanos()),
    ) {
        // A lost receipt must never interrupt a send.
        let _ = record(Path::new(&root), &event, now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_and_equal_observations_cannot_replace_the_latest() -> rusqlite::Result<()> {
        for order in [[1, 2], [2, 1]] {
            let mut conn = Connection::open_in_memory()?;
            for n in order {
                write(&mut conn, [0; 32], [n; 32], [n; 32], n.into(), None)?;
            }
            write(&mut conn, [0; 32], [3; 32], [3; 32], 2, Some((1, 0)))?;
            let stored: (Key, i64, Option<i64>) =
                conn.query_row("SELECT turn, observed, total FROM receipts", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?;
            assert_eq!(stored, ([2; 32], 2, None));
        }
        Ok(())
    }
}
