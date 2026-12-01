use crate::resource_gate::ResourceKey;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Deserialize, Serialize)]
pub struct Scope {
    task: String,
    cwd: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Query {
    List,
    State { key: String },
    Has { scope: Scope },
    Lookup { scope: Scope, missing: String },
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Mutation {
    Publish {
        scope: Scope,
        key: String,
        missing: String,
        found: String,
        week: String,
    },
    Disable {
        scope: Scope,
        key: String,
    },
    RecordUse {
        scope: Scope,
        key: String,
        missing: String,
        found: String,
        conversation: String,
        run: String,
        call: String,
    },
    Repair {
        scope: Scope,
        found: String,
        conversation: String,
        run: String,
    },
}

impl Mutation {
    pub fn resource(&self) -> ResourceKey {
        let scope = match self {
            Self::Publish { scope, .. }
            | Self::Disable { scope, .. }
            | Self::RecordUse { scope, .. }
            | Self::Repair { scope, .. } => scope,
        };
        ResourceKey::Entity(
            "read-hint-scope".into(),
            json!([scope.task, scope.cwd]).to_string(),
        )
    }
}

#[derive(Serialize)]
struct Hint {
    key: String,
    task: String,
    cwd: String,
    missing: String,
    found: String,
    enabled: bool,
    week: String,
}

fn hint(row: &rusqlite::Row<'_>) -> rusqlite::Result<Hint> {
    Ok(Hint {
        key: row.get(0)?,
        task: row.get(1)?,
        cwd: row.get(2)?,
        missing: row.get(3)?,
        found: row.get(4)?,
        enabled: row.get::<_, i64>(5)? == 1,
        week: row.get(6)?,
    })
}

const FIELDS: &str = "key,task,cwd,missing,found,enabled,week";

pub fn read(db: &Connection, query: Query) -> crate::Result<Value> {
    let data = match query {
        Query::List => {
            let mut stmt = db.prepare(
                "SELECT p.key,p.task,p.cwd,p.missing,p.found,p.enabled,p.week,
                        coalesce(u.triggers,0),coalesce(u.repaired,0)
                 FROM path_hints p LEFT JOIN (
                   -- DuckDB 的 count(DISTINCT (a,b)) 是行值去重，SQLite 不支持（row value misused）。
                   -- json_array 无分隔符冲突，且能把 NULL 一并纳入去重。
                   SELECT key,count(*) triggers,
                          count(DISTINCT json_array(conversation,run)) FILTER (WHERE repaired=1) repaired
                   FROM path_hint_uses GROUP BY key
                 ) u ON p.key=u.key ORDER BY p.key",
            )?;
            let rows = stmt.query_map([], |r| {
                let hint = hint(r)?;
                let triggers: i64 = r.get(7)?;
                let repaired: i64 = r.get(8)?;
                Ok(json!({ "hint": hint, "triggers": triggers, "repaired": repaired, "errors": 0 }))
            })?.collect::<rusqlite::Result<Vec<_>>>()?;
            rows.into()
        }
        Query::State { key } => json!(db.query_row(
            &format!("SELECT {FIELDS} FROM path_hints WHERE key=?"), [key], hint,
        ).optional()?),
        Query::Has { scope } => {
            let exists: bool = db.query_row(
                "SELECT EXISTS (SELECT 1 FROM path_hints WHERE task=? AND cwd=? AND enabled=1)",
                params![scope.task, scope.cwd], |r| r.get(0),
            )?;
            exists.into()
        }
        Query::Lookup { scope, missing } => json!(db.query_row(
            &format!("SELECT {FIELDS} FROM path_hints WHERE task=? AND cwd=? AND missing=? AND enabled=1 ORDER BY key LIMIT 1"),
            params![scope.task, scope.cwd, missing], hint,
        ).optional()?),
    };
    Ok(json!({ "status": "ok", "data": data }))
}

pub fn write(db: &mut Connection, mutation: Mutation) -> crate::Result<Value> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let data: Value = match mutation {
        Mutation::Publish {
            scope,
            key,
            missing,
            found,
            week,
        } => {
            let exists: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM path_hints WHERE key=?)",
                [&key],
                |r| r.get(0),
            )?;
            if exists {
                return Ok(json!({ "status": "ok", "data": false }));
            }
            let conflict: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM path_hints WHERE task=? AND cwd=? AND missing=? AND found<>?)",
                params![scope.task, scope.cwd, missing, found], |r| r.get(0),
            )?;
            if conflict {
                tx.execute("UPDATE path_hints SET enabled=0 WHERE task=? AND cwd=? AND missing=? AND enabled=1",
                    params![scope.task, scope.cwd, missing])?;
            }
            tx.execute(
                "INSERT INTO path_hints VALUES (?,?,?,?,?,?,?)",
                params![
                    key,
                    scope.task,
                    scope.cwd,
                    missing,
                    found,
                    i64::from(!conflict),
                    week
                ],
            )?;
            true.into()
        }
        Mutation::Disable { scope, key } => (tx.execute(
            "UPDATE path_hints SET enabled=0 WHERE key=? AND task=? AND cwd=? AND enabled=1",
            params![key, scope.task, scope.cwd],
        )? > 0)
            .into(),
        Mutation::RecordUse {
            scope,
            key,
            missing,
            found,
            conversation,
            run,
            call,
        } => {
            let enabled: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM path_hints WHERE key=? AND task=? AND cwd=? AND missing=? AND found=? AND enabled=1)",
                params![key, scope.task, scope.cwd, missing, found], |r| r.get(0),
            )?;
            if !enabled {
                return Ok(json!({ "status": "ok", "data": false }));
            }
            tx.execute(
                "INSERT INTO path_hint_uses(key,conversation,run,call) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
                params![key, conversation, run, call],
            )?;
            true.into()
        }
        Mutation::Repair {
            scope,
            found,
            conversation,
            run,
        } => {
            tx.execute(
                "UPDATE path_hint_uses SET repaired=1 WHERE conversation=? AND run=? AND repaired=0
                 AND key IN (SELECT key FROM path_hints WHERE task=? AND cwd=? AND found=? AND enabled=1)",
                params![conversation, run, scope.task, scope.cwd, found],
            )?;
            Value::Null
        }
    };
    crate::request_control::commit(tx)?;
    Ok(json!({ "status": "ok", "data": data }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::APP_SCHEMA_SQL;

    /// DuckDB 的行值去重 `count(DISTINCT (a,b))` 在 SQLite 是语法错误
    /// （"row value misused"）。这条用例直接执行真实 SQL，迁移残留会立刻红。
    #[test]
    fn list_query_runs_on_sqlite() -> crate::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(APP_SCHEMA_SQL)?;
        crate::database::register_sql_functions(&db)?;
        db.execute_batch(
            "INSERT INTO path_hints(key,task,cwd,missing,found,enabled,week)
                VALUES('k','task','/w','a.ts','src/a.ts',1,'2026-W49');
             INSERT INTO path_hint_uses(key,conversation,run,call,repaired)
                VALUES('k','c','r','1',0),('k','c','r','2',0),('k','c','r2','1',1);",
        )?;
        let reply = read(&db, Query::List)?;
        let rows = reply["data"].as_array().ok_or("missing data")?;
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row["hint"]["key"], "k");
        assert_eq!(row["triggers"], 3, "三次触发都计入");
        assert_eq!(row["repaired"], 1, "只有 repaired=1 的 (conversation,run) 去重后被计数");
        Ok(())
    }

    /// 空表也要能跑：LEFT JOIN 的 coalesce 分支同样走同一段 SQL。
    #[test]
    fn list_query_handles_empty_uses() -> crate::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(APP_SCHEMA_SQL)?;
        crate::database::register_sql_functions(&db)?;
        db.execute("INSERT INTO path_hints(key,task,cwd,missing,found,enabled,week)
            VALUES('k','task','/w','a.ts','src/a.ts',1,'2026-W49')", [])?;
        let reply = read(&db, Query::List)?;
        let row = &reply["data"].as_array().ok_or("missing data")?[0];
        assert_eq!(row["triggers"], 0);
        assert_eq!(row["repaired"], 0);
        Ok(())
    }
}
