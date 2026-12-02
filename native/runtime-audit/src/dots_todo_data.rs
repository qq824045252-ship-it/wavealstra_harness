//! Dots 待办（收件箱）领域数据。
//!
//! 定位：通知是事件流，待办是动作清单。待办在通知写入的**同一事务**内捕获，
//! 所以「有通知必有待办」，关窗、崩溃、错过对话都不会丢。
//!
//! 两条唯一索引各管一件事：
//! - `source_id`（通知 dedupe_key）：单条幂等，重放不重复生成。
//! - `merge_key`（同类聚合，只锁活跃态）：同邮箱连续新邮件折叠成一封；
//!   完成/归档释放键，下一封干净生成新卡。

use crate::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

const TITLE_MAX: usize = 200;
const BODY_MAX: usize = 4000;
const OPEN_STATUS: &str = "'inbox','doing'";

/// 通知里与待办捕获相关的字段。只取需要的，避免与通知域互相持有类型。
pub(crate) struct CapturedNotification<'a> {
    pub id: &'a str,
    pub notification_type: &'a str,
    pub title: &'a str,
    pub body: Option<&'a str>,
    pub source_id: Option<&'a str>,
    pub dedupe_key: Option<&'a str>,
    pub created_at: i64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Query {
    List {
        statuses: Option<Vec<String>>,
        query: Option<String>,
        limit: Option<i64>,
    },
    Get {
        id: String,
    },
    Count,
    /// 认领候选：只含 Dots 自己推送的（reminder / digest），未读、未 snooze、配额没用完、间隔到了。
    Claimable {
        mode: String,
        hours: i64,
        now: i64,
        limit: Option<i64>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Command {
    Create {
        title: String,
        body: Option<String>,
        due_at: Option<i64>,
    },
    Update {
        id: String,
        title: Option<String>,
        body: Option<String>,
        due_at: Option<i64>,
        priority: Option<String>,
        expected_updated_at: Option<i64>,
    },
    SetStatus {
        id: String,
        status: String,
        expected_updated_at: Option<i64>,
    },
    MarkRead {
        id: String,
        at: i64,
    },
    Snooze {
        id: String,
        until: i64,
    },
    Settings {
        enabled: bool,
        follow_up: String,
        follow_up_hours: i64,
    },
    /// 认领成功后记账：claimed_at / last_reminded_at / follow_up_count。
    Claim {
        id: String,
        at: i64,
    },
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: String,
    title: String,
    body: Option<String>,
    source_kind: String,
    source_id: Option<String>,
    merge_key: Option<String>,
    source_ref: Option<String>,
    status: String,
    priority: Option<String>,
    due_at: Option<i64>,
    snoozed_until: Option<i64>,
    read_at: Option<i64>,
    claimed_at: Option<i64>,
    last_reminded_at: Option<i64>,
    follow_up_count: i64,
    merged_count: i64,
    task_id: Option<String>,
    project_todo_id: Option<String>,
    created_at: i64,
    updated_at: i64,
    done_at: Option<i64>,
}

const SELECT_ROW: &str = "SELECT id,title,body,source_kind,source_id,merge_key,source_ref,status,priority,
    due_at,snoozed_until,read_at,claimed_at,last_reminded_at,follow_up_count,merged_count,
    task_id,project_todo_id,created_at,updated_at,done_at FROM dots_todos";

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        id: row.get(0)?,
        title: row.get(1)?,
        body: row.get(2)?,
        source_kind: row.get(3)?,
        source_id: row.get(4)?,
        merge_key: row.get(5)?,
        source_ref: row.get(6)?,
        status: row.get(7)?,
        priority: row.get(8)?,
        due_at: row.get(9)?,
        snoozed_until: row.get(10)?,
        read_at: row.get(11)?,
        claimed_at: row.get(12)?,
        last_reminded_at: row.get(13)?,
        follow_up_count: row.get(14)?,
        merged_count: row.get(15)?,
        task_id: row.get(16)?,
        project_todo_id: row.get(17)?,
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
        done_at: row.get(20)?,
    })
}

fn validated_title(raw: &str) -> Result<String> {
    let title = raw.trim();
    if title.is_empty() {
        return Err("待办标题不能为空".into());
    }
    if title.chars().count() > TITLE_MAX {
        return Err(format!("待办标题不能超过 {TITLE_MAX} 字符").into());
    }
    Ok(title.to_string())
}

fn validated_body(raw: Option<&str>) -> Result<Option<String>> {
    let Some(body) = raw else { return Ok(None) };
    let body = body.trim();
    if body.is_empty() {
        return Ok(None);
    }
    if body.chars().count() > BODY_MAX {
        return Err(format!("待办正文不能超过 {BODY_MAX} 字符").into());
    }
    Ok(Some(body.to_string()))
}

pub fn read(db: &Connection, query: Query) -> Result<Value> {
    Ok(match query {
        Query::List { statuses, query, limit } => {
            let limit = limit.unwrap_or(100).clamp(1, 200);
            let mut clauses: Vec<String> = Vec::new();
            let mut args: Vec<String> = Vec::new();
            if let Some(statuses) = statuses.filter(|list| !list.is_empty()) {
                let placeholders = vec!["?"; statuses.len()].join(",");
                clauses.push(format!("status IN ({placeholders})"));
                args.extend(statuses);
            }
            if let Some(term) = query.map(|q| q.trim().to_string()).filter(|q| !q.is_empty()) {
                clauses.push("(title LIKE ? OR coalesce(body,'') LIKE ?)".into());
                let like = format!("%{term}%");
                args.push(like.clone());
                args.push(like);
            }
            let where_sql = if clauses.is_empty() { String::new() } else { format!(" WHERE {}", clauses.join(" AND ")) };
            let sql = format!("{SELECT_ROW}{where_sql} ORDER BY
                CASE status WHEN 'doing' THEN 0 WHEN 'inbox' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
                CASE WHEN due_at IS NOT NULL AND due_at < ? AND status IN ({OPEN_STATUS}) THEN 0 ELSE 1 END,
                coalesce(snoozed_until,0), created_at DESC, id DESC LIMIT ?");
            let now = crate::core_lease::now_ms() as i64;
            let mut stmt = db.prepare(&sql)?;
            let mut bound: Vec<rusqlite::types::Value> = args.into_iter().map(rusqlite::types::Value::Text).collect();
            // now 与 limit 在参数末尾：WHERE 参数在前，排序参数在后。
            bound.push(rusqlite::types::Value::Integer(now));
            bound.push(rusqlite::types::Value::Integer(limit));
            let rows = stmt.query_map(rusqlite::params_from_iter(bound), |row| map_row(row))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            serde_json::to_value(rows)?
        }
        Query::Get { id } => {
            let row = db.query_row(&format!("{SELECT_ROW} WHERE id=?"), [&id], |row| map_row(row)).optional()?;
            serde_json::to_value(row)?
        }
        Query::Count => {
            let now = crate::core_lease::now_ms() as i64;
            let open: i64 = db.query_row(
                &format!("SELECT count(*) FROM dots_todos WHERE status IN ({OPEN_STATUS})"), [], |r| r.get(0))?;
            let unread: i64 = db.query_row(
                &format!("SELECT count(*) FROM dots_todos WHERE status IN ({OPEN_STATUS}) AND read_at IS NULL"), [], |r| r.get(0))?;
            let overdue: i64 = db.query_row(
                &format!("SELECT count(*) FROM dots_todos WHERE status IN ({OPEN_STATUS}) AND due_at IS NOT NULL AND due_at < ?"),
                [now], |r| r.get(0))?;
            let archived: i64 = db.query_row(
                "SELECT count(*) FROM dots_todos WHERE status IN ('done','archived')", [], |r| r.get(0))?;
            serde_json::to_value(json!({ "open": open, "unread": unread, "overdue": overdue, "archived": archived }))?
        }
        Query::Claimable { mode, hours, now, limit } => {
            // 口径与 `dotsTodoClaimable`（TS）一致：COALESCE 兜到 created_at，
            // 否则从没被催过的新待办会永远不满足条件。
            let budget = match mode.as_str() {
                "off" => 0,
                "once" => 1,
                _ => i64::MAX,
            };
            if budget == 0 {
                serde_json::to_value(Vec::<Row>::new())?
            } else {
                let interval = hours.max(1) * 3_600_000;
                let limit = limit.unwrap_or(3).clamp(1, 20);
                let mut stmt = db.prepare(&format!("{SELECT_ROW}
                    WHERE source_kind IN ('reminder','digest')
                      AND status='inbox'
                      AND read_at IS NULL
                      AND (snoozed_until IS NULL OR snoozed_until <= ?1)
                      AND follow_up_count < ?2
                      AND ?1 - coalesce(last_reminded_at, claimed_at, created_at) >= ?3
                    ORDER BY coalesce(last_reminded_at, claimed_at, created_at), created_at
                    LIMIT ?4"))?;
                let rows = stmt.query_map(params![now, budget, interval, limit], |row| map_row(row))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                serde_json::to_value(rows)?
            }
        }
    })
}

/// 从通知推导 (source_kind, merge_key)。返回 None 表示这条通知不进待办。
pub(crate) fn classify(
    notification_type: &str,
    source_id: Option<&str>,
    dedupe_key: Option<&str>,
) -> Option<(&'static str, Option<String>)> {
    let dedupe = dedupe_key.unwrap_or("");
    let source = source_id.unwrap_or("");
    let merge = merge_key_for(dedupe);
    match notification_type {
        "task.action_required" => Some(("task", None)),
        "reminder.due" => {
            let owned = source == "dots-google"
                || source.starts_with("dots-timer")
                || dedupe.starts_with("dots-timer:")
                || dedupe.starts_with("dots-watch:")
                || dedupe.starts_with("dots-checkpoint:");
            owned.then_some(("reminder", merge))
        }
        "automation.completed" if source == "dots-discovery" => Some(("digest", merge)),
        _ => None,
    }
}

/// 同类聚合键：`dots-google:<account>:<sha>:gmail:<hist>` → `gmail:<account>`。
fn merge_key_for(dedupe: &str) -> Option<String> {
    if let Some(rest) = dedupe.strip_prefix("dots-google:") {
        let parts: Vec<&str> = rest.split(':').collect();
        let account = parts.first().copied().unwrap_or("");
        let source = parts.iter().find(|part| **part == "gmail" || **part == "calendar").copied();
        if source == Some("gmail") && !account.is_empty() {
            return Some(format!("gmail:{account}"));
        }
        // 日历按时间各自成条，不折叠。
        return None;
    }
    if let Some(rest) = dedupe.strip_prefix("rss-") {
        let feed = rest.split(':').next().unwrap_or("").trim();
        if !feed.is_empty() {
            return Some(format!("rss:{feed}"));
        }
        return None;
    }
    if dedupe.starts_with("dream:") {
        return Some("dream".into());
    }
    None
}

struct Settings {
    enabled: bool,
}

fn settings(db: &Connection) -> Settings {
    let raw: Option<String> = db
        .query_row("SELECT value_json FROM core_dots_control_config WHERE key='todoInbox'", [], |row| row.get(0))
        .optional()
        .ok()
        .flatten();
    let enabled = raw
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.get("enabled").and_then(Value::as_bool))
        .unwrap_or(true);
    Settings { enabled }
}

/// 在通知写入事务内捕获待办。写路径只有这一处。
pub(crate) fn capture(tx: &Connection, record: &CapturedNotification<'_>) -> Result<()> {
    if !settings(tx).enabled {
        return Ok(());
    }
    let Some((source_kind, merge_key)) = classify(
        record.notification_type,
        record.source_id,
        record.dedupe_key,
    ) else {
        return Ok(());
    };
    // 捕获绝不能因为文案长度让通知写入回滚：超长一律截断，空标题跳过。
    let title = record.title.trim();
    if title.is_empty() {
        return Ok(());
    }
    let title: String = if title.chars().count() > TITLE_MAX {
        title.chars().take(TITLE_MAX - 1).collect::<String>() + "…"
    } else {
        title.to_string()
    };
    let body = record.body.map(str::trim).filter(|text| !text.is_empty()).map(|text| {
        if text.chars().count() > BODY_MAX {
            text.chars().take(BODY_MAX - 1).collect::<String>() + "…"
        } else {
            text.to_string()
        }
    });
    let source_key = record.dedupe_key;

    // 1. 单条幂等：同一条通知重放直接跳过。
    if let Some(key) = source_key {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM dots_todos WHERE source_id=?)",
            [key], |row| row.get(0))?;
        if exists {
            return Ok(());
        }
    }

    // 2. 同类合并：只命中活跃态。已读的重新变未读，但跟进配额不重置，
    //    避免每来一封新邮件就把跟催配额洗白。
    if let Some(merge_key) = merge_key.as_deref() {
        let active: Option<(String, Option<i64>)> = tx.query_row(
            &format!("SELECT id,snoozed_until FROM dots_todos
                WHERE merge_key=? AND status IN ({OPEN_STATUS}) LIMIT 1"),
            [merge_key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        if let Some((id, snoozed_until)) = active {
            let now = crate::core_lease::now_ms() as i64;
            let keep_snooze = snoozed_until.map(|until| until > now).unwrap_or(false);
            tx.execute(
                "UPDATE dots_todos SET merged_count=merged_count+1, title=?, body=?, updated_at=?,
                    source_ref=?, read_at=CASE WHEN ? THEN read_at ELSE NULL END
                 WHERE id=?",
                params![title, body, now, record.id, keep_snooze, id],
            )?;
            return Ok(());
        }
    }

    // 3. 新建。
    let now = crate::core_lease::now_ms() as i64;
    let created_at = if record.created_at > 0 { record.created_at } else { now };
    tx.execute(
        "INSERT INTO dots_todos(id,title,body,source_kind,source_id,merge_key,source_ref,status,
            follow_up_count,merged_count,created_at,updated_at)
         VALUES ('todo-' || lower(hex(randomblob(16))),?1,?2,?3,?4,?5,?6,'inbox',0,1,?7,?8)
         ON CONFLICT DO NOTHING",
        params![title, body, source_kind, source_key, merge_key, record.id, created_at, now],
    )?;
    Ok(())
}

pub fn write(db: &mut Connection, command: Command) -> Result<Value> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let now = crate::core_lease::now_ms() as i64;
    let mut created_id: Option<String> = None;
    let status = match command {
        Command::Create { title, body, due_at } => {
            let title = validated_title(&title)?;
            let body = validated_body(body.as_deref())?;
            tx.execute(
                "INSERT INTO dots_todos(id,title,body,source_kind,source_id,status,follow_up_count,merged_count,
                    due_at,created_at,updated_at)
                 VALUES ('todo-' || lower(hex(randomblob(16))),?1,?2,'manual',
                    'manual:' || lower(hex(randomblob(8))),'inbox',0,1,?3,?4,?4)",
                params![title, body, due_at, now],
            )?;
            created_id = tx
                .query_row("SELECT id FROM dots_todos WHERE rowid=last_insert_rowid()", [], |row| row.get(0))
                .optional()?;
            "saved"
        }
        Command::Update { id, title, body, due_at, priority, expected_updated_at } => {
            let current: Option<i64> = tx
                .query_row("SELECT updated_at FROM dots_todos WHERE id=?", [&id], |row| row.get(0))
                .optional()?;
            let Some(current) = current else { return Ok(json!({ "status": "missing" })) };
            if expected_updated_at.is_some_and(|expected| expected != current) {
                return Ok(json!({ "status": "stale" }));
            }
            let title = match title { Some(value) => Some(validated_title(&value)?), None => None };
            let body = match body { Some(value) => Some(validated_body(Some(&value))?), None => None };
            let priority = priority.filter(|value| value == "high");
            tx.execute(
                "UPDATE dots_todos SET title=coalesce(?2,title), body=coalesce(?3,body),
                    due_at=coalesce(?4,due_at), priority=?5, updated_at=?6 WHERE id=?1",
                params![id, title, body, due_at, priority, now],
            )?;
            "saved"
        }
        Command::SetStatus { id, status: next, expected_updated_at } => {
            if !matches!(next.as_str(), "inbox" | "doing" | "done" | "archived") {
                return Err("待办状态无效".into());
            }
            let current: Option<(i64, String)> = tx
                .query_row("SELECT updated_at,status FROM dots_todos WHERE id=?", [&id],
                    |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;
            let Some((current_at, previous)) = current else {
                return Ok(json!({ "status": "missing" }));
            };
            if expected_updated_at.is_some_and(|expected| expected != current_at) {
                return Ok(json!({ "status": "stale" }));
            }
            if previous == next {
                return Ok(json!({ "status": "unchanged" }));
            }
            let done_at = if next == "done" { Some(now) } else { None };
            tx.execute(
                "UPDATE dots_todos SET status=?2, done_at=coalesce(?3,done_at), updated_at=?4 WHERE id=?1",
                params![id, next, done_at, now],
            )?;
            "saved"
        }
        Command::MarkRead { id, at } => {
            let changed = tx.execute(
                "UPDATE dots_todos SET read_at=coalesce(read_at,?2) WHERE id=?1",
                params![id, at.max(0)],
            )?;
            if changed == 0 { return Ok(json!({ "status": "missing" })) }
            "saved"
        }
        Command::Snooze { id, until } => {
            let changed = tx.execute(
                "UPDATE dots_todos SET snoozed_until=?2, updated_at=?3 WHERE id=?1 AND status='inbox'",
                params![id, until, now],
            )?;
            if changed == 0 { return Ok(json!({ "status": "missing" })) }
            "saved"
        }
        Command::Settings { enabled, follow_up, follow_up_hours } => {
            if !matches!(follow_up.as_str(), "off" | "once" | "daily") {
                return Err("跟催节奏无效".into());
            }
            if !matches!(follow_up_hours, 12 | 24 | 48) {
                return Err("跟催间隔无效".into());
            }
            let value = json!({ "enabled": enabled, "followUp": follow_up, "followUpHours": follow_up_hours });
            tx.execute(
                "INSERT INTO core_dots_control_config(key,value_json) VALUES ('todoInbox',?1)
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                [value.to_string()],
            )?;
            "saved"
        }
        Command::Claim { id, at } => {
            // 只认领「仍未读、仍未处理」的：用户刚好在这期间点开，就不能再催。
            let changed = tx.execute(
                "UPDATE dots_todos SET claimed_at=?2, last_reminded_at=?2, follow_up_count=follow_up_count+1
                 WHERE id=?1 AND status='inbox' AND read_at IS NULL",
                params![id, at.max(0)],
            )?;
            if changed == 0 { return Ok(json!({ "status": "skipped" })) }
            "saved"
        }
    };
    crate::request_control::commit(tx)?;
    Ok(json!({ "status": status, "id": created_id }))
}
