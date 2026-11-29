use crate::database::coerce_int_to_bool;
use crate::{Result, sqlite_rows::records};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};

const SELECT_BOT: &str = "SELECT b.*, CAST(r.bot_id IS NOT NULL AS BOOLEAN) AS is_primary FROM bots b
    LEFT JOIN bot_identity_roles r ON r.bot_id=b.bot_id AND r.user_id=b.user_id AND r.role='primary'";

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Query {
    Bot {
        bot_id: String,
    },
    List {
        user_id: String,
    },
    Channel {
        user_id: String,
        channel_type: String,
        channel_identifier: String,
    },
    ExportMessage {
        user_id: String,
        bot_id: String,
        conversation_id: String,
        message_id: String,
    },
}

pub fn bot(db: &Connection, id: &str) -> Result<Value> {
    let mut value = records(db, &format!("{SELECT_BOT} WHERE b.bot_id=?"), [id])?
        .pop()
        .unwrap_or(Value::Null);
    coerce_int_to_bool(&mut value, "is_primary");
    Ok(value)
}

/// `is_primary` is computed, so SQLite gives it no declared type; restore the JSON shape.
fn restore_rows(mut value: Value) -> Value {
    match value.as_array_mut() {
        Some(items) => {
            for item in items {
                coerce_int_to_bool(item, "is_primary");
            }
        }
        None => coerce_int_to_bool(&mut value, "is_primary"),
    }
    value
}

pub fn read(db: &Connection, query: Query) -> Result<Value> {
    match query {
        Query::Bot { bot_id } => bot(db, &bot_id),
        Query::List { user_id } => Ok(restore_rows(json!(records(
            db,
            &format!(
                "{SELECT_BOT}
            WHERE b.user_id=? ORDER BY b.created_at,b.bot_id"
            ),
            [user_id]
        )?))),
        Query::Channel {
            user_id,
            channel_type,
            channel_identifier,
        } => Ok(restore_rows(
            records(
                db,
                &format!(
                    "{SELECT_BOT}
            JOIN bot_channel_bindings c ON c.bot_id=b.bot_id
            WHERE b.user_id=?1 AND c.channel_type=?2 AND c.channel_identifier=?3"
                ),
                params![user_id, channel_type, channel_identifier],
            )?
            .pop()
            .unwrap_or(Value::Null),
        )),
        Query::ExportMessage {
            user_id,
            bot_id,
            conversation_id,
            message_id,
        } => {
            let conversation = records(
                db,
                "SELECT conversation_id, bot_id, team_id, source_kind FROM bot_conversations WHERE conversation_id = ?1 AND user_id = ?2",
                params![conversation_id, user_id],
            )?
            .pop()
            .unwrap_or(Value::Null);
            let message = records(
                db,
                "SELECT * FROM bot_messages WHERE message_id = ?1",
                [&message_id],
            )?
            .pop()
            .unwrap_or(Value::Null);
            let bot = bot(db, &bot_id)?;
            Ok(json!({ "bot": bot, "conversation": conversation, "message": message }))
        }
    }
}
