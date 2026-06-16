import fs from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {
  DEFAULT_DB_PATH,
  audit,
  createProject,
  deleteEmptyProject,
  deleteSession,
  listBackups,
  loadOpenCodeData,
  mergeProjects,
  moveSessions,
  renameProject,
  restoreLatestBackup,
  shortProjectName,
} from './opencode-db.mjs';

const MODE_ALL = 'all';
const MODE_CURRENT_PROJECT = 'current-project';
const PROMPT_NONE = 'none';
const PROMPT_SEARCH = 'search';
const PROMPT_CREATE_PROJECT = 'create-project';
const PROMPT_RENAME_PROJECT = 'rename-project';
const PROMPT_MERGE_PROJECT = 'merge-project';

export class OcsmModel {
  constructor({dbPath = DEFAULT_DB_PATH, projectOrderPath = 'project-order.json'} = {}) {
    this.dbPath = dbPath;
    this.projectOrderPath = projectOrderPath;
    this.width = 120;
    this.height = 36;
    this.focus = 'projects';
    this.sessionMode = MODE_ALL;
    this.search = '';
    this.status = 'Loading…';
    this.projects = [];
    this.sessions = [];
    this.projectById = new Map();
    this.filteredSessions = [];
    this.projectRows = [];
    this.collapsedProjects = new Map();
    this.checkedSessions = new Set();
    this.initializedCollapse = false;
    this.selectedProjectRow = 0;
    this.selectedSession = 0;
    this.projectScroll = 0;
    this.sessionScroll = 0;
    this.promptMode = PROMPT_NONE;
    this.promptLabel = '';
    this.promptValue = '';
    this.promptRef = '';
  }

  load() {
    const data = loadOpenCodeData(this.dbPath);
    this.sessions = data.sessions;
    this.projects = applyProjectOrder(data.projects, loadProjectOrder(this.projectOrderPath));
    this.projectById = new Map();
    for (const project of this.projects) {
      this.projectById.set(project.id, project);
      if (!this.initializedCollapse) {
        this.collapsedProjects.set(project.id, true);
      }
    }
    this.initializedCollapse = true;
    this.recompute();
    this.pruneChecked();
    this.status = `Loaded ${this.sessions.length} sessions and ${this.projects.length} projects from OpenCode DB`;
  }

  handleKey(key) {
    if (this.promptMode !== PROMPT_NONE) {
      return this.handlePromptKey(key);
    }
    switch (key) {
      case 'q':
      case 'ctrl+c':
        return 'quit';
      case 'tab':
        this.focus = this.focus === 'projects' ? 'sessions' : 'projects';
        break;
      case 'up':
      case 'k':
        this.move(-1);
        break;
      case 'down':
      case 'j':
        this.move(1);
        break;
      case 'pageup':
        this.move(-10);
        break;
      case 'pagedown':
        this.move(10);
        break;
      case 'r':
      case 'R':
        this.status = 'Reloading OpenCode DB…';
        this.safeAction(() => this.load());
        break;
      case 'u':
        this.status = 'Restoring latest backup…';
        this.safeAction(() => {
          const result = restoreLatestBackup({dbPath: this.dbPath});
          this.load();
          this.status = `Restored latest backup: ${result.backupPath}. Safety copy: ${result.safetyCopy}. Integrity: ${result.integrity}`;
        });
        break;
      case 'b':
        this.safeAction(() => {
          const backups = listBackups();
          this.status = backups.length ? `Latest backup: ${backups[0].path} (${backups[0].size} bytes). Total backups: ${backups.length}` : 'No OCSM/OpenCode backups found.';
        });
        break;
      case 'g':
        this.safeAction(() => {
          const result = audit({dbPath: this.dbPath});
          this.status = `Audit: ${result.projectCount} projects, ${result.sessionCount} sessions, ${result.emptyProjects.length} empty projects, ${result.globalSessions.length} Global sessions, ${result.missingSessionPaths.length} missing session paths, ${result.suggestions.length} suggestions.`;
        });
        break;
      case 'v':
        this.previewMove();
        break;
      case 'm': {
        const row = this.selectedRow();
        if (this.focus !== 'projects' || !row || row.type !== 'project' || row.project.id === 'global') {
          this.status = 'Select a non-Global source project to merge.';
          break;
        }
        this.startPrompt(PROMPT_MERGE_PROJECT, 'Merge project into target project ID', '', row.project.id);
        break;
      }
      case '/':
        this.startPrompt(PROMPT_SEARCH, 'Search sessions', this.search, '');
        break;
      case 'n':
        this.startPrompt(PROMPT_CREATE_PROJECT, 'New OpenCode project path', process.cwd(), '');
        break;
      case 'e': {
        const row = this.selectedRow();
        if (this.focus !== 'projects' || !row || row.type !== 'project') {
          this.status = 'Select a project row to rename.';
        } else if (row.project.id === 'global') {
          this.status = 'Global project cannot be renamed.';
        } else {
          this.startPrompt(PROMPT_RENAME_PROJECT, 'Edit project display name', shortProjectName(row.project), row.project.id);
        }
        break;
      }
      case 'enter':
      case 'c':
        this.toggleProjectCollapse();
        break;
      case 'space':
        this.toggleCheckedSelection();
        break;
      case 'x':
      case 'X': {
        const count = this.checkedSessions.size;
        this.checkedSessions.clear();
        this.status = count ? `Cleared ${count} checked session(s).` : 'No checked sessions to clear.';
        break;
      }
      case 'a':
      case 'A':
        this.moveSelection(this.selectedTargetProject(), '');
        break;
      case 'd':
      case 'D':
        this.moveSelection(this.projectById.get('global'), '');
        break;
      case '[':
        this.moveProjectOrder(-1);
        break;
      case ']':
        this.moveProjectOrder(1);
        break;
      case 'backspace':
      case 'delete':
        this.deleteSelection();
        break;
      case 'f':
      case 'F':
        this.sessionMode = this.sessionMode === MODE_ALL ? MODE_CURRENT_PROJECT : MODE_ALL;
        this.status = this.sessionMode === MODE_ALL ? 'Showing all sessions.' : 'Showing sessions for selected project.';
        this.recompute();
        break;
      case 'o':
        return this.openSelectedSession();
      case 'h': {
        const session = this.selectedSessionAnyPane();
        this.status = session?.id ? `Run: opencode -s ${session.id}` : 'No session selected.';
        break;
      }
      default:
        if (/^[1-9]$/.test(key)) {
          const project = this.shortcutProjects()[Number(key) - 1];
          if (project) this.moveSelection(project, `[${key}] `);
        }
    }
  }

  handlePromptKey(key) {
    if (key === 'esc' || key === 'ctrl+c') {
      this.promptMode = PROMPT_NONE;
      this.status = 'Input cancelled.';
      return;
    }
    if (key === 'enter') {
      const value = this.promptValue.trim();
      const mode = this.promptMode;
      const ref = this.promptRef;
      this.promptMode = PROMPT_NONE;
      if (mode === PROMPT_SEARCH) {
        this.search = value;
        this.selectedSession = 0;
        this.recompute();
        this.status = value ? `Filtering sessions by: ${value}` : 'Search cleared.';
      } else if (mode === PROMPT_CREATE_PROJECT) {
        if (!value) {
          this.status = 'Create project cancelled.';
        } else {
          this.safeAction(() => {
            const result = createProject({dbPath: this.dbPath, worktree: value});
            this.load();
            this.status = result.created ? `Created project at ${result.project.worktree}. Backup: ${result.backupPath}. Integrity: ${result.integrity}` : `Project already exists: ${result.project.worktree}`;
          });
        }
      } else if (mode === PROMPT_RENAME_PROJECT) {
        if (!value) {
          this.status = 'Rename project cancelled.';
        } else {
          this.safeAction(() => {
            const result = renameProject({dbPath: this.dbPath, projectId: ref, name: value});
            this.load();
            this.status = `Renamed project to ${result.project.name}. Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
          });
        }
      } else if (mode === PROMPT_MERGE_PROJECT) {
        if (!value) {
          this.status = 'Merge cancelled.';
        } else {
          const targetProjectId = this.resolveProjectId(value);
          this.safeAction(() => {
            const result = mergeProjects({dbPath: this.dbPath, sourceProjectId: ref, targetProjectId});
            this.load();
            this.status = `Merged ${shortProjectName(result.source)} into ${shortProjectName(result.target)} (${result.moved} session(s)). Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
          });
        }
      }
      return;
    }
    if (key === 'backspace') {
      this.promptValue = this.promptValue.slice(0, -1);
      return;
    }
    if (key === 'space') {
      this.promptValue += ' ';
      return;
    }
    if (key.length === 1) {
      this.promptValue += key;
    }
  }

  safeAction(fn) {
    try {
      fn();
    } catch (error) {
      this.status = error.message;
    }
  }

  startPrompt(mode, label, value, ref) {
    this.promptMode = mode;
    this.promptLabel = label;
    this.promptValue = value;
    this.promptRef = ref;
  }

  recompute() {
    this.filteredSessions = this.computeFilteredSessions();
    this.projectRows = this.computeProjectRows();
    this.selectedSession = clamp(this.selectedSession, 0, Math.max(0, this.filteredSessions.length - 1));
    this.selectedProjectRow = clamp(this.selectedProjectRow, 0, Math.max(0, this.projectRows.length - 1));
    this.ensureVisible();
  }

  computeFilteredSessions() {
    const query = this.search.trim().toLowerCase();
    let base = this.sessions;
    if (this.sessionMode === MODE_CURRENT_PROJECT) {
      const target = this.selectedTargetProject();
      base = base.filter((session) => session.project_id === target?.id);
    }
    if (!query) return [...base];
    return base.filter((session) => {
      const project = this.projectById.get(session.project_id);
      return `${session.title} ${session.directory} ${session.path} ${shortProjectName(project)}`.toLowerCase().includes(query);
    });
  }

  computeProjectRows() {
    const rows = [];
    for (const project of this.projects) {
      rows.push({type: 'project', project});
      if (this.collapsedProjects.get(project.id)) continue;
      let count = 0;
      for (const session of this.sessions) {
        if (session.project_id !== project.id) continue;
        if (count < 30) rows.push({type: 'session', project, session});
        count += 1;
      }
      if (count > 30) rows.push({type: 'more', project, count: count - 30});
    }
    return rows;
  }

  move(delta) {
    if (this.focus === 'sessions') {
      this.selectedSession = clamp(this.selectedSession + delta, 0, Math.max(0, this.filteredSessions.length - 1));
    } else {
      this.selectedProjectRow = clamp(this.selectedProjectRow + delta, 0, Math.max(0, this.projectRows.length - 1));
      if (this.sessionMode === MODE_CURRENT_PROJECT) {
        this.filteredSessions = this.computeFilteredSessions();
        this.selectedSession = clamp(this.selectedSession, 0, Math.max(0, this.filteredSessions.length - 1));
      }
    }
    this.ensureVisible();
  }

  ensureVisible() {
    const bodyHeight = Math.max(3, this.height - 11);
    if (this.selectedProjectRow < this.projectScroll) this.projectScroll = this.selectedProjectRow;
    if (this.selectedProjectRow >= this.projectScroll + bodyHeight) this.projectScroll = this.selectedProjectRow - bodyHeight + 1;
    if (this.selectedSession < this.sessionScroll) this.sessionScroll = this.selectedSession;
    if (this.selectedSession >= this.sessionScroll + Math.floor(bodyHeight / 2)) this.sessionScroll = this.selectedSession - Math.floor(bodyHeight / 2) + 1;
  }

  render() {
    if (this.promptMode !== PROMPT_NONE) return this.renderPrompt();
    const footerHeight = 9;
    const bodyHeight = Math.max(5, this.height - footerHeight - 2);
    const leftWidth = Math.floor(this.width * 0.68);
    const rightWidth = Math.max(20, this.width - leftWidth - 1);
    const left = this.renderProjects(leftWidth - 4, bodyHeight - 2).split('\n');
    const right = this.renderSessions(rightWidth - 4, bodyHeight - 2).split('\n');
    const bodyLines = drawColumns(left, right, leftWidth, rightWidth, bodyHeight, this.focus);
    return [this.renderHeader(), ...bodyLines, this.renderFooter()].join('\n');
  }

  renderPrompt() {
    const line = `${this.promptLabel}\n> ${this.promptValue}\n\nenter: accept   esc: cancel`;
    return drawBox(line.split('\n'), Math.min(80, Math.max(30, this.width - 8)), 'Input', true).join('\n');
  }

  renderProjects(width, height) {
    const lines = [`OpenCode Projects  ${this.scrollInfo(this.projectScroll, this.projectRows.length, height - 2)}`, ''];
    if (!this.projectRows.length) {
      lines.push('No OpenCode projects found.');
    } else {
      const start = clamp(this.projectScroll, 0, Math.max(0, this.projectRows.length - 1));
      const end = Math.min(this.projectRows.length, start + Math.max(1, height - 2));
      for (let i = start; i < end; i += 1) {
        const row = this.projectRows[i];
        const prefix = this.focus === 'projects' && i === this.selectedProjectRow ? '> ' : '  ';
        lines.push(truncate(prefix + this.projectRowLine(row), width));
      }
    }
    return lines.join('\n');
  }

  projectRowLine(row) {
    if (row.type === 'project') {
      const shortcutIndex = this.shortcutProjects().findIndex((project) => project.id === row.project.id);
      const shortcut = shortcutIndex >= 0 ? `[${shortcutIndex + 1}] ` : '';
      const marker = this.collapsedProjects.get(row.project.id) ? '▸' : '▾';
      return `${marker} ${shortcut}${this.checkboxProject(row.project)} ${shortProjectName(row.project)} (${row.project.session_count ?? row.project.sessionCount ?? 0})`;
    }
    if (row.type === 'session') return `  ├─ ${this.checkboxSession(row.session)} ${row.session.title}`;
    if (row.type === 'more') return `  └─ … ${row.count} more`;
    return '';
  }

  renderSessions(width, height) {
    const mode = this.sessionMode === MODE_CURRENT_PROJECT ? `Project: ${shortProjectName(this.selectedTargetProject())}` : 'All sessions';
    const visibleHeight = Math.max(1, Math.floor((height - 3) / 2));
    const lines = [`Session Search  ${this.scrollInfo(this.sessionScroll, this.filteredSessions.length, visibleHeight)}`, truncate(`${mode} | DB: ${this.dbPath}`, width), ''];
    if (!this.filteredSessions.length) {
      lines.push('No sessions match current filter.');
    } else {
      const start = clamp(this.sessionScroll, 0, Math.max(0, this.filteredSessions.length - 1));
      const end = Math.min(this.filteredSessions.length, start + visibleHeight);
      for (let i = start; i < end; i += 1) {
        const session = this.filteredSessions[i];
        const project = this.projectById.get(session.project_id);
        const prefix = this.focus === 'sessions' && i === this.selectedSession ? '> ' : '  ';
        lines.push(truncate(prefix + this.checkboxSession(session) + ' ' + session.title, width));
        lines.push(truncate(`    ${shortProjectName(project)} · ${shorten(pathOrDir(session), 42)} · ${formatAge(session.time_updated)}`, width));
      }
    }
    return lines.join('\n');
  }

  renderFooter() {
    const target = this.selectedTargetProject();
    return [
      `Focus: ${this.focus}   Target: ${shortProjectName(target)}   Checked: ${this.checkedSessions.size}   Search: ${this.search || 'none'}`,
      `Path: ${shorten(target?.worktree || '', this.width - 8)}`,
      truncate(this.status, this.width - 2),
      'Tab: switch pane   /: search   r/R: reload DB   g: audit   b: backups   u: undo latest backup',
      '1-9: quick move   v: preview move   a: move to target   d: move to Global   m: merge selected project',
      'j/k/arrows: move   PgUp/PgDn: jump   Space: check/uncheck   x: clear checked   [ / ]: reorder',
      'Del/Backspace: delete session/empty project   c/Enter: toggle   n: new project   e: edit project   f: filter',
      'o: open session   h: show command   q/Ctrl+C: quit',
    ].map((line) => truncate(line, this.width)).join('\n');
  }

  renderHeader() {
    const left = `OCSM OpenTUI  Projects:${this.projects.length}  Sessions:${this.sessions.length}  Checked:${this.checkedSessions.size}`;
    const right = `Health: ${this.healthSummary()}`;
    return left + ' '.repeat(Math.max(1, this.width - stripAnsiWidth(left) - stripAnsiWidth(right) - 2)) + right;
  }

  healthSummary() {
    let global = 0;
    let empty = 0;
    let missing = 0;
    for (const project of this.projects) {
      if (project.id !== 'global' && Number(project.session_count || 0) === 0) empty += 1;
    }
    for (const session of this.sessions) {
      if (session.project_id === 'global') global += 1;
      const p = pathOrDir(session);
      if (p && (!fs.existsSync(p) || !fs.statSync(p).isDirectory())) missing += 1;
    }
    const parts = [];
    if (global) parts.push(`${global} global`);
    if (empty) parts.push(`${empty} empty`);
    if (missing) parts.push(`${missing} missing paths`);
    return parts.join(', ') || 'ok';
  }

  scrollInfo(start, total, visible) {
    if (total <= Math.max(1, visible)) return '';
    const end = Math.min(total, start + Math.max(1, visible));
    return `[${start + 1}-${end}/${total}]`;
  }

  selectedRow() {
    return this.projectRows[this.selectedProjectRow] ?? null;
  }

  selectedTargetProject() {
    const row = this.selectedRow();
    if (row?.project?.id) return row.project;
    return this.projects[0] ?? null;
  }

  selectedLeftSession() {
    return this.filteredSessions[this.selectedSession] ?? null;
  }

  selectedSessionAnyPane() {
    if (this.focus === 'sessions') return this.selectedLeftSession();
    const row = this.selectedRow();
    if (row?.type === 'session') return row.session;
    return this.selectedLeftSession();
  }

  shortcutProjects() {
    return this.projects.slice(0, 9);
  }

  toggleProjectCollapse() {
    const project = this.selectedTargetProject();
    if (!project?.id) {
      this.status = 'No project selected.';
      return;
    }
    if (this.collapsedProjects.get(project.id)) {
      this.collapsedProjects.delete(project.id);
      this.status = `Expanded ${shortProjectName(project)}.`;
    } else {
      this.collapsedProjects.set(project.id, true);
      this.status = `Collapsed ${shortProjectName(project)}.`;
    }
    this.recompute();
  }

  toggleCheckedSelection() {
    if (this.focus === 'projects') {
      const row = this.selectedRow();
      if (row?.type === 'project') {
        const sessions = this.projectSessions(row.project.id);
        if (!sessions.length) {
          this.status = `${shortProjectName(row.project)} has no sessions to check.`;
          return;
        }
        const all = sessions.every((session) => this.checkedSessions.has(session.id));
        for (const session of sessions) {
          if (all) this.checkedSessions.delete(session.id);
          else this.checkedSessions.add(session.id);
        }
        this.status = `${all ? 'Unchecked' : 'Checked'} ${sessions.length} session(s) in ${shortProjectName(row.project)}.`;
        return;
      }
      if (row?.type === 'session') {
        this.toggleChecked(row.session);
        return;
      }
    }
    const session = this.selectedLeftSession();
    if (!session?.id) {
      this.status = 'No session selected to check.';
      return;
    }
    this.toggleChecked(session);
  }

  toggleChecked(session) {
    if (this.checkedSessions.has(session.id)) {
      this.checkedSessions.delete(session.id);
      this.status = `Unchecked "${session.title}".`;
    } else {
      this.checkedSessions.add(session.id);
      this.status = `Checked "${session.title}".`;
    }
  }

  projectSessions(projectId) {
    return this.sessions.filter((session) => session.project_id === projectId);
  }

  getMoveSource() {
    if (this.checkedSessions.size) {
      return {name: `${this.checkedSessions.size} checked session(s)`, ids: [...this.checkedSessions], kind: 'checked'};
    }
    if (this.focus === 'projects') {
      const row = this.selectedRow();
      if (row?.type === 'project') return {name: shortProjectName(row.project), ids: this.projectSessions(row.project.id).map((session) => session.id), kind: 'project'};
      if (row?.type === 'session') return {name: row.session.title, ids: [row.session.id], kind: 'session'};
    }
    const session = this.selectedLeftSession();
    return session?.id ? {name: session.title, ids: [session.id], kind: 'session'} : {name: '', ids: [], kind: ''};
  }

  moveSelection(target, label) {
    const source = this.getMoveSource();
    if (!target?.id || !source.ids.length) {
      this.status = 'Select a session/project and target project first.';
      return;
    }
    this.safeAction(() => {
      const result = moveSessions({dbPath: this.dbPath, sessionIds: source.ids, targetProjectId: target.id, rewrite: false});
      this.load();
      this.status = `${label}Moved ${source.kind} "${source.name}" (${result.changed} session(s)) to ${shortProjectName(target)}. Backup: ${result.backupPath || 'none'}. Integrity: ${result.integrity}`;
    });
  }

  deleteSelection() {
    if (this.focus === 'projects') {
      const row = this.selectedRow();
      if (row?.type === 'project') {
        this.safeAction(() => {
          const result = deleteEmptyProject({dbPath: this.dbPath, projectId: row.project.id});
          this.load();
          this.status = `Deleted empty project ${shortProjectName(result.project)}. Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
        });
        return;
      }
      if (row?.type === 'session') {
        this.deleteSession(row.session);
        return;
      }
    }
    const session = this.selectedLeftSession();
    if (!session?.id) {
      this.status = 'Select a session or empty project to delete.';
      return;
    }
    this.deleteSession(session);
  }

  deleteSession(session) {
    this.safeAction(() => {
      const result = deleteSession({dbPath: this.dbPath, sessionId: session.id});
      this.load();
      this.status = `Deleted session "${result.session.title}". Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
    });
  }

  previewMove() {
    const source = this.getMoveSource();
    const target = this.selectedTargetProject();
    if (!target?.id || !source.ids.length) {
      this.status = 'Select a session/project and target project first.';
      return;
    }
    let changed = 0;
    const sources = new Set();
    for (const id of source.ids) {
      const session = this.sessions.find((candidate) => candidate.id === id);
      if (session && session.project_id !== target.id) {
        changed += 1;
        sources.add(shortProjectName(this.projectById.get(session.project_id)));
      }
    }
    this.status = `Preview: moving ${source.kind} "${source.name}" to ${shortProjectName(target)} would change ${changed}/${source.ids.length} session(s) from ${sources.size} source project(s).`;
  }

  moveProjectOrder(delta) {
    if (this.focus !== 'projects') {
      this.status = 'Select a project row to reorder.';
      return;
    }
    const row = this.selectedRow();
    if (!row || row.type !== 'project') {
      this.status = 'Select a project row to reorder.';
      return;
    }
    if (row.project.id === 'global') {
      this.status = 'Global stays pinned at the top.';
      return;
    }
    const index = this.projects.findIndex((project) => project.id === row.project.id);
    const target = index + delta;
    if (index <= 0 || target <= 0 || target >= this.projects.length) {
      this.status = `${shortProjectName(row.project)} cannot move further.`;
      return;
    }
    const [project] = this.projects.splice(index, 1);
    this.projects.splice(target, 0, project);
    saveProjectOrder(this.projectOrderPath, this.projects);
    this.recompute();
    this.selectProjectRow(project.id);
    this.status = `Moved ${shortProjectName(project)} in project order.`;
  }

  selectProjectRow(projectId) {
    const index = this.projectRows.findIndex((row) => row.type === 'project' && row.project.id === projectId);
    if (index >= 0) {
      this.selectedProjectRow = index;
      this.ensureVisible();
    }
  }

  pruneChecked() {
    const valid = new Set(this.sessions.map((session) => session.id));
    for (const id of [...this.checkedSessions]) {
      if (!valid.has(id)) this.checkedSessions.delete(id);
    }
  }

  checkboxSession(session) {
    return this.checkedSessions.has(session.id) ? '[x]' : '[ ]';
  }

  checkboxProject(project) {
    const sessions = this.projectSessions(project.id);
    if (!sessions.length) return '[ ]';
    const checked = sessions.filter((session) => this.checkedSessions.has(session.id)).length;
    if (checked === sessions.length) return '[x]';
    if (checked > 0) return '[-]';
    return '[ ]';
  }

  openSelectedSession(env = process.env) {
    const session = this.selectedSessionAnyPane();
    if (!session?.id) {
      this.status = 'No session selected.';
      return;
    }
    let cwd = session.directory;
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      cwd = process.cwd();
    }
    if (resolveOpenMode(env) === 'tty') {
      this.status = `Opening in current terminal: opencode -s ${session.id}`;
      return {type: 'open-session-tty', command: 'opencode', args: ['-s', session.id], cwd};
    }
    const terminal = resolveUserTerminalCommand(env.TERMINAL || 'xdg-terminal-exec');
    const child = spawn(terminal.command, [...terminal.args, 'opencode', '-s', session.id], {cwd, detached: true, stdio: 'ignore'});
    child.on('error', (error) => {
      this.status = `Open failed: ${error.message}. Run manually: opencode -s ${session.id}`;
    });
    child.unref();
    this.status = `Launching in your terminal: opencode -s ${session.id}`;
  }

  resolveProjectId(value) {
    const trimmed = value.trim();
    const project = this.projects.find((candidate) => candidate.id === trimmed || candidate.name?.toLowerCase() === trimmed.toLowerCase() || shortProjectName(candidate).toLowerCase() === trimmed.toLowerCase());
    return project?.id || trimmed;
  }
}

export async function runTui(config = {}) {
  const {BoxRenderable, TextRenderable, createCliRenderer, RGBA, StyledText, createTextAttributes} = await import('@opentui/core');
  const theme = loadTuiTheme({RGBA, createTextAttributes});
  const model = new OcsmModel(config);
  model.safeAction(() => model.load());
  const renderer = await createCliRenderer({screenMode: 'alternate-screen', exitOnCtrlC: false, clearOnShutdown: true, backgroundColor: theme.bg});
  const root = new BoxRenderable(renderer, {id: 'root', width: '100%', height: '100%', flexDirection: 'column', backgroundColor: theme.bg});
  const screen = new TextRenderable(renderer, {id: 'ocsm-screen', content: '', width: '100%', height: '100%', fg: theme.fg, bg: theme.bg});
  root.add(screen);
  renderer.root.add(root);

  const redraw = () => {
    model.width = renderer.width || process.stdout.columns || 120;
    model.height = renderer.height || process.stdout.rows || 36;
    screen.content = colorizeRender(model.render(), StyledText, theme);
    renderer.requestRender();
  };

  renderer.keyInput.on('keypress', (event) => {
    const key = normalizeKey(event);
    const result = model.handleKey(key);
    if (result === 'quit') {
      renderer.destroy();
      return;
    }
    if (result?.type === 'open-session-tty') {
      renderer.destroy();
      const child = spawnSync(result.command, result.args, {cwd: result.cwd, stdio: 'inherit'});
      process.exit(child.status ?? 1);
    }
    redraw();
  });
  renderer.on('resize', redraw);
  redraw();
  renderer.start();
}

export function renderPreview(config = {}) {
  const model = new OcsmModel(config);
  model.safeAction(() => model.load());
  model.width = config.width || 120;
  model.height = config.height || 36;
  return model.render();
}

export function resolveUserTerminalCommand(configured) {
  const [command, ...args] = configured.split(/\s+/).filter(Boolean);
  return {command, args};
}

export function resolveOpenMode(env = process.env) {
  return env.OCSM_OPEN_MODE === 'tty' ? 'tty' : 'terminal';
}

function normalizeKey(event) {
  if (event.ctrl && event.name === 'c') return 'ctrl+c';
  if (event.name === 'return') return 'enter';
  if (event.name === 'escape') return 'esc';
  if (event.name === 'space') return 'space';
  if (event.name === 'backspace') return 'backspace';
  if (event.name === 'delete') return 'delete';
  if (event.name === 'pageup') return 'pageup';
  if (event.name === 'pagedown') return 'pagedown';
  if (event.name === 'tab') return 'tab';
  if (event.name === 'up' || event.name === 'down') return event.name;
  if (event.sequence && event.sequence.length === 1) return event.sequence;
  return event.name || event.sequence || '';
}

function colorizeRender(text, StyledText, theme) {
  const chunks = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    appendStyledLine(chunks, lines[i], i, theme);
    if (i < lines.length - 1) chunks.push(chunk('\n'));
  }
  return new StyledText(chunks);
}

function loadTuiTheme({RGBA, createTextAttributes}) {
  // Follow the terminal's active theme instead of hardcoding Omarchy/Tokyo Night
  // RGB values. In Ghostty/Omarchy these indexes resolve through the user's
  // current palette, so changing the terminal theme changes the TUI with it.
  return {
    fg: RGBA.defaultForeground(),
    bg: RGBA.defaultBackground(),
    accent: RGBA.fromIndex(4),
    title: RGBA.fromIndex(4),
    selected: RGBA.fromIndex(12),
    muted: RGBA.fromIndex(8),
    border: RGBA.fromIndex(8),
    error: RGBA.fromIndex(1),
    warning: RGBA.fromIndex(3),
    bold: createTextAttributes({bold: true}),
    dim: createTextAttributes({dim: true}),
  };
}

function appendStyledLine(chunks, line, lineIndex, theme) {
  if (lineIndex === 0) {
    const healthAt = line.indexOf('Health:');
    if (healthAt >= 0) {
      chunks.push(chunk(line.slice(0, healthAt), theme.accent, theme.bold));
      chunks.push(chunk(line.slice(healthAt), theme.border));
    } else {
      chunks.push(chunk(line, theme.accent, theme.bold));
    }
    return;
  }

  if (line.includes('Load failed') || line.includes('failed') || line.includes('error') || line.includes('Error')) {
    chunks.push(chunk(line, theme.error, theme.bold));
    return;
  }

  if (line.startsWith('Focus:') || line.startsWith('Path:')) {
    const separator = line.indexOf(':') + 1;
    chunks.push(chunk(line.slice(0, separator), theme.accent, theme.bold));
    chunks.push(chunk(line.slice(separator), theme.fg));
    return;
  }

  if (isHelpLine(line)) {
    appendHelpLine(chunks, line, theme);
    return;
  }

  if (line.includes('> ')) {
    appendSelectedLine(chunks, line, theme);
    return;
  }

  if (line.includes('╔') || line.includes('╗') || line.includes('╚') || line.includes('╝') || line.includes('║') || line.includes('═')) {
    appendBorderAwareLine(chunks, line, theme.title, theme.border, theme.fg, theme.bold);
    return;
  }

  if (line.includes('┌') || line.includes('┐') || line.includes('└') || line.includes('┘') || line.includes('│') || line.includes('─')) {
    chunks.push(chunk(line, theme.border));
    return;
  }

  if (/^\s{4,}/.test(line) || line.includes(' · ')) {
    chunks.push(chunk(line, theme.muted));
    return;
  }

  chunks.push(chunk(line, theme.fg));
}

function appendSelectedLine(chunks, line, theme) {
  const selectedAt = line.indexOf('> ');
  if (selectedAt > 0) chunks.push(chunk(line.slice(0, selectedAt), theme.title, theme.bold));
  const rightBorderAt = findFirstIndex(line, selectedAt, ['║', '│']);
  if (rightBorderAt >= 0) {
    chunks.push(chunk(line.slice(selectedAt, rightBorderAt).trimEnd(), theme.selected, theme.bold));
    chunks.push(chunk(line.slice(selectedAt + line.slice(selectedAt, rightBorderAt).trimEnd().length, rightBorderAt), theme.fg));
    appendStyledLine(chunks, line.slice(rightBorderAt), 999, theme);
  } else {
    chunks.push(chunk(line.slice(selectedAt), theme.selected, theme.bold));
  }
}

function appendHelpLine(chunks, line, theme) {
  const keyPattern = /(Tab|\/|r\/R|g|b|u|1-9|v|a|d|m|j\/k\/arrows|PgUp\/PgDn|Space|x|\[ \/ \]|Del\/Backspace|c\/Enter|n|e|f|o|h|q\/Ctrl\+C):/g;
  let start = 0;
  for (const match of line.matchAll(keyPattern)) {
    if (match.index > start) chunks.push(chunk(line.slice(start, match.index), theme.fg));
    chunks.push(chunk(match[0], theme.accent, theme.bold));
    start = match.index + match[0].length;
  }
  if (start < line.length) chunks.push(chunk(line.slice(start), theme.fg));
}

function appendBorderAwareLine(chunks, line, focusedColor, inactiveColor, contentColor, focusedAttr) {
  let start = 0;
  const focusedChars = new Set(['╔', '╗', '╚', '╝', '║', '═']);
  const inactiveChars = new Set(['┌', '┐', '└', '┘', '│', '─']);
  for (let i = 0; i < line.length; i += 1) {
    const isFocused = focusedChars.has(line[i]);
    const isInactive = inactiveChars.has(line[i]);
    if (!isFocused && !isInactive) continue;
    if (i > start) chunks.push(chunk(line.slice(start, i), contentColor));
    const activeSet = isFocused ? focusedChars : inactiveChars;
    const color = isFocused ? focusedColor : inactiveColor;
    const attrs = isFocused ? focusedAttr : 0;
    let end = i + 1;
    while (end < line.length && activeSet.has(line[end])) end += 1;
    chunks.push(chunk(line.slice(i, end), color, attrs));
    start = end;
    i = end - 1;
  }
  if (start < line.length) chunks.push(chunk(line.slice(start), contentColor));
}

function isHelpLine(line) {
  return line.startsWith('Tab:') || line.startsWith('1-9:') || line.startsWith('j/k/') || line.startsWith('Del/') || line.startsWith('o:');
}

function findFirstIndex(value, from, needles) {
  let result = -1;
  for (const needle of needles) {
    const index = value.indexOf(needle, from);
    if (index >= 0 && (result < 0 || index < result)) result = index;
  }
  return result;
}

function chunk(text, fg = null, attributes = 0) {
  const out = {__isChunk: true, text};
  if (fg) out.fg = fg;
  if (attributes) out.attributes = attributes;
  return out;
}

function loadProjectOrder(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed.projectOrder) ? parsed.projectOrder.filter(Boolean) : [];
  } catch {
    return [];
  }
}

function saveProjectOrder(filePath, projects) {
  const projectOrder = projects.filter((project) => project.id !== 'global').map((project) => project.id);
  fs.writeFileSync(filePath, `${JSON.stringify({projectOrder}, null, 2)}\n`);
}

function applyProjectOrder(projects, order) {
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...projects].sort((a, b) => {
    if (a.id === 'global') return -1;
    if (b.id === 'global') return 1;
    const ar = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const br = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
    if (ar !== br) return ar - br;
    return shortProjectName(a).localeCompare(shortProjectName(b));
  });
}

function drawColumns(left, right, leftWidth, rightWidth, height, focus) {
  const leftBox = drawBox(left, leftWidth, 'projects', focus === 'projects');
  const rightBox = drawBox(right, rightWidth, 'sessions', focus === 'sessions');
  const lines = [];
  for (let i = 0; i < height; i += 1) {
    lines.push((leftBox[i] || '').padEnd(leftWidth) + ' ' + (rightBox[i] || '').padEnd(rightWidth));
  }
  return lines;
}

function drawBox(lines, width, title, focused = false) {
  const safeWidth = Math.max(10, width);
  const border = focused ? '═' : '─';
  const leftCorner = focused ? '╔' : '┌';
  const rightCorner = focused ? '╗' : '┐';
  const bottomLeft = focused ? '╚' : '└';
  const bottomRight = focused ? '╝' : '┘';
  const vertical = focused ? '║' : '│';
  const label = ` ${title} `;
  const top = leftCorner + label + border.repeat(Math.max(0, safeWidth - label.length - 2)) + rightCorner;
  const body = lines.map((line) => vertical + truncate(line, safeWidth - 2).padEnd(safeWidth - 2) + vertical);
  const bottom = bottomLeft + border.repeat(safeWidth - 2) + bottomRight;
  return [top, ...body, bottom];
}

function pathOrDir(session) {
  return session.directory || session.path || '';
}

function formatAge(epochSeconds) {
  if (!epochSeconds) return 'n/a';
  let diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(epochSeconds));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function shorten(value, maxLen) {
  if (!value || maxLen <= 1 || value.length <= maxLen) return value || '';
  return `…${value.slice(-(maxLen - 1))}`;
}

function truncate(value, maxLen) {
  const stringValue = String(value ?? '');
  if (maxLen <= 0 || stringValue.length <= maxLen) return stringValue;
  return `${stringValue.slice(0, maxLen - 1)}…`;
}

function stripAnsiWidth(value) {
  return String(value).replace(/\u001b\[[0-9;]*m/g, '').length;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
