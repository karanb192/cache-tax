use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, value::RawValue};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::env;
use std::io;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Key = [u8; 32];
type Fields = BTreeMap<String, Box<RawValue>>;

fn text(event: &Fields, name: &str) -> Option<String> {
    serde_json::from_str(event.get(name)?.get()).ok()
}

fn key(event: &Fields, name: &str) -> Option<Key> {
    let id = text(event, name).filter(|s| !s.is_empty())?;
    Some(Sha256::digest(id.as_bytes()).into())
}

fn truthy(value: &RawValue) -> bool {
    match serde_json::from_str(value.get()) {
        Ok(Value::Null) => false,
        Ok(Value::Bool(b)) => b,
        Ok(Value::Number(n)) => n.as_f64() != Some(0.0),
        Ok(Value::String(s)) => !s.is_empty(),
        Ok(Value::Array(a)) => !a.is_empty(),
        Ok(Value::Object(o)) => !o.is_empty(),
        Err(_) => true,
    }
}

fn counts(usage: &Fields) -> Option<(i64, i64)> {
    // Keep JSON integers distinct from floats, even for -0 and out-of-range counts.
    let integer = |name: &str| usage.get(name)?.get().parse::<i64>().ok();
    let total = integer("input_tokens")?;
    let cached = integer("cached_input_tokens")?;
    (total > 0 && (0..=total).contains(&cached)).then_some((total, cached))
}

fn record(root: &Path, event: &Fields, now: i64) -> rusqlite::Result<()> {
    if !root.is_absolute()
        || text(event, "hook_event_name").as_deref() != Some("PostModelRequest")
        || text(event, "status").as_deref() != Some("completed")
        || text(event, "kind").as_deref() != Some("sampling")
        || event.get("agent_id").is_some_and(|v| truthy(v))
        || event.get("agent_type").is_some_and(|v| truthy(v))
    {
        return Ok(());
    }
    let (Some(thread), Some(turn), Some(request)) = (
        key(event, "thread_id"),
        key(event, "turn_id"),
        key(event, "request_id"),
    ) else {
        return Ok(());
    };
    let usage = match event.get("token_usage") {
        Some(value) => match serde_json::from_str(value.get()) {
            Ok(fields) => counts(&fields),
            Err(_) if truthy(value) => return Ok(()),
            Err(_) => None,
        },
        None => None,
    };
    let mut conn = Connection::open(root.join("receipts.sqlite3"))?;
    conn.busy_timeout(Duration::from_millis(250))?;
    write(&mut conn, thread, turn, request, now, usage)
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
