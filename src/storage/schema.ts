import type { DatabaseSync } from 'node:sqlite';
import { PERSONAL_WORKSPACE_ID, unresolvedStopAndSend } from '../shared/contract.ts';
import { isClaudeCodeInternalTranscriptMessage } from '../../common/claude-transcript.ts';

const logThreshold = 64 * 1024;

const schema = /* sql */ `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS workspace_project_actions (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    trusted INTEGER NOT NULL DEFAULT 0, jdk_home TEXT NOT NULL DEFAULT '', maven_home TEXT NOT NULL DEFAULT '',
    module_path TEXT NOT NULL DEFAULT '', test_class TEXT NOT NULL DEFAULT '', timeout_sec INTEGER NOT NULL DEFAULT 180,
    updated_at TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    scene TEXT NOT NULL, permission_mode TEXT NOT NULL DEFAULT 'standard', prefer_work_browser INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0, pinned_at TEXT, agent_keep_alive INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL, title_auto INTEGER NOT NULL,
    summary_text TEXT, updated_at TEXT NOT NULL,
    compacted_before_seq INTEGER NOT NULL DEFAULT 0, stats_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS sessions_workspace ON sessions(workspace_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS task_usage (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, usage_json TEXT NOT NULL, PRIMARY KEY(session_id, turn_id)
  );
  CREATE TABLE IF NOT EXISTS task_budget_ledgers (
    logical_task_id TEXT PRIMARY KEY,
    session_id TEXT,
    run_id TEXT,
    ledger_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_budget_ledgers_session ON task_budget_ledgers(session_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS session_active_logical_tasks (
    session_id TEXT PRIMARY KEY,
    logical_task_id TEXT NOT NULL,
    state TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_session_bindings (
    run_id TEXT NOT NULL,
    role TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    model_source TEXT NOT NULL,
    model_id TEXT NOT NULL DEFAULT '',
    route_id TEXT NOT NULL DEFAULT '',
    permission_cap TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL,
    external_session_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(run_id, role)
  );
  CREATE TABLE IF NOT EXISTS context_delivery_fingerprints (
    scope_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    external_session_id TEXT NOT NULL DEFAULT '',
    route_id TEXT NOT NULL DEFAULT '',
    permission_cap TEXT NOT NULL DEFAULT '',
    permission_mode TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    compaction_cursor INTEGER NOT NULL DEFAULT 0,
    native_compaction_epoch INTEGER NOT NULL DEFAULT 0,
    delivered_compaction_epoch INTEGER NOT NULL DEFAULT 0,
    blocks_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS context_delivery_session ON context_delivery_fingerprints(session_id);
  CREATE TABLE IF NOT EXISTS session_queues (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, paused TEXT, pause_kind TEXT, pause_item_id TEXT,
    item_count INTEGER NOT NULL, workflow_count INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, role TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS events_user_message ON events(session_id, seq DESC) WHERE type='user_message';
  CREATE INDEX IF NOT EXISTS events_turn_state ON events(session_id, seq DESC)
    WHERE type IN ('turn_started','turn_completed','turn_error');
  CREATE INDEX IF NOT EXISTS events_turn_history ON events(created_at DESC)
    WHERE type IN ('turn_completed','turn_error');
  CREATE INDEX IF NOT EXISTS events_user_turn_lookup ON events(
    session_id, json_extract(payload_json, '$.turnId'), seq DESC
  ) WHERE type='user_message' AND json_valid(payload_json);
  CREATE INDEX IF NOT EXISTS events_terminal_turn_lookup ON events(
    session_id, json_extract(payload_json, '$.turnId'), seq DESC
  ) WHERE type IN ('turn_completed','turn_error') AND json_valid(payload_json);
  CREATE TABLE IF NOT EXISTS event_turn_index (
    event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    failed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS event_turn_index_session ON event_turn_index(session_id, seq, type, turn_id, failed);
  CREATE INDEX IF NOT EXISTS event_turn_index_turn ON event_turn_index(session_id, turn_id, type, seq);
  DROP TRIGGER IF EXISTS event_turn_index_insert;
  CREATE TRIGGER IF NOT EXISTS event_turn_index_insert AFTER INSERT ON events BEGIN
    INSERT OR REPLACE INTO event_turn_index(event_id,session_id,seq,type,turn_id,failed)
    VALUES (
      new.id, new.session_id, new.seq, new.type,
      CASE WHEN json_valid(new.payload_json) THEN
        CASE WHEN json_type(new.payload_json,'$.turnId')='text'
          THEN coalesce(new.payload_json ->> '$.turnId','') ELSE '' END
      ELSE '' END,
      CASE WHEN new.type='tool_result' AND json_valid(new.payload_json)
        AND (json_extract(new.payload_json,'$.ok')=0 OR (new.payload_json ->> '$.ok')='false')
        THEN 1 ELSE 0 END
    );
  END;
  DROP TRIGGER IF EXISTS event_turn_index_update;
  CREATE TRIGGER IF NOT EXISTS event_turn_index_update AFTER UPDATE OF id,session_id,seq,type,payload_json ON events BEGIN
    DELETE FROM event_turn_index WHERE event_id=old.id;
    INSERT OR REPLACE INTO event_turn_index(event_id,session_id,seq,type,turn_id,failed)
    VALUES (
      new.id, new.session_id, new.seq, new.type,
      CASE WHEN json_valid(new.payload_json) THEN
        CASE WHEN json_type(new.payload_json,'$.turnId')='text'
          THEN coalesce(new.payload_json ->> '$.turnId','') ELSE '' END
      ELSE '' END,
      CASE WHEN new.type='tool_result' AND json_valid(new.payload_json)
        AND (json_extract(new.payload_json,'$.ok')=0 OR (new.payload_json ->> '$.ok')='false')
        THEN 1 ELSE 0 END
    );
  END;
  DROP TRIGGER IF EXISTS event_turn_index_delete;
  CREATE TRIGGER IF NOT EXISTS event_turn_index_delete AFTER DELETE ON events BEGIN
    DELETE FROM event_turn_index WHERE event_id=old.id;
  END;
  CREATE TABLE IF NOT EXISTS review_changes (
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL, done INTEGER NOT NULL, level TEXT, text TEXT,
    PRIMARY KEY(event_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS session_harness_bindings (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    harness_id TEXT NOT NULL, external_session_id TEXT, last_synced_seq INTEGER NOT NULL DEFAULT 0,
    delivered_through_seq INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL, receiver_version INTEGER NOT NULL DEFAULT 0, route_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(session_id, harness_id)
  );
  CREATE TABLE IF NOT EXISTS external_session_imports (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    source_harness TEXT NOT NULL,
    source_profile_key TEXT NOT NULL,
    source_external_id TEXT NOT NULL,
    source_cwd TEXT,
    source_revision TEXT NOT NULL DEFAULT '',
    imported_through TEXT,
    imported_count INTEGER NOT NULL DEFAULT 0,
    resume_bound INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(source_harness, source_profile_key, source_external_id)
  );
  CREATE TABLE IF NOT EXISTS external_session_messages (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source_item_id TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TEXT,
    origin TEXT NOT NULL DEFAULT 'imported',
    content TEXT,
    body_synced INTEGER NOT NULL DEFAULT 0,
    event_id TEXT,
    source_position INTEGER,
    PRIMARY KEY(session_id, source_item_id)
  );
  CREATE TABLE IF NOT EXISTS external_session_pending_turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    source_harness TEXT NOT NULL,
    source_external_id TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    local_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS external_session_scans (
    source_harness TEXT NOT NULL,
    source_profile_key TEXT NOT NULL,
    source_external_id TEXT NOT NULL,
    source_revision TEXT NOT NULL,
    source_cwd TEXT,
    source_updated_at TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    byte_count INTEGER NOT NULL,
    complete INTEGER NOT NULL DEFAULT 1,
    next_cursor TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(source_harness, source_profile_key, source_external_id)
  );
  CREATE TABLE IF NOT EXISTS external_session_scan_items (
    source_harness TEXT NOT NULL,
    source_profile_key TEXT NOT NULL,
    source_external_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    source_item_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    source_turn_key TEXT,
    created_at TEXT,
    PRIMARY KEY(source_harness, source_profile_key, source_external_id, position),
    UNIQUE(source_harness, source_profile_key, source_external_id, source_item_id)
  );
  CREATE TABLE IF NOT EXISTS session_handoff_selections (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    harness_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_seq INTEGER NOT NULL,
    source_round INTEGER NOT NULL,
    source_turn_id TEXT,
    label TEXT NOT NULL,
    preview TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    turn_id TEXT,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS handoff_selections_pending
    ON session_handoff_selections(session_id, harness_id, status);
  CREATE TABLE IF NOT EXISTS git_checkpoints (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, harness_id TEXT NOT NULL, repo_root TEXT NOT NULL, before_ref TEXT NOT NULL,
    before_tree TEXT NOT NULL, after_ref TEXT, after_tree TEXT, files_json TEXT NOT NULL DEFAULT '[]',
    reverted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, repo_id TEXT, UNIQUE(session_id, turn_id)
  );
  CREATE TABLE IF NOT EXISTS agent_tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_turn_id TEXT NOT NULL,
    master_harness TEXT NOT NULL,
    worker_harness TEXT NOT NULL,
    role TEXT NOT NULL,
    task_prompt TEXT NOT NULL,
    mode TEXT NOT NULL,
    model_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    worktree_path TEXT,
    worktree_branch TEXT,
    base_tree TEXT,
    worktree_repo_id TEXT,
    worktree_instance_id TEXT,
    summary TEXT,
    error_message TEXT,
    files_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    merged_at TEXT,
    draft_json TEXT,
    output_ref_json TEXT
  );
  CREATE INDEX IF NOT EXISTS agent_tasks_active ON agent_tasks(session_id) WHERE status IN ('queued','running');
  CREATE INDEX IF NOT EXISTS agent_tasks_session ON agent_tasks(session_id, created_at DESC);
  -- 审批事件占比极低：只为两类审批事件建部分索引，启动恢复挂起审批时按类型定位而不必全表扫描，
  -- 其余类型的事件写入不经过该索引。
  CREATE INDEX IF NOT EXISTS events_approval ON events(type)
    WHERE type IN ('approval_required', 'approval_resolved');
  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    session_id UNINDEXED, entry_id UNINDEXED, content, tokenize='trigram'
  );
  CREATE TABLE IF NOT EXISTS search_index_migrations (
    name TEXT PRIMARY KEY, version INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS log_search (
    event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, signature BLOB, sample TEXT, segments TEXT, raw_start INTEGER, raw_bytes INTEGER
  );
  CREATE INDEX IF NOT EXISTS log_search_session ON log_search(session_id);
  CREATE TRIGGER IF NOT EXISTS queue_large_log AFTER INSERT ON events
  WHEN new.type='tool_result' AND octet_length(new.payload_json)>=${logThreshold}
  BEGIN INSERT INTO log_search(event_id,session_id) VALUES(new.id,new.session_id); END;
  CREATE TRIGGER IF NOT EXISTS queue_large_log_update AFTER UPDATE OF id,session_id,type,payload_json ON events
  WHEN old.type='tool_result' OR new.type='tool_result'
  BEGIN
    DELETE FROM log_search WHERE event_id=old.id;
    INSERT INTO log_search(event_id,session_id)
      SELECT new.id,new.session_id
      WHERE new.type='tool_result' AND octet_length(new.payload_json)>=${logThreshold};
  END;
  DROP TRIGGER IF EXISTS events_index_insert;
  CREATE TRIGGER IF NOT EXISTS events_index_small AFTER INSERT ON events
  WHEN new.type IN ('user_message', 'assistant_message')
    OR (new.type='tool_result' AND octet_length(new.payload_json)<${logThreshold})
  BEGIN
    INSERT INTO events_fts VALUES (new.session_id, new.id,
      coalesce(new.payload_json ->> 'content', new.payload_json ->> 'text',
               new.payload_json -> 'output', new.payload_json ->> 'summary', ''));
  END;
  DROP TRIGGER IF EXISTS events_index_update;
  CREATE TRIGGER IF NOT EXISTS events_index_update AFTER UPDATE OF id,session_id,type,payload_json ON events
  BEGIN
    DELETE FROM events_fts WHERE entry_id = old.id;
    INSERT INTO events_fts(session_id,entry_id,content)
      SELECT new.session_id,new.id,
        coalesce(new.payload_json ->> 'content', new.payload_json ->> 'text',
                 new.payload_json -> 'output', new.payload_json ->> 'summary', '')
      WHERE new.type IN ('user_message', 'assistant_message')
        OR (new.type='tool_result' AND octet_length(new.payload_json)<${logThreshold});
  END;
  CREATE TRIGGER IF NOT EXISTS events_index_delete AFTER DELETE ON events
  BEGIN DELETE FROM events_fts WHERE entry_id = old.id; END;
  CREATE TRIGGER IF NOT EXISTS sessions_index_insert AFTER INSERT ON sessions
  BEGIN INSERT INTO events_fts VALUES (new.id, 'title:' || new.id, new.title); END;
  CREATE TRIGGER IF NOT EXISTS sessions_index_update AFTER UPDATE OF title ON sessions
  WHEN old.title <> new.title
  BEGIN UPDATE events_fts SET content = new.title WHERE entry_id = 'title:' || new.id; END;
  CREATE TRIGGER IF NOT EXISTS sessions_index_delete AFTER DELETE ON sessions
  BEGIN DELETE FROM events_fts WHERE entry_id = 'title:' || old.id; END;

  CREATE TABLE IF NOT EXISTS file_writes (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, file_path TEXT NOT NULL, source TEXT NOT NULL,
    before_hash TEXT NOT NULL, after_hash TEXT NOT NULL, before_mode INTEGER, after_mode INTEGER,
    status TEXT NOT NULL, needs_review INTEGER NOT NULL DEFAULT 0,
    proposed BLOB, snapshot_json TEXT, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS file_writes_path ON file_writes(file_path);
  CREATE INDEX IF NOT EXISTS file_writes_turn ON file_writes(session_id, turn_id, file_path);
  CREATE INDEX IF NOT EXISTS file_writes_review ON file_writes(session_id) WHERE needs_review=1;
  CREATE INDEX IF NOT EXISTS file_writes_checkpoint ON file_writes(session_id, turn_id)
    WHERE source='checkpoint' AND status='applied' AND snapshot_json IS NOT NULL;
  CREATE INDEX IF NOT EXISTS file_writes_pending ON file_writes(status) WHERE status='prepared';
  CREATE TABLE IF NOT EXISTS file_snapshots (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL, file_path TEXT NOT NULL, is_new INTEGER NOT NULL,
    before_hash TEXT NOT NULL, after_hash TEXT NOT NULL, snapshot_path TEXT,
    mode INTEGER, additions INTEGER NOT NULL, deletions INTEGER NOT NULL,
    diff_text TEXT NOT NULL, reverted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, after_mode INTEGER
  );
  CREATE INDEX IF NOT EXISTS snapshots_session ON file_snapshots(session_id, turn_id);
  CREATE INDEX IF NOT EXISTS file_snapshots_file_path ON file_snapshots(file_path);
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL, content TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    pinned INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, source TEXT NOT NULL,
    description TEXT NOT NULL, install_path TEXT, manifest_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL, status TEXT NOT NULL, last_error TEXT, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY, plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE, source TEXT NOT NULL,
    scene TEXT NOT NULL, name TEXT NOT NULL, content_md TEXT NOT NULL, enabled INTEGER NOT NULL,
    description TEXT NOT NULL DEFAULT '', install_path TEXT, scanned_at TEXT,
    always_load INTEGER NOT NULL DEFAULT 0, match_json TEXT
  );
  CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY, plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE,
    name TEXT NOT NULL, transport TEXT NOT NULL, config_json TEXT NOT NULL,
    auth_ref TEXT, enabled INTEGER NOT NULL, last_error TEXT,
    status TEXT NOT NULL DEFAULT 'idle', updated_at TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS model_providers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, api_type TEXT NOT NULL, base_url TEXT NOT NULL,
    key_cipher TEXT, models_json TEXT NOT NULL, is_default INTEGER NOT NULL, is_utility INTEGER NOT NULL,
    reasoning_models_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE UNIQUE INDEX IF NOT EXISTS model_default ON model_providers(is_default) WHERE is_default = 1;
  CREATE UNIQUE INDEX IF NOT EXISTS model_utility ON model_providers(is_utility) WHERE is_utility = 1;
  CREATE TABLE IF NOT EXISTS model_spec_overrides (
    provider_id TEXT NOT NULL,
    connection_id TEXT NOT NULL DEFAULT 'provider',
    model_id TEXT NOT NULL,
    override_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(provider_id, connection_id, model_id)
  );
  CREATE TABLE IF NOT EXISTS model_pricing_configs (
    provider_id TEXT NOT NULL,
    connection_id TEXT NOT NULL DEFAULT 'provider',
    model_id TEXT NOT NULL,
    pricing_json TEXT NOT NULL,
    effective_from TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(provider_id, connection_id, model_id)
  );
  CREATE TABLE IF NOT EXISTS model_lifecycle_states (
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    availability TEXT NOT NULL DEFAULT 'available',
    hidden INTEGER NOT NULL DEFAULT 0,
    custom_name TEXT,
    unavailable_since TEXT,
    last_seen_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(provider_id, model_id)
  );
  CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL, turn_id TEXT NOT NULL, mode TEXT NOT NULL, prompt TEXT NOT NULL,
    status TEXT NOT NULL, current_phase TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 0, max_rounds INTEGER NOT NULL,
    profile_snapshot_json TEXT NOT NULL, spec_md TEXT NOT NULL DEFAULT '', tasks_md TEXT NOT NULL DEFAULT '',
    reviews_json TEXT NOT NULL DEFAULT '[]', stages_json TEXT NOT NULL DEFAULT '[]', final_report_md TEXT NOT NULL DEFAULT '',
    halt_reason TEXT, checkpoint_ids_json TEXT NOT NULL DEFAULT '[]', error_message TEXT,
    recovery_records_json TEXT NOT NULL DEFAULT '[]', review_attempts_json TEXT NOT NULL DEFAULT '[]',
    plan_version INTEGER NOT NULL DEFAULT 0, plan_approval_json TEXT, attachments_json TEXT NOT NULL DEFAULT '[]',
    graph_snapshot_json TEXT, runtime_visual_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workflow_runs_session_turn ON workflow_runs(session_id, turn_id);
  CREATE TABLE IF NOT EXISTS workflow_chat_deliveries (
    run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    attempt_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_error_code TEXT,
    report_md TEXT,
    run_revision INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    delivered_at TEXT,
    PRIMARY KEY(run_id, attempt_id)
  );
  CREATE INDEX IF NOT EXISTS workflow_chat_deliveries_pending
    ON workflow_chat_deliveries(session_id, status, updated_at);
  CREATE TABLE IF NOT EXISTS dag_workflow_versions (
    graph_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    workflow_json TEXT NOT NULL,
    execution_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(graph_id, revision)
  );
  CREATE TABLE IF NOT EXISTS dag_workflow_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    graph_id TEXT NOT NULL,
    graph_revision INTEGER NOT NULL,
    graph_snapshot_json TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger_source TEXT NOT NULL,
    trigger_reason TEXT NOT NULL,
    status TEXT NOT NULL,
    state_json TEXT NOT NULL,
    error TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dag_workflow_runs_session ON dag_workflow_runs(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS dag_workflow_runs_session_turn ON dag_workflow_runs(session_id, turn_id);
  CREATE INDEX IF NOT EXISTS dag_workflow_runs_active_status ON dag_workflow_runs(status, updated_at);
  CREATE INDEX IF NOT EXISTS dag_workflow_runs_history_updated ON dag_workflow_runs(updated_at DESC, id DESC)
    WHERE status IN ('completed','blocked','failed','cancelled');
  CREATE TABLE IF NOT EXISTS dag_trigger_claims (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES dag_workflow_runs(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY(session_id, message_id)
  );
  CREATE TABLE IF NOT EXISTS dag_report_deliveries (
    run_id TEXT PRIMARY KEY REFERENCES dag_workflow_runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS dag_report_deliveries_pending
    ON dag_report_deliveries(status, updated_at);
  CREATE TABLE IF NOT EXISTS file_checkpoint_pending (
    checkpoint_id TEXT PRIMARY KEY REFERENCES git_checkpoints(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, token TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS file_checkpoint_queue ON file_checkpoint_pending(session_id);
  CREATE TABLE IF NOT EXISTS file_checkpoint_paths (
    checkpoint_id TEXT NOT NULL REFERENCES git_checkpoints(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, path TEXT NOT NULL, is_new INTEGER NOT NULL, deleted INTEGER NOT NULL, undone INTEGER NOT NULL,
    PRIMARY KEY(checkpoint_id,path)
  );
  CREATE INDEX IF NOT EXISTS file_checkpoint_lookup ON file_checkpoint_paths(session_id,path);
  CREATE TRIGGER IF NOT EXISTS queue_file_checkpoint AFTER INSERT ON git_checkpoints WHEN new.after_tree IS NOT NULL BEGIN
    INSERT OR REPLACE INTO file_checkpoint_pending VALUES(new.id,new.session_id,hex(randomblob(12)));
  END;
  CREATE TRIGGER IF NOT EXISTS refresh_file_checkpoint AFTER UPDATE OF files_json,after_tree,session_id ON git_checkpoints BEGIN
    INSERT OR REPLACE INTO file_checkpoint_pending VALUES(new.id,new.session_id,hex(randomblob(12)));
  END;
  CREATE TABLE IF NOT EXISTS version_retention (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    keep_count INTEGER NOT NULL, days INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS version_space (
    id INTEGER PRIMARY KEY CHECK(id=1), quota_bytes INTEGER NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO version_space VALUES(1,0,datetime('now'));
  CREATE TABLE IF NOT EXISTS version_schedule (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'interval', interval_hours INTEGER NOT NULL DEFAULT 24,
    daily_time TEXT NOT NULL DEFAULT '03:00', time_zone TEXT NOT NULL DEFAULT '',
    quota_only INTEGER NOT NULL DEFAULT 0,
    notify INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, next_run_at TEXT, last_result_json TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0, retry_scheduled_for TEXT
  );
  CREATE TABLE IF NOT EXISTS version_cleanup (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, session_title TEXT NOT NULL,
    scope TEXT NOT NULL, files_json TEXT NOT NULL, copies INTEGER NOT NULL, released INTEGER NOT NULL,
    keep_count INTEGER NOT NULL, days INTEGER NOT NULL, quota_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
    trigger TEXT NOT NULL DEFAULT 'manual'
  );
  CREATE INDEX IF NOT EXISTS version_cleanup_time ON version_cleanup(created_at DESC);
  CREATE TABLE IF NOT EXISTS version_cleanup_plans (
    plan_id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    scope TEXT NOT NULL,
    session_id TEXT NOT NULL,
    session_title TEXT NOT NULL,
    trigger TEXT NOT NULL,
    plan_hash TEXT NOT NULL,
    keep_count INTEGER NOT NULL,
    days INTEGER NOT NULL,
    quota_bytes INTEGER NOT NULL,
    scheduled_for TEXT,
    timing_json TEXT NOT NULL DEFAULT '{}',
    affected_labels_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    removed_count INTEGER NOT NULL DEFAULT 0,
    released_bytes INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS version_cleanup_plans_status ON version_cleanup_plans(status, action, updated_at DESC);
  CREATE TABLE IF NOT EXISTS version_cleanup_plan_items (
    plan_id TEXT NOT NULL REFERENCES version_cleanup_plans(plan_id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    session_id TEXT NOT NULL,
    expected_identity TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    files_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'pending',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (plan_id, path)
  );
  CREATE TABLE IF NOT EXISTS version_schedule_history (
    id TEXT PRIMARY KEY, scheduled_for TEXT, started_at TEXT NOT NULL, trigger TEXT NOT NULL,
    status TEXT NOT NULL, removed INTEGER NOT NULL, released INTEGER NOT NULL,
    message TEXT NOT NULL, catch_up INTEGER NOT NULL DEFAULT 0, missed_count INTEGER NOT NULL DEFAULT 0,
    retry_attempt INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT
  );
  CREATE INDEX IF NOT EXISTS version_schedule_history_time ON version_schedule_history(started_at DESC);
  CREATE TABLE IF NOT EXISTS version_reminder_history (
    id TEXT PRIMARY KEY, signature TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
    channel TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS version_reminder_history_time ON version_reminder_history(created_at DESC);
  CREATE TABLE IF NOT EXISTS storage_usage_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at TEXT NOT NULL,
    total_bytes INTEGER NOT NULL, database_bytes INTEGER NOT NULL, history_bytes INTEGER NOT NULL,
    attachment_bytes INTEGER NOT NULL, export_bytes INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS storage_usage_history_time ON storage_usage_history(recorded_at DESC);
  CREATE TABLE IF NOT EXISTS storage_retention_history (
    id TEXT PRIMARY KEY, started_at TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL,
    removed_entries INTEGER NOT NULL, failed_entries INTEGER NOT NULL DEFAULT 0,
    removed_files INTEGER NOT NULL, removed_bytes INTEGER NOT NULL, items_json TEXT NOT NULL DEFAULT '[]',
    message TEXT NOT NULL, scheduled_for TEXT, catch_up INTEGER NOT NULL DEFAULT 0,
    missed_count INTEGER NOT NULL DEFAULT 0, retry_attempt INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT
  );
  CREATE INDEX IF NOT EXISTS storage_retention_history_time ON storage_retention_history(started_at DESC);
  CREATE TABLE IF NOT EXISTS version_excel_diff (
    cache_key TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    sheets_json TEXT NOT NULL, bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL, accessed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS version_excel_diff_session ON version_excel_diff(session_id);
  CREATE TABLE IF NOT EXISTS version_excel_pages (
    cache_key TEXT NOT NULL REFERENCES version_excel_diff(cache_key) ON DELETE CASCADE,
    sheet INTEGER NOT NULL, page INTEGER NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY(cache_key,sheet,page)
  );
  CREATE TABLE IF NOT EXISTS file_moves (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    origin TEXT NOT NULL, destination TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(session_id,origin)
  );
  CREATE INDEX IF NOT EXISTS file_moves_target ON file_moves(session_id,destination);
  CREATE INDEX IF NOT EXISTS file_moves_destination ON file_moves(destination);
  CREATE TABLE IF NOT EXISTS file_source_progress (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS file_sources (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
    kind TEXT NOT NULL, path TEXT NOT NULL, turn_id TEXT NOT NULL, ref TEXT NOT NULL, value TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS file_sources_seq ON file_sources(session_id,seq DESC);
  CREATE INDEX IF NOT EXISTS file_sources_path ON file_sources(session_id,path,kind,seq DESC);
  CREATE INDEX IF NOT EXISTS file_sources_ref ON file_sources(session_id,kind,ref,seq DESC);
  CREATE INDEX IF NOT EXISTS snapshots_path ON file_snapshots(session_id,file_path);
  CREATE TRIGGER IF NOT EXISTS file_sources_remove AFTER DELETE ON events BEGIN
    DELETE FROM file_sources WHERE session_id=old.session_id AND seq=old.seq;
  END;
  CREATE TRIGGER IF NOT EXISTS file_sources_edit AFTER UPDATE OF payload_json,type,seq,session_id,id ON events BEGIN
    DELETE FROM file_sources WHERE session_id=old.session_id AND seq=old.seq;
    UPDATE file_source_progress SET seq=new.seq-1 WHERE session_id=new.session_id AND seq>=new.seq;
  END;
  CREATE TRIGGER IF NOT EXISTS file_sources_insert AFTER INSERT ON events
    WHEN EXISTS(SELECT 1 FROM file_source_progress WHERE session_id=new.session_id AND seq>=new.seq)
    BEGIN UPDATE file_source_progress SET seq=new.seq-1 WHERE session_id=new.session_id; END;
  CREATE TABLE IF NOT EXISTS event_summaries (
    event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, summary TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS artifact_blocks (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
    owner_id TEXT NOT NULL, path TEXT NOT NULL, part INTEGER NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY(session_id,source,owner_id,path,part)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS artifact_cache (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
    owner_id TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL,
    UNIQUE(session_id,source,owner_id,path)
  );
  -- 后台日志索引和新增消息不改变既有正文。仅在旧事件或快照被改写、替换或删除时废弃回翻页。
  CREATE TABLE IF NOT EXISTS artifact_revision (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO artifact_revision VALUES(1,1);
  ${(['events', 'file_snapshots'] as const).map(table => {
    const fields = table === 'events' ? 'type,payload_json' : 'file_path,diff_text';
    const sources = table === 'events' ? "'args','output','table'" : "'file_snapshot'";
    return `
  CREATE TRIGGER IF NOT EXISTS invalidate_${table}_delete AFTER DELETE ON ${table} BEGIN
    UPDATE artifact_revision SET version=version+1;
  END;
  CREATE TRIGGER IF NOT EXISTS invalidate_${table}_update AFTER UPDATE OF id,session_id,${fields} ON ${table} BEGIN
    UPDATE artifact_revision SET version=version+1;
    DELETE FROM artifact_blocks WHERE session_id=old.session_id AND owner_id=old.id AND source IN (${sources});
  END;
  CREATE TRIGGER IF NOT EXISTS invalidate_${table}_replace BEFORE INSERT ON ${table}
  WHEN EXISTS(SELECT 1 FROM ${table} WHERE id=new.id) BEGIN
    UPDATE artifact_revision SET version=version+1;
    DELETE FROM artifact_blocks WHERE session_id=new.session_id AND owner_id=new.id AND source IN (${sources});
  END;`;
  }).join('\n')}
  CREATE TRIGGER IF NOT EXISTS clear_cache_size AFTER DELETE ON artifact_blocks WHEN old.part=-1 BEGIN
    DELETE FROM artifact_cache WHERE session_id=old.session_id AND source=old.source AND owner_id=old.owner_id AND path=old.path;
  END;
  CREATE TRIGGER IF NOT EXISTS clear_event_blocks AFTER DELETE ON events BEGIN
    DELETE FROM artifact_blocks WHERE session_id=old.session_id AND source IN ('args','output','table') AND owner_id=old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS clear_snapshot_blocks AFTER DELETE ON file_snapshots BEGIN
    DELETE FROM artifact_blocks WHERE session_id=old.session_id AND source='file_snapshot' AND owner_id=old.id;
  END;
  ${(['git_checkpoints', 'agent_tasks'] as const).flatMap(table => ['DELETE','UPDATE OF files_json'].map((op, i) => `
  CREATE TRIGGER IF NOT EXISTS clear_${table}_blocks_${i} AFTER ${op} ON ${table} BEGIN
    DELETE FROM artifact_blocks WHERE session_id=old.session_id AND source='${table === 'git_checkpoints' ? 'git_checkpoint' : 'worktree_task'}' AND owner_id=old.id;
  END;`)).join('\n')}
  CREATE INDEX IF NOT EXISTS idx_workflow_activity ON workflow_runs(session_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_session ON workflow_runs(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS workflow_history_range ON workflow_runs(updated_at DESC, id DESC)
    WHERE status IN ('completed','halted','failed','cancelled');
  -- 执行中改方向的操作记录。停止当前轮并发送在同一会话最多一条未了结记录，由部分唯一索引保证；
  -- 状态只经带版本条件的更新改变，已提交记录与新用户消息在同一事务写入。
  CREATE TABLE IF NOT EXISTS turn_input_operations (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL, target_turn_id TEXT NOT NULL, state TEXT NOT NULL,
    revision INTEGER NOT NULL, input_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
    queue_revision INTEGER NOT NULL, route_revision TEXT NOT NULL,
    new_turn_id TEXT, reason_code TEXT, message TEXT,
    -- 引导进入本轮的通道：step 为内置引擎经指令队列在安全步骤注入，steer 为外部引擎实时引导。
    channel TEXT NOT NULL DEFAULT '',
    -- 用户确认看到结果的时间：此后不展示、不保留正文，只留作同一请求标识的去重依据。
    acknowledged_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(session_id, request_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS turn_input_operations_unresolved ON turn_input_operations(session_id)
    WHERE kind='stop_and_send' AND state IN (${unresolvedStopAndSend.map(state => `'${state}'`).join(',')});
  CREATE INDEX IF NOT EXISTS turn_input_operations_updated ON turn_input_operations(updated_at);

  -- 全局唯一长期个人助手（V2.1 单助手重构：彻底替代旧多 Bot 与圆桌体系）。
  CREATE TABLE IF NOT EXISTS assistant_profile (
    id TEXT PRIMARY KEY CHECK(id='default'),
    name TEXT NOT NULL DEFAULT '我的 Bot',
    avatar TEXT NOT NULL DEFAULT '',
    style_prompt TEXT NOT NULL DEFAULT '自然、简洁、主动跟进重要事项',
    default_harness_id TEXT NOT NULL DEFAULT 'creaone-native',
    default_provider_id TEXT NOT NULL DEFAULT '',
    default_model_id TEXT NOT NULL DEFAULT '',
    default_model_source TEXT NOT NULL DEFAULT 'default',
    default_reasoning TEXT NOT NULL DEFAULT 'auto',
    permission_cap TEXT NOT NULL DEFAULT 'standard' CHECK(permission_cap IN ('read_only','standard')),
    authorized_workspace_ids_json TEXT NOT NULL DEFAULT '[]',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    daily_token_budget INTEGER,
    daily_call_budget INTEGER,
    daily_duration_ms_budget INTEGER,
    daily_cost_budget_usd REAL,
    user_configured_cost_budget INTEGER NOT NULL DEFAULT 0,
    user_configured_duration_budget INTEGER NOT NULL DEFAULT 0,
    budget_exceeded_action TEXT NOT NULL DEFAULT 'pause_proactive' CHECK(budget_exceeded_action IN ('block_new','pause_proactive')),
    proactive_daily_cap INTEGER NOT NULL DEFAULT 24 CHECK(proactive_daily_cap >= 0),
    memory_upkeep_daily_cap INTEGER NOT NULL DEFAULT 2 CHECK(memory_upkeep_daily_cap >= 0),
    ambient_memory_enabled INTEGER NOT NULL DEFAULT 1,
    proactive_enabled INTEGER NOT NULL DEFAULT 0,
    memory_upkeep_enabled INTEGER NOT NULL DEFAULT 0,
    last_memory_upkeep_at TEXT,
    next_memory_upkeep_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS assistant_topics (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    topic_kind TEXT NOT NULL CHECK(topic_kind IN ('home','extra')),
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    override_harness_id TEXT,
    override_provider_id TEXT,
    override_model_id TEXT,
    override_model_source TEXT,
    queued_harness_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS assistant_topics_one_home ON assistant_topics(topic_kind) WHERE topic_kind='home';
  CREATE INDEX IF NOT EXISTS assistant_topics_workspace ON assistant_topics(workspace_id) WHERE workspace_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS assistant_memories (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('rule','fact','experience')),
    scope TEXT NOT NULL DEFAULT 'personal',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    source_topic_id TEXT,
    source_turn_id TEXT,
    confidence REAL NOT NULL DEFAULT 1.0,
    expires_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_memories_scope ON assistant_memories(scope, kind, pinned DESC, updated_at DESC);
  CREATE VIRTUAL TABLE IF NOT EXISTS assistant_memories_fts USING fts5(
    memory_id UNINDEXED, scope UNINDEXED, title, content, tokenize='unicode61'
  );
  CREATE TRIGGER IF NOT EXISTS assistant_memories_ai AFTER INSERT ON assistant_memories BEGIN
    INSERT INTO assistant_memories_fts(memory_id, scope, title, content)
      VALUES (new.id, new.scope, new.title, new.content);
  END;
  CREATE TRIGGER IF NOT EXISTS assistant_memories_ad AFTER DELETE ON assistant_memories BEGIN
    DELETE FROM assistant_memories_fts WHERE memory_id = old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS assistant_memories_au AFTER UPDATE OF scope, title, content ON assistant_memories BEGIN
    DELETE FROM assistant_memories_fts WHERE memory_id = old.id;
    INSERT INTO assistant_memories_fts(memory_id, scope, title, content)
      VALUES (new.id, new.scope, new.title, new.content);
  END;

  CREATE TABLE IF NOT EXISTS assistant_watches (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('watch','periodic')),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    origin_topic_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    rule_json TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    stop_policy TEXT NOT NULL DEFAULT 'manual' CHECK(stop_policy IN ('manual','once_on_trigger','until_at')),
    watch_condition_json TEXT NOT NULL DEFAULT '{}',
    check_mode TEXT NOT NULL DEFAULT 'lightweight_probe' CHECK(check_mode IN ('lightweight_probe','full_turn')),
    notify_policy TEXT NOT NULL DEFAULT 'on_anomaly' CHECK(notify_policy IN ('always','on_anomaly')),
    catch_up_policy TEXT NOT NULL DEFAULT 'latest',
    enabled INTEGER NOT NULL DEFAULT 1,
    next_due_at TEXT,
    cursor_generation INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    cooldown_until TEXT,
    last_failure_at TEXT,
    last_notified_occurrence_key TEXT,
    last_result_json TEXT,
    request_fingerprint TEXT,
    idempotency_key TEXT UNIQUE,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_watches_due ON assistant_watches(enabled, next_due_at);
  CREATE INDEX IF NOT EXISTS assistant_watches_workspace ON assistant_watches(workspace_id) WHERE workspace_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS assistant_action_drafts (
    id TEXT PRIMARY KEY,
    topic_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    origin_message_id TEXT,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    draft_kind TEXT NOT NULL CHECK(draft_kind IN ('watch','periodic','project_task')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    request_fingerprint TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled','expired')),
    revision INTEGER NOT NULL DEFAULT 1,
    idempotency_key TEXT NOT NULL UNIQUE,
    result_entity_kind TEXT CHECK(result_entity_kind IN ('watch','project_task')),
    result_entity_id TEXT,
    execution_run_id TEXT,
    outbox_id TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX IF NOT EXISTS assistant_action_drafts_topic ON assistant_action_drafts(topic_id, status, created_at DESC);
  CREATE INDEX IF NOT EXISTS assistant_action_drafts_ws ON assistant_action_drafts(workspace_id, status) WHERE workspace_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS assistant_usage_turns (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','watch','proactive','memory_upkeep')),
    usage_day TEXT NOT NULL,
    usage_timezone TEXT NOT NULL DEFAULT 'UTC',
    usage_json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(session_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS assistant_usage_turns_daily ON assistant_usage_turns(usage_day, kind);

  CREATE TABLE IF NOT EXISTS assistant_watch_occurrences (
    occurrence_key TEXT PRIMARY KEY,
    watch_id TEXT NOT NULL,
    watch_revision INTEGER NOT NULL,
    scheduled_for TEXT NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('claimed','evaluated','usage_recorded','settled','abandoned')),
    usage_state TEXT NOT NULL DEFAULT 'pending' CHECK(usage_state IN ('pending','recorded','waived')),
    usage_day TEXT,
    usage_timezone TEXT,
    probe_attempts INTEGER NOT NULL DEFAULT 0,
    observed_at TEXT,
    outcome_json TEXT,
    usage_json TEXT,
    runtime_session_id TEXT,
    runtime_turn_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_watch_occurrences_watch
    ON assistant_watch_occurrences(watch_id, watch_revision, phase);

  -- Q03：独立持久化守望记账恢复证据表，确保写入故障/改名/删除/关停重启后仍可完整对账豁免或校正跨午夜统计日。
  CREATE TABLE IF NOT EXISTS assistant_watch_recovery_evidence (
    occurrence_key TEXT PRIMARY KEY,
    watch_id TEXT NOT NULL,
    watch_revision INTEGER NOT NULL,
    scheduled_for TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    usage_day TEXT NOT NULL,
    usage_timezone TEXT NOT NULL,
    usage_tracked_by_runtime INTEGER NOT NULL DEFAULT 0,
    no_model_execution INTEGER NOT NULL DEFAULT 0,
    prestart_failed INTEGER NOT NULL DEFAULT 0,
    runtime_session_id TEXT,
    runtime_turn_id TEXT,
    outcome_json TEXT NOT NULL,
    usage_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_watch_recovery_evidence_watch
    ON assistant_watch_recovery_evidence(watch_id);

  -- R01：持久化会话/工作区删除清理队列（不设级联外键），确保 DB 提交前绝不删文件，提交后锁冲突或崩溃重启可续做。
  CREATE TABLE IF NOT EXISTS pending_worktree_cleanups (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('worker_worktree','run_worktree','checkpoints','session_dir')),
    repo_root TEXT,
    worktree_path TEXT,
    worktree_branch TEXT,
    expected_repo_id TEXT,
    expected_worktree_id TEXT,
    expected_detached INTEGER NOT NULL DEFAULT 0,
    strict_directory_ownership INTEGER NOT NULL DEFAULT 0,
    require_repo_when_absent INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    last_error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pending_worktree_cleanups_session
    ON pending_worktree_cleanups(session_id, created_at);

  CREATE TABLE IF NOT EXISTS project_tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal',
    due_at TEXT,
    status TEXT NOT NULL DEFAULT 'todo',
    assignee_kind TEXT NOT NULL DEFAULT 'none',
    assignee_id TEXT,
    active_run_id TEXT,
    linked_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
    has_waivers INTEGER NOT NULL DEFAULT 0,
    source_kind TEXT NOT NULL DEFAULT 'manual',
    source_ref TEXT NOT NULL DEFAULT '',
    parent_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
    dedupe_key TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS project_tasks_dedupe ON project_tasks(workspace_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND archived_at IS NULL;
  CREATE INDEX IF NOT EXISTS project_tasks_workspace_status ON project_tasks(workspace_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS project_tasks_status_due ON project_tasks(status, due_at) WHERE archived_at IS NULL;

  CREATE TABLE IF NOT EXISTS execution_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
    watch_id TEXT REFERENCES assistant_watches(id) ON DELETE SET NULL,
    scheduled_for TEXT,
    trigger TEXT NOT NULL,
    job_kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    assignment_revision INTEGER NOT NULL DEFAULT 0,
    config_snapshot_json TEXT NOT NULL DEFAULT '{}',
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    turn_id TEXT,
    queue_item_id TEXT,
    stop_requested_at TEXT,
    workflow_run_id TEXT,
    dag_run_id TEXT,
    worktree_id TEXT,
    worktree_path TEXT,
    worktree_branch TEXT,
    worktree_base_tree TEXT,
    worktree_repo_id TEXT,
    worktree_instance_id TEXT,
    worktree_ephemeral INTEGER NOT NULL DEFAULT 0,
    base_sha TEXT,
    target_sha TEXT,
    updates_schedule_cursor INTEGER NOT NULL DEFAULT 0,
    schedule_target_ref TEXT,
    schedule_cursor_generation INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT,
    evidence_refs_json TEXT NOT NULL DEFAULT '[]',
    notify_state TEXT NOT NULL DEFAULT 'pending',
    started_at TEXT,
    ended_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS execution_runs_one_active_task ON execution_runs(task_id)
    WHERE task_id IS NOT NULL AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign');
  CREATE UNIQUE INDEX IF NOT EXISTS execution_runs_watch_slot ON execution_runs(watch_id, scheduled_for)
    WHERE watch_id IS NOT NULL AND scheduled_for IS NOT NULL;
  CREATE INDEX IF NOT EXISTS execution_runs_task ON execution_runs(task_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS execution_runs_watch ON execution_runs(watch_id, created_at DESC) WHERE watch_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS execution_runs_session ON execution_runs(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS execution_runs_turn ON execution_runs(turn_id) WHERE turn_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS execution_runs_status ON execution_runs(status, updated_at);

  CREATE TABLE IF NOT EXISTS execution_outbox (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL UNIQUE,
    delivery_kind TEXT NOT NULL DEFAULT 'execution',
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TEXT,
    receipt_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS execution_outbox_dispatch ON execution_outbox(state, created_at);

  CREATE TABLE IF NOT EXISTS project_task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS project_task_events_task ON project_task_events(task_id, created_at DESC, id DESC);

  -- 辅助小模型独立用量表（与主对话 task_usage / events / sessionStats 完全隔离；绝不存草稿正文或密钥）。
  CREATE TABLE IF NOT EXISTS utility_usage_logs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    session_id TEXT,
    workspace_id TEXT,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    route TEXT NOT NULL,
    status TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cached_input_tokens INTEGER,
    first_token_ms INTEGER,
    latency_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_utility_usage_created ON utility_usage_logs(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_utility_usage_kind ON utility_usage_logs(kind, created_at DESC);
`;

const plugins = [
  ['coding-essentials', '编码基础', '编码辅助、重构与单测检查'],
  ['office-suite', '办公套件', '办公文档与数据处理'],
  ['review-triage-kit', '评审与排查工具包', '结构化评审与问题排查'],
  ['work-browser', '工作浏览器', '工作浏览器与采集快捷动作'],
] as const;

const skills = [
  ['coding-checklist', 'coding-essentials', 'coding', '代码变更检查', '仅在评审或提交代码改动时使用：逐项核对改动范围、兼容性、错误处理和测试结果；不适用于普通浏览或文档排版。'],
  ['office-report', 'office-suite', 'office', '工作报告', '仅在撰写工作报告/周报/月报时使用：先整理事实与数据，再输出进展、问题和下一步计划；不适用于代码实现或网页操作。'],
  ['review-checklist', 'review-triage-kit', 'review', '需求评审', '仅在做需求/方案评审时使用：核对范围、约束、异常流程和验收标准，标明待确认项。'],
  ['triage-checklist', 'review-triage-kit', 'triage', '问题排查', '仅在故障与 Bug 排查时使用：记录现象和环境，按证据验证假设，再给出结论。'],
  ['browser-notes', 'work-browser', 'office', '网页资料整理', '仅在明确要求汇总整理已采集的网页资料时使用：保留出处并区分事实与推断；单纯打开网页或读标题无需加载。'],
] as const;

function addMissingColumns(db: DatabaseSync, table: string, definitions: Record<string, string>) {
  const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
  for (const [name, definition] of Object.entries(definitions)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function removeImportedClaudeTaskNotifications(db: DatabaseSync): void {
  // 从 external_session_messages 反查关联事件，避免每次冷启动全表扫描 events 并解析无关 JSON。
  const candidates = db.prepare(`SELECT DISTINCT e.id, e.session_id AS sessionId, e.payload_json AS payloadJson
    FROM external_session_messages m
    JOIN events e ON e.id = m.event_id
    WHERE m.origin='imported' AND m.event_id IS NOT NULL
      AND e.type IN ('user_message','assistant_message')`).all() as Array<{
      id: string; sessionId: string; payloadJson: string;
    }>;
  const linkedRows = db.prepare(`SELECT role,origin,content
    FROM external_session_messages WHERE session_id=? AND event_id=?`);
  const detach = db.prepare(`UPDATE external_session_messages
    SET origin='internal',body_synced=1,event_id=NULL
    WHERE session_id=? AND event_id=?`);
  const remove = db.prepare('DELETE FROM events WHERE id=?');

  for (const candidate of candidates) {
    let payload: {
      content?: unknown;
      importSource?: { harnessId?: unknown };
    };
    try {
      payload = JSON.parse(candidate.payloadJson) as typeof payload;
    } catch {
      continue;
    }
    if (payload.importSource?.harnessId !== 'claude-code' ||
        typeof payload.content !== 'string' ||
        !isClaudeCodeInternalTranscriptMessage(payload.content)) continue;
    const linked = linkedRows.all(candidate.sessionId, candidate.id) as Array<{
      role: string; origin: string; content: string | null;
    }>;
    if (!linked.length || linked.some(row =>
      row.origin !== 'imported' ||
      typeof row.content !== 'string' ||
      !isClaudeCodeInternalTranscriptMessage(row.content))) continue;
    detach.run(candidate.sessionId, candidate.id);
    remove.run(candidate.id);
  }
}

/** 个人助手 V2.1 切库需检测和清理的全部旧版圆桌与多 Bot 表。 */
export const LEGACY_ASSISTANT_TABLES = [
  'bot_roundtable_artifacts',
  'bot_roundtable_turns',
  'bot_roundtable_rounds',
  'bot_roundtable_members',
  'bot_roundtables',
  'bot_consultations',
  'bot_usage_turns',
  'bot_memories',
  'bot_schedules',
  'bot_sessions',
  'bot_profiles',
] as const;

const ASSISTANT_WATCHES_DDL = `
  CREATE TABLE IF NOT EXISTS assistant_watches (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('watch','periodic')),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    origin_topic_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    rule_json TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    stop_policy TEXT NOT NULL DEFAULT 'manual' CHECK(stop_policy IN ('manual','once_on_trigger','until_at')),
    watch_condition_json TEXT NOT NULL DEFAULT '{}',
    check_mode TEXT NOT NULL DEFAULT 'lightweight_probe' CHECK(check_mode IN ('lightweight_probe','full_turn')),
    notify_policy TEXT NOT NULL DEFAULT 'on_anomaly' CHECK(notify_policy IN ('always','on_anomaly')),
    catch_up_policy TEXT NOT NULL DEFAULT 'latest',
    enabled INTEGER NOT NULL DEFAULT 1,
    next_due_at TEXT,
    cursor_generation INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    cooldown_until TEXT,
    last_failure_at TEXT,
    last_notified_occurrence_key TEXT,
    last_result_json TEXT,
    request_fingerprint TEXT,
    idempotency_key TEXT UNIQUE,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

const REQUIRED_EXECUTION_RUN_WORKTREE_COLUMNS = [
  'worktree_branch',
  'worktree_base_tree',
  'worktree_repo_id',
  'worktree_instance_id',
] as const;

/** 检测 execution_runs 是否存在旧外键、缺少 assistant_watches 外键或缺少工作树身份列。 */
export function needsExecutionRunsSchemaRepair(db: DatabaseSync): boolean {
  const tableRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='execution_runs'",
  ).get() as { sql?: string } | undefined;
  if (!tableRow) return false;
  if (tableRow.sql && /bot_profiles|bot_schedules/iu.test(tableRow.sql)) return true;
  const cols = new Set(db.prepare('PRAGMA table_info(execution_runs)').all().map(c => String(c.name)));
  for (const col of REQUIRED_EXECUTION_RUN_WORKTREE_COLUMNS) {
    if (!cols.has(col)) return true;
  }
  const fks = db.prepare('PRAGMA foreign_key_list(execution_runs)').all() as Array<{
    table?: string; from?: string; to?: string; on_delete?: string;
  }>;
  const hasWatchFk = fks.some(fk =>
    String(fk.table) === 'assistant_watches' &&
    String(fk.from) === 'watch_id' &&
    String(fk.to) === 'id' &&
    String(fk.on_delete).toUpperCase() === 'SET NULL',
  );
  return !hasWatchFk;
}

/**
 * A-1：统一无损重建 execution_runs，确保与主 schema 的 watch_id 外键和全部 4 个工作树列完全一致；
 * 同时暂存并恢复 execution_outbox，防止 DROP execution_runs 级联清空历史投递记录。
 */
function rebuildExecutionRunsTable(db: DatabaseSync): void {
  const hasExecOutbox = Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_outbox'",
  ).get());
  // 先确保父表 assistant_watches 已存在（主 schema 定义一致）。
  db.exec(ASSISTANT_WATCHES_DDL);
  if (hasExecOutbox) {
    const outCols = new Set(db.prepare('PRAGMA table_info(execution_outbox)').all().map(c => String(c.name)));
    const outColOr = (col: string, fallback: string) => outCols.has(col) ? col : fallback;
    db.exec(`
      DROP TABLE IF EXISTS temp._outbox_v2_stash;
      CREATE TEMP TABLE _outbox_v2_stash AS
      SELECT
        id,run_id,request_id,${outColOr('delivery_kind', "'execution'")} AS delivery_kind,
        payload_json,state,attempts,last_error,
        ${outColOr('next_attempt_at', 'NULL')} AS next_attempt_at,receipt_json,created_at,updated_at
      FROM execution_outbox;
      DROP INDEX IF EXISTS execution_outbox_dispatch;
      DROP TABLE execution_outbox;
    `);
  }
  const execCols = new Set(db.prepare('PRAGMA table_info(execution_runs)').all().map(c => String(c.name)));
  const colOr = (col: string, fallback: string) => execCols.has(col) ? col : fallback;
  const watchExpr = execCols.has('watch_id')
    ? 'CASE WHEN watch_id IN (SELECT id FROM assistant_watches) THEN watch_id ELSE NULL END'
    : 'NULL';
  db.exec(`
    DROP INDEX IF EXISTS execution_runs_one_active_task;
    DROP INDEX IF EXISTS execution_runs_one_active_schedule;
    DROP INDEX IF EXISTS execution_runs_schedule_slot;
    DROP INDEX IF EXISTS execution_runs_task;
    DROP INDEX IF EXISTS execution_runs_bot;
    DROP INDEX IF EXISTS execution_runs_watch;
    DROP INDEX IF EXISTS execution_runs_watch_slot;
    DROP INDEX IF EXISTS execution_runs_session;
    DROP INDEX IF EXISTS execution_runs_turn;
    DROP INDEX IF EXISTS execution_runs_status;
    DROP INDEX IF EXISTS execution_runs_queue_item;
    DROP TABLE IF EXISTS execution_runs_v2;
    CREATE TABLE execution_runs_v2 (
      id TEXT PRIMARY KEY,
      task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
      watch_id TEXT REFERENCES assistant_watches(id) ON DELETE SET NULL,
      scheduled_for TEXT,
      trigger TEXT NOT NULL,
      job_kind TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      assignment_revision INTEGER NOT NULL DEFAULT 0,
      config_snapshot_json TEXT NOT NULL DEFAULT '{}',
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      turn_id TEXT,
      queue_item_id TEXT,
      stop_requested_at TEXT,
      workflow_run_id TEXT,
      dag_run_id TEXT,
      worktree_id TEXT,
      worktree_path TEXT,
      worktree_branch TEXT,
      worktree_base_tree TEXT,
      worktree_repo_id TEXT,
      worktree_instance_id TEXT,
      worktree_ephemeral INTEGER NOT NULL DEFAULT 0,
      base_sha TEXT,
      target_sha TEXT,
      updates_schedule_cursor INTEGER NOT NULL DEFAULT 0,
      schedule_target_ref TEXT,
      schedule_cursor_generation INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      reason TEXT,
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      notify_state TEXT NOT NULL DEFAULT 'pending',
      started_at TEXT,
      ended_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO execution_runs_v2(
      id,task_id,watch_id,scheduled_for,trigger,job_kind,idempotency_key,assignment_revision,
      config_snapshot_json,workspace_id,session_id,turn_id,queue_item_id,stop_requested_at,
      workflow_run_id,dag_run_id,worktree_id,worktree_path,worktree_branch,worktree_base_tree,
      worktree_repo_id,worktree_instance_id,worktree_ephemeral,base_sha,target_sha,
      updates_schedule_cursor,schedule_target_ref,schedule_cursor_generation,status,reason,
      evidence_refs_json,notify_state,started_at,ended_at,created_at,updated_at
    )
    SELECT
      id,task_id,${watchExpr},${colOr('scheduled_for', 'NULL')},trigger,job_kind,idempotency_key,assignment_revision,
      config_snapshot_json,workspace_id,session_id,turn_id,
      ${colOr('queue_item_id', 'NULL')},${colOr('stop_requested_at', 'NULL')},
      workflow_run_id,dag_run_id,worktree_id,worktree_path,
      ${colOr('worktree_branch', 'NULL')},${colOr('worktree_base_tree', 'NULL')},
      ${colOr('worktree_repo_id', 'NULL')},${colOr('worktree_instance_id', 'NULL')},
      worktree_ephemeral,base_sha,target_sha,
      updates_schedule_cursor,${colOr('schedule_target_ref', 'NULL')},${colOr('schedule_cursor_generation', '0')},
      status,reason,evidence_refs_json,notify_state,started_at,ended_at,created_at,updated_at
    FROM execution_runs;
    DROP TABLE execution_runs;
    ALTER TABLE execution_runs_v2 RENAME TO execution_runs;
  `);
  if (hasExecOutbox) {
    db.exec(`
      CREATE TABLE execution_outbox (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,
        delivery_kind TEXT NOT NULL DEFAULT 'execution',
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at TEXT,
        receipt_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO execution_outbox(
        id,run_id,request_id,delivery_kind,payload_json,state,attempts,last_error,next_attempt_at,receipt_json,created_at,updated_at
      )
      SELECT
        id,run_id,request_id,delivery_kind,payload_json,state,attempts,last_error,
        next_attempt_at,receipt_json,created_at,updated_at
      FROM temp._outbox_v2_stash;
      DROP TABLE temp._outbox_v2_stash;
    `);
  }
  const fkErrors = [
    ...db.prepare('PRAGMA foreign_key_check(execution_runs)').all(),
    ...(hasExecOutbox ? db.prepare('PRAGMA foreign_key_check(execution_outbox)').all() : []),
  ];
  if (fkErrors.length > 0) {
    throw new Error(`execution_runs 外键校验失败：${JSON.stringify(fkErrors)}`);
  }
}

/** 统一判定数据库是否仍包含旧版多 Bot/圆桌表且尚未完成 V2.1 切库（供备份与迁移共用）。 */
export function needsAssistantV2Cutover(db: DatabaseSync): boolean {
  const names = LEGACY_ASSISTANT_TABLES.map(name => `'${name}'`).join(',');
  const hasLegacy = Boolean(db.prepare(
    `SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name IN (${names}) LIMIT 1`,
  ).get());
  if (!hasLegacy) return false;
  const hasSettings = Boolean(db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='app_settings' LIMIT 1",
  ).get());
  if (!hasSettings) return true;
  return !db.prepare(
    "SELECT 1 AS found FROM app_settings WHERE key='personal-assistant-v2-cutover' LIMIT 1",
  ).get();
}

export function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA journal_size_limit=8388608; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
  try {
    const queueColumns = db.prepare('PRAGMA table_info(session_queues)').all();
    const upgradeQueueWorkflowCount = queueColumns.length > 0 &&
      !queueColumns.some(column => column.name === 'workflow_count');
    const upgradeCache = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_cache'").get();
    const upgradeSearch = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='log_search'").get();
    const upgradeFiles = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_checkpoint_pending'").get();
    // 兼容旧版 execution_runs 与 V2.1 切库：先处理旧外键、待执行队列与旧表，再应用新 schema。
    const shouldCutover = needsAssistantV2Cutover(db);
    const cutoverNow = new Date().toISOString();
    if (shouldCutover) {
      const hasProjectTasks = Boolean(db.prepare(
        "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='project_tasks' LIMIT 1",
      ).get());
      const hasExecRuns = Boolean(db.prepare(
        "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='execution_runs' LIMIT 1",
      ).get());
      const hasExecOutbox = Boolean(db.prepare(
        "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='execution_outbox' LIMIT 1",
      ).get());
      // 1. 取消旧 Bot/定时计划关联的活跃执行与全部未完成投递（含 dispatching），并精准释放受影响任务的 active_run_id。
      if (hasExecRuns) {
        const execCols = new Set(db.prepare('PRAGMA table_info(execution_runs)').all().map(c => String(c.name)));
        const legacyCond = [
          execCols.has('bot_id') ? 'bot_id IS NOT NULL' : '',
          execCols.has('schedule_id') ? 'schedule_id IS NOT NULL' : '',
        ].filter(Boolean).join(' OR ');
        if (legacyCond) {
          const cancelledRunIds = (db.prepare(
            `SELECT id FROM execution_runs
             WHERE (${legacyCond}) AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`,
          ).all() as Array<{ id: string }>).map(row => row.id);
          db.prepare(
            `UPDATE execution_runs SET status='cancelled', reason='assistant_v2_reset', ended_at=?, updated_at=?
             WHERE (${legacyCond}) AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`,
          ).run(cutoverNow, cutoverNow);
          if (hasExecOutbox) {
            db.prepare(
              `UPDATE execution_outbox SET state='cancelled', last_error='assistant_v2_reset', updated_at=?
               WHERE state IN ('pending','sending','dispatching','retry_wait')
                 AND run_id IN (SELECT id FROM execution_runs WHERE ${legacyCond})`,
            ).run(cutoverNow);
          }
          if (hasProjectTasks && cancelledRunIds.length > 0) {
            const placeholders = cancelledRunIds.map(() => '?').join(',');
            db.prepare(
              `UPDATE project_tasks SET
                 active_run_id=NULL,
                 status=CASE WHEN status IN ('queued','in_progress','waiting_approval','stopping_for_reassign') THEN 'todo' ELSE status END,
                 revision=revision+1,
                 updated_at=?
               WHERE active_run_id IN (${placeholders})`,
            ).run(cutoverNow, ...cancelledRunIds);
          }
        }
      }
      // 2. 解除 project_tasks 对旧 Bot 的指派引用（保留普通项目任务本体与无关待办/已结束记录）。
      if (hasProjectTasks) {
        db.prepare("UPDATE project_tasks SET assignee_kind='none', assignee_id=NULL WHERE assignee_kind='bot'").run();
      }
      // 3. 暂存旧圆桌专属会话 ID，待子表全部移除后再删除 sessions，避免触发 bot_roundtable_turns 外键约束错误（保持 foreign_keys=ON）。
      const hasBotSessions = Boolean(db.prepare(
        "SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='bot_sessions' LIMIT 1",
      ).get());
      db.exec('DROP TABLE IF EXISTS temp._v2_roundtable_sessions');
      if (hasBotSessions) {
        db.exec("CREATE TEMP TABLE _v2_roundtable_sessions AS SELECT DISTINCT session_id FROM bot_sessions WHERE kind='roundtable'");
      }
      // 4. 若旧 execution_runs 带有旧 FK、缺 watch 外键或缺工作树列，统一无损重建。
      if (hasExecRuns && needsExecutionRunsSchemaRepair(db)) {
        rebuildExecutionRunsTable(db);
      }
      // 5. 按外键逆序彻底删除全部旧圆桌与多 Bot 表，随后清理已暂存的专属圆桌会话。
      for (const table of LEGACY_ASSISTANT_TABLES) {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      if (hasBotSessions) {
        db.exec('DELETE FROM sessions WHERE id IN (SELECT session_id FROM temp._v2_roundtable_sessions)');
      }
      db.exec('DROP TABLE IF EXISTS temp._v2_roundtable_sessions');
    }
    // 非切库路径：已切库但 execution_runs 缺外键或缺 4 个工作树列时同样触发无损重建。
    if (!shouldCutover && needsExecutionRunsSchemaRepair(db)) {
      rebuildExecutionRunsTable(db);
    }
    // 已有库若缺 watch_id 或新增列，先补齐再执行 schema 索引创建。
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_runs'").get()) {
      addMissingColumns(db, 'execution_runs', {
        watch_id: 'TEXT',
        queue_item_id: 'TEXT', stop_requested_at: 'TEXT',
        worktree_branch: 'TEXT', worktree_base_tree: 'TEXT',
        worktree_repo_id: 'TEXT', worktree_instance_id: 'TEXT',
        schedule_target_ref: 'TEXT', schedule_cursor_generation: 'INTEGER NOT NULL DEFAULT 0',
      });
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_outbox'").get()) {
      addMissingColumns(db, 'execution_outbox', {
        delivery_kind: "TEXT NOT NULL DEFAULT 'execution'",
        next_attempt_at: 'TEXT',
      });
    }
    db.exec(schema);
    // 已有库若缺自动记忆整理调度列、用户预算显式标记列或草案指纹列则按需补齐。
    addMissingColumns(db, 'assistant_profile', {
      last_memory_upkeep_at: 'TEXT',
      next_memory_upkeep_at: 'TEXT',
      user_configured_cost_budget: 'INTEGER NOT NULL DEFAULT 0',
      user_configured_duration_budget: 'INTEGER NOT NULL DEFAULT 0',
    });
    addMissingColumns(db, 'assistant_action_drafts', {
      request_fingerprint: 'TEXT',
    });
    addMissingColumns(db, 'assistant_watches', {
      request_fingerprint: 'TEXT',
      consecutive_failures: 'INTEGER NOT NULL DEFAULT 0',
      cooldown_until: 'TEXT',
      last_failure_at: 'TEXT',
      last_notified_occurrence_key: 'TEXT',
    });
    db.exec(`CREATE INDEX IF NOT EXISTS execution_runs_queue_item ON execution_runs(queue_item_id) WHERE queue_item_id IS NOT NULL;`);
    db.prepare(`INSERT OR IGNORE INTO assistant_profile(
      id,name,avatar,style_prompt,default_harness_id,default_provider_id,default_model_id,default_model_source,
      default_reasoning,permission_cap,authorized_workspace_ids_json,timezone,
      daily_token_budget,daily_call_budget,daily_duration_ms_budget,daily_cost_budget_usd,
      budget_exceeded_action,proactive_daily_cap,memory_upkeep_daily_cap,
      ambient_memory_enabled,proactive_enabled,memory_upkeep_enabled,revision,created_at,updated_at
    ) VALUES ('default','我的 Bot','','自然、简洁、主动跟进重要事项','creaone-native','','','default',
      'auto','standard','[]','Asia/Shanghai',
      NULL,NULL,NULL,NULL,
      'pause_proactive',24,2,
      1,0,0,1,?,?)`).run(cutoverNow, cutoverNow);
    const assistantBudgetCleanupMigration = db.prepare(
      "SELECT 1 AS migrated FROM app_settings WHERE key='assistant-remove-legacy-default-budget-v2'",
    ).get();
    if (!assistantBudgetCleanupMigration) {
      // 彻底移除 Bot 默认及历史 Token / 调用次数硬上限；
      // 历史默认 $2 成本与 1 小时时长上限不再以 revision=1 判断：
      // 先为明确异于历史默认值的配置补标用户显式标记，再清除无用户配置依据的旧默认值。
      db.exec(`UPDATE assistant_profile SET daily_token_budget=NULL, daily_call_budget=NULL;`);
      db.exec(`UPDATE assistant_profile
        SET user_configured_cost_budget=1
        WHERE id='default' AND daily_cost_budget_usd IS NOT NULL AND daily_cost_budget_usd != 2.0;`);
      db.exec(`UPDATE assistant_profile
        SET user_configured_duration_budget=1
        WHERE id='default' AND daily_duration_ms_budget IS NOT NULL AND daily_duration_ms_budget != 3600000;`);
      db.exec(`UPDATE assistant_profile
        SET daily_cost_budget_usd=NULL
        WHERE id='default' AND user_configured_cost_budget=0 AND daily_cost_budget_usd=2.0;`);
      db.exec(`UPDATE assistant_profile
        SET daily_duration_ms_budget=NULL
        WHERE id='default' AND user_configured_duration_budget=0 AND daily_duration_ms_budget=3600000;`);
      db.prepare("INSERT OR REPLACE INTO app_settings(key, value_json) VALUES ('assistant-remove-legacy-default-budget-v2', '1'), ('assistant-remove-token-call-budget-v1', '1')").run();
    }
    const assistantRetireDailyQuotasMigration = db.prepare(
      "SELECT 1 AS migrated FROM app_settings WHERE key='assistant-retire-daily-quotas-v3'",
    ).get();
    if (!assistantRetireDailyQuotasMigration) {
      // 先将旧版“配额设为 0 代表停用”的意图迁移到独立启停开关，避免升级后静默复活后台任务；
      // 随后清空全部历史每日 Token、调用次数、时长和成本限额，保留统计与表结构。
      db.exec(`UPDATE assistant_profile
        SET proactive_enabled=0
        WHERE proactive_daily_cap=0 AND proactive_enabled=1;`);
      db.exec(`UPDATE assistant_profile
        SET memory_upkeep_enabled=0, next_memory_upkeep_at=NULL
        WHERE memory_upkeep_daily_cap=0 AND memory_upkeep_enabled=1;`);
      db.exec(`UPDATE assistant_profile
        SET daily_token_budget=NULL,
            daily_call_budget=NULL,
            daily_duration_ms_budget=NULL,
            daily_cost_budget_usd=NULL,
            user_configured_cost_budget=0,
            user_configured_duration_budget=0;`);
      db.prepare("INSERT OR REPLACE INTO app_settings(key, value_json) VALUES ('assistant-retire-daily-quotas-v3', '1')").run();
    }
    const assistantDefaultNameMigration = db.prepare(
      "SELECT 1 AS migrated FROM app_settings WHERE key='assistant-default-name-v1'",
    ).get();
    if (!assistantDefaultNameMigration) {
      // 仅迁移明确由系统初始化生成且从未被用户修改过的旧默认名称记录，绝不覆盖用户改过名的记录。
      db.exec(`UPDATE assistant_profile
        SET name='我的 Bot'
        WHERE id='default'
          AND name='小一'
          AND revision=1
          AND avatar=''
          AND style_prompt='自然、简洁、主动跟进重要事项';
        INSERT OR REPLACE INTO app_settings(key,value_json) VALUES ('assistant-default-name-v1','1')`);
    }
    db.prepare(
      "INSERT OR REPLACE INTO app_settings(key,value_json) VALUES ('personal-assistant-v2-cutover','1')",
    ).run();
    const legacyHandoffMigration = db.prepare(
      "SELECT 1 AS migrated FROM app_settings WHERE key='legacy-handoff-selections-paused-v1'",
    ).get();
    if (!legacyHandoffMigration) {
      // 升级前用户手工确认的交接项会随下一条目标 Agent 消息自动注入；移除勾选面板后
      // 改成一次性暂停，保留原记录，但不再进入活动队列或随旧发送失败恢复重试。
      db.exec(`UPDATE session_handoff_selections SET status='paused'
        WHERE status IN ('pending','sending') AND delivered_at IS NULL;
        INSERT INTO app_settings(key,value_json) VALUES ('legacy-handoff-selections-paused-v1','1')`);
    }
    addMissingColumns(db, 'workspaces', { sort_order: 'INTEGER NOT NULL DEFAULT 0' });
    addMissingColumns(db, 'model_providers', { reasoning_models_json: "TEXT NOT NULL DEFAULT '{}'" });
    if (upgradeFiles) db.exec(`INSERT INTO file_checkpoint_pending SELECT id,session_id,hex(randomblob(12))
      FROM git_checkpoints WHERE after_tree IS NOT NULL`);
    addMissingColumns(db, 'log_search', { sample: 'TEXT', segments: 'TEXT', raw_start: 'INTEGER', raw_bytes: 'INTEGER' });
    db.exec(`DROP INDEX IF EXISTS log_pending;
      DROP INDEX IF EXISTS log_samples_pending;
      DROP INDEX IF EXISTS log_segments_pending;
      CREATE INDEX IF NOT EXISTS log_ranges_pending ON log_search(event_id) WHERE raw_start IS NULL OR segments IS NULL OR sample IS NULL`);
    if (upgradeSearch) {
      db.exec(`INSERT INTO log_search(event_id,session_id) SELECT id,session_id FROM events
        WHERE type='tool_result' AND octet_length(payload_json)>=${logThreshold};
        DROP INDEX IF EXISTS large_tool_results`);
    }
    const searchIndexMigration = db.prepare(
      "SELECT version FROM search_index_migrations WHERE name='events-fts-v1'",
    ).get() as { version: number } | undefined;
    if (Number(searchIndexMigration?.version ?? 0) < 1) {
      // 旧版在正文更新时只改 events，不刷新 FTS。只重建事件项，保留会话标题索引。
      // 大日志继续交给 log_search，不因迁移扩大 FTS 体积。
      db.exec(`DELETE FROM events_fts WHERE entry_id NOT LIKE 'title:%';
        INSERT INTO events_fts(session_id,entry_id,content)
          SELECT session_id,id,
            coalesce(payload_json ->> 'content', payload_json ->> 'text',
                     payload_json -> 'output', payload_json ->> 'summary', '')
          FROM events
          WHERE type IN ('user_message', 'assistant_message')
             OR (type='tool_result' AND octet_length(payload_json)<${logThreshold});
        INSERT INTO search_index_migrations(name,version) VALUES('events-fts-v1',1)
          ON CONFLICT(name) DO UPDATE SET version=excluded.version`);
    }
    const eventTurnIndexMigration = db.prepare(
      "SELECT version FROM search_index_migrations WHERE name='event-turn-index-v1'",
    ).get() as { version: number } | undefined;
    if (Number(eventTurnIndexMigration?.version ?? 0) < 1) {
      db.exec(`INSERT OR REPLACE INTO event_turn_index(event_id,session_id,seq,type,turn_id,failed)
        SELECT id,session_id,seq,type,
          CASE WHEN json_valid(payload_json) THEN
            CASE WHEN json_type(payload_json,'$.turnId')='text'
              THEN coalesce(payload_json ->> '$.turnId','') ELSE '' END
          ELSE '' END,
          CASE WHEN type='tool_result' AND json_valid(payload_json)
            AND (json_extract(payload_json,'$.ok')=0 OR (payload_json ->> '$.ok')='false')
            THEN 1 ELSE 0 END
        FROM events;
        INSERT INTO search_index_migrations(name,version) VALUES('event-turn-index-v1',1)
          ON CONFLICT(name) DO UPDATE SET version=excluded.version`);
    }
    if (upgradeCache) {
      db.exec(`INSERT INTO artifact_cache SELECT session_id,source,owner_id,path,sum(length(body)) FROM artifact_blocks
        GROUP BY session_id,source,owner_id,path`);
    }
    const now = new Date().toISOString();
    addMissingColumns(db, 'file_snapshots', { after_mode: 'INTEGER' });
    addMissingColumns(db, 'sessions', {
      permission_mode: "TEXT NOT NULL DEFAULT 'standard'", prefer_work_browser: 'INTEGER NOT NULL DEFAULT 0',
      pinned: 'INTEGER NOT NULL DEFAULT 0', pinned_at: 'TEXT',
      agent_keep_alive: 'INTEGER NOT NULL DEFAULT 0',
      compacted_before_seq: 'INTEGER NOT NULL DEFAULT 0', stats_json: "TEXT NOT NULL DEFAULT '{}'",
      active_harness: "TEXT NOT NULL DEFAULT 'creaone-native'", active_model: "TEXT NOT NULL DEFAULT ''",
      active_provider: "TEXT NOT NULL DEFAULT ''", active_model_source: "TEXT NOT NULL DEFAULT ''",
    });
    addMissingColumns(db, 'skills', {
      description: "TEXT NOT NULL DEFAULT ''", install_path: 'TEXT', scanned_at: 'TEXT',
      always_load: 'INTEGER NOT NULL DEFAULT 0', match_json: 'TEXT',
    });
    addMissingColumns(db, 'agent_tasks', {
      draft_json: 'TEXT',
      // 自主协同：单任务用量、声明范围、越界文件、审批次数与用户拒绝终态。
      usage_json: 'TEXT', file_scope_json: 'TEXT', out_of_scope_files_json: 'TEXT',
      approval_count: 'INTEGER NOT NULL DEFAULT 0', denial_reason: 'TEXT',
      // 脱敏模型路由审计字段（不含 API Key 或 relay token）。
      model_source: 'TEXT', shared_connection_id: 'TEXT',
      provider_name: 'TEXT', connection_name: 'TEXT',
      // 正式输出分块落盘引用与 SHA-256 摘要，严格区分内联结果与已落盘任务。
      output_ref_json: 'TEXT',
    });
    addMissingColumns(db, 'workflow_runs', {
      recovery_records_json: "TEXT NOT NULL DEFAULT '[]'", graph_snapshot_json: 'TEXT', runtime_visual_json: 'TEXT',
      review_attempts_json: "TEXT NOT NULL DEFAULT '[]'", plan_version: 'INTEGER NOT NULL DEFAULT 0', plan_approval_json: 'TEXT',
      attachments_json: "TEXT NOT NULL DEFAULT '[]'",
      revision: 'INTEGER NOT NULL DEFAULT 1',
    });
    addMissingColumns(db, 'workflow_chat_deliveries', {
      report_md: 'TEXT',
      run_revision: 'INTEGER',
    });
    addMissingColumns(db, 'dag_workflow_runs', { error: 'TEXT' });
    addMissingColumns(db, 'session_harness_bindings', {
      receiver_version: 'INTEGER NOT NULL DEFAULT 0',
      route_id: "TEXT NOT NULL DEFAULT ''",
      delivered_through_seq: 'INTEGER NOT NULL DEFAULT 0',
    });
    // 双游标回填：旧库只有 completed（last_synced_seq），已完成即已送达；幂等，重复启动不回退。
    db.exec(`UPDATE session_harness_bindings SET delivered_through_seq=last_synced_seq
      WHERE delivered_through_seq<last_synced_seq`);
    addMissingColumns(db, 'context_delivery_fingerprints', {
      permission_mode: "TEXT NOT NULL DEFAULT ''",
      native_compaction_epoch: 'INTEGER NOT NULL DEFAULT 0',
      delivered_compaction_epoch: 'INTEGER NOT NULL DEFAULT 0',
    });
    const externalMessageColumns = db.prepare('PRAGMA table_info(external_session_messages)').all().map(column => column.name);
    addMissingColumns(db, 'external_session_messages', {
      origin: "TEXT NOT NULL DEFAULT 'imported'",
      content: 'TEXT',
      body_synced: 'INTEGER NOT NULL DEFAULT 0',
      event_id: 'TEXT',
      source_position: 'INTEGER',
    });
    addMissingColumns(db, 'external_session_scans', {
      complete: 'INTEGER NOT NULL DEFAULT 1',
      next_cursor: 'TEXT',
    });
    if (!externalMessageColumns.includes('body_synced')) {
      // imported 记录正文已在导入时完整写入。旧 local 记录只能证明曾见过来源 ID，
      // 不能证明对应的本地正文仍完整；升级后需与来源正文做一次保守核对。
      db.exec("UPDATE external_session_messages SET body_synced=CASE WHEN origin='imported' THEN 1 ELSE 0 END");
    }
    removeImportedClaudeTaskNotifications(db);
    addMissingColumns(db, 'mcp_servers', { last_error: 'TEXT', status: "TEXT NOT NULL DEFAULT 'idle'", updated_at: "TEXT NOT NULL DEFAULT ''" });
    addMissingColumns(db, 'memories', { enabled: 'INTEGER NOT NULL DEFAULT 1', pinned: 'INTEGER NOT NULL DEFAULT 0' });
    addMissingColumns(db, 'session_queues', {
      workflow_count: 'INTEGER NOT NULL DEFAULT 0',
      pause_kind: 'TEXT',
      pause_item_id: 'TEXT',
    });
    // N06/P01/P02：记录建树时的原仓库与单棵工作树实例唯一身份标记，清理前严格核验归属。
    addMissingColumns(db, 'execution_runs', { worktree_repo_id: 'TEXT', worktree_instance_id: 'TEXT' });
    addMissingColumns(db, 'agent_tasks', { worktree_repo_id: 'TEXT', worktree_instance_id: 'TEXT' });
    // S02：记录检查点创建时的原仓库私有身份标记，确保原仓库离线后删会话仍可核验归属。
    addMissingColumns(db, 'git_checkpoints', { repo_id: 'TEXT' });
    // M03：无损迁移存量 assistant_usage_turns，移除对 sessions 的 ON DELETE CASCADE，确保删会话/删工作区不退回当日额度。
    const usageTableMeta = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='assistant_usage_turns'",
    ).get() as { sql?: string } | undefined;
    if (usageTableMeta?.sql && /ON\s+DELETE\s+CASCADE/i.test(usageTableMeta.sql)) {
      db.exec(`
        DROP TABLE IF EXISTS assistant_usage_turns_v2;
        CREATE TABLE assistant_usage_turns_v2 (
          session_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','watch','proactive','memory_upkeep')),
          usage_day TEXT NOT NULL,
          usage_timezone TEXT NOT NULL DEFAULT 'UTC',
          usage_json TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(session_id, turn_id)
        );
        INSERT INTO assistant_usage_turns_v2(
          session_id, turn_id, kind, usage_day, usage_timezone, usage_json, revision, updated_at
        )
        SELECT
          session_id, turn_id, kind, usage_day, usage_timezone, usage_json, revision, updated_at
        FROM assistant_usage_turns;
        DROP TABLE assistant_usage_turns;
        ALTER TABLE assistant_usage_turns_v2 RENAME TO assistant_usage_turns;
        CREATE INDEX IF NOT EXISTS assistant_usage_turns_daily ON assistant_usage_turns(usage_day, kind);
      `);
    }
    // K04/K05：升级存量 assistant_watch_occurrences，移除 ON DELETE CASCADE，补齐运行时轮次关联与独立用量状态列。
    const occTableMeta = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='assistant_watch_occurrences'",
    ).get() as { sql?: string } | undefined;
    let needBackfillUsageState = false;
    if (occTableMeta?.sql && /ON\s+DELETE\s+CASCADE/i.test(occTableMeta.sql)) {
      const existingOccCols = new Set(
        (db.prepare('PRAGMA table_info(assistant_watch_occurrences)').all() as Array<{ name: string }>)
          .map(col => col.name),
      );
      const hasUsageState = existingOccCols.has('usage_state');
      const usageStateExpr = hasUsageState ? 'usage_state' : "'pending'";
      const usageDayExpr = existingOccCols.has('usage_day') ? 'usage_day' : 'NULL';
      const usageTzExpr = existingOccCols.has('usage_timezone') ? 'usage_timezone' : 'NULL';
      const runtimeSessionExpr = existingOccCols.has('runtime_session_id') ? 'runtime_session_id' : 'NULL';
      const runtimeTurnExpr = existingOccCols.has('runtime_turn_id') ? 'runtime_turn_id' : 'NULL';
      needBackfillUsageState = !hasUsageState;
      db.exec(`
        DROP TABLE IF EXISTS assistant_watch_occurrences_v2;
        CREATE TABLE assistant_watch_occurrences_v2 (
          occurrence_key TEXT PRIMARY KEY,
          watch_id TEXT NOT NULL,
          watch_revision INTEGER NOT NULL,
          scheduled_for TEXT NOT NULL,
          phase TEXT NOT NULL CHECK(phase IN ('claimed','evaluated','usage_recorded','settled','abandoned')),
          usage_state TEXT NOT NULL DEFAULT 'pending' CHECK(usage_state IN ('pending','recorded','waived')),
          usage_day TEXT,
          usage_timezone TEXT,
          probe_attempts INTEGER NOT NULL DEFAULT 0,
          observed_at TEXT,
          outcome_json TEXT,
          usage_json TEXT,
          runtime_session_id TEXT,
          runtime_turn_id TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO assistant_watch_occurrences_v2(
          occurrence_key, watch_id, watch_revision, scheduled_for, phase,
          usage_state, usage_day, usage_timezone,
          probe_attempts, observed_at, outcome_json, usage_json,
          runtime_session_id, runtime_turn_id, last_error, created_at, updated_at
        )
        SELECT
          occurrence_key, watch_id, watch_revision, scheduled_for, phase,
          ${usageStateExpr}, ${usageDayExpr}, ${usageTzExpr},
          probe_attempts, observed_at, outcome_json, usage_json,
          ${runtimeSessionExpr}, ${runtimeTurnExpr}, last_error, created_at, updated_at
        FROM assistant_watch_occurrences;
        DROP TABLE assistant_watch_occurrences;
        ALTER TABLE assistant_watch_occurrences_v2 RENAME TO assistant_watch_occurrences;
        CREATE INDEX IF NOT EXISTS assistant_watch_occurrences_watch
          ON assistant_watch_occurrences(watch_id, watch_revision, phase);
      `);
    } else if (occTableMeta) {
      const existingOccCols = new Set(
        (db.prepare('PRAGMA table_info(assistant_watch_occurrences)').all() as Array<{ name: string }>)
          .map(col => col.name),
      );
      if (!existingOccCols.has('usage_state')) needBackfillUsageState = true;
      addMissingColumns(db, 'assistant_watch_occurrences', {
        runtime_session_id: 'TEXT',
        runtime_turn_id: 'TEXT',
        usage_state: "TEXT NOT NULL DEFAULT 'pending'",
        usage_day: 'TEXT',
        usage_timezone: 'TEXT',
      });
    }
    if (occTableMeta) {
      // L04：无条件幂等从 outcome_json.evidence / usage_json 回填缺失的轮次绑定与统计日，兼容 5b93460 旧库及中间已迁移库。
      db.exec(`
        UPDATE assistant_watch_occurrences
        SET runtime_session_id = COALESCE(
              runtime_session_id,
              NULLIF(TRIM(CAST(json_extract(outcome_json, '$.evidence.sessionId') AS TEXT)), '')
            ),
            runtime_turn_id = COALESCE(
              runtime_turn_id,
              NULLIF(TRIM(CAST(json_extract(outcome_json, '$.evidence.turnId') AS TEXT)), '')
            )
        WHERE outcome_json IS NOT NULL
          AND json_valid(outcome_json)
          AND (runtime_session_id IS NULL OR runtime_turn_id IS NULL)
          AND (
            NULLIF(TRIM(CAST(json_extract(outcome_json, '$.evidence.sessionId') AS TEXT)), '') IS NOT NULL
            OR NULLIF(TRIM(CAST(json_extract(outcome_json, '$.evidence.turnId') AS TEXT)), '') IS NOT NULL
          )
      `);
      db.exec(`
        UPDATE assistant_watch_occurrences
        SET usage_day = COALESCE(
              usage_day,
              NULLIF(TRIM(CAST(json_extract(usage_json, '$._usageDay') AS TEXT)), '')
            ),
            usage_timezone = COALESCE(
              usage_timezone,
              NULLIF(TRIM(CAST(json_extract(usage_json, '$._usageTimezone') AS TEXT)), '')
            )
        WHERE usage_json IS NOT NULL
          AND json_valid(usage_json)
          AND (usage_day IS NULL OR usage_timezone IS NULL)
      `);
      db.exec(`
        UPDATE assistant_watch_occurrences
        SET usage_state = 'recorded'
        WHERE usage_state = 'pending'
          AND EXISTS (
            SELECT 1 FROM assistant_usage_turns u
            WHERE u.turn_id = assistant_watch_occurrences.occurrence_key
               OR (
                 assistant_watch_occurrences.runtime_turn_id IS NOT NULL
                 AND u.turn_id = assistant_watch_occurrences.runtime_turn_id
                 AND (
                   assistant_watch_occurrences.runtime_session_id IS NULL
                   OR u.session_id = assistant_watch_occurrences.runtime_session_id
                 )
               )
          )
      `);
    }
    if (occTableMeta && needBackfillUsageState) {
      // 存量回填：此时含 evidence.turnId 的行已回填 runtime_turn_id，仅对无运行时轮次的历史终态行标为 recorded，未到账轮次保守保留 pending。
      db.exec(`
        UPDATE assistant_watch_occurrences
        SET usage_state = 'recorded'
        WHERE usage_state = 'pending'
          AND phase IN ('usage_recorded', 'settled', 'abandoned')
          AND runtime_turn_id IS NULL
      `);
    }
    if (occTableMeta) {
      db.exec(`CREATE INDEX IF NOT EXISTS assistant_watch_occurrences_runtime
        ON assistant_watch_occurrences(runtime_session_id, runtime_turn_id)
        WHERE runtime_turn_id IS NOT NULL`);
      db.exec(`CREATE INDEX IF NOT EXISTS assistant_watch_occurrences_pending_usage
        ON assistant_watch_occurrences(usage_state, usage_day)
        WHERE usage_state = 'pending'`);
    }
    addMissingColumns(db, 'turn_input_operations', { channel: "TEXT NOT NULL DEFAULT ''", acknowledged_at: 'TEXT' });
    // 旧 execution_runs/outbox 兼容性与 V2.1 切库已在 schema 执行前完成。
    if (upgradeQueueWorkflowCount) {
      db.exec(`UPDATE session_queues SET workflow_count = CASE
        WHEN item_count > 0 AND json_valid(items_json)
        THEN (SELECT count(*) FROM json_each(items_json) WHERE json_extract(value, '$.kind')='workflow')
        ELSE 0 END`);
    }
    addMissingColumns(db, 'file_moves', { linked_to: 'TEXT' });
    addMissingColumns(db, 'version_cleanup', { trigger: "TEXT NOT NULL DEFAULT 'manual'" });
    addMissingColumns(db, 'version_schedule', {
      mode: "TEXT NOT NULL DEFAULT 'interval'", daily_time: "TEXT NOT NULL DEFAULT '03:00'",
      time_zone: "TEXT NOT NULL DEFAULT ''", retry_count: 'INTEGER NOT NULL DEFAULT 0',
      retry_scheduled_for: 'TEXT',
    });
    addMissingColumns(db, 'version_schedule_history', {
      retry_attempt: 'INTEGER NOT NULL DEFAULT 0', next_retry_at: 'TEXT',
    });
    addMissingColumns(db, 'storage_retention_history', {
      scheduled_for: 'TEXT', catch_up: 'INTEGER NOT NULL DEFAULT 0',
      missed_count: 'INTEGER NOT NULL DEFAULT 0', retry_attempt: 'INTEGER NOT NULL DEFAULT 0',
      next_retry_at: 'TEXT', failed_entries: 'INTEGER NOT NULL DEFAULT 0',
      items_json: "TEXT NOT NULL DEFAULT '[]'",
    });
    db.prepare(`INSERT OR IGNORE INTO version_schedule(id,enabled,mode,interval_hours,daily_time,time_zone,quota_only,notify)
      VALUES(1,0,'interval',24,'03:00','',0,1)`).run();
    db.prepare("UPDATE mcp_servers SET updated_at=? WHERE updated_at=''").run(now);
    db.prepare(`INSERT OR IGNORE INTO workspaces(id,name,kind,root_path,last_opened_at,sort_order)
      VALUES (?, '个人助手空间', 'personal', NULL, ?, 0)`).run(PERSONAL_WORKSPACE_ID, now);
    const plugin = db.prepare(
      "INSERT OR IGNORE INTO plugins(id,name,version,source,description,enabled,status,updated_at) VALUES (?,?,'0.1.0','builtin',?,1,'ready',?)",
    );
    for (const [id, name, description] of plugins) plugin.run(id, name, description, now);
    const skill = db.prepare("INSERT OR IGNORE INTO skills(id,plugin_id,source,scene,name,content_md,enabled) VALUES (?,?,'builtin',?,?,?,1)");
    for (const values of skills) skill.run(...values);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
