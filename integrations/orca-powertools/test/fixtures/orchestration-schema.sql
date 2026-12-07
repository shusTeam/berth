CREATE TABLE dispatch_contexts (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  task_id TEXT,
  contract_version INTEGER,
  assignee_handle TEXT,
  assignee_pane_key TEXT,
  assignee_orca_session_id TEXT,
  creator_dispatch_id TEXT,
  creator_handle TEXT,
  creator_orca_session_id TEXT,
  status TEXT,
  dispatched_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER,
  last_heartbeat_at INTEGER,
  progress_note TEXT,
  progress_updated_at INTEGER
);

CREATE TABLE worker_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  runtime_epoch TEXT,
  state TEXT,
  stage TEXT,
  worktree_id TEXT,
  agent_terminal_handle TEXT,
  created_at INTEGER,
  updated_at INTEGER
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  parent_id TEXT,
  task_title TEXT,
  display_name TEXT,
  spec TEXT,
  status TEXT,
  result TEXT,
  created_at INTEGER,
  completed_at INTEGER
);

CREATE TABLE question_threads (
  message_id TEXT PRIMARY KEY,
  run_id TEXT,
  dispatch_id TEXT,
  asker_handle TEXT,
  status TEXT,
  answer_message_id TEXT,
  answer_body TEXT,
  created_at INTEGER,
  answered_at INTEGER,
  closed_at INTEGER,
  awaiting INTEGER
);
