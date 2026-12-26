// Append-only: never reorder or edit shipped statements (bb.storage.migrate hashes them).
// Dimension columns are NOT NULL DEFAULT '' / 0 so composite primary keys never hold NULL.
const rollupTokens = `
  calls INTEGER NOT NULL DEFAULT 0,
  fresh_in INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write_short INTEGER NOT NULL DEFAULT 0,
  cache_write_long INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  reasoning INTEGER NOT NULL DEFAULT 0`;

const rawColumns = `
  key TEXT NOT NULL PRIMARY KEY,
  ts INTEGER NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT 'unknown',
  tier TEXT NOT NULL DEFAULT 'standard',
  tier_raw TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  band INTEGER NOT NULL DEFAULT 0,
  conv TEXT NOT NULL DEFAULT '',
  fresh_in INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write_short INTEGER NOT NULL DEFAULT 0,
  cache_write_long INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  reasoning INTEGER NOT NULL DEFAULT 0,
  turn_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  flags INTEGER NOT NULL DEFAULT 0`;

export const MIGRATIONS: string[] = [
  `CREATE TABLE usage_raw (${rawColumns}) STRICT`,
  `CREATE INDEX usage_raw_ts ON usage_raw(ts)`,
  `CREATE INDEX usage_raw_thread_ts ON usage_raw(thread_id, ts)`,

  `CREATE TABLE usage_hourly (
  hour INTEGER NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT 'unknown',
  tier TEXT NOT NULL DEFAULT 'standard',
  band INTEGER NOT NULL DEFAULT 0,
  project_id TEXT NOT NULL DEFAULT '',
  thread_id TEXT NOT NULL DEFAULT '',${rollupTokens},
  PRIMARY KEY (hour, provider, model, tier, band, project_id, thread_id)
) STRICT`,
  `CREATE INDEX usage_hourly_hour ON usage_hourly(hour)`,
  `CREATE INDEX usage_hourly_thread ON usage_hourly(thread_id)`,

  `CREATE TABLE thread_tokens (
  thread_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT 'unknown',
  tier TEXT NOT NULL DEFAULT 'standard',
  band INTEGER NOT NULL DEFAULT 0,${rollupTokens},
  first_ts INTEGER NOT NULL DEFAULT 0,
  last_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, provider, model, tier, band)
) STRICT`,
  `CREATE TABLE thread_cov (
  thread_id TEXT NOT NULL PRIMARY KEY,
  complete INTEGER NOT NULL DEFAULT 0,
  partial INTEGER NOT NULL DEFAULT 0
) STRICT`,

  `CREATE TABLE threads (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  parent_id TEXT NOT NULL DEFAULT '',
  lifecycle_owner_id TEXT NOT NULL DEFAULT '',
  source_thread_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER NOT NULL DEFAULT 0
) STRICT`,
  `CREATE INDEX threads_parent ON threads(parent_id)`,
  `CREATE INDEX threads_lifecycle_owner ON threads(lifecycle_owner_id)`,

  `CREATE TABLE provider_session (
  provider_thread_id TEXT NOT NULL PRIMARY KEY,
  thread_id TEXT NOT NULL
) STRICT`,

  `CREATE TABLE turns (
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT '',
  compaction_only INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, turn_id)
) STRICT`,
  `CREATE TABLE requests (
  request_id TEXT NOT NULL PRIMARY KEY,
  thread_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
) STRICT`,
  `CREATE TABLE context_last (
  thread_id TEXT NOT NULL PRIMARY KEY,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL DEFAULT 0
) STRICT`,

  `CREATE TABLE compactions (
  id TEXT NOT NULL PRIMARY KEY,
  thread_id TEXT NOT NULL DEFAULT '',
  turn_id TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  before_tokens INTEGER NOT NULL DEFAULT 0,
  after_tokens INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT '',
  ttl_ms INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT 'bb',
  own_cost_known INTEGER NOT NULL DEFAULT 0
) STRICT`,
  `CREATE INDEX compactions_thread_at ON compactions(thread_id, at)`,
  `CREATE TABLE compaction_effect (
  compaction_id TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'standard',
  band INTEGER NOT NULL DEFAULT 0,
  calls_hit INTEGER NOT NULL DEFAULT 0,
  calls_miss INTEGER NOT NULL DEFAULT 0,
  calls_cross INTEGER NOT NULL DEFAULT 0,
  first_gap_hit INTEGER NOT NULL DEFAULT 0,
  overhead_fresh_in INTEGER NOT NULL DEFAULT 0,
  overhead_cache_read INTEGER NOT NULL DEFAULT 0,
  overhead_cache_write INTEGER NOT NULL DEFAULT 0,
  overhead_output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (compaction_id, model, tier, band)
) STRICT`,

  `CREATE TABLE file_cursor (
  path TEXT NOT NULL PRIMARY KEY,
  inode INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  "offset" INTEGER NOT NULL DEFAULT 0,
  head_hash TEXT NOT NULL DEFAULT '',
  watermark_ts INTEGER NOT NULL DEFAULT 0,
  thread_id TEXT NOT NULL DEFAULT '',
  root_session TEXT NOT NULL DEFAULT ''
) STRICT`,
  `CREATE TABLE codex_index (
  rollout_path TEXT NOT NULL PRIMARY KEY,
  id TEXT NOT NULL DEFAULT '',
  root_session TEXT NOT NULL DEFAULT '',
  parent_id TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL DEFAULT 0
) STRICT`,
  `CREATE TABLE ext_cursor (
  source TEXT NOT NULL PRIMARY KEY,
  cursor TEXT NOT NULL DEFAULT ''
) STRICT`,
  `CREATE TABLE ext_pending (
  id TEXT NOT NULL PRIMARY KEY,
  source TEXT NOT NULL DEFAULT '',
  entry TEXT NOT NULL DEFAULT '{}',
  at INTEGER NOT NULL
) STRICT`,

  `CREATE TABLE thread_source (
  thread_id TEXT NOT NULL PRIMARY KEY,
  source TEXT NOT NULL DEFAULT '',
  since_ts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'ok'
) STRICT`,
  `CREATE TABLE source_interval (
  thread_id TEXT NOT NULL,
  from_ts INTEGER NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (thread_id, from_ts)
) STRICT`,
  `CREATE TABLE bb_candidate (${rawColumns}) STRICT`,
  `CREATE TABLE bb_cursor (
  thread_id TEXT NOT NULL PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0
) STRICT`,
  `CREATE TABLE bb_counter (
  thread_id TEXT NOT NULL,
  provider_thread_id TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  prev_total TEXT NOT NULL DEFAULT 'null',
  PRIMARY KEY (thread_id, provider_thread_id, scope)
) STRICT`,

  `CREATE TABLE cursor (
  name TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL DEFAULT 'null'
) STRICT`,

  // WP3: Codex turn_id → model/tier, kept so a later read of a file can price records whose turn_context came earlier.
  `CREATE TABLE codex_turn_context (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, model TEXT NOT NULL, tier TEXT NOT NULL, PRIMARY KEY (session_id, turn_id)) STRICT`,
  // WP4: context snapshots, request/turn tier and compaction bookkeeping.
  `CREATE TABLE context_snap(thread_id TEXT NOT NULL,seq INTEGER NOT NULL,used_tokens INTEGER NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(thread_id,seq)) STRICT`,
  `ALTER TABLE requests ADD COLUMN compact INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE requests ADD COLUMN tier_raw TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE turns ADD COLUMN request_id TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE turns ADD COLUMN tier_raw TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE turns ADD COLUMN reported_usage INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE compactions ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE compactions ADD COLUMN before_known INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE compactions ADD COLUMN after_known INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE compactions ADD COLUMN expired INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE compaction_seen(key TEXT NOT NULL PRIMARY KEY,at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE source_status(source TEXT PRIMARY KEY, last_ingest_at INTEGER, rows INTEGER NOT NULL DEFAULT 0, last_error TEXT, state TEXT NOT NULL DEFAULT 'no-data') STRICT`,
  // WP10: replay existing transcripts for markers without replaying expired usage.
  `CREATE TABLE compaction_file(key TEXT PRIMARY KEY, compaction_id TEXT NOT NULL) STRICT`,
  `CREATE UNIQUE INDEX compaction_file_compaction ON compaction_file(compaction_id)`,
  `ALTER TABLE file_cursor ADD COLUMN compaction_watermark_ts INTEGER NOT NULL DEFAULT 0`,
  `UPDATE file_cursor SET "offset"=0`,
  `DELETE FROM cursor WHERE name LIKE 'file-zstd-complete:%'`,
  `UPDATE compactions SET after_known=0,after_tokens=0,expired=0 WHERE seq>0 AND EXISTS
    (SELECT 1 FROM compactions n WHERE n.thread_id=compactions.thread_id AND n.seq>compactions.seq)
    AND NOT EXISTS (SELECT 1 FROM context_snap s WHERE s.thread_id=compactions.thread_id AND s.seq>compactions.seq
      AND s.seq<(SELECT MIN(n.seq) FROM compactions n WHERE n.thread_id=compactions.thread_id AND n.seq>compactions.seq))`,
  // WP11: dashboard project filters and compaction range scans.
  `CREATE INDEX usage_hourly_project_hour ON usage_hourly(project_id, hour)`,
  `CREATE INDEX compactions_at ON compactions(at)`,
  // Current-context provenance; legacy rows fail closed to assumed TTL.
  `ALTER TABLE usage_raw ADD COLUMN write_split INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE usage_raw ADD COLUMN provider_thread_id TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE bb_candidate ADD COLUMN provider_thread_id TEXT NOT NULL DEFAULT ''`,
  `CREATE TABLE cache_ttl(thread_id TEXT NOT NULL,provider_thread_id TEXT NOT NULL,at INTEGER NOT NULL,ttl_ms INTEGER NOT NULL,PRIMARY KEY(thread_id,provider_thread_id)) STRICT`,
  `CREATE TABLE context_cleared(thread_id TEXT PRIMARY KEY,at INTEGER NOT NULL) STRICT`,
  // Codex writes a compaction's token record before that turn's turn_context; such calls wait here for their model.
  `CREATE INDEX usage_raw_unknown_turn ON usage_raw(turn_id) WHERE model='unknown'`,
  // Long-running session alert: criteria that hold now, episodes with their push outcome, owner waits and the journal.
  `CREATE TABLE alert_latch(thread_id TEXT NOT NULL,criterion TEXT NOT NULL,opened_at INTEGER NOT NULL,run_seq INTEGER NOT NULL DEFAULT 0,value INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(thread_id,criterion)) STRICT`,
  `CREATE TABLE alert_episode(id INTEGER PRIMARY KEY,thread_id TEXT NOT NULL,opened_at INTEGER NOT NULL,closed_at INTEGER NOT NULL DEFAULT 0,delivery TEXT NOT NULL,recipient TEXT NOT NULL DEFAULT '',sent_title TEXT NOT NULL DEFAULT '',sent_body TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',delivered_at INTEGER NOT NULL DEFAULT 0) STRICT`,
  `CREATE INDEX alert_episode_open ON alert_episode(thread_id) WHERE closed_at=0`,
  `CREATE TABLE alert_wait(thread_id TEXT NOT NULL PRIMARY KEY,run_seq INTEGER NOT NULL,waited_ms INTEGER NOT NULL DEFAULT 0,since INTEGER NOT NULL DEFAULT 0) STRICT`,
  `CREATE TABLE alert_log(id INTEGER PRIMARY KEY,episode_id INTEGER NOT NULL,at INTEGER NOT NULL,thread_id TEXT NOT NULL,title TEXT NOT NULL DEFAULT '',criterion TEXT NOT NULL,value INTEGER NOT NULL,threshold INTEGER NOT NULL,in_push INTEGER NOT NULL DEFAULT 0,carried_at INTEGER NOT NULL DEFAULT 0) STRICT`,
  `CREATE INDEX alert_log_at ON alert_log(at)`,
  `CREATE INDEX alert_log_episode ON alert_log(episode_id)`,
  // The long-running session alert was removed, with its journal.
  `DROP TABLE alert_latch`,
  `DROP TABLE alert_episode`,
  `DROP TABLE alert_wait`,
  `DROP TABLE alert_log`,
  // One session's import reads only its own rows; coverage walks turns newest first and stops early.
  `CREATE INDEX provider_session_thread ON provider_session(thread_id)`,
  `CREATE INDEX bb_candidate_thread_key ON bb_candidate(thread_id, key)`,
  `CREATE INDEX turns_coverage ON turns(thread_id, started_at DESC, turn_id) WHERE completed_at>0 AND reported_usage=1`,
];
