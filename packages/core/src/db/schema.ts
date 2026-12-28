import { migrate, initRuntimeSchema } from './migrations.js';
import { initTelemetrySchema, initTrackingSchema, initFactTools, initSummaryIndex, initToolTurnIndex } from './telemetry.js';
import type Database from 'better-sqlite3';

export function initSchema(db: Database.Database): void {
  db.transaction(() => initializeSchema(db))();
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id              TEXT PRIMARY KEY,
      provider        TEXT NOT NULL,
      external_id     TEXT,
      name            TEXT NOT NULL,
      notes           TEXT DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'waiting',
      working_dir     TEXT NOT NULL,
      tags            TEXT DEFAULT '[]',
      pid             INTEGER,
      error           TEXT,
      skip_permissions INTEGER DEFAULT 0,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      last_activity_at TEXT NOT NULL,
      archived_at     TEXT
    );

    CREATE TABLE IF NOT EXISTS terminals (
      id              TEXT PRIMARY KEY,
      session_id      TEXT NOT NULL,
      type            TEXT NOT NULL,
      label           TEXT NOT NULL,
      pid             INTEGER,
      external_id     TEXT,
      skip_permissions INTEGER DEFAULT 0,
      working_dir     TEXT,
      status          TEXT NOT NULL DEFAULT 'waiting',
      created_at      TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE TABLE IF NOT EXISTS agent_schedules (
      id                     TEXT PRIMARY KEY,
      project_id             TEXT NOT NULL,
      name                   TEXT NOT NULL,
      provider               TEXT NOT NULL,
      working_dir            TEXT NOT NULL,
      prompt                 TEXT NOT NULL,
      schedule_kind          TEXT NOT NULL,
      run_at                 TEXT,
      recurrence_rule        TEXT,
      timezone               TEXT NOT NULL,
      enabled                INTEGER NOT NULL DEFAULT 1,
      next_run_at            TEXT,
      default_terminal_label TEXT,
      role_name              TEXT,
      consecutive_failures   INTEGER NOT NULL DEFAULT 0,
      created_at             TEXT NOT NULL,
      updated_at             TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES sessions(id)
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      id                  TEXT PRIMARY KEY,
      schedule_id         TEXT NOT NULL,
      project_id          TEXT NOT NULL,
      terminal_id         TEXT,
      provider            TEXT NOT NULL,
      prompt_snapshot     TEXT NOT NULL,
      status              TEXT NOT NULL,
      started_at          TEXT,
      completed_at        TEXT,
      error               TEXT,
      external_session_id TEXT,
      last_opened_at      TEXT,
      unread_since        TEXT,
      cost_usd            REAL,
      total_tokens        INTEGER,
      input_tokens        INTEGER,
      output_tokens       INTEGER,
      model               TEXT,
      num_turns           INTEGER,
      result_text         TEXT,
      transcript_path     TEXT,
      exit_code           INTEGER,
      attempt             INTEGER NOT NULL DEFAULT 1,
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL,
      FOREIGN KEY (schedule_id) REFERENCES agent_schedules(id),
      FOREIGN KEY (project_id) REFERENCES sessions(id),
      FOREIGN KEY (terminal_id) REFERENCES terminals(id)
    );

    CREATE TABLE IF NOT EXISTS app_state (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS integrations (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      type        TEXT NOT NULL,
      command     TEXT,
      args        TEXT DEFAULT '[]',
      url         TEXT,
      headers     TEXT DEFAULT '{}',
      env         TEXT DEFAULT '{}',
      enabled     INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      device_id   TEXT PRIMARY KEY,
      endpoint    TEXT NOT NULL,
      p256dh      TEXT NOT NULL,
      auth        TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    -- Durable "who sent this turn" tag, keyed by Claude Code's own per-line transcript
    -- uuid. The in-memory echo (structured/manager.ts) carries meta.source only for the
    -- life of the CLI process; once it exits, a re-hydrated chat rebuilds purely from the
    -- on-disk transcript, which has no such field. This table is the durable side-channel
    -- so a resolved uuid can be looked back up on any later disk read.
    CREATE TABLE IF NOT EXISTS message_source (
      terminal_id TEXT NOT NULL,
      uuid        TEXT NOT NULL,
      source      TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (terminal_id, uuid)
    );

    -- Push-subscription watch: a thread registers interest in a peer thread's
    -- status; the watch dispatcher wakes the watcher once the peer's status
    -- matches criteria ('idle' | 'needs_input' | 'error' | 'any'). once = 0
    -- watches stay live (repeating) after firing; once = 1 watches are done
    -- once fired_at is set.
    CREATE TABLE IF NOT EXISTS thread_watches (
      id                  TEXT PRIMARY KEY,
      watcher_terminal_id TEXT NOT NULL,
      target_terminal_id  TEXT NOT NULL,
      criteria            TEXT NOT NULL,
      note                TEXT,
      once                INTEGER NOT NULL DEFAULT 1,
      created_at          TEXT NOT NULL,
      fired_at            TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_thread_watches_target ON thread_watches(target_terminal_id);
    CREATE INDEX IF NOT EXISTS idx_thread_watches_watcher ON thread_watches(watcher_terminal_id);

    -- One lifecycle row per turn, with aggregate projections maintained from
    -- usage_facts by the shared telemetry ledger. backfilled marks a row imported
    -- by the manual history importer, which only writes turns older than
    -- app_state's analytics_tracking_started_at — so imported and measured
    -- rows can never describe the same turn.
    CREATE TABLE IF NOT EXISTS usage_turns (
      id                  TEXT PRIMARY KEY,
      terminal_id         TEXT NOT NULL,
      project_id          TEXT NOT NULL,
      provider            TEXT NOT NULL,
      model               TEXT NOT NULL DEFAULT '',
      role                TEXT NOT NULL DEFAULT '',
      started_at          TEXT NOT NULL,
      ended_at            TEXT,
      outcome             TEXT,
      input_tokens        INTEGER NOT NULL DEFAULT 0,
      output_tokens       INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
      cache_create_tokens INTEGER NOT NULL DEFAULT 0,
      messages            INTEGER NOT NULL DEFAULT 0,
      tool_calls          INTEGER NOT NULL DEFAULT 0,
      backfilled          INTEGER NOT NULL DEFAULT 0,
      -- The per-turn dollar cost the provider itself reported, when one exists.
      -- Only the translator-owned per-turn deltas are ever written here
      -- (OpenCode's ACP cost delta on the acp_turn result footer). 0 means "no
      -- cost was reported", never "it was free" — priced models are valued from
      -- their tokens by analytics/pricing.ts instead.
      cost_usd            REAL NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_usage_turns_started  ON usage_turns(started_at);
    CREATE INDEX IF NOT EXISTS idx_usage_turns_terminal ON usage_turns(terminal_id);
    CREATE INDEX IF NOT EXISTS idx_usage_turns_project  ON usage_turns(project_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_usage_turns_open     ON usage_turns(terminal_id) WHERE ended_at IS NULL;

    -- Per-thread PTY capture state. A PTY thread emits no frames, so its usage is
    -- read from the provider's own transcript at explicit turn boundaries.
    --
    -- Claude uses byte_offset: its transcript carries per-message usage and no
    -- running total, so a turn's usage is the sum of the messages since the last
    -- read. Codex uses the last_total_* columns instead: its transcript carries a
    -- monotonic running total, so a turn's usage is a diff — and a diff needs no
    -- position, which makes Codex immune to the relocation and compaction desync
    -- risks the byte cursor has to defend against.
    --
    -- Both bootstrap from the CURRENT end state at first sight, never from zero.
    -- Starting at zero would attribute a thread's whole history to one turn and
    -- duplicate what the history importer already covers.
    -- A thread stopped by an agent CLI usage limit, waiting for the limit to reset. One row per
    -- thread. wake_at is epoch ms; a weekly pause can be days out, so nothing sleeps on a timer:
    -- a tick compares wake_at to the clock. state: parked (waiting), woken (resume sent, no
    -- finished turn yet; attempts counts these), capped (gave up, told Chat).
    CREATE TABLE IF NOT EXISTS usage_limit_parks (
      terminal_id TEXT PRIMARY KEY,
      provider    TEXT NOT NULL,
      kind        TEXT NOT NULL,
      resets_at   INTEGER,
      wake_at     INTEGER NOT NULL,
      message     TEXT NOT NULL,
      parsed      INTEGER NOT NULL DEFAULT 1,
      attempts    INTEGER NOT NULL DEFAULT 0,
      state       TEXT NOT NULL DEFAULT 'parked',
      parked_at   INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_pty_state (
      terminal_id       TEXT PRIMARY KEY,
      transcript_path   TEXT NOT NULL,
      byte_offset       INTEGER NOT NULL DEFAULT 0,
      last_total_input  INTEGER NOT NULL DEFAULT 0,
      last_total_output INTEGER NOT NULL DEFAULT 0,
      last_total_cached INTEGER NOT NULL DEFAULT 0,
      updated_at        TEXT NOT NULL
    );
  `);

  // Migrations: add columns that may not exist on older databases
  const migrations = [
    { table: 'sessions', column: 'skip_permissions', sql: 'ALTER TABLE sessions ADD COLUMN skip_permissions INTEGER DEFAULT 0' },
    { table: 'sessions', column: 'external_id', sql: 'ALTER TABLE sessions ADD COLUMN external_id TEXT' },
    { table: 'sessions', column: 'error', sql: 'ALTER TABLE sessions ADD COLUMN error TEXT' },
    { table: 'sessions', column: 'last_activity_at', sql: 'ALTER TABLE sessions ADD COLUMN last_activity_at TEXT' },
    { table: 'terminals', column: 'working_dir', sql: 'ALTER TABLE terminals ADD COLUMN working_dir TEXT' },
    { table: 'terminals', column: 'status', sql: "ALTER TABLE terminals ADD COLUMN status TEXT NOT NULL DEFAULT 'waiting'" },
    { table: 'terminals', column: 'config', sql: "ALTER TABLE terminals ADD COLUMN config TEXT DEFAULT '{}'" },
    { table: 'terminals', column: 'archived_at', sql: 'ALTER TABLE terminals ADD COLUMN archived_at TEXT' },
    { table: 'terminals', column: 'sort_order', sql: 'ALTER TABLE terminals ADD COLUMN sort_order INTEGER DEFAULT 0' },
    { table: 'terminals', column: 'last_activity_at', sql: 'ALTER TABLE terminals ADD COLUMN last_activity_at TEXT' },
    { table: 'terminals', column: 'label_source', sql: "ALTER TABLE terminals ADD COLUMN label_source TEXT NOT NULL DEFAULT 'user'" },
    { table: 'sessions', column: 'sort_order', sql: 'ALTER TABLE sessions ADD COLUMN sort_order INTEGER DEFAULT 0' },
    // Provider-reported per-turn cost, added after usage_turns first shipped.
    { table: 'usage_turns', column: 'cost_usd', sql: 'ALTER TABLE usage_turns ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0' },
    // Structured agent-run outcome capture (tokens, cost, model, result, transcript).
    { table: 'agent_runs', column: 'cost_usd', sql: 'ALTER TABLE agent_runs ADD COLUMN cost_usd REAL' },
    { table: 'agent_runs', column: 'total_tokens', sql: 'ALTER TABLE agent_runs ADD COLUMN total_tokens INTEGER' },
    { table: 'agent_runs', column: 'input_tokens', sql: 'ALTER TABLE agent_runs ADD COLUMN input_tokens INTEGER' },
    { table: 'agent_runs', column: 'output_tokens', sql: 'ALTER TABLE agent_runs ADD COLUMN output_tokens INTEGER' },
    { table: 'agent_runs', column: 'model', sql: 'ALTER TABLE agent_runs ADD COLUMN model TEXT' },
    { table: 'agent_runs', column: 'num_turns', sql: 'ALTER TABLE agent_runs ADD COLUMN num_turns INTEGER' },
    { table: 'agent_runs', column: 'result_text', sql: 'ALTER TABLE agent_runs ADD COLUMN result_text TEXT' },
    { table: 'agent_runs', column: 'transcript_path', sql: 'ALTER TABLE agent_runs ADD COLUMN transcript_path TEXT' },
    { table: 'agent_runs', column: 'exit_code', sql: 'ALTER TABLE agent_runs ADD COLUMN exit_code INTEGER' },
    // Role-backed schedules: a schedule may be materialized from a role.md definition
    // (role_name set) rather than created ad-hoc (role_name null). consecutive_failures
    // tracks the auto-disable-after-2-failed-nights rule; attempt distinguishes a retry
    // run from its original fire.
    { table: 'agent_schedules', column: 'role_name', sql: 'ALTER TABLE agent_schedules ADD COLUMN role_name TEXT' },
    { table: 'agent_schedules', column: 'consecutive_failures', sql: 'ALTER TABLE agent_schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0' },
    { table: 'agent_runs', column: 'attempt', sql: 'ALTER TABLE agent_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1' },
  ];

  migrate(db, '001-legacy-columns', () => {
    for (const m of migrations) {
      const cols = db.pragma(`table_info(${m.table})`) as { name: string }[];
      if (!cols.find(c => c.name === m.column)) {
        db.exec(m.sql);
      }
    }
  });
  migrate(db, '002-telemetry-ledger', () => initTelemetrySchema(db));
  migrate(db, '003-first-prompt-naming', () => db.exec(`CREATE TABLE IF NOT EXISTS thread_naming_prompts (
    terminal_id TEXT PRIMARY KEY REFERENCES terminals(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL
  )`));
  migrate(db, '004-lifecycle-runtime', () => initRuntimeSchema(db));
  // Overseer structured recap (spec 2026-10-05): the message log and the decision ledger.
  // A migrate() step, not the legacy column list above, so it reaches existing databases too.
  migrate(db, '005-coordinator-messages-and-ledger', () => db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      terminal_id TEXT NOT NULL,
      sent_at     TEXT NOT NULL,
      source      TEXT NOT NULL,
      text        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coordinator_messages_terminal ON coordinator_messages(terminal_id, sent_at);
    CREATE TABLE IF NOT EXISTS ledger_items (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id       TEXT NOT NULL,
      seq              INTEGER NOT NULL,
      kind             TEXT NOT NULL,
      text             TEXT NOT NULL,
      author           TEXT NOT NULL,
      recommendation   TEXT,
      options          TEXT,
      blocks           TEXT,
      mission          TEXT,
      status           TEXT NOT NULL DEFAULT 'open',
      quote            TEXT,
      quote_message_id INTEGER,
      quote_at         TEXT,
      reading          TEXT,
      reason           TEXT,
      supersedes       INTEGER,
      origin           TEXT NOT NULL DEFAULT 'live',
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL,
      UNIQUE (session_id, seq)
    );
    CREATE TRIGGER IF NOT EXISTS ledger_items_text_immutable
      BEFORE UPDATE OF text ON ledger_items
      WHEN NEW.text IS NOT OLD.text
      BEGIN SELECT RAISE(ABORT, 'ledger item text never changes'); END;
  `));
  // Overseer decision cards (spec 2026-10-06, Unit 1): the card fields, the agent link, the
  // overseer's own choice and the project-rule flag. `sent_at` (when the item first reached the
  // user) and `decided_at` (when the overseer decided it) carry the "new since the last recap",
  // "oldest" and 7-day count rules; every #62 row was sent to the user when it was created.
  migrate(db, '006-ledger-decision-cards', () => db.exec(`
    ALTER TABLE ledger_items ADD COLUMN context TEXT;
    ALTER TABLE ledger_items ADD COLUMN recommendation_why TEXT;
    ALTER TABLE ledger_items ADD COLUMN default_text TEXT;
    ALTER TABLE ledger_items ADD COLUMN source_kind TEXT;
    ALTER TABLE ledger_items ADD COLUMN source_ref TEXT;
    ALTER TABLE ledger_items ADD COLUMN source_section TEXT;
    ALTER TABLE ledger_items ADD COLUMN source_id TEXT;
    ALTER TABLE ledger_items ADD COLUMN overseer_note TEXT;
    ALTER TABLE ledger_items ADD COLUMN on_default_since TEXT;
    ALTER TABLE ledger_items ADD COLUMN agent_terminal_id TEXT;
    ALTER TABLE ledger_items ADD COLUMN agent_decision_id TEXT;
    ALTER TABLE ledger_items ADD COLUMN decided_choice TEXT;
    ALTER TABLE ledger_items ADD COLUMN decided_at TEXT;
    ALTER TABLE ledger_items ADD COLUMN policy INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ledger_items ADD COLUMN sent_at TEXT;
    UPDATE ledger_items SET sent_at = created_at WHERE sent_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_ledger_items_agent ON ledger_items(session_id, agent_terminal_id, agent_decision_id);
  `));
  // Overseer ledger titles (spec 2026-10-09, Unit 1): a short label the overseer writes. Rows that
  // exist keep NULL; they show their question until the overseer gives them a title.
  migrate(db, '007-ledger-title', () => db.exec('ALTER TABLE ledger_items ADD COLUMN title TEXT;'));
  // Endless Chat (spec 2026-10-13, section 3): the append-only log, the summary tree, the
  // saved views, and an FTS5 index for the human's memory search. Triggers make both logs
  // append-only; the FTS index follows inserts through a trigger (external content table).
  migrate(db, '008-endless-chat', () => db.exec(`
    CREATE TABLE IF NOT EXISTS endless_messages (
      i          INTEGER PRIMARY KEY,
      kind       TEXT NOT NULL,
      text       TEXT NOT NULL,
      size       INTEGER NOT NULL,
      project    TEXT,
      ref        TEXT,
      media      TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_endless_messages_project ON endless_messages(project, i);
    CREATE TABLE IF NOT EXISTS endless_nodes (
      l    INTEGER NOT NULL,
      i    INTEGER NOT NULL,
      text TEXT NOT NULL,
      size INTEGER NOT NULL,
      PRIMARY KEY (l, i)
    );
    CREATE TABLE IF NOT EXISTS endless_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS endless_messages_fts USING fts5(text, content='endless_messages', content_rowid='i');
    CREATE TRIGGER IF NOT EXISTS endless_messages_fts_insert AFTER INSERT ON endless_messages
      BEGIN INSERT INTO endless_messages_fts(rowid, text) VALUES (new.i, new.text); END;
    CREATE TRIGGER IF NOT EXISTS endless_messages_no_update BEFORE UPDATE ON endless_messages
      BEGIN SELECT RAISE(ABORT, 'endless messages are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS endless_messages_no_delete BEFORE DELETE ON endless_messages
      BEGIN SELECT RAISE(ABORT, 'endless messages are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS endless_nodes_no_update BEFORE UPDATE ON endless_nodes
      BEGIN SELECT RAISE(ABORT, 'endless nodes are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS endless_nodes_no_delete BEFORE DELETE ON endless_nodes
      BEGIN SELECT RAISE(ABORT, 'endless nodes are append-only'); END;
  `));
  // Endless Chat stage 2 (spec 2026-10-13, section 6.4): a thread Chat started owes Chat one report
  // each time Chat sends it work. The row is deleted in the same transaction that logs the report,
  // so a report is logged exactly once, also across a restart.
  migrate(db, '009-endless-pending-reports', () => db.exec(`
    CREATE TABLE IF NOT EXISTS endless_pending_reports (
      terminal_id TEXT PRIMARY KEY,
      armed_at    INTEGER NOT NULL
    );
  `));
  // Every arm owes one report: a second job sent while the first runs must not be absorbed by the
  // first job's settle. `owed` counts the reports; a claim takes one and deletes the row at zero.
  migrate(db, '010-endless-report-owed', () => {
    const cols = db.prepare('PRAGMA table_info(endless_pending_reports)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'owed')) db.exec('ALTER TABLE endless_pending_reports ADD COLUMN owed INTEGER NOT NULL DEFAULT 1');
  });
  // A question is an interim report (stage 2 final review, I-1): it does not take an owed report,
  // so the job's real ending still reports. `waiting_reported` marks that the interim report is
  // logged: a second question and a restart while the thread waits log no second one. An arm
  // clears it; the real ending deletes the row.
  migrate(db, '011-endless-report-waiting', () => {
    const cols = db.prepare('PRAGMA table_info(endless_pending_reports)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'waiting_reported')) db.exec('ALTER TABLE endless_pending_reports ADD COLUMN waiting_reported INTEGER NOT NULL DEFAULT 0');
  });
  // Previews (docs/superpowers/specs/2026-10-28-previews-design.md): what a thread handed the user
  // to look at or copy. Project and thread names are snapshots, so the history reads right after a
  // rename or an archive. `files` is JSON [{ path, name, mime, size }] with absolute paths.
  migrate(db, '012-previews', () => db.exec(`
    CREATE TABLE IF NOT EXISTS previews (
      id             TEXT PRIMARY KEY,
      session_id     TEXT NOT NULL,
      session_name   TEXT NOT NULL,
      terminal_id    TEXT,
      terminal_label TEXT,
      title          TEXT NOT NULL,
      note           TEXT,
      text           TEXT,
      files          TEXT NOT NULL,
      created_at     TEXT NOT NULL,
      seen_at        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_previews_session ON previews(session_id, created_at);
  `));
  // SEC-20: who created an integration or a schedule (a role's schedule row counts as the role's enabler).
  // JSON from auth/creator.ts. NULL for a row from before this migration; the UI shows "Unknown".
  migrate(db, '013-created-by', () => {
    for (const table of ['integrations', 'agent_schedules']) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === 'created_by')) db.exec(`ALTER TABLE ${table} ADD COLUMN created_by TEXT`);
    }
  });
  // Signed-in devices (network exposure spec 8.1): one row per browser or phone that signed in.
  // The cookie carries the id plus a token-bound MAC (auth/access-token.ts); the row is what a
  // revoke deletes. No cookie secret is stored. `token_fp` marks which access token the row was
  // made under, so `dispatch access rotate` retires every row. Times are epoch milliseconds.
  migrate(db, '014-devices', () => db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      user_agent    TEXT,
      signed_in_via TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      last_seen_at  INTEGER NOT NULL,
      last_address  TEXT,
      address_kind  TEXT,
      token_fp      TEXT NOT NULL
    );
  `));
  // Push subscriptions list (SEC-21): a short device label (from the browser's user agent, no push address)
  // and the time of the last notification sent to it. created_at already exists.
  migrate(db, '015-push-label', () => {
    const cols = db.prepare('PRAGMA table_info(push_subscriptions)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'label')) db.exec('ALTER TABLE push_subscriptions ADD COLUMN label TEXT');
    if (!cols.some((c) => c.name === 'last_sent_at')) db.exec('ALTER TABLE push_subscriptions ADD COLUMN last_sent_at TEXT');
  });
  // The time a usage limit was last detected for a park row. `parked_at` stays the chain's start (a resume that hits
  // the limit again keeps the chain and its attempt count), so clearing figures are compared with this instead.
  migrate(db, '016-usage-park-detected-at', () => {
    const cols = db.prepare('PRAGMA table_info(usage_limit_parks)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'detected_at')) db.exec('ALTER TABLE usage_limit_parks ADD COLUMN detected_at INTEGER');
    db.exec('UPDATE usage_limit_parks SET detected_at = parked_at WHERE detected_at IS NULL');
  });
  // When a limit with no read reset time was seen to clear. Kept until the limit is detected again, so the reading
  // that showed it clear expiring (or a restart) cannot turn the chip red again.
  migrate(db, '017-usage-park-cleared-at', () => {
    const cols = db.prepare('PRAGMA table_info(usage_limit_parks)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'cleared_at')) db.exec('ALTER TABLE usage_limit_parks ADD COLUMN cleared_at INTEGER');
  });

  // The account a paused thread's process ran on, and when an account switch moved it (plan 2026-12-21, 2.7). DDL only:
  // the backfill needs the accounts list, so it is a guarded boot step (limits/park-backfill.ts).
  migrate(db, '025-usage-park-account', () => {
    const cols = db.prepare('PRAGMA table_info(usage_limit_parks)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'account_id')) db.exec('ALTER TABLE usage_limit_parks ADD COLUMN account_id TEXT');
    if (!cols.some((c) => c.name === 'moved_at')) db.exec('ALTER TABLE usage_limit_parks ADD COLUMN moved_at INTEGER');
  });
  // Plugins (docs/superpowers/specs/2026-11-07-plugins-design.md, section 5): per-plugin documents and settings.
  migrate(db, '018-plugin-data', () => db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_data (
      plugin_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      writer TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin_id, key)
    );
    CREATE TABLE IF NOT EXISTS plugin_settings (
      plugin_id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `));

  // Model assist for plugins (spec section 3.4): one row per call, for the meter.
  migrate(db, '019-plugin-assist', () => db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_assist (
      plugin_id TEXT NOT NULL,
      at TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_assist_plugin ON plugin_assist(plugin_id);
  `));
  migrate(db, '020-plugin-files', () => db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_files (
      plugin_id TEXT NOT NULL,
      file_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_files_plugin ON plugin_files(plugin_id);
  `));
  // The assist meter keeps more (coach spec section 7.2): which model, harness and account, the
  // cache tokens apart, the cost, and failed calls (ok = 0); read by time per plugin.
  migrate(db, '021-plugin-assist-detail', () => db.exec(`
    ALTER TABLE plugin_assist ADD COLUMN model TEXT;
    ALTER TABLE plugin_assist ADD COLUMN harness TEXT;
    ALTER TABLE plugin_assist ADD COLUMN account_id TEXT;
    ALTER TABLE plugin_assist ADD COLUMN cache_read_tokens INTEGER DEFAULT 0;
    ALTER TABLE plugin_assist ADD COLUMN cache_create_tokens INTEGER DEFAULT 0;
    ALTER TABLE plugin_assist ADD COLUMN cost_usd REAL;
    ALTER TABLE plugin_assist ADD COLUMN ok INTEGER DEFAULT 1;
    CREATE INDEX IF NOT EXISTS idx_plugin_assist_plugin_at ON plugin_assist(plugin_id, at);
  `));
  // A plugin's model budget (coach spec sections 4.5, 7.4): a share of the weekly limit, and dollars a week on OpenRouter.
  migrate(db, '022-plugin-budget', () => db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_budget (
      plugin_id TEXT PRIMARY KEY,
      percent_weekly REAL,
      usd_weekly REAL,
      updated_at TEXT NOT NULL
    );
  `));
  // An assist cost the daemon estimated (an OpenRouter model with no reported cost and no known price).
  migrate(db, '023-plugin-assist-estimate', () => db.exec(`
    ALTER TABLE plugin_assist ADD COLUMN cost_estimated INTEGER DEFAULT 0;
  `));
  // Sign-in settings of a remote integration (integrations/remote-auth.ts): JSON, NULL when none.
  migrate(db, '024-integration-auth', () => {
    const cols = db.prepare('PRAGMA table_info(integrations)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'auth')) db.exec('ALTER TABLE integrations ADD COLUMN auth TEXT');
  });
  // W1-E: the four lookups that scanned the whole table (threads of a project, threads by status,
  // the run of a thread, the runs of a schedule).
  migrate(db, 'w1e-indexes', () => db.exec(`
    CREATE INDEX IF NOT EXISTS idx_terminals_session_id ON terminals(session_id);
    CREATE INDEX IF NOT EXISTS idx_terminals_status ON terminals(status);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_terminal_id ON agent_runs(terminal_id);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_schedule_id ON agent_runs(schedule_id);
  `));
  // W2-C: the delivery outbox. A message for a thread (a worker notice, a watch wake) is written here
  // first and delivered after; a row that cannot be delivered waits for an event of its target.
  // dedup_key is UNIQUE: one event makes one row. A watch that has a pending row names it.
  migrate(db, 'w2c-delivery-outbox', () => db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_outbox (
      id INTEGER PRIMARY KEY,
      target_terminal_id TEXT NOT NULL,
      source_terminal_id TEXT,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      dedup_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT,
      delivered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_outbox_target_state ON delivery_outbox(target_terminal_id, state);
    ALTER TABLE thread_watches ADD COLUMN pending_delivery_id INTEGER;
  `));
  // W2-C: the question a thread waits on, kept so a restart does not lose it.
  migrate(db, 'w2c-pending-questions', () => db.exec(`
    CREATE TABLE IF NOT EXISTS pending_questions (
      terminal_id TEXT PRIMARY KEY,
      request_id TEXT,
      payload TEXT,
      created_at TEXT
    );
  `));
  // W3-D: the message journal. One row for each finished item of a thread (a user message, an assistant
  // message, a tool call, a tool result, a result footer, a notice), written when the item is finished.
  // `seq` counts up per thread and never repeats. `native_id` is the harness's own id of the item, when
  // it has one: the same id updates the row and keeps its seq. `idem_key` is the Idempotency-Key of the
  // POST that made a user message (W1-D), so a repeated key is refused after a restart too.
  // `bytes` is the length of `payload`, so the size bound of a thread needs no read of the payloads.
  // The trigger removes the rows of a deleted thread (not of an archived one). A migration that
  // builds the `terminals` table again must create the trigger again: DROP TABLE drops it.
  migrate(db, 'w3d-thread-journal', () => db.exec(`
    CREATE TABLE IF NOT EXISTS thread_journal (
      terminal_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      native_id TEXT,
      payload TEXT NOT NULL,
      idem_key TEXT,
      at TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (terminal_id, seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_journal_idem ON thread_journal(terminal_id, idem_key) WHERE idem_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_journal_native ON thread_journal(terminal_id, native_id) WHERE native_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS thread_journal_thread_deleted AFTER DELETE ON terminals
    BEGIN
      DELETE FROM thread_journal WHERE terminal_id = OLD.id;
    END;
  `));
  // Final review of v4.5.0 (C2): which replayed histories the journal holds. An ACP agent replays the
  // history of a session at each resume (session/load). The journal takes it once: a row here says
  // "the journal has the history of this session of this thread", and it is written only after a load
  // that worked (or at the start of a session that was born under the journal). With no row, the next
  // replay is imported. Before this table the rule was "the journal has no row", and one failed load
  // made a notice row that hid the history for ever.
  migrate(db, 'w3d-thread-journal-imports', () => db.exec(`
    CREATE TABLE IF NOT EXISTS thread_journal_imports (
      terminal_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (terminal_id, session_id)
    );
    CREATE TRIGGER IF NOT EXISTS thread_journal_imports_thread_deleted AFTER DELETE ON terminals
    BEGIN
      DELETE FROM thread_journal_imports WHERE terminal_id = OLD.id;
    END;
  `));
  // Final review of v4.5.0 (I2): the images of journal items whose payload is over the payload limit.
  // The payload keeps a reference ({ type: 'journal_image', id, media_type, thread }) and the bytes
  // are here, once for each (thread, id); `id` is the SHA-256 of the image's base64 text. `last_seq`
  // is the newest journal row that holds a reference, so the trim of the rows removes the image
  // with its last row. Before this table such an image was cut from its payload and was lost.
  migrate(db, 'w3d-thread-journal-images', () => db.exec(`
    CREATE TABLE IF NOT EXISTS thread_journal_images (
      terminal_id TEXT NOT NULL,
      id TEXT NOT NULL,
      media_type TEXT NOT NULL,
      data BLOB NOT NULL,
      bytes INTEGER NOT NULL,
      last_seq INTEGER NOT NULL,
      at TEXT NOT NULL,
      PRIMARY KEY (terminal_id, id)
    );
    CREATE TRIGGER IF NOT EXISTS thread_journal_images_thread_deleted AFTER DELETE ON terminals
    BEGIN
      DELETE FROM thread_journal_images WHERE terminal_id = OLD.id;
    END;
  `));
  // Drops (2026-11-11): a plugin file is copied into the data folder when it is posted
  // (`<dataDir>/plugin-files/<plugin>/<snapshot>`), and the copy is served. NULL: no copy (a row from
  // before, a file over the copy limit, a copy that failed); the project file is served, as before.
  migrate(db, 'drops-plugin-file-snapshot', () => db.exec(`
    ALTER TABLE plugin_files ADD COLUMN snapshot TEXT;
  `));
  // Inbox → Send a secret (2026-11-12): the owner hands a thread a secret by a 6-character ID. The VALUE is not
  // here: it is a 0600 file `<dataDir>/inbox-secrets/<id>` (inbox/secret-store.ts), deleted at its one use or
  // when it is read after its 24 hours. The row stays as the record (who used it, when, where it went).
  migrate(db, 'inbox-secrets', () => db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_secrets (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      terminal_id TEXT,
      name TEXT NOT NULL,
      allow_reveal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by TEXT,
      used_by_label TEXT,
      used_to TEXT
    );
    CREATE INDEX IF NOT EXISTS inbox_secrets_session ON inbox_secrets(session_id, created_at);
  `));
  // Release 4.16.0 (owner 2026-11-28, "should say failed"): a Chat tool result keeps its error flag, so Chat
  // draws a failed call as failed. A tool server (MCP) error has no text sign, only the flag. NULL: worked.
  migrate(db, 'endless-message-error', () => db.exec(`
    ALTER TABLE endless_messages ADD COLUMN is_error INTEGER;
  `));
  // 4.22.0: the clientId of a Chat send (the iPhone app), on the first user row of the message. Written at
  // insert (the table is append-only). A Retry with the same id inside 10 minutes starts no second turn.
  migrate(db, 'endless-message-client-id', () => db.exec(`
    ALTER TABLE endless_messages ADD COLUMN client_id TEXT;
    CREATE INDEX IF NOT EXISTS idx_endless_messages_client_id ON endless_messages(client_id) WHERE client_id IS NOT NULL;
  `));  // A Claude terminal thread also has one transcript per subagent (<session>/subagents/*.jsonl).
  // The capture keeps a byte offset for each of them, as JSON { "<file name>": <bytes> }.
  // NULL (a row made before this column) means "not seeded": the capture then records the
  // current sizes and books nothing, so an update never books the history of those files.
  migrate(db, 'usage-pty-aux-offsets', () => {
    const cols = db.pragma('table_info(usage_pty_state)') as { name: string }[];
    if (!cols.some((c) => c.name === 'aux_offsets')) db.exec('ALTER TABLE usage_pty_state ADD COLUMN aux_offsets TEXT');
  });
  // Analytics tracking (2026-11-28): the surface, effort, account and fast mode of a turn, and the
  // name of the tool of a tool fact (the side table `usage_fact_tools`: no column is added to
  // `usage_facts`, so the positional fact insert of releases 4.15.0 and 4.16.0 still works after
  // a move back). The ledger now also holds turns that are not thread turns
  // (Chat, voice, plugin assist): a reader that means "threads" filters on `surface`.
  migrate(db, 'usage-tracking-surfaces', () => initTrackingSchema(db));
  // The step above makes the side table. A development database that ran an earlier form of that
  // step has the step record, a column `usage_facts.tool_name` and no side table: this step makes
  // the table there and copies the names one time. On every other database it changes nothing.
  migrate(db, 'usage-fact-tools', () => initFactTools(db));
  // The Analytics summary read the facts six times and sorted them each time (128 ms on 63,000
  // facts, and the daemon answers nothing else in that time). With this index it reads them one
  // time, in the order of its groups. See db/telemetry.ts initSummaryIndex.
  migrate(db, 'usage-facts-summary-index', () => initSummaryIndex(db));
  // The Overview view counts the tool calls by name on each refresh. With this index the count
  // finds the tool facts of a turn with no read of a fact row. An index only: no column of
  // `usage_facts` changes. See db/telemetry.ts initToolTurnIndex.
  migrate(db, 'usage-facts-tool-turn-index', () => initToolTurnIndex(db));
  // Thread origin (sessions/thread-origin.ts): who started a thread from outside the box, e.g. a host
  // that shows its chats as its own assistant. JSON; NULL: a thread started on the box (every older row).
  migrate(db, 'thread-origin', () => {
    const cols = db.pragma('table_info(terminals)') as { name: string }[];
    if (!cols.some((c) => c.name === 'origin')) db.exec('ALTER TABLE terminals ADD COLUMN origin TEXT');
  });
  // Share a thread live (spec 2026-12-01): one row per share. The PIN stays on this computer so the
  // owner can read it again in Thread details; the relay keeps only its salted hash. A live share has
  // ended_at NULL. Times are epoch milliseconds; expires_at NULL is "until stopped".
  migrate(db, 'thread-shares', () => db.exec(`
    CREATE TABLE IF NOT EXISTS thread_shares (
      id          TEXT PRIMARY KEY,
      terminal_id TEXT NOT NULL,
      kind        TEXT NOT NULL,
      mode        TEXT NOT NULL,
      tools       TEXT NOT NULL DEFAULT '[]',
      pin         TEXT NOT NULL,
      expires_at  INTEGER,
      created_at  INTEGER NOT NULL,
      ended_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS thread_shares_live ON thread_shares(terminal_id, ended_at);
  `));
  // The approval policy of a share's viewer prompts (owner request 2026-12-01): ask | filter | allow.
  migrate(db, 'thread-shares-approval', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'approval')) db.exec("ALTER TABLE thread_shares ADD COLUMN approval TEXT NOT NULL DEFAULT 'filter'");
  });
  // Security review 2026-12-01: the history choice of a share (item 8), the journal position it began at,
  // and the viewer turns that hold the tool gate (item 1: a daemon restart during one keeps it closed).
  migrate(db, 'thread-shares-history', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'history')) db.exec('ALTER TABLE thread_shares ADD COLUMN history INTEGER NOT NULL DEFAULT 0');
    if (!cols.some((c) => c.name === 'start_seq')) db.exec('ALTER TABLE thread_shares ADD COLUMN start_seq INTEGER NOT NULL DEFAULT 0');
  });
  // Hide secrets (owner decision 2026-12-01): 1 = the known secret values are masked for the viewers (the default).
  migrate(db, 'thread-shares-mask-secrets', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'mask_secrets')) db.exec('ALTER TABLE thread_shares ADD COLUMN mask_secrets INTEGER NOT NULL DEFAULT 1');
  });
  // Allow images (spec 2026-12-01-share-viewer-images-design.md): 1 = an Interact viewer may attach an image (off by default).
  migrate(db, 'thread-shares-images', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'images')) db.exec('ALTER TABLE thread_shares ADD COLUMN images INTEGER NOT NULL DEFAULT 0');
  });
  migrate(db, 'share-viewer-turns', () => db.exec(`
    CREATE TABLE IF NOT EXISTS share_viewer_turns (
      terminal_id TEXT PRIMARY KEY,
      share_id    TEXT NOT NULL,
      nonce       TEXT NOT NULL,
      name        TEXT NOT NULL,
      tools       TEXT NOT NULL DEFAULT '[]',
      phase       TEXT NOT NULL,
      cwd         TEXT,
      started_at  INTEGER NOT NULL
    );
  `));
  // A shared viewer's message (spec 2026-12-01 "Viewer source on messages"): the viewer's name rides
  // with the durable `viewer` source, so the history shows who wrote it. NULL for every other source.
  migrate(db, 'message-source-name', () => {
    const cols = db.pragma('table_info(message_source)') as { name: string }[];
    if (!cols.some((c) => c.name === 'name')) db.exec('ALTER TABLE message_source ADD COLUMN name TEXT');
  });
  // Share tabs (2026-12-02): the tabs a link shows (a JSON list, `files` and `<plugin>:<tab>`), and the cards a
  // plugin published for one thread's tab (share/tabs.ts). The Inbox tab is built from its documents, not stored here.
  migrate(db, 'thread-shares-tabs', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'tabs')) db.exec("ALTER TABLE thread_shares ADD COLUMN tabs TEXT NOT NULL DEFAULT '[]'");
  });
  // The owner's "show or hide tool calls" choice, as the owner's page last sent it (2026-12-02): the viewers follow it.
  migrate(db, 'thread-shares-tool-calls', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'tool_calls')) db.exec('ALTER TABLE thread_shares ADD COLUMN tool_calls INTEGER NOT NULL DEFAULT 0');
  });
  // End-to-end encryption (protocol 2, 2026-12-02): the share's key (base64url, 32 bytes; it goes only into the link's
  // `#k=`), wiped when the share ends, and the last prompt counter seen per viewer (a JSON object), so a replayed old
  // prompt is refused after a daemon restart. A live row with no key is from protocol 1: it ends at restore.
  migrate(db, 'thread-shares-e2e', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'e2e_key')) db.exec('ALTER TABLE thread_shares ADD COLUMN e2e_key TEXT');
    if (!cols.some((c) => c.name === 'e2e_seen')) db.exec("ALTER TABLE thread_shares ADD COLUMN e2e_seen TEXT NOT NULL DEFAULT '{}'");
  });
  // The host counter's high-water mark (Fable L9): a restart with the clock behind still counts above the last run.
  migrate(db, 'thread-shares-e2e-hwm', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'e2e_hwm')) db.exec('ALTER TABLE thread_shares ADD COLUMN e2e_hwm INTEGER NOT NULL DEFAULT 0');
  });
  // The share server each share was made on (Fable L8): a settings change does not move an old link.
  migrate(db, 'thread-shares-server-url', () => {
    const cols = db.pragma('table_info(thread_shares)') as { name: string }[];
    if (!cols.some((c) => c.name === 'server_url')) db.exec('ALTER TABLE thread_shares ADD COLUMN server_url TEXT');
  });
  migrate(db, 'share-tab-cards', () => db.exec(`
    CREATE TABLE IF NOT EXISTS share_tab_cards (
      plugin_id   TEXT NOT NULL,
      tab         TEXT NOT NULL,
      terminal_id TEXT NOT NULL,
      cards       TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (plugin_id, tab, terminal_id)
    );
  `));
  // The APNs token of each signed-in device that runs the iPhone app (db/apns-devices.ts). One row for one
  // device, and one token for one device. Times as push_subscriptions (ISO text).
  migrate(db, 'apns-devices', () => db.exec(`
    CREATE TABLE IF NOT EXISTS apns_devices (
      device_id    TEXT PRIMARY KEY,
      token        TEXT NOT NULL UNIQUE,
      environment  TEXT NOT NULL,
      label        TEXT,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      last_sent_at TEXT
    );
  `));
  // Memory (docs/superpowers/specs/2026-11-17-memory-design.md, section 4.2). The daemon is the
  // only writer. A scope is 'you' or 'project:<session id>'. Pages are never changed without a
  // version row; a deleted page keeps its row (status 'deleted') so its slug keeps one
  // history. One FTS5 index holds the active pages (rowid = page id) and the live notes (rowid =
  // minus the note id); triggers keep it in step. A version row is never updated. `source_ref` on
  // a note makes an import idempotent. `memory_cursors.off_record` keeps one thread out of memory.
  migrate(db, 'memory-1', () => db.exec(`
    CREATE TABLE IF NOT EXISTS memory_pages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      scope       TEXT NOT NULL,
      slug        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      body        TEXT NOT NULL DEFAULT '',
      pinned      INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL DEFAULT 'active',
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      updated_by  TEXT NOT NULL,
      verified_at TEXT,
      read_count  INTEGER NOT NULL DEFAULT 0,
      last_read_at TEXT,
      sha         TEXT NOT NULL,
      UNIQUE (scope, slug)
    );
    CREATE TABLE IF NOT EXISTS memory_versions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id     INTEGER NOT NULL,
      body        TEXT NOT NULL,
      description TEXT NOT NULL,
      status      TEXT NOT NULL,
      op          TEXT NOT NULL,
      actor       TEXT NOT NULL,
      dream_id    TEXT,
      at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_versions_page ON memory_versions(page_id, id);
    CREATE TRIGGER IF NOT EXISTS memory_versions_no_update BEFORE UPDATE ON memory_versions
      BEGIN SELECT RAISE(ABORT, 'memory versions are never changed'); END;
    CREATE TABLE IF NOT EXISTS memory_notes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      scope       TEXT NOT NULL,
      text        TEXT NOT NULL,
      about_slug  TEXT,
      origin      TEXT NOT NULL,
      terminal_id TEXT,
      seq_from    INTEGER,
      seq_to      INTEGER,
      harness     TEXT,
      asked_by_user INTEGER NOT NULL DEFAULT 0,
      external_context INTEGER NOT NULL DEFAULT 0,
      source_ref  TEXT,
      created_at  TEXT NOT NULL,
      dream_id    TEXT,
      status      TEXT NOT NULL DEFAULT 'new'
    );
    CREATE INDEX IF NOT EXISTS idx_memory_notes_scope ON memory_notes(scope, status, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_notes_source ON memory_notes(scope, source_ref) WHERE source_ref IS NOT NULL;
    CREATE TABLE IF NOT EXISTS memory_cursors (
      terminal_id TEXT PRIMARY KEY,
      last_seq    INTEGER NOT NULL DEFAULT 0,
      last_at     TEXT,
      analyzed_at TEXT,
      off_record  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER IF NOT EXISTS memory_cursors_thread_deleted AFTER DELETE ON terminals
    BEGIN
      DELETE FROM memory_cursors WHERE terminal_id = OLD.id;
    END;
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(slug, text, scope UNINDEXED, kind UNINDEXED);
    CREATE TRIGGER IF NOT EXISTS memory_pages_fts_insert AFTER INSERT ON memory_pages WHEN new.status = 'active'
      BEGIN INSERT INTO memory_fts(rowid, slug, text, scope, kind) VALUES (new.id, new.slug, new.description || char(10) || new.body, new.scope, 'page'); END;
    CREATE TRIGGER IF NOT EXISTS memory_pages_fts_update AFTER UPDATE OF scope, slug, description, body, status ON memory_pages
      BEGIN
        DELETE FROM memory_fts WHERE rowid = old.id;
        INSERT INTO memory_fts(rowid, slug, text, scope, kind) SELECT new.id, new.slug, new.description || char(10) || new.body, new.scope, 'page' WHERE new.status = 'active';
      END;
    CREATE TRIGGER IF NOT EXISTS memory_pages_fts_delete AFTER DELETE ON memory_pages
      BEGIN DELETE FROM memory_fts WHERE rowid = old.id; END;
    CREATE TRIGGER IF NOT EXISTS memory_notes_fts_insert AFTER INSERT ON memory_notes WHEN new.status != 'deleted'
      BEGIN INSERT INTO memory_fts(rowid, slug, text, scope, kind) VALUES (-new.id, COALESCE(new.about_slug, ''), new.text, new.scope, 'note'); END;
    CREATE TRIGGER IF NOT EXISTS memory_notes_fts_update AFTER UPDATE OF scope, text, about_slug, status ON memory_notes
      BEGIN
        DELETE FROM memory_fts WHERE rowid = -old.id;
        INSERT INTO memory_fts(rowid, slug, text, scope, kind) SELECT -new.id, COALESCE(new.about_slug, ''), new.text, new.scope, 'note' WHERE new.status != 'deleted';
      END;
    CREATE TRIGGER IF NOT EXISTS memory_notes_fts_delete AFTER DELETE ON memory_notes
      BEGIN DELETE FROM memory_fts WHERE rowid = -old.id; END;
  `));
  // Memory: a cursor per thread says how far its source was read into the event log (memory/event-log.ts):
  // a byte offset in its harness file (`source` names the file), or the journal seq (`last_seq`) for a
  // harness that has no file. (Before decision 9 this step also made `memory_turns`; memory-4 drops it.)
  migrate(db, 'memory-2-turns', () => {
    const cols = new Set((db.prepare('PRAGMA table_info(memory_cursors)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('source')) db.exec('ALTER TABLE memory_cursors ADD COLUMN source TEXT');
    if (!cols.has('file_offset')) db.exec('ALTER TABLE memory_cursors ADD COLUMN file_offset INTEGER NOT NULL DEFAULT 0');
  });
  // Memory providers (spec 2026-11-17-memory-design.md, 4.8): a MIRROR of each harness's own memory
  // files, for search and for the screen. The harness file is the truth; the mirror has no history and
  // is rebuilt from the files at each sync. Its rows join memory_fts with rowid = MIRROR_ROWID_BASE + id
  // (pages use +id, notes -id), kind 'entry', so one index searches every provider.
  migrate(db, 'memory-3-mirror', () => db.exec(`
    CREATE TABLE IF NOT EXISTS memory_mirror (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      provider    TEXT NOT NULL,
      scope       TEXT NOT NULL,
      rel         TEXT NOT NULL,
      path        TEXT,
      sha         TEXT NOT NULL,
      mtime       INTEGER NOT NULL DEFAULT 0,
      title       TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      text        TEXT NOT NULL,
      writable    INTEGER NOT NULL DEFAULT 0,
      synced_at   TEXT NOT NULL,
      UNIQUE (provider, scope, rel)
    );
    CREATE TRIGGER IF NOT EXISTS memory_mirror_fts_insert AFTER INSERT ON memory_mirror
      BEGIN INSERT INTO memory_fts(rowid, slug, text, scope, kind) VALUES (1099511627776 + new.id, new.title, new.description || char(10) || new.text, new.scope, 'entry'); END;
    CREATE TRIGGER IF NOT EXISTS memory_mirror_fts_update AFTER UPDATE OF title, description, text, scope ON memory_mirror
      BEGIN
        DELETE FROM memory_fts WHERE rowid = 1099511627776 + old.id;
        INSERT INTO memory_fts(rowid, slug, text, scope, kind) VALUES (1099511627776 + new.id, new.title, new.description || char(10) || new.text, new.scope, 'entry');
      END;
    CREATE TRIGGER IF NOT EXISTS memory_mirror_fts_delete AFTER DELETE ON memory_mirror
      BEGIN DELETE FROM memory_fts WHERE rowid = 1099511627776 + old.id; END;
  `));
  // Memory decision 9 (2026-12-02): the words of each thread move to the event log, one SQLite file for
  // each project (memory/event-log.ts), with tool calls and results. The old index and its trigger go
  // (deleting a thread no longer deletes what it said), and every cursor starts again so the start
  // catch-up fills the new files. Off-the-record marks stay. A note can cite log events.
  migrate(db, 'memory-4-event-log', () => {
    db.exec(`
      DROP TRIGGER IF EXISTS memory_turns_thread_deleted;
      DROP TRIGGER IF EXISTS memory_turns_fts_insert;
      DROP TRIGGER IF EXISTS memory_turns_fts_delete;
      DROP TABLE IF EXISTS memory_turns_fts;
      DROP TABLE IF EXISTS memory_turns;
      UPDATE memory_cursors SET last_seq = 0, last_at = NULL, source = NULL, file_offset = 0;
    `);
    const cols = new Set((db.prepare('PRAGMA table_info(memory_notes)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('cites')) db.exec('ALTER TABLE memory_notes ADD COLUMN cites TEXT');
  });
  // Memory: each memory tool call of a thread ("Recently retrieved", db/memory-retrievals.ts). Bounded: the
  // newest RETRIEVALS_KEPT rows stay. `refs` is JSON: what the call returned (the top hits, the range read).
  migrate(db, 'memory-5-retrievals', () => db.exec(`
    CREATE TABLE IF NOT EXISTS memory_retrievals (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      at           TEXT NOT NULL,
      tool         TEXT NOT NULL,
      query        TEXT,
      result_count INTEGER NOT NULL DEFAULT 0,
      terminal_id  TEXT,
      thread_name  TEXT,
      project_id   TEXT,
      refs         TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_memory_retrievals_at ON memory_retrievals(at);
  `));
}
