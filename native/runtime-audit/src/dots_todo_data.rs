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

const CRON_MERGE: &str = "cron:";

/// `cron_plan` 写入一条 Dots 一次性提醒后，同一事务里把它映射成待办：
/// 创建即可见（`due_at`），但 `snoozed_until` 顶住跟催，到点前不会被提前催。
pub(crate) fn sync_cron_reminder(
    db: &Connection,
    plan_id: &str,
    title: &str,
    body: Option<&str>,
    fire_at: i64,
    now: i64,
) -> Result<()> {
    let title = title.trim();
    // 与通知捕获同一口径：收件箱关掉时不写新卡，重开后再由触发通知补齐。
    if title.is_empty() || !settings(db).enabled {
        return Ok(());
    }
    let merge_key = format!("{CRON_MERGE}{plan_id}");
    let active: Option<String> = db
        .query_row(
            &format!(
                "SELECT id FROM dots_todos WHERE merge_key=? AND status IN ({OPEN_STATUS}) LIMIT 1"
            ),
            [&merge_key],
            |row| row.get(0),
        )
        .optional()?;
    match active {
        Some(id) => {
            db.execute(
                "UPDATE dots_todos SET title=?2, body=?3, due_at=?4, snoozed_until=?4,
                    source_ref=?5, updated_at=?6 WHERE id=?1",
                params![id, title, body, fire_at, plan_id, now],
            )?;
        }
        None => {
            db.execute(
                "INSERT INTO dots_todos(id,title,body,source_kind,merge_key,source_ref,status,due_at,
                    snoozed_until,follow_up_count,merged_count,created_at,updated_at)
                 VALUES ('todo-' || lower(hex(randomblob(16))),?1,?2,'reminder',?3,?4,'inbox',?5,?5,0,1,?6,?6)",
                params![title, body, merge_key, plan_id, fire_at, now],
            )?;
        }
    }
    Ok(())
}

/// 计划被删除、停用或不再是 Dots 一次性提醒：归档活跃卡，别留一张永远不会到点的提醒。
pub(crate) fn archive_cron_reminder(db: &Connection, plan_id: &str, now: i64) -> Result<()> {
    db.execute(
        &format!(
            "UPDATE dots_todos SET status='archived', updated_at=?2
             WHERE merge_key=?1 AND status IN ({OPEN_STATUS})"
        ),
        params![format!("{CRON_MERGE}{plan_id}"), now],
    )?;
    Ok(())
}

/// 到点触发时通知只带 `dots-timer:<plan>:<occurrence>`：一次性计划的合并键由此还原，
/// 周期计划保持原来的一次一条，不折叠。
fn cron_plan_merge(db: &Connection, dedupe_key: Option<&str>) -> Result<Option<String>> {
    let Some(rest) = dedupe_key.and_then(|key| key.strip_prefix("dots-timer:")) else {
        return Ok(None);
    };
    let plan = rest.split(':').next().unwrap_or("").trim();
    if plan.is_empty() {
        return Ok(None);
    }
    // 只有「Dots 自己的、一次性」计划才有预建卡；派给别的任务的一次性跟进仍按次成条。
    let once: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cron_jobs WHERE id=?1 AND schedule_type='at'
           AND (execution_json ->> '$.sourceTaskId')='mybuddy-dots'
           AND (execution_json ->> '$.target.taskId')='mybuddy-dots')",
        [plan],
        |row| row.get(0),
    )?;
    Ok(once.then(|| format!("{CRON_MERGE}{plan}")))
}

/// 待办 → 计划的反向关联：`merge_key = cron:<plan>`。
fn linked_plan(db: &Connection, todo_id: &str) -> Result<Option<String>> {
    let merge: Option<String> = db
        .query_row(
            "SELECT merge_key FROM dots_todos WHERE id=?",
            [todo_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(merge.and_then(|key| key.strip_prefix(CRON_MERGE).map(str::to_string)))
}

/// 提前办完/归档：这条一次性计划不再到点打扰。
fn disable_linked_plan(db: &Connection, todo_id: &str, now: i64) -> Result<()> {
    let Some(plan) = linked_plan(db, todo_id)? else {
        return Ok(());
    };
    db.execute(
        "UPDATE cron_jobs SET enabled=0, updated_at=?2
         WHERE id=?1 AND schedule_type='at' AND enabled=1",
        params![plan, now],
    )?;
    Ok(())
}

/// 推后提醒：一次性计划的触发时间一起顺延；返回是否真的改到了计划。
fn retime_linked_plan(db: &Connection, todo_id: &str, until: i64, now: i64) -> Result<bool> {
    let Some(plan) = linked_plan(db, todo_id)? else {
        return Ok(false);
    };
    let changed = db.execute(
        "UPDATE cron_jobs SET schedule_expr=?2, updated_at=?3
         WHERE id=?1 AND schedule_type='at' AND enabled=1",
        params![plan, crate::cron_scheduler::format_iso8601_utc_ms(until), now],
    )?;
    Ok(changed > 0)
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
    // 一次性 Dots 提醒在计划创建时就已经有卡：触发通知必须折叠回那张卡，不能再开一张。
    let merge_key = match merge_key {
        Some(key) => Some(key),
        None => cron_plan_merge(tx, record.dedupe_key)?,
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
            // 到点触发就该露出来：清空 snooze，正式变成未读到期态。
            let due = merge_key.starts_with(CRON_MERGE);
            let keep_snooze = !due && snoozed_until.map(|until| until > now).unwrap_or(false);
            tx.execute(
                "UPDATE dots_todos SET merged_count=merged_count+1, title=?, body=?, updated_at=?,
                    source_ref=?, read_at=CASE WHEN ? THEN read_at ELSE NULL END,
                    snoozed_until=CASE WHEN ? THEN NULL ELSE snoozed_until END
                 WHERE id=?",
                params![title, body, now, record.id, keep_snooze, due, id],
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
            // 提前办完的那条一次性提醒不该再到点打扰。
            let closing = matches!(next.as_str(), "done" | "archived");
            let done_at = if next == "done" { Some(now) } else { None };
            tx.execute(
                "UPDATE dots_todos SET status=?2, done_at=coalesce(?3,done_at), updated_at=?4 WHERE id=?1",
                params![id, next, done_at, now],
            )?;
            if closing {
                disable_linked_plan(&tx, &id, now)?;
            }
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
            if retime_linked_plan(&tx, &id, until, now)? {
                tx.execute("UPDATE dots_todos SET due_at=?2 WHERE id=?1", params![id, until])?;
            }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cron_plan::{Mutation, write as write_plan};
    use crate::database::{APP_SCHEMA_SQL, register_sql_functions};

    const PLAN: &str = "plan-site-record";

    fn test_db() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(APP_SCHEMA_SQL)?;
        register_sql_functions(&db)?;
        Ok(db)
    }

    fn plan(id: &str, schedule_type: &str, schedule_expr: &str, source: &str, target: &str) -> Mutation {
        let execution = json!({
            "reminder": null, "sourceTaskId": source,
            "target": { "kind": "task", "taskId": target },
            "maxRuns": null, "restartPolicy": null, "missedRuns": null, "cancelledAt": null,
        });
        serde_json::from_value(json!({
            "kind": "save",
            "row": {
                "id": id, "name": "网站备案提醒", "prompt": "提醒我提交备案材料",
                "schedule_type": schedule_type, "schedule_expr": schedule_expr,
                "timezone": "Asia/Shanghai", "space_id": null, "cwd": null, "enabled": 1,
                "created_at": 1, "updated_at": 1, "last_run_at": null, "permission_mode": null,
                "welcome_mode": null, "model_id": null, "expert_id": null,
                "skill_ids_json": "[]", "connector_ids_json": "[]",
                "effective_from": null, "effective_to": null, "project_id": null,
                "execution_json": execution.to_string(),
            },
        }))
        .expect("plan save frame decodes")
    }

    fn fire_at() -> i64 {
        crate::core_lease::now_ms() as i64 + 7_200_000
    }

    fn once_plan(id: &str, fire: i64) -> Mutation {
        plan(
            id,
            "at",
            &crate::cron_scheduler::format_iso8601_utc_ms(fire),
            "mybuddy-dots",
            "mybuddy-dots",
        )
    }

    fn card_id(db: &Connection) -> Result<Option<String>> {
        Ok(db
            .query_row(
                "SELECT id FROM dots_todos WHERE merge_key=?",
                [format!("{CRON_MERGE}{PLAN}")],
                |row| row.get(0),
            )
            .optional()?)
    }

    fn claimable(db: &Connection, now: i64) -> Result<Vec<Value>> {
        let rows = read(
            db,
            Query::Claimable { mode: "daily".into(), hours: 1, now, limit: Some(10) },
        )?;
        Ok(rows.as_array().cloned().unwrap_or_default())
    }

    #[test]
    fn a_dots_once_plan_creates_one_visible_card_that_does_not_nag_early() -> Result<()> {
        let mut db = test_db()?;
        let now = crate::core_lease::now_ms() as i64;
        let fire = fire_at();
        assert!(write_plan(&mut db, once_plan(PLAN, fire))?);

        let (kind, merge, status, due, snoozed, read_at, merged): (
            String,
            String,
            String,
            Option<i64>,
            Option<i64>,
            Option<i64>,
            i64,
        ) = db.query_row(
            "SELECT source_kind, merge_key, status, due_at, snoozed_until, read_at, merged_count
             FROM dots_todos WHERE merge_key=?",
            [format!("{CRON_MERGE}{PLAN}")],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )?;
        assert_eq!(kind, "reminder");
        assert_eq!(merge, format!("{CRON_MERGE}{PLAN}"));
        assert_eq!(status, "inbox");
        assert_eq!(due, Some(fire));
        assert_eq!(snoozed, Some(fire), "到点前用 snooze 顶住跟催");
        assert_eq!(read_at, None);
        assert_eq!(merged, 1);

        assert!(claimable(&db, now)?.is_empty(), "到点前不得进入跟催候选");
        assert_eq!(claimable(&db, fire + 1)?.len(), 1, "到点后进入跟催候选");

        // 周期计划与派给其它任务的计划保持现状：不进收件箱。
        assert!(write_plan(&mut db, plan("plan-daily", "every", "24h", "mybuddy-dots", "mybuddy-dots"))?);
        assert!(write_plan(&mut db, plan("plan-task", "at", &crate::cron_scheduler::format_iso8601_utc_ms(fire), "mybuddy-dots", "task-other"))?);
        let cards: i64 =
            db.query_row("SELECT count(*) FROM dots_todos WHERE merge_key IS NOT NULL", [], |row| row.get(0))?;
        assert_eq!(cards, 1);

        // 收件箱关闭时不写新卡，和通知捕获同一口径。
        db.execute(
            "INSERT INTO core_dots_control_config(key,value_json) VALUES ('todoInbox','{\"enabled\":false}')",
            [],
        )?;
        assert!(write_plan(&mut db, once_plan("plan-off", fire + 1_000))?);
        let off: i64 = db.query_row(
            "SELECT count(*) FROM dots_todos WHERE merge_key=?",
            [format!("{CRON_MERGE}plan-off")],
            |row| row.get(0),
        )?;
        assert_eq!(off, 0);
        Ok(())
    }

    #[test]
    fn the_firing_notice_folds_into_the_same_card_and_clears_the_snooze() -> Result<()> {
        let mut db = test_db()?;
        let fire = fire_at();
        assert!(write_plan(&mut db, once_plan(PLAN, fire))?);

        let dedupe = format!("dots-timer:{PLAN}:{fire}");
        let notice = CapturedNotification {
            id: "notice-1",
            notification_type: "reminder.due",
            title: "网站备案提醒",
            body: Some("定时跟进已到期。你可以让 Dots 继续处理。"),
            source_id: Some(PLAN),
            dedupe_key: Some(&dedupe),
            created_at: fire,
        };
        capture(&db, &notice)?;
        capture(&db, &notice)?;

        let count: i64 = db.query_row(
            "SELECT count(*) FROM dots_todos WHERE merge_key=?",
            [format!("{CRON_MERGE}{PLAN}")],
            |row| row.get(0),
        )?;
        assert_eq!(count, 1, "到点通知折叠回原卡，不新建第二条");
        let (snoozed, read_at, merged): (Option<i64>, Option<i64>, i64) = db.query_row(
            "SELECT snoozed_until, read_at, merged_count FROM dots_todos WHERE merge_key=?",
            [format!("{CRON_MERGE}{PLAN}")],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(snoozed, None, "到点后清空 snooze");
        assert_eq!(read_at, None, "到点后是未读到期态");
        assert!(merged >= 2);
        assert_eq!(claimable(&db, fire + 1)?.len(), 1);
        Ok(())
    }

    #[test]
    fn finishing_the_card_early_disables_the_plan() -> Result<()> {
        let mut db = test_db()?;
        let fire = fire_at();
        assert!(write_plan(&mut db, once_plan(PLAN, fire))?);
        let id = card_id(&db)?.expect("card exists");
        write(&mut db, Command::SetStatus { id, status: "done".into(), expected_updated_at: None })?;
        let enabled: i64 = db.query_row("SELECT enabled FROM cron_jobs WHERE id=?", [PLAN], |row| row.get(0))?;
        assert_eq!(enabled, 0, "提前办完不再到点打扰");
        Ok(())
    }

    #[test]
    fn snoozing_the_card_moves_the_plan() -> Result<()> {
        let mut db = test_db()?;
        let fire = fire_at();
        assert!(write_plan(&mut db, once_plan(PLAN, fire))?);
        let id = card_id(&db)?.expect("card exists");
        let later = fire + 86_400_000;
        write(&mut db, Command::Snooze { id: id.clone(), until: later })?;

        let (expr, enabled): (String, i64) =
            db.query_row("SELECT schedule_expr, enabled FROM cron_jobs WHERE id=?", [PLAN], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        assert_eq!(expr, crate::cron_scheduler::format_iso8601_utc_ms(later), "计划触发时间一起顺延");
        assert_eq!(enabled, 1, "顺延不改变启停");
        let due: Option<i64> =
            db.query_row("SELECT due_at FROM dots_todos WHERE id=?", [&id], |row| row.get(0))?;
        assert_eq!(due, Some(later), "卡的截止时间跟着走，不会显示成逾期");
        Ok(())
    }

    #[test]
    fn removing_the_plan_archives_the_card() -> Result<()> {
        let mut db = test_db()?;
        let fire = fire_at();
        assert!(write_plan(&mut db, once_plan(PLAN, fire))?);
        let current = crate::sqlite_rows::records(&db, "SELECT * FROM cron_jobs WHERE id=?", [PLAN])?
            .pop()
            .expect("plan row");
        let remove: Mutation =
            serde_json::from_value(json!({ "kind": "remove", "id": PLAN, "expected": current }))?;
        assert!(write_plan(&mut db, remove)?);
        let status: String = db.query_row(
            "SELECT status FROM dots_todos WHERE merge_key=?",
            [format!("{CRON_MERGE}{PLAN}")],
            |row| row.get(0),
        )?;
        assert_eq!(status, "archived");
        Ok(())
    }
}
