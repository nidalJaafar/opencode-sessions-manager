# AGENTS.md

OCSM moves native OpenCode sessions between native OpenCode projects by editing OpenCode's local SQLite DB. The active app surface is the Node ESM code under `src/`.

## Commands

- `npm test` runs the full verification gate: Node tests plus `npm run check` syntax checks.
- `npm run check` is the fastest focused verification for `src/*.mjs` edits.
- `node --test tests/plugin.test.mjs` or `node --test tests/delete-actions.test.mjs` run a single test file.
- `npm start` launches the interactive TUI.
- `npm run preview` or `node src/index.mjs --preview` render a non-interactive preview.
- `node src/index.mjs --audit` prints the non-interactive audit summary.
- `npm run preview-map` or `node src/remap-sessions.mjs preview <file>` dry-run mapping rules.
- `node src/remap-sessions.mjs apply <file>` applies mapping rules to the DB.

## Runtime quirks

- `sqlite3` CLI must be on `PATH`; all DB access shells out via `execFileSync('sqlite3', ...)` in `src/opencode-db.mjs`.
- `npm start` begins under Node, then `src/index.mjs` re-execs through `bun` or `mise exec -- bun` for the interactive OpenTUI renderer. Keep `--preview` and `--audit` Node-only.
- `mise.toml` pins `bun`; Node requirement is `>=20` in `package.json`.

## Code boundaries

- `src/opencode-db.mjs` is the only Node module that should touch the SQLite DB. `src/tui.mjs`, `src/plugin.mjs`, and `src/remap-sessions.mjs` should call into it instead of building SQL inline.
- `src/index.mjs` is the CLI entrypoint for `ocsm` / `opencode-sessions` and owns the Bun re-exec behavior.
- `src/plugin.mjs` is the published OpenCode plugin entry and exposes `ocsm_list`, `ocsm_move_sessions`, `ocsm_create_project`, `ocsm_rename_project`, `ocsm_delete_session`, and `ocsm_delete_empty_project`.
- The Go tree under `cmd/` and `internal/` is present in the repo and package files, but current npm scripts and README flows exercise the Node `src/` implementation, not the Go one. Default to changing `src/` unless the task is explicitly about Go.

## DB safety invariants

- The real default DB is `~/.local/share/opencode/opencode.db`; default backups go to `~/.local/share/opencode/backups`.
- Tests create throwaway temp DBs with `sqlite3`; they do not touch the real OpenCode DB. Keep it that way.
- Every mutating path in `src/opencode-db.mjs` must preserve the existing safety model: backup before write, then `PRAGMA integrity_check` after write.
- That includes `moveSessions`, `deleteSession`, `renameProject`, `createProject`, `deleteEmptyProject`, `mergeProjects`, and backup restore flows. `restoreBackup` first creates a safety copy of the current DB before overwriting it.

## Data model facts

- Session membership is determined by `session.project_id`; moving a session is just updating that column.
- `workspace_id` is loaded but not used for reassignment logic.
- `session.directory` and `session.path` are intentionally not rewritten during normal TUI/plugin moves. Only the mapping CLI can opt into rewrite behavior with `applyDirectoryRewrite: true`.
- Real data can legitimately have project/worktree mismatches, so do not "fix" paths automatically.

## Repo-specific behavior

- Project ordering and the `1`-`9` quick-move shortcuts are driven by `project-order.json`, not the OpenCode DB. `Global` is always pinned first.
- Mapping rules in `mapping.example.json` / `src/remap-sessions.mjs` are first-match-wins per session. A rule target must specify `projectId` or `projectWorktree`.
- SQL is assembled with string concatenation because the app shells out to the `sqlite3` CLI. Any user-derived SQL value must go through `sqlString()`.
- Errors should stay human-readable `Error` messages because the TUI surfaces `error.message` directly in its status bar.

## Conventions

- Node source is ESM `.mjs`, 2-space indent, single quotes, and `node:`-prefixed stdlib imports.
- Mutating DB helpers return result objects that include the action outcome plus `backupPath` and `integrity`; keep new mutation helpers consistent with that shape.
