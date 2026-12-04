use crate::{Result, sqlite_rows::records};
use rusqlite::{Connection, OptionalExtension, Params, params, params_from_iter, types::Value as SqlValue};
use serde::Deserialize;
use serde_json::{Map, Value};

const DOTS_TASK_ID: &str = "mybuddy-dots";

const COLUMNS: &[&str] = &[
    "id",
    "name",
    "prompt",
    "schedule_type",
    "schedule_expr",
    "timezone",
    "space_id",
    "cwd",
    "enabled",
    "created_at",
    "updated_at",
    "last_run_at",
    "permission_mode",
    "welcome_mode",
    "model_id",
    "expert_id",
    "skill_ids_json",
    "connector_ids_json",
    "effective_from",
    "effective_to",
    "project_id",
    "execution_json",
];

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Mutation {
    Save {
        row: Map<String, Value>,
        expected: Option<Value>,
        guard: Option<Guard>,
        provenance: Option<Provenance>,
        manual_hold: Option<ManualHold>,
    },
    Remove {
        id: String,
        expected: Option<Value>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Guard {
    tasks: Vec<String>,
    projects: Vec<String>,
    target_task_id: Option<String>,
    enabled_limit_for_task: Option<String>,
    dots: Option<DotsGuard>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DotsGuard {
    space_id: Option<String>,
    task_id: Option<String>,
    ignore_manual_hold: bool,
}

#[derive(Deserialize)]
pub struct Provenance {
    source: String,
    origin: Origin,
    owner: Option<Owner>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Origin {
    conversation_id: i64,
    entry_id: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    task_id: Option<String>,
    space_id: Option<String>,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum ManualHold {
    Add,
    Remove,
}

fn exists(db: &Connection, sql: &str, values: impl Params) -> Result<bool> {
    Ok(db.query_row(sql, values, |_| Ok(())).optional()?.is_some())
}

fn guard_allows(
    db: &Connection,
    id: &str,
    guard: &Guard,
    provenance: Option<&Provenance>,
) -> Result<bool> {
    for task in &guard.tasks {
        if !exists(
            db,
            "SELECT 1 FROM tasks WHERE id=?1 AND archived=0 AND NOT EXISTS (
            SELECT 1 FROM task_execution_workspace_state WHERE task_id=?1 AND state='trashed')",
            [task],
        )? {
            return Ok(false);
        }
    }
    if let Some(target) = &guard.target_task_id {
        if !exists(
            db,
            "SELECT 1 FROM tasks t LEFT JOIN projects p ON p.id=t.project_id
            WHERE t.id=? AND (t.project_id IS NULL OR (p.id IS NOT NULL AND p.archived=0))",
            [target],
        )? {
            return Ok(false);
        }
    }
    for project in &guard.projects {
        if !exists(
            db,
            "SELECT 1 FROM projects WHERE id=? AND archived=0",
            [project],
        )? {
            return Ok(false);
        }
    }
    if let Some(task) = &guard.enabled_limit_for_task {
        let count = db.query_row(
            "SELECT COUNT(*) FROM cron_jobs WHERE enabled=1 AND id<>?
             AND (execution_json ->> '$.sourceTaskId')=? AND (execution_json ->> '$.reminder.kind') IS DISTINCT FROM 'bot-reminder'",
            params![id, task],
            |row| row.get::<_, i64>(0),
        )?;
        if count >= 20 {
            return Ok(false);
        }
    }
    let Some(dots) = &guard.dots else {
        return Ok(true);
    };
    let owner = match provenance {
        Some(origin) => origin
            .owner
            .as_ref()
            .map(|owner| (owner.task_id.clone(), owner.space_id.clone())),
        None => crate::cron_scheduler::schedule_owner(db, id)?,
    }
    .unwrap_or_default();
    if owner != (dots.task_id.clone(), dots.space_id.clone()) {
        return Ok(false);
    }
    if exists(
        db,
        "SELECT 1 FROM dots_schedule_holds WHERE job_id=? AND (holder<>'manual' OR NOT ?)",
        params![id, dots.ignore_manual_hold],
    )? {
        return Ok(false);
    }
    let has_table = |name| crate::database::table_exists(db, name);
    if has_table("dots_proactive_pauses")?
        && exists(
            db,
            "SELECT 1 FROM dots_proactive_pauses WHERE scope IN ('',?)",
            [dots.space_id.as_deref().unwrap_or("")],
        )?
    {
        return Ok(false);
    }
    if let Some(space) = &dots.space_id {
        if !exists(db, "SELECT 1 FROM spaces WHERE id=?", [space])? {
            return Ok(false);
        }
    }
    if let Some(task) = &dots.task_id {
        if has_table("dots_target_controls")?
            && exists(
                db,
                "SELECT 1 FROM dots_target_controls WHERE task_id=?",
                [task],
            )?
        {
            return Ok(false);
        }
        return exists(
            db,
            "WITH RECURSIVE parents(id, parent_id, archived) AS (
                SELECT id, parent_id, archived FROM spaces WHERE id=?1
                UNION ALL SELECT s.id, s.parent_id, s.archived FROM spaces s JOIN parents p ON p.parent_id=s.id
             ) SELECT 1 FROM tasks WHERE id=?2 AND space_id IS NOT DISTINCT FROM ?1 AND archived=0
               AND NOT EXISTS (SELECT 1 FROM parents WHERE archived<>0)
               AND NOT EXISTS (SELECT 1 FROM task_execution_workspace_state WHERE task_id=?2 AND state='trashed')",
            params![dots.space_id, task],
        );
    }
    Ok(true)
}

fn same_provenance(db: &Connection, id: &str, provenance: &Provenance) -> Result<bool> {
    if !exists(
        db,
        "SELECT 1 FROM dots_schedule_origins WHERE job_id=? AND source=? AND conversation=? AND entry=?",
        params![
            id,
            provenance.source,
            provenance.origin.conversation_id,
            provenance.origin.entry_id
        ],
    )? {
        return Ok(false);
    }
    match &provenance.owner {
        Some(owner) => exists(
            db,
            "SELECT 1 FROM dots_schedule_scopes WHERE job_id=? AND task_id IS NOT DISTINCT FROM ? AND space_id IS NOT DISTINCT FROM ?",
            params![id, owner.task_id, owner.space_id],
        ),
        None => Ok(!exists(
            db,
            "SELECT 1 FROM dots_schedule_scopes WHERE job_id=?",
            [id],
        )?),
    }
}

/// `mybuddy-dots` 自己的一次性提醒：发起方和目标都是 Dots，到点只提醒、不回话。
/// 返回 (标题, 正文, 触发毫秒)；其它计划一律不进待办收件箱。
fn dots_once_reminder(row: &Map<String, Value>) -> Option<(String, Option<String>, i64)> {
    if row.get("schedule_type").and_then(Value::as_str) != Some("at")
        || !matches!(row.get("enabled"), Some(Value::Number(number)) if number.as_i64() == Some(1))
    {
        return None;
    }
    let execution: Value =
        serde_json::from_str(row.get("execution_json").and_then(Value::as_str)?).ok()?;
    if execution.get("sourceTaskId").and_then(Value::as_str) != Some(DOTS_TASK_ID)
        || execution
            .get("target")
            .and_then(|target| target.get("taskId"))
            .and_then(Value::as_str)
            != Some(DOTS_TASK_ID)
    {
        return None;
    }
    let title = row.get("name").and_then(Value::as_str)?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let fire_at =
        crate::cron_scheduler::parse_iso8601_utc_ms(row.get("schedule_expr")?.as_str()?)?;
    Some((
        title,
        row.get("prompt").and_then(Value::as_str).map(str::to_string),
        fire_at,
    ))
}

/// 把 `cron_jobs` 的当前行同步成待办收件箱里的那张卡（或归档）。
/// 计划写入、删除、启停都在各自的事务里调用它，调用方不必再判断计划类型。
pub(crate) fn sync_reminder_todo(db: &Connection, plan_id: &str) -> Result<()> {
    let now = crate::core_lease::now_ms() as i64;
    let row = records(db, "SELECT * FROM cron_jobs WHERE id=?", [plan_id])?
        .pop()
        .and_then(|value| value.as_object().cloned());
    match row.as_ref().and_then(dots_once_reminder) {
        Some((title, body, fire_at)) => crate::dots_todo_data::sync_cron_reminder(
            db,
            plan_id,
            &title,
            body.as_deref(),
            fire_at,
            now,
        ),
        None => crate::dots_todo_data::archive_cron_reminder(db, plan_id, now),
    }
}

fn save(
    db: &Connection,
    row: Map<String, Value>,
    expected: Option<Value>,
    guard: Option<&Guard>,
    provenance: Option<&Provenance>,
    manual_hold: Option<ManualHold>,
) -> Result<bool> {
    let id = row
        .get("id")
        .and_then(Value::as_str)
        .ok_or("missing automation plan ID")?;
    let current = records(db, "SELECT * FROM cron_jobs WHERE id=?", [id])?.pop();
    if let Some(current) = &current {
        if row
            .iter()
            .all(|(key, value)| current.get(key) == Some(value))
        {
            let same_origin = match provenance {
                Some(p) => same_provenance(db, id, p)?,
                None => true,
            };
            let same_hold = match manual_hold {
                Some(action) => {
                    exists(
                        db,
                        "SELECT 1 FROM dots_schedule_holds WHERE job_id=? AND holder='manual'",
                        [id],
                    )? == matches!(action, ManualHold::Add)
                }
                None => true,
            };
            if same_origin && same_hold {
                return Ok(true);
            }
        }
    }
    if current != expected {
        return Ok(false);
    }
    if let Some(guard) = guard {
        if !guard_allows(db, id, guard, provenance)? {
            return Ok(false);
        }
    }
    let columns = COLUMNS.join(", ");
    let inputs = vec!["?"; COLUMNS.len()].join(", ");
    let changes = COLUMNS
        .iter()
        .copied()
        .filter(|name| !matches!(*name, "id" | "created_at"))
        .map(|name| format!("{name}=excluded.{name}"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut values = Vec::with_capacity(COLUMNS.len());
    for column in COLUMNS {
        let value = match row.get(*column) {
            Some(Value::Null) => SqlValue::Null,
            Some(Value::String(text)) => SqlValue::Text(text.clone()),
            Some(Value::Number(number)) => match number.as_i64() {
                Some(integer) => SqlValue::Integer(integer),
                None => SqlValue::Real(number.as_f64().ok_or("invalid automation plan number")?),
            },
            _ => return Err("invalid automation plan column".into()),
        };
        values.push(value);
    }
    db.prepare(&format!("INSERT INTO cron_jobs ({columns}) VALUES ({inputs}) ON CONFLICT(id) DO UPDATE SET {changes}"))?
        .execute(params_from_iter(values))?;
    if let Some(p) = provenance {
        db.execute(
            "INSERT INTO dots_schedule_origins VALUES(?,?,?,?)",
            params![id, p.source, p.origin.conversation_id, p.origin.entry_id],
        )?;
        if let Some(owner) = &p.owner {
            db.execute(
                "INSERT INTO dots_schedule_scopes VALUES(?,?,?)",
                params![id, owner.task_id, owner.space_id],
            )?;
        }
    }
    match manual_hold {
        Some(ManualHold::Add) => {
            db.execute(
                "INSERT INTO dots_schedule_holds VALUES(?,'manual') ON CONFLICT DO NOTHING",
                [id],
            )?;
        }
        Some(ManualHold::Remove) => {
            db.execute(
                "DELETE FROM dots_schedule_holds WHERE job_id=? AND holder='manual'",
                [id],
            )?;
        }
        None => {}
    }
    // 计划行就是提醒的唯一来源：同一事务里把待办收件箱对齐过去。
    sync_reminder_todo(db, id)?;
    Ok(true)
}

pub fn write(db: &mut Connection, mutation: Mutation) -> Result<bool> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let applied = match mutation {
        Mutation::Save {
            row,
            expected,
            guard,
            provenance,
            manual_hold,
        } => save(
            &tx,
            row,
            expected,
            guard.as_ref(),
            provenance.as_ref(),
            manual_hold,
        )?,
        Mutation::Remove { id, expected } => {
            let current = records(&tx, "SELECT * FROM cron_jobs WHERE id=?", [&id])?.pop();
            if current.is_none() {
                true
            } else if current != expected {
                false
            } else {
                remove_plan(&tx, &id)?;
                true
            }
        }
    };
    crate::request_control::commit(tx)?;
    Ok(applied)
}

pub(crate) fn remove_plan(tx: &rusqlite::Transaction<'_>, id: &str) -> Result<()> {
    use crate::relation_catalog::delete_cascade_by_single_pk;
    let runs = tx
        .prepare("SELECT id FROM cron_runs WHERE job_id=?")?
        .query_map([id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for run in runs {
        delete_cascade_by_single_pk(tx, "cron_runs", "id", &run)?;
    }
    delete_cascade_by_single_pk(tx, "cron_jobs", "id", id)?;
    // 计划没了，卡也不能留：否则收件箱里会躺一张永远不会到点的提醒。
    sync_reminder_todo(tx, id)?;
    Ok(())
}
