# OpenCode Session Manager (OCSM)

OpenCode Session Manager is an OpenCode plugin plus Bubble Tea terminal TUI for safely organizing native OpenCode sessions across native OpenCode projects.

It keeps OpenCode as the source of truth. Session moves update `session.project_id` in OpenCode's local SQLite database, with an automatic backup and SQLite integrity check for every write.

## What you get

- `ocsm` Bubble Tea TUI for interactive session/project cleanup.
- OpenCode plugin tools that let an OpenCode agent list, move, rename, create, and delete sessions/projects safely.
- Mapping CLI for repeatable preview/apply bulk moves.

## Requirements

- Go 1.25+ for the Bubble Tea TUI (`mise install` works from this checkout)
- Node.js 20+ for the OpenCode plugin wrapper and mapping CLI
- `sqlite3` CLI on `PATH`
- OpenCode installed and initialized
- OpenCode DB at the default path, unless you pass a custom DB path:
  `~/.local/share/opencode/opencode.db`

## Install / run from this checkout

```bash
cd /home/ammarove/projects/00-personal/opencode-session-organizer-poc
mise install
npm install
npm test
npm start
```

Direct Go run:

```bash
mise exec -- go run ./cmd/ocsm
mise exec -- go run ./cmd/ocsm --preview
```

Short aliases after npm linking/installing:

```bash
npm link
ocsm
opencode-sessions
```

The npm `ocsm` bin is a thin Node launcher for the Go Bubble Tea app. It runs `go run ./cmd/ocsm` from the package directory and falls back to `mise exec -- go ...` if plain `go` is not on `PATH`.

## Use as an OpenCode plugin

### Local development install

OpenCode local plugins live in either:

- `.opencode/plugins/` for a project-level plugin
- `~/.config/opencode/plugins/` for a global plugin

For this checkout, create a small local plugin shim that re-exports OCSM:

```bash
mkdir -p .opencode/plugins
cat > .opencode/plugins/ocsm.js <<'EOF'
export { default, OcsmPlugin } from '/home/ammarove/projects/00-personal/opencode-session-organizer-poc/src/plugin.mjs'
EOF
```

Then start OpenCode in that project. The plugin exposes these tools to OpenCode:

- `ocsm_list`
- `ocsm_move_sessions`
- `ocsm_create_project`
- `ocsm_rename_project`
- `ocsm_delete_session`
- `ocsm_delete_empty_project`

### NPM-style install after publishing

Once published, install with:

```bash
opencode plugin opencode-session-manager
# or globally
opencode plugin -g opencode-session-manager
```

Or add it manually to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-session-manager"]
}
```

## TUI usage

Run:

```bash
ocsm
```

Controls:

- `Tab`: switch between project tree and session search pane
- `↑/↓` or `j/k`: move selection
- `PageUp` / `PageDown`: jump selection by 10 rows
- `[` / `]`: reorder the selected project up/down; this controls the `1`-`9` shortcuts
- `1`-`9`: quick-move checked sessions, or the selected session/project, to the numbered project
- `Space`: check/uncheck a session; on a project row, check/uncheck all sessions in that project
- `x`: clear all checked sessions
- `a`: move checked sessions, or the selected session/project, to the selected target project
- `d`: move checked sessions, or the selected session/project, back to `Global`
- `Delete` / `Backspace`: delete selected session, or delete selected project only if it has 0 sessions
- `c` / `Enter`: collapse/expand selected project
- `n`: create a native OpenCode project from a directory path
- `e`: edit/rename selected project display name (`project.name` only)
- `f`: toggle session search pane between all sessions and selected-project sessions
- `/`: search sessions by title/path/project
- `r` / `R`: reload from OpenCode DB
- `o`: open selected session in your configured terminal with `opencode -s <session>`
- `h`: show the `opencode -s <session>` command in the status bar
- `q` / `Ctrl+C`: quit

## Mapping-based reassignment CLI

Preview a rule file:

```bash
npm run preview-map
# or
node src/remap-sessions.mjs preview mapping.example.json
```

Apply a rule file:

```bash
node src/remap-sessions.mjs apply my-mapping.json
```

The apply command previews first, creates a DB backup, updates `session.project_id`, and runs SQLite integrity check.

## Safety model

Every mutation path creates a timestamped backup under:

```text
~/.local/share/opencode/backups/opencode-<timestamp>.db
```

Then it runs:

```sql
PRAGMA integrity_check;
```

The TUI intentionally does not rewrite `session.directory` or `session.path`. Directory/path rewrite is only available through the explicit mapping CLI with `applyDirectoryRewrite: true`.

## Detailed design

See:

```text
docs/FEATURES_AND_REQUIREMENTS.md
```
