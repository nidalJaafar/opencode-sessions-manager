# AGENTS.md

OCSM app for moving OpenCode sessions between OpenCode projects by editing OpenCode's local SQLite DB. The interactive TUI, OpenCode plugin, and mapping CLI are Node ESM; the TUI uses OpenTUI.

## Repo layout note

This directory is **not** its own git repo. The git root is the workspace parent (`/home/ammarove/projects/00-personal`), which also contains an unrelated project (NvimDrill — see `../CLAUDE.md`, `../.planning/`). Do not assume workspace-root files describe this POC. Only files under this directory belong to it.

## Commands

- `npm start` — run the OpenTUI TUI (`node src/index.mjs`)
- `npm run preview` — render a non-interactive OpenTUI preview through the Node CLI
- `npm test` — runs Node plugin tests/checks.
- `npm run preview-map` — dry-run the example mapping against the real DB
- `node src/remap-sessions.mjs preview <file>` / `apply <file>` — mapping CLI

No lint, formatter, typecheck, or CI configured. `npm test` is the only verification gate.

## Runtime requirements

- `sqlite3` CLI on `PATH` — all DB access shells out via `execFileSync('sqlite3', ...)` in `src/opencode-db.mjs`. There is no Node SQLite driver dependency.
- Node ESM (`"type": "module"`); all source uses `.mjs`.
- Bun is required for the interactive OpenTUI renderer because this @opentui/core version fails under Node FFI at renderer initialization (`usize` binding support). The Node CLI auto-reexecs through `bun` or `mise exec -- bun` for `npm start`; keep `--preview`/`--audit` Node-only and OpenTUI-free.

## Data this app touches (destructive)

- DB: `~/.local/share/opencode/opencode.db` (real user DB — `DEFAULT_DB_PATH`)
- Backups: `~/.local/share/opencode/backups/opencode-<timestamp>.db`

Every mutating function in `src/opencode-db.mjs` (`moveSessions`, `deleteSession`, `deleteEmptyProject`, `createProject`, `renameProject`) calls `backupDb()` before writing and runs `PRAGMA integrity_check` after. Preserve this invariant on any new mutation path.

Tests build a throwaway SQLite DB in a tempdir (see `tests/delete-actions.test.mjs`) — they do not touch the real user DB. Keep it that way.

## Architectural facts worth knowing

- `src/opencode-db.mjs` is the only module that touches the DB. `src/index.mjs` (TUI) and `src/remap-sessions.mjs` (CLI) both go through it. Add new DB ops here, not inline.
- A session's project membership is determined solely by `session.project_id`. `workspace_id` is unused in the current OpenCode schema, and message tables only reference `session_id`. Reassignment = UPDATE that one column.
- `session.directory` / `session.path` are intentionally **not** rewritten by default. The real DB has legitimate project/directory mismatches. Directory rewriting is opt-in via `applyDirectoryRewrite: true` in a mapping file and is gated by `computeDirectoryRewrite()`. Do not introduce automatic rewrites in the TUI.
- Project display ordering and the `1`–`9` quick-move shortcuts come from `project-order.json` (app-owned, not in the DB). `Global` is always pinned first. `applyProjectOrder()` in `src/index.mjs` reads it; `saveCurrentProjectOrder()` writes it.
- `organizer-data.json` is a leftover from an earlier design and is not read by current code. Don't add features that depend on it without checking.
- SQL is built by string concat with `sqlString()` for escaping (single-quote doubling). There is no parameter binding because we shell out to the `sqlite3` CLI. New queries must use `sqlString()` for any user-derived value.

## Mapping file shape

See `mapping.example.json`. Rules are evaluated in order per session; first match wins (`break` after match in `remap-sessions.mjs`). Target must specify `projectId` OR `projectWorktree`. Top-level `applyDirectoryRewrite` and `includeNoops` flags change behavior globally.

## Conventions observed in the code

- 2-space indent, single quotes, no semicolon omission, ESM imports with `node:` prefix for stdlib.
- Throw `Error` with a human-readable message for all failures; the TUI surfaces `error.message` in the status bar.
- Mutating functions return `{changed|deleted|created, backupPath, integrity, ...}` — match this shape for new ones.
