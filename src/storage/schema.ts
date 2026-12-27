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
  CREATE TABLE IF NOT EXISTS session_queues (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, paused TEXT, item_count INTEGER NOT NULL, workflow_count INTEGER NOT NULL DEFAULT 0,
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
    reverted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(session_id, turn_id)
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
    summary TEXT,
    error_message TEXT,
    files_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    merged_at TEXT,
    draft_json TEXT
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

  -- 项目守护 Bot 与任务卡控制层。这里只保存业务元数据和权威实体引用，
  -- 日志、审批、工件与 Token 仍分别使用既有的 events / permission_gate / task_usage。
  CREATE TABLE IF NOT EXISTS bot_profiles (
    id TEXT PRIMARY KEY,
    bot_kind TEXT NOT NULL DEFAULT 'project' CHECK(bot_kind IN ('project','personal')),
    name TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT '',
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    authorized_workspace_ids_json TEXT NOT NULL DEFAULT '[]',
    preferred_harness_id TEXT NOT NULL DEFAULT 'creaone-native',
    provider_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    model_source TEXT NOT NULL DEFAULT 'default',
    reasoning TEXT NOT NULL DEFAULT 'auto',
    skill_ids_json TEXT NOT NULL DEFAULT '[]',
    collaboration_mode TEXT NOT NULL DEFAULT 'auto',
    allowed_harnesses_json TEXT NOT NULL DEFAULT '[]',
    max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK(max_concurrency BETWEEN 1 AND 16),
    permission_cap TEXT NOT NULL DEFAULT 'read_only' CHECK(permission_cap IN ('read_only','standard')),
    auto_create_task_cards INTEGER NOT NULL DEFAULT 0,
    tool_policy_id TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    daily_token_budget INTEGER,
    daily_call_budget INTEGER,
    daily_duration_ms_budget INTEGER,
    daily_cost_budget_usd REAL,
    budget_exceeded_action TEXT NOT NULL DEFAULT 'block_new',
    enabled INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_profiles_workspace ON bot_profiles(workspace_id, archived_at, updated_at DESC);

  CREATE TABLE IF NOT EXISTS bot_sessions (
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('home','task','run','extra','roundtable')),
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    profile_revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(bot_id, session_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS bot_sessions_one_home ON bot_sessions(bot_id) WHERE kind='home';
  CREATE INDEX IF NOT EXISTS bot_sessions_session ON bot_sessions(session_id);
  CREATE INDEX IF NOT EXISTS bot_sessions_workspace ON bot_sessions(workspace_id, bot_id);

  CREATE TABLE IF NOT EXISTS bot_memories (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('rule','fact','experience','ephemeral')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    source_session_id TEXT,
    source_turn_id TEXT,
    source_task_id TEXT,
    source_commit TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    pinned INTEGER NOT NULL DEFAULT 0,
    obsolete INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_memories_bucket ON bot_memories(bot_id, workspace_id, kind, obsolete, enabled, pinned, updated_at DESC);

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

  CREATE TABLE IF NOT EXISTS bot_schedules (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
    job_kind TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    prompt TEXT NOT NULL,
    template TEXT NOT NULL DEFAULT '',
    target_ref TEXT NOT NULL DEFAULT '',
    fetch_before_run INTEGER NOT NULL DEFAULT 0,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    delivery_mode TEXT NOT NULL DEFAULT 'run_record',
    origin_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    notify_policy TEXT NOT NULL DEFAULT 'always',
    timezone TEXT NOT NULL,
    catch_up_policy TEXT NOT NULL DEFAULT 'latest',
    normalized_rule_json TEXT NOT NULL,
    next_due_at TEXT,
    last_successful_cursor TEXT,
    cursor_generation INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_schedules_due ON bot_schedules(enabled, next_due_at);

  CREATE TABLE IF NOT EXISTS execution_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
    bot_id TEXT REFERENCES bot_profiles(id) ON DELETE SET NULL,
    schedule_id TEXT REFERENCES bot_schedules(id) ON DELETE SET NULL,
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
  CREATE UNIQUE INDEX IF NOT EXISTS execution_runs_one_active_schedule ON execution_runs(schedule_id)
    WHERE schedule_id IS NOT NULL AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign');
  CREATE UNIQUE INDEX IF NOT EXISTS execution_runs_schedule_slot ON execution_runs(schedule_id, scheduled_for)
    WHERE schedule_id IS NOT NULL AND scheduled_for IS NOT NULL;
  CREATE INDEX IF NOT EXISTS execution_runs_task ON execution_runs(task_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS execution_runs_bot ON execution_runs(bot_id, created_at DESC);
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

  CREATE TABLE IF NOT EXISTS bot_consultations (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
    caller_bot_id TEXT REFERENCES bot_profiles(id) ON DELETE SET NULL,
    source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    answer TEXT,
    provider_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    error TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_consultations_bot ON bot_consultations(bot_id, created_at DESC);

  -- 只保留执行用量数字，不保存消息正文；按 Bot 本地日汇总，金额来源不明时保持 NULL。
  CREATE TABLE IF NOT EXISTS bot_usage_turns (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
    usage_day TEXT NOT NULL,
    usage_timezone TEXT NOT NULL DEFAULT 'UTC',
    usage_json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(session_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS bot_usage_turns_daily ON bot_usage_turns(bot_id, usage_day);

  -- 跨引擎多 Bot 圆桌讨论（兼容未来共享目标白板演进，不改变既有会话与任务表语义）。
  CREATE TABLE IF NOT EXISTS bot_roundtables (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'deep' CHECK(mode IN ('deep','light')),
    planned_rounds INTEGER NOT NULL DEFAULT 2 CHECK(planned_rounds BETWEEN 1 AND 3),
    host_bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
    fallback_provider_id TEXT NOT NULL DEFAULT '',
    fallback_model_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'idle'
      CHECK(status IN ('idle','proposing','reviewing','synthesizing','paused','stopped','interrupted','budget_exhausted','completed','failed')),
    archived_at TEXT,
    max_concurrency INTEGER NOT NULL DEFAULT 3 CHECK(max_concurrency BETWEEN 1 AND 5),
    member_timeout_ms INTEGER NOT NULL DEFAULT 180000,
    token_budget INTEGER,
    synthesis_token_reserve INTEGER NOT NULL DEFAULT 8000,
    call_budget INTEGER NOT NULL DEFAULT 24,
    synthesis_call_reserve INTEGER NOT NULL DEFAULT 1,
    goal_task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
    latest_artifact_id TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_roundtables_ws ON bot_roundtables(workspace_id, archived_at, updated_at DESC);

  CREATE TABLE IF NOT EXISTS bot_roundtable_members (
    roundtable_id TEXT NOT NULL REFERENCES bot_roundtables(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
    role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('host','member')),
    member_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    isolated_state_dir TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    added_at TEXT NOT NULL,
    removed_at TEXT,
    PRIMARY KEY(roundtable_id, bot_id)
  );
  CREATE INDEX IF NOT EXISTS bot_roundtable_members_session ON bot_roundtable_members(member_session_id);

  CREATE TABLE IF NOT EXISTS bot_roundtable_rounds (
    id TEXT PRIMARY KEY,
    roundtable_id TEXT NOT NULL REFERENCES bot_roundtables(id) ON DELETE CASCADE,
    round_index INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'full' CHECK(kind IN ('full','mention')),
    stage TEXT NOT NULL DEFAULT 'proposing'
      CHECK(stage IN ('proposing','reviewing','synthesizing','paused','completed','stopped','interrupted','budget_exhausted','failed')),
    paused_from_stage TEXT CHECK(paused_from_stage IN ('proposing','reviewing','synthesizing')),
    review_pass INTEGER NOT NULL DEFAULT 0,
    planned_review_passes INTEGER NOT NULL DEFAULT 1,
    host_bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
    user_prompt TEXT NOT NULL,
    target_bot_id TEXT,
    confirmed_decisions_json TEXT NOT NULL DEFAULT '[]',
    dispute_digest_json TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    UNIQUE(roundtable_id, round_index)
  );

  CREATE TABLE IF NOT EXISTS bot_roundtable_turns (
    id TEXT PRIMARY KEY,
    roundtable_id TEXT NOT NULL REFERENCES bot_roundtables(id) ON DELETE CASCADE,
    round_id TEXT NOT NULL REFERENCES bot_roundtable_rounds(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
    member_session_id TEXT NOT NULL REFERENCES sessions(id),
    stage TEXT NOT NULL CHECK(stage IN ('proposing','reviewing','synthesizing','mention')),
    review_pass INTEGER NOT NULL DEFAULT 0,
    attempt INTEGER NOT NULL DEFAULT 1,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','timed_out','skipped','cancelled','interrupted')),
    execution_mode TEXT NOT NULL CHECK(execution_mode IN ('deep_harness','light_consult')),
    harness_id TEXT NOT NULL,
    provider_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    external_session_id TEXT,
    session_turn_id TEXT,
    content_markdown TEXT NOT NULL DEFAULT '',
    summary_text TEXT NOT NULL DEFAULT '',
    error_message TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_roundtable_turns_round ON bot_roundtable_turns(round_id, stage, review_pass, created_at);

  CREATE TABLE IF NOT EXISTS bot_roundtable_artifacts (
    id TEXT PRIMARY KEY,
    roundtable_id TEXT NOT NULL REFERENCES bot_roundtables(id) ON DELETE CASCADE,
    round_id TEXT NOT NULL REFERENCES bot_roundtable_rounds(id) ON DELETE CASCADE,
    source_turn_id TEXT NOT NULL REFERENCES bot_roundtable_turns(id),
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    consensus_json TEXT NOT NULL DEFAULT '[]',
    dissents_json TEXT NOT NULL DEFAULT '[]',
    acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
    confirmed_by_user INTEGER NOT NULL DEFAULT 0,
    linked_task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL,
    supersedes_id TEXT REFERENCES bot_roundtable_artifacts(id),
    created_at TEXT NOT NULL,
    UNIQUE(roundtable_id, version)
  );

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
  ['coding-checklist', 'coding-essentials', 'coding', '代码变更检查', '逐项核对改动范围、兼容性、错误处理和测试结果。'],
  ['office-report', 'office-suite', 'office', '工作报告', '先整理事实与数据，再输出工作进展、问题和下一步计划。'],
  ['review-checklist', 'review-triage-kit', 'review', '需求评审', '核对范围、约束、异常流程和验收标准，标明待确认项。'],
  ['triage-checklist', 'review-triage-kit', 'triage', '问题排查', '记录现象和环境，按证据验证假设，再给出结论。'],
  ['browser-notes', 'work-browser', 'office', '网页资料整理', '整理用户提供的网页资料，保留出处并区分事实与推断。'],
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

export function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA journal_size_limit=8388608; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
  try {
    const queueColumns = db.prepare('PRAGMA table_info(session_queues)').all();
    const upgradeQueueWorkflowCount = queueColumns.length > 0 &&
      !queueColumns.some(column => column.name === 'workflow_count');
    const upgradeCache = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_cache'").get();
    const upgradeSearch = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='log_search'").get();
    const upgradeFiles = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_checkpoint_pending'").get();
    db.exec(schema);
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
    addMissingColumns(db, 'session_queues', { workflow_count: 'INTEGER NOT NULL DEFAULT 0' });
    addMissingColumns(db, 'turn_input_operations', { channel: "TEXT NOT NULL DEFAULT ''", acknowledged_at: 'TEXT' });
    // 兼容旧版 execution_runs：先补列再建索引，避免老库执行 schema 时报缺列。
    addMissingColumns(db, 'execution_runs', {
      queue_item_id: 'TEXT', stop_requested_at: 'TEXT',
      schedule_target_ref: 'TEXT', schedule_cursor_generation: 'INTEGER NOT NULL DEFAULT 0',
    });
    addMissingColumns(db, 'execution_outbox', {
      delivery_kind: "TEXT NOT NULL DEFAULT 'execution'",
      next_attempt_at: 'TEXT',
    });
    addMissingColumns(db, 'bot_profiles', {
      bot_kind: "TEXT NOT NULL DEFAULT 'project'",
      authorized_workspace_ids_json: "TEXT NOT NULL DEFAULT '[]'",
      timezone: "TEXT NOT NULL DEFAULT 'UTC'",
      daily_token_budget: 'INTEGER',
      daily_call_budget: 'INTEGER',
      daily_duration_ms_budget: 'INTEGER',
      daily_cost_budget_usd: 'REAL',
      budget_exceeded_action: "TEXT NOT NULL DEFAULT 'block_new'",
    });
    addMissingColumns(db, 'bot_memories', {
      archived_at: 'TEXT',
      last_used_at: 'TEXT',
    });
    addMissingColumns(db, 'bot_schedules', {
      cursor_generation: 'INTEGER NOT NULL DEFAULT 0',
      workspace_id: 'TEXT',
      delivery_mode: "TEXT NOT NULL DEFAULT 'run_record'",
      origin_session_id: 'TEXT',
      notify_policy: "TEXT NOT NULL DEFAULT 'always'",
    });
    // 老库平滑升级：扩展 bot_sessions.kind 约束加入 'roundtable'，避免已有库插入圆桌成员会话失败。
    const botSessionsDef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bot_sessions'").get() as { sql?: string } | undefined;
    if (botSessionsDef?.sql && !botSessionsDef.sql.includes("'roundtable'")) {
      db.exec(`
        ALTER TABLE bot_sessions RENAME TO bot_sessions_legacy;
        CREATE TABLE bot_sessions (
          bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind IN ('home','task','run','extra','roundtable')),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          profile_revision INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY(bot_id, session_id)
        );
        INSERT INTO bot_sessions(bot_id, session_id, kind, workspace_id, profile_revision, created_at)
          SELECT bot_id, session_id, kind, workspace_id, profile_revision, created_at FROM bot_sessions_legacy;
        DROP TABLE bot_sessions_legacy;
        CREATE UNIQUE INDEX IF NOT EXISTS bot_sessions_one_home ON bot_sessions(bot_id) WHERE kind='home';
        CREATE INDEX IF NOT EXISTS bot_sessions_session ON bot_sessions(session_id);
        CREATE INDEX IF NOT EXISTS bot_sessions_workspace ON bot_sessions(workspace_id, bot_id);
      `);
    }
    db.exec(`UPDATE bot_schedules SET workspace_id=(
      SELECT workspace_id FROM bot_profiles WHERE bot_profiles.id=bot_schedules.bot_id
    ) WHERE workspace_id IS NULL`);
    // Bot 定时计划：旧枚举 manual 收敛为 single；空字符串游标代表从未建立基准，恢复为 NULL。
    db.exec("UPDATE bot_profiles SET collaboration_mode='single' WHERE collaboration_mode='manual'");
    db.exec("UPDATE bot_schedules SET last_successful_cursor=NULL WHERE last_successful_cursor=''");
    db.exec(`CREATE INDEX IF NOT EXISTS execution_runs_queue_item ON execution_runs(queue_item_id) WHERE queue_item_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS execution_runs_one_active_schedule ON execution_runs(schedule_id)
        WHERE schedule_id IS NOT NULL AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign');`);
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
