CREATE TABLE agent_session_records (
  session_id TEXT PRIMARY KEY,
  record_json TEXT
);

CREATE TABLE journal_chat_state (
  session_id TEXT,
  workspace_id TEXT,
  epoch TEXT,
  last_sequence INTEGER,
  retained_sequence INTEGER,
  highest_fence INTEGER,
  context_boundary TEXT,
  last_activity_at INTEGER,
  derived_turn_item_id TEXT
);

CREATE TABLE journal_items (
  session_id TEXT,
  epoch TEXT,
  item_id TEXT,
  ordinal INTEGER,
  revision INTEGER,
  sequence INTEGER,
  sequence_index INTEGER,
  owner_fence INTEGER,
  execution_owner TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  root INTEGER,
  subagent_row INTEGER DEFAULT 0,
  subagent_group_key TEXT,
  turn_marker TEXT,
  wire_version INTEGER,
  wire_bytes INTEGER,
  turn_item_id TEXT,
  kind TEXT,
  message_role TEXT,
  turn_id TEXT,
  provider_turn_id TEXT,
  lifecycle_state TEXT,
  live_work INTEGER DEFAULT 0,
  unverified_end INTEGER DEFAULT 0,
  turn_completed_at INTEGER,
  payload_json TEXT
);
