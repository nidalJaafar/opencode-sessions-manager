# OCSM Features and Requirements

This document defines the production target for OpenCode Session Manager (OCSM): an OpenCode plugin plus terminal TUI for native OpenCode session/project management.

## 1. Product goal

OCSM helps users clean up and reorganize OpenCode's native sessions without losing compatibility with OpenCode itself.

The solution must:

1. Read OpenCode's native SQLite database.
2. Treat OpenCode projects and sessions as source-of-truth records.
3. Move sessions by updating native `session.project_id` only.
4. Back up the database before every mutation.
5. Run SQLite `PRAGMA integrity_check` after every mutation.
6. Offer a fast human TUI (`ocsm`).
7. Offer an OpenCode plugin surface for agent-driven session management.

## 2. OpenCode plugin specification alignment

OpenCode plugins are JavaScript/TypeScript modules that export plugin functions. A server plugin returns a hooks object. OCSM follows this shape in `src/plugin.mjs`:

```js
export const OcsmPlugin = async () => {
  return {
    tool: {
      // custom OpenCode tools
    }
  }
}

export default OcsmPlugin
```

This matches the OpenCode plugin docs:

- Local plugins are JavaScript/TypeScript files under `.opencode/plugins/` or `~/.config/opencode/plugins/`.
- NPM plugins are listed in `opencode.json` under `plugin`.
- Custom tools are registered with `tool()` from `@opencode-ai/plugin`.

OCSM currently uses the server-plugin/custom-tool surface. The standalone OpenTUI TUI remains a separate CLI because the current OpenCode plugin API is optimized for hooks, tools, routes, commands, and slots inside OpenCode, not for embedding a full external terminal application as the primary OpenCode TUI.

## 3. Package surfaces

### 3.1 OpenCode plugin entry

File:

```text
src/plugin.mjs
```

Package entry:

```json
{
  "main": "./src/plugin.mjs",
  "exports": {
    ".": "./src/plugin.mjs"
  }
}
```

The plugin exposes these tools:

| Tool | Purpose | Mutates DB |
|---|---|---:|
| `ocsm_list` | List projects and optionally sessions | No |
| `ocsm_move_sessions` | Move sessions to an existing project | Yes |
| `ocsm_create_project` | Create/reuse a native OpenCode project for a directory | Yes if new |
| `ocsm_rename_project` | Edit `project.name` only | Yes |
| `ocsm_delete_session` | Delete a session | Yes |
| `ocsm_delete_empty_project` | Delete a project only when it has zero sessions | Yes |

### 3.2 Human TUI entry

File:

```text
src/index.mjs
```

Bins:

```json
{
  "bin": {
    "ocsm": "./src/index.mjs",
    "opencode-sessions": "./src/index.mjs"
  }
}
```

### 3.3 DB engine

File:

```text
src/opencode-db.mjs
```

All direct DB operations must live here. UI, plugin, and mapping CLI must call this module instead of building SQL inline.

### 3.4 Mapping CLI

File:

```text
src/remap-sessions.mjs
```

This is for repeatable bulk moves using JSON mapping rules.

## 4. Runtime requirements

Required:

- Node.js 20+ for the CLI wrapper, OpenCode plugin, and mapping CLI
- Bun for the interactive OpenTUI renderer
- OpenCode installed
- `sqlite3` CLI on `PATH`
- Local OpenCode DB, default:

```text
~/.local/share/opencode/opencode.db
```

Optional:

- `$TERMINAL` environment variable for opening sessions from the TUI.
- Git installed, so project creation can detect `vcs='git'`.

## 5. Data model assumptions

Current observed OpenCode schema has:

- `project.id`
- `project.worktree`
- `project.name`
- `session.id`
- `session.project_id`
- `session.directory`
- `session.path`

OCSM assumes:

1. `session.project_id -> project.id` is the native project membership relation.
2. Moving a session means updating `session.project_id` only.
3. Message tables are session-linked, not project-linked.
4. `workspace_id` is not required for current session reassignment behavior.
5. `session.directory` and `session.path` may legitimately differ from `project.worktree`; therefore the TUI and plugin do not rewrite them automatically.

## 6. Safety requirements

Every mutating operation must:

1. Validate inputs.
2. Confirm referenced session/project exists.
3. Refuse unsupported actions:
   - deleting `Global`
   - renaming `Global`
   - deleting non-empty projects
   - moving sessions to missing projects
4. Create a DB backup before writing.
5. Apply the smallest SQL change needed.
6. Run `PRAGMA integrity_check` after writing.
7. Return the backup path and integrity result.

Backups are stored by default in:

```text
~/.local/share/opencode/backups/opencode-<timestamp>.db
```

## 7. TUI feature requirements

The terminal TUI must provide:

### Project tree

- Project-first layout in the wide left pane.
- Projects collapsed by default.
- Session counts per project.
- Stable quick-move shortcuts for first 9 projects.
- `Global` pinned first.
- Custom project ordering stored outside OpenCode DB in `project-order.json`.
- Collapse/expand selected project with `c` or `Enter`.
- Pane titles show scroll ranges when content overflows.
- The TUI header shows a compact `OCSM` summary plus a `Health:` indicator for Global sessions, empty projects, and missing session paths.

### Session search pane

- Secondary right pane for finding sessions.
- Search by title/path/project.
- Toggle between all sessions and selected-project sessions.

### Selection and moves

- Move selected session to selected project.
- Move selected project's sessions to target project.
- Move checked sessions first when any are checked.
- Numeric quick moves with `1`-`9`.
- Preview the current move source/target with `v` before mutating.
- Merge a selected non-Global source project into a prompted target project with `m`; this moves all source sessions and deletes the emptied source project in one backed-up transaction.
- Detach means move to `Global`, not delete.

### Checkbox behavior

- `Space` toggles selected session.
- On project rows, `Space` toggles all sessions in that project.
- Project aggregate checkbox states:
  - `[ ]` none checked
  - `[-]` some checked
  - `[x]` all checked

### Project management

- Create native project from existing path with `n`.
- Rename display name only with `e`.
- Delete empty native project with `Delete`/`Backspace`.
- Refuse deletion of non-empty projects and `Global`.

### Session management

- Delete selected session with `Delete`/`Backspace`.
- Open selected session with `o` by launching:

```bash
opencode -s <session_id>
```

### Safety, audit, and restore

- `g` runs an audit summary covering empty projects, Global sessions, missing project worktrees, missing session paths, and suggested path-based moves.
- `b` reports the latest backup and total backup count.
- `u` restores the latest backup and first writes a safety copy of the current DB.
- `ocsm --audit` prints the same audit categories non-interactively.

### Footer/help requirements

The bottom footer must always include currently valid shortcuts.

When adding or changing any TUI behavior, update the footer in `src/index.mjs` and the controls section in `README.md` in the same change.

The footer must show at minimum:

- `r/R`: reload DB
- `g`: audit
- `b`: backups
- `u`: undo latest backup restore
- `v`: preview move
- `m`: merge selected project
- `e`: edit project name
- `q/Ctrl+C`: quit
- pane navigation
- move shortcuts
- delete shortcut

## 8. Plugin tool requirements

### `ocsm_list`

Inputs:

- optional `dbPath`
- optional `query`
- optional `projectId`
- optional `includeSessions`

Outputs JSON with:

- `dbPath`
- `projectCount`
- `sessionCount`
- `filteredSessionCount`
- `projects[]`
- `sessions[]` unless `includeSessions=false`

### `ocsm_move_sessions`

Inputs:

- `sessionIds[]`
- `targetProjectId`
- optional `dbPath`
- optional `backupDir`

Requirements:

- Target project must exist.
- All session IDs must exist.
- No-op moves return `changed: 0` and do not create a backup.
- Real changes create a backup and integrity check.

### `ocsm_create_project`

Inputs:

- `worktree`
- optional `name`
- optional `dbPath`
- optional `backupDir`

Requirements:

- `worktree` must exist and be a directory.
- Reuse existing project with matching `worktree`.
- Insert native OpenCode project row only when missing.
- Detect Git when available.

### `ocsm_rename_project`

Inputs:

- `projectId`
- `name`
- optional `dbPath`
- optional `backupDir`

Requirements:

- Update `project.name` only.
- Do not alter `project.worktree`.
- Refuse `Global`.
- Name must not be blank.

### `ocsm_delete_session`

Inputs:

- `sessionId`
- optional `dbPath`
- optional `backupDir`

Requirements:

- Session must exist.
- Delete only the targeted session.

### `ocsm_delete_empty_project`

Inputs:

- `projectId`
- optional `dbPath`
- optional `backupDir`

Requirements:

- Project must exist.
- Project must not be `Global`.
- Project must have zero sessions.

## 9. Mapping CLI requirements

The mapping CLI must:

1. Preview before apply.
2. Support matching by source project, title, path, or explicit session IDs.
3. Support target by `projectId` or `projectWorktree`.
4. Back up before apply.
5. Run integrity check after apply.
6. Keep directory/path rewrite opt-in with `applyDirectoryRewrite: true`.

## 10. Testing requirements

`npm test` must run:

```bash
node --test tests/*.test.mjs
npm run check
```

`npm run check` must syntax-check:

```bash
node --check src/opencode-db.mjs
node --check src/index.mjs
node --check src/plugin.mjs
node --check src/remap-sessions.mjs
```

Tests must use throwaway SQLite DBs in temp directories and must never touch the user's real OpenCode DB.

Current coverage includes:

- deleting sessions
- deleting empty projects
- refusing non-empty project deletion
- renaming projects
- refusing blank/Global renames
- plugin export shape
- plugin list tool
- plugin rename tool mutation path

## 11. Non-goals for this phase

- Rewriting `session.directory` / `session.path` automatically.
- Creating fake folder/project hierarchy in OpenCode DB.
- Embedding the standalone OpenTUI TUI inside OpenCode's own TUI.
- Deleting projects with sessions.
- Publishing to npm before the package metadata and README are reviewed.

## 12. Release readiness checklist

Before publishing:

- [ ] `npm test` passes.
- [ ] `npm pack --dry-run` includes only intended files.
- [ ] README install instructions match the published package name.
- [ ] Local plugin shim tested under `.opencode/plugins/`.
- [ ] NPM plugin install tested with `opencode plugin opencode-session-manager` after publishing.
- [ ] TUI smoke-tested against a copied DB or with backups verified.
- [ ] OpenCode plugin tools smoke-tested with `ocsm_list` and one safe mutation on a temp/copy DB.
