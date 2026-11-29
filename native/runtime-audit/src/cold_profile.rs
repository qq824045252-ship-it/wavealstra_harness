//! Read-only validation for a cold profile copy, including the later profile's withdrawals.
use crate::{
    Result,
    database::{APP_FORMAT_VERSION, SCHEMA_VERSION},
};
use rusqlite::{Connection, OpenFlags};
use std::path::Path;

pub fn verify(file: &Path, known: Option<&Path>) -> Result<()> {
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )?;
    let valid = |schema: &str| -> Result<()> {
        let found: bool = db.query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM {schema}.database_meta
                 WHERE id=1 AND initialized AND format=?1 AND schema_version=?2
                   AND length(database_generation)>0)"
            ),
            rusqlite::params![APP_FORMAT_VERSION, SCHEMA_VERSION],
            |row| row.get(0),
        )?;
        if !found {
            return Err("资料库格式与当前 MyBuddy 不匹配".into());
        }
        Ok(())
    };
    valid("main")?;
    // Materialize every b-tree so a damaged data block cannot pass a metadata-only check.
    let check: String = db.query_row("PRAGMA main.integrity_check", [], |row| row.get(0))?;
    if check != "ok" {
        return Err(format!("资料库完整性校验失败：{check}").into());
    }
    let mut tables =
        db.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")?;
    let names = tables
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(tables);
    for table in names {
        let quoted = format!("\"{}\"", table.replace('"', "\"\""));
        // Counting reads every page of the table without trusting a covering index.
        db.query_row(&format!("SELECT COUNT(*) FROM main.{quoted}"), [], |row| {
            row.get::<_, i64>(0)
        })?;
    }
    if let Some(known) = known {
        let path = known.canonicalize()?;
        db.execute("ATTACH DATABASE ?1 AS later", [attach_uri(&path)?])?;
        valid("later")?;
        // A later profile may only add forget records, never drop the ones this copy already had.
        for (table, keys, newer) in [
            (
                "memory_forget_watermarks",
                "s.scope_type=k.scope_type AND s.scope_id=k.scope_id",
                " AND s.cutoff_at>=k.cutoff_at",
            ),
            (
                "memory_forget_targets",
                "s.scope_type=k.scope_type AND s.scope_id=k.scope_id AND s.fingerprint=k.fingerprint",
                " AND s.cutoff_at>=k.cutoff_at",
            ),
            (
                "memory_forget_receipts",
                "s.scope_type=k.scope_type AND s.scope_id=k.scope_id AND s.source_message_id=k.source_message_id AND s.request_fingerprint=k.request_fingerprint",
                "",
            ),
        ] {
            let missing: bool = db.query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM later.{table} k WHERE NOT EXISTS(
                        SELECT 1 FROM main.{table} s WHERE {keys}{newer}))"
                ),
                [],
                |row| row.get(0),
            )?;
            if missing {
                return Err("此快照缺少已知的遗忘记录".into());
            }
        }
        let revoked: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM main.gateway_dots_bindings s
             WHERE s.active=1 AND NOT EXISTS(SELECT 1 FROM later.gateway_dots_bindings k
                WHERE k.active=1 AND k.id=s.id AND k.channel_id=s.channel_id
                  AND k.connection_key=s.connection_key AND k.sender_id=s.sender_id))",
            [],
            |row| row.get(0),
        )?;
        if revoked {
            return Err("此快照仍含对照资料已撤销的私人入口授权".into());
        }
    }
    Ok(())
}

/// `ATTACH` needs a URI to force read-only mode, and URIs need percent-encoded path separators.
fn attach_uri(path: &Path) -> Result<String> {
    let raw = path.to_str().ok_or("对照资料路径无效")?;
    let mut encoded = String::with_capacity(raw.len() + 16);
    for byte in raw.as_bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => {
                encoded.push(*byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    Ok(format!("file:{encoded}?mode=ro"))
}
