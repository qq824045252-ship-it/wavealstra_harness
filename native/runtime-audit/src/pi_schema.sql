-- Pi Node Host stores (durable_*), materialized by Core on every start.
CREATE TABLE IF NOT EXISTS durable_bot_bindings (
  task_id TEXT PRIMARY KEY,
  backend TEXT NOT NULL CHECK(backend = 'pi-durable'),
  directory TEXT NOT NULL UNIQUE,
  cwd TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_bot_memory_projection (
  task_id TEXT PRIMARY KEY,
  entry_id INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_bot_workspace_moves (
  task_id TEXT PRIMARY KEY,
  from_cwd TEXT NOT NULL,
  to_cwd TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_bot_message_workspaces (
  task_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  PRIMARY KEY(task_id, message_id)
);

CREATE TABLE IF NOT EXISTS durable_ids (
  store_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  record_kind TEXT NOT NULL,
  created_commit_seq INTEGER NOT NULL,
  PRIMARY KEY (store_id, id)
);

CREATE TABLE IF NOT EXISTS durable_request_keys (
  store_id TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  submission_id INTEGER NOT NULL,
  PRIMARY KEY (store_id, conversation_id, request_id)
);

CREATE TABLE IF NOT EXISTS durable_conversations (
  store_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  parent_conversation_id INTEGER,
  parent_at_entry_id INTEGER,
  owner_conversation_id INTEGER,
  owner_task_id INTEGER,
  record_json TEXT NOT NULL,
  PRIMARY KEY (store_id, id)
);

CREATE INDEX IF NOT EXISTS idx_durable_conv_owner ON durable_conversations(store_id, owner_conversation_id, owner_task_id, id);

CREATE TABLE IF NOT EXISTS durable_entries (
  store_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  conversation_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  has_head BOOLEAN NOT NULL DEFAULT FALSE,
  head_entry_id INTEGER,
  by_task_id INTEGER,
  commit_seq INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY (store_id, id)
);

CREATE INDEX IF NOT EXISTS idx_durable_entries_conv ON durable_entries(store_id, conversation_id, id);

CREATE TABLE IF NOT EXISTS durable_tasks (
  store_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  conversation_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  abort_requested BOOLEAN NOT NULL DEFAULT FALSE,
  background BOOLEAN NOT NULL DEFAULT FALSE,
  commit_seq INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY (store_id, id)
);

CREATE INDEX IF NOT EXISTS idx_durable_tasks_conv ON durable_tasks(store_id, conversation_id, status, id);

CREATE TABLE IF NOT EXISTS durable_submissions (
  store_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  conversation_id INTEGER NOT NULL,
  request_id TEXT,
  status TEXT NOT NULL,
  commit_seq INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY (store_id, id)
);

CREATE INDEX IF NOT EXISTS idx_durable_subs_conv ON durable_submissions(store_id, conversation_id, status, id);

CREATE TABLE IF NOT EXISTS durable_documents (
  store_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_conversation_id INTEGER,
  scope_task_id INTEGER,
  doc_key TEXT NOT NULL,
  history TEXT,
  fork_mode TEXT,
  created_at_seq INTEGER NOT NULL,
  retired_at_seq INTEGER,
  source_id INTEGER,
  source_at_seq INTEGER,
  record_json TEXT NOT NULL,
  PRIMARY KEY (store_id, id)
);

CREATE INDEX IF NOT EXISTS idx_durable_docs_addr ON durable_documents(store_id, scope_kind, scope_conversation_id, scope_task_id, kind, doc_key);

CREATE TABLE IF NOT EXISTS durable_document_revisions (
  store_id TEXT NOT NULL,
  document_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  version INTEGER NOT NULL,
  content_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (store_id, document_id, seq)
);
