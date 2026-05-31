#!/usr/bin/env node
import blessed from 'blessed';
import {spawn} from 'node:child_process';
import fs, {existsSync} from 'node:fs';
import {
  DEFAULT_DB_PATH,
  createProject,
  deleteEmptyProject,
  deleteSession,
  loadOpenCodeData,
  moveSessions,
  renameProject,
  shortProjectName,
} from './opencode-db.mjs';

const MODE_ALL = 'all';
const MODE_CURRENT_PROJECT = 'current-project';
const PROJECT_ORDER_PATH = new URL('../project-order.json', import.meta.url);

class App {
  constructor() {
    this.dbPath = DEFAULT_DB_PATH;
    this.search = '';
    this.focus = 'projects';
    this.sessionMode = MODE_ALL;
    this.status = 'Loading…';
    this.selectedSessionIndex = 0;
    this.selectedProjectRowIndex = 0;
    this.sessions = [];
    this.projects = [];
    this.filteredSessions = [];
    this.projectRows = [];
    this.collapsedProjectIds = new Set();
    this.checkedSessionIds = new Set();
    this.projectOrder = loadProjectOrder();
    this.hasInitializedCollapsedProjects = false;
    this.loadData();
    this.initUi();
    this.render();
  }

  loadData() {
    try {
      const {sessions, projects} = loadOpenCodeData(this.dbPath);
      this.sessions = sessions;
      this.projects = this.applyProjectOrder(projects);
      this.projectById = new Map(projects.map((project) => [project.id, project]));
      if (!this.hasInitializedCollapsedProjects) {
        this.collapsedProjectIds = new Set(this.projects.map((project) => project.id));
        this.hasInitializedCollapsedProjects = true;
      }
      this.filteredSessions = this.computeFilteredSessions();
      this.projectRows = this.computeProjectRows();
      this.pruneCheckedSessions();
      this.selectedSessionIndex = clamp(this.selectedSessionIndex, 0, Math.max(0, this.filteredSessions.length - 1));
      this.selectedProjectRowIndex = clamp(this.selectedProjectRowIndex, 0, Math.max(0, this.projectRows.length - 1));
      this.status = `Loaded ${this.sessions.length} sessions and ${this.projects.length} projects from OpenCode DB`;
    } catch (error) {
      this.status = `Load failed: ${error.message}`;
      this.sessions = [];
      this.projects = [];
      this.projectById = new Map();
      this.filteredSessions = [];
      this.projectRows = [];
    }
  }

  applyProjectOrder(projects) {
    const rank = new Map(this.projectOrder.map((id, index) => [id, index]));
    return [...projects].sort((a, b) => {
      if (a.id === 'global') return -1;
      if (b.id === 'global') return 1;
      const aRank = rank.has(a.id) ? rank.get(a.id) : Number.POSITIVE_INFINITY;
      const bRank = rank.has(b.id) ? rank.get(b.id) : Number.POSITIVE_INFINITY;
      if (aRank !== bRank) return aRank - bRank;
      return shortProjectName(a).localeCompare(shortProjectName(b));
    });
  }

  saveCurrentProjectOrder() {
    this.projectOrder = this.projects.filter((project) => project.id !== 'global').map((project) => project.id);
    saveProjectOrder(this.projectOrder);
  }

  moveSelectedProjectOrder(delta) {
    const row = this.getSelectedProjectRow();
    if (this.focus !== 'projects' || row?.type !== 'project') {
      this.status = 'Select a project row to reorder.';
      this.render();
      return;
    }
    if (row.project.id === 'global') {
      this.status = 'Global stays pinned at the top.';
      this.render();
      return;
    }

    const projectIndex = this.projects.findIndex((project) => project.id === row.project.id);
    const targetIndex = projectIndex + delta;
    if (projectIndex <= 0 || targetIndex <= 0 || targetIndex >= this.projects.length) {
      this.status = `${shortProjectName(row.project)} cannot move further ${delta < 0 ? 'up' : 'down'}.`;
      this.render();
      return;
    }

    const [project] = this.projects.splice(projectIndex, 1);
    this.projects.splice(targetIndex, 0, project);
    this.saveCurrentProjectOrder();
    this.projectRows = this.computeProjectRows();
    this.selectProjectRowById(project.id);
    this.status = `Moved ${shortProjectName(project)} ${delta < 0 ? 'up' : 'down'} in project order.`;
    this.render();
  }

  deleteSelection() {
    const row = this.getSelectedProjectRow();
    const session = this.getSelectedSessionAnyPane() || this.getSelectedLeftSession();

    if (this.focus === 'projects' && row?.type === 'project') {
      try {
        const result = deleteEmptyProject({dbPath: this.dbPath, projectId: row.project.id});
        this.projectOrder = this.projectOrder.filter((id) => id !== row.project.id);
        saveProjectOrder(this.projectOrder);
        this.refreshLists(true);
        this.status = `Deleted empty project ${shortProjectName(row.project)}. Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
      } catch (error) {
        this.status = `Delete project failed: ${error.message}`;
      }
      this.render();
      return;
    }

    if (!session) {
      this.status = 'Select a session or empty project to delete.';
      this.render();
      return;
    }

    try {
      const result = deleteSession({dbPath: this.dbPath, sessionId: session.id});
      this.checkedSessionIds.delete(session.id);
      this.refreshLists(true);
      this.status = `Deleted session "${session.title}". Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
    } catch (error) {
      this.status = `Delete session failed: ${error.message}`;
    }
    this.render();
  }

  computeFilteredSessions() {
    const query = this.search.trim().toLowerCase();
    const targetProject = this.getSelectedProjectForAssignment();
    let base = this.sessions;
    if (this.sessionMode === MODE_CURRENT_PROJECT && targetProject) {
      base = base.filter((session) => session.project_id === targetProject.id);
    }
    if (!query) return base;
    return base.filter((session) => {
      const project = this.projectById.get(session.project_id);
      const haystack = `${session.title} ${session.directory || ''} ${session.path || ''} ${shortProjectName(project)}`.toLowerCase();
      return haystack.includes(query);
    });
  }

  computeProjectRows() {
    const rows = [];
    for (const project of this.projects) {
      const sessions = this.sessions.filter((session) => session.project_id === project.id);
      rows.push({type: 'project', project, session: null});
      if (this.collapsedProjectIds.has(project.id)) {
        continue;
      }
      for (const session of sessions.slice(0, 30)) {
        rows.push({type: 'session', project, session});
      }
      if (sessions.length > 30) {
        rows.push({type: 'more', project, session: null, count: sessions.length - 30});
      }
    }
    return rows;
  }

  refreshLists(keepStatus = false) {
    const oldStatus = this.status;
    this.loadData();
    if (keepStatus) this.status = oldStatus;
  }

  getSelectedLeftSession() {
    return this.filteredSessions[this.selectedSessionIndex] || null;
  }

  getSelectedProjectRow() {
    return this.projectRows[this.selectedProjectRowIndex] || null;
  }

  getSelectedProjectForAssignment() {
    const row = this.getSelectedProjectRow();
    return row?.project || this.projects[0] || null;
  }

  getShortcutProjects() {
    return this.projects.slice(0, 9);
  }

  selectProjectRowById(projectId) {
    const index = this.projectRows.findIndex((row) => row.type === 'project' && row.project.id === projectId);
    if (index >= 0) {
      this.selectedProjectRowIndex = index;
      this.focus = 'projects';
    }
  }

  getSelectedSessionAnyPane() {
    if (this.focus === 'sessions') return this.getSelectedLeftSession();
    const row = this.getSelectedProjectRow();
    return row?.session || null;
  }

  pruneCheckedSessions() {
    const validIds = new Set(this.sessions.map((session) => session.id));
    for (const id of this.checkedSessionIds) {
      if (!validIds.has(id)) this.checkedSessionIds.delete(id);
    }
  }

  getProjectSessions(projectId) {
    return this.sessions.filter((session) => session.project_id === projectId);
  }

  getProjectCheckState(projectId) {
    const sessions = this.getProjectSessions(projectId);
    if (!sessions.length) return 'empty';
    const checked = sessions.filter((session) => this.checkedSessionIds.has(session.id)).length;
    if (checked === 0) return 'none';
    if (checked === sessions.length) return 'all';
    return 'some';
  }

  checkboxForSession(session) {
    return this.checkedSessionIds.has(session.id) ? '[x]' : '[ ]';
  }

  checkboxForProject(project) {
    const state = this.getProjectCheckState(project.id);
    if (state === 'all') return '[x]';
    if (state === 'some') return '[-]';
    return '[ ]';
  }

  toggleCheckedSelection() {
    if (this.focus === 'projects') {
      const row = this.getSelectedProjectRow();
      if (row?.type === 'project') {
        const sessions = this.getProjectSessions(row.project.id);
        if (!sessions.length) {
          this.status = `${shortProjectName(row.project)} has no sessions to check.`;
          this.render();
          return;
        }
        const allChecked = sessions.every((session) => this.checkedSessionIds.has(session.id));
        for (const session of sessions) {
          if (allChecked) this.checkedSessionIds.delete(session.id);
          else this.checkedSessionIds.add(session.id);
        }
        this.status = `${allChecked ? 'Unchecked' : 'Checked'} ${sessions.length} session(s) in ${shortProjectName(row.project)}.`;
        this.render();
        return;
      }
      if (row?.type === 'session') {
        this.toggleCheckedSession(row.session);
        return;
      }
    }

    const session = this.getSelectedLeftSession();
    if (session) {
      this.toggleCheckedSession(session);
    } else {
      this.status = 'No session selected to check.';
      this.render();
    }
  }

  toggleCheckedSession(session) {
    if (this.checkedSessionIds.has(session.id)) {
      this.checkedSessionIds.delete(session.id);
      this.status = `Unchecked "${session.title}".`;
    } else {
      this.checkedSessionIds.add(session.id);
      this.status = `Checked "${session.title}".`;
    }
    this.render();
  }

  clearCheckedSessions() {
    const count = this.checkedSessionIds.size;
    this.checkedSessionIds.clear();
    this.status = count ? `Cleared ${count} checked session(s).` : 'No checked sessions to clear.';
    this.render();
  }

  toggleSelectedProjectCollapse() {
    const project = this.getSelectedProjectForAssignment();
    if (!project) {
      this.status = 'No project selected.';
      this.render();
      return;
    }
    if (this.collapsedProjectIds.has(project.id)) {
      this.collapsedProjectIds.delete(project.id);
      this.status = `Expanded ${shortProjectName(project)}.`;
    } else {
      this.collapsedProjectIds.add(project.id);
      this.status = `Collapsed ${shortProjectName(project)}.`;
    }
    this.projectRows = this.computeProjectRows();
    this.selectedProjectRowIndex = clamp(this.selectedProjectRowIndex, 0, Math.max(0, this.projectRows.length - 1));
    this.render();
  }

  getSelectedMoveSource() {
    if (this.checkedSessionIds.size) {
      const checkedIds = [...this.checkedSessionIds];
      return {
        type: 'checked',
        label: `${checkedIds.length} checked session(s)`,
        sessionIds: checkedIds,
        projectId: null,
      };
    }

    if (this.focus === 'projects') {
      const row = this.getSelectedProjectRow();
      if (row?.type === 'project') {
        const sessions = this.sessions.filter((session) => session.project_id === row.project.id);
        return {
          type: 'project',
          label: shortProjectName(row.project),
          sessionIds: sessions.map((session) => session.id),
          projectId: row.project.id,
        };
      }
      if (row?.type === 'session') {
        return {type: 'session', label: row.session.title, sessionIds: [row.session.id], projectId: row.session.project_id};
      }
    }

    const session = this.getSelectedLeftSession();
    return session ? {type: 'session', label: session.title, sessionIds: [session.id], projectId: session.project_id} : null;
  }

  moveSelectionToProject(target, label = '') {
    const source = this.getSelectedMoveSource();
    if (!source || !target) {
      this.status = 'Select a session/project and target project first.';
      this.render();
      return;
    }
    if (source.projectId === target.id) {
      this.status = `${source.label} is already in ${shortProjectName(target)}.`;
      this.render();
      return;
    }
    if (!source.sessionIds.length) {
      this.status = `${source.label} has no sessions to move.`;
      this.render();
      return;
    }

    try {
      const result = moveSessions({dbPath: this.dbPath, sessionIds: source.sessionIds, targetProjectId: target.id});
      if (source.type === 'checked') {
        for (const change of result.changes) this.checkedSessionIds.delete(change.id);
      }
      this.refreshLists(true);
      const sourceKind = source.type === 'project' ? 'project' : source.type === 'checked' ? 'checked sessions' : 'session';
      this.status = `${label}Moved ${sourceKind} "${source.label}" (${result.changed} session(s)) to ${shortProjectName(target)}. Backup: ${result.backupPath || 'none'}. Integrity: ${result.integrity}`;
    } catch (error) {
      this.status = `Move failed: ${error.message}`;
    }
    this.render();
  }

  promptMoveSelectedSession() {
    this.moveSelectionToProject(this.getSelectedProjectForAssignment());
  }

  promptMoveSelectedSessionToShortcut(number) {
    this.moveSelectionToProject(this.getShortcutProjects()[number - 1], `[${number}] `);
  }

  promptDetachRightSessionToGlobal() {
    this.moveSelectionToProject(this.projectById.get('global'));
  }

  promptSearch() {
    this.prompt.input('Search sessions:', this.search, (err, value) => {
      if (err) {
        this.status = 'Search cancelled.';
        this.screen.render();
        return;
      }
      this.search = value?.trim() || '';
      this.filteredSessions = this.computeFilteredSessions();
      this.selectedSessionIndex = 0;
      this.status = this.search ? `Filtering sessions by: ${this.search}` : 'Search cleared.';
      this.render();
    });
  }

  promptCreateProject() {
    this.prompt.input('New OpenCode project path:', process.cwd(), (err, value) => {
      if (err || !value?.trim()) {
        this.status = 'Create project cancelled.';
        this.render();
        return;
      }
      try {
        const result = createProject({dbPath: this.dbPath, worktree: value.trim()});
        this.refreshLists(true);
        this.selectProjectRowById(result.project.id);
        if (result.created) {
          this.status = `Created project at ${result.project.worktree}. Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
        } else {
          this.status = `Project already exists: ${result.project.worktree}`;
        }
      } catch (error) {
        this.status = `Create project failed: ${error.message}`;
      }
      this.render();
    });
  }

  promptRenameSelectedProject() {
    const row = this.getSelectedProjectRow();
    if (this.focus !== 'projects' || row?.type !== 'project') {
      this.status = 'Select a project row to rename.';
      this.render();
      return;
    }

    const currentName = shortProjectName(row.project);
    this.prompt.input('Edit project display name:', currentName, (err, value) => {
      if (err || !value?.trim()) {
        this.status = 'Rename project cancelled.';
        this.render();
        return;
      }
      try {
        const result = renameProject({dbPath: this.dbPath, projectId: row.project.id, name: value.trim()});
        this.refreshLists(true);
        this.selectProjectRowById(row.project.id);
        this.status = `Renamed project to ${result.project.name}. Backup: ${result.backupPath}. Integrity: ${result.integrity}`;
      } catch (error) {
        this.status = `Rename project failed: ${error.message}`;
      }
      this.render();
    });
  }

  toggleSessionMode() {
    this.sessionMode = this.sessionMode === MODE_ALL ? MODE_CURRENT_PROJECT : MODE_ALL;
    this.filteredSessions = this.computeFilteredSessions();
    this.selectedSessionIndex = 0;
    this.status = this.sessionMode === MODE_ALL ? 'Showing all sessions.' : 'Showing sessions for selected project.';
  }

  openSelectedSession() {
    const session = this.getSelectedSessionAnyPane() || this.getSelectedLeftSession();
    if (!session) {
      this.status = 'No session selected.';
      this.render();
      return;
    }
    const cwd = existsSync(session.directory || '') ? session.directory : process.cwd();
    const terminal = resolveUserTerminalCommand();
    this.status = `Launching in your terminal: opencode -s ${session.id}`;
    this.render();
    const child = spawn(terminal.command, [...terminal.args, 'opencode', '-s', session.id], {cwd, detached: true, stdio: 'ignore'});
    child.on('error', (error) => {
      this.status = `Open failed: ${error.message}. Run manually: opencode -s ${session.id}`;
      this.render();
    });
    child.unref();
  }

  copyOpenHint() {
    const session = this.getSelectedSessionAnyPane() || this.getSelectedLeftSession();
    this.status = session ? `Run: opencode -s ${session.id}` : 'No session selected.';
  }

  initUi() {
    this.screen = blessed.screen({smartCSR: true, title: 'OpenCode Session Mover', fullUnicode: true});
    this.outer = blessed.box({parent: this.screen, top: 0, left: 0, width: '100%', height: '100%', border: 'line', label: ' OpenCode Session Mover '});
    this.left = blessed.box({
      parent: this.outer,
      top: 0,
      left: 0,
      width: '70%-1',
      height: '100%-11',
      border: 'line',
      label: ' OpenCode Projects ',
      tags: true,
      scrollable: true,
      alwaysScroll: true,
      mouse: true,
      scrollbar: {ch: ' ', track: {bg: 'black'}, style: {bg: 'green'}},
    });
    this.right = blessed.box({
      parent: this.outer,
      top: 0,
      left: '70%-1',
      width: '30%+1',
      height: '100%-11',
      border: 'line',
      label: ' Session Search ',
      tags: true,
      scrollable: true,
      alwaysScroll: true,
      mouse: true,
      scrollbar: {ch: ' ', track: {bg: 'black'}, style: {bg: 'green'}},
    });
    this.footer = blessed.box({parent: this.outer, bottom: 0, left: 0, width: '100%-2', height: 11, tags: true, border: 'line'});
    this.prompt = blessed.prompt({parent: this.screen, border: 'line', height: 7, width: '60%', top: 'center', left: 'center', label: ' Input ', tags: true, keys: true, vi: true, hidden: true});

    this.screen.key(['q', 'C-c'], () => process.exit(0));
    this.screen.key(['tab'], () => { this.focus = this.focus === 'sessions' ? 'projects' : 'sessions'; this.render(); });
    this.screen.key(['up', 'k'], () => this.move(-1));
    this.screen.key(['down', 'j'], () => this.move(1));
    this.screen.key(['pageup'], () => this.move(-10));
    this.screen.key(['pagedown'], () => this.move(10));
    this.screen.key(['a'], () => this.promptMoveSelectedSession());
    this.screen.key(['d'], () => this.promptDetachRightSessionToGlobal());
    this.screen.key(['/'], () => this.promptSearch());
    this.screen.key(['r', 'R'], () => {
      this.loadData();
      this.status = 'Reloaded OpenCode DB.';
      this.render();
    });
    this.screen.key(['['], () => this.moveSelectedProjectOrder(-1));
    this.screen.key([']'], () => this.moveSelectedProjectOrder(1));
    this.screen.key(['delete', 'backspace'], () => this.deleteSelection());
    this.screen.key(['f'], () => { this.toggleSessionMode(); this.render(); });
    this.screen.key(['c', 'enter'], () => this.toggleSelectedProjectCollapse());
    this.screen.key(['n'], () => this.promptCreateProject());
    this.screen.key(['e'], () => this.promptRenameSelectedProject());
    this.screen.key(['space'], () => this.toggleCheckedSelection());
    this.screen.key(['x'], () => this.clearCheckedSessions());
    this.screen.key(['o'], () => this.openSelectedSession());
    this.screen.key(['h'], () => { this.copyOpenHint(); this.render(); });
    for (const key of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) {
      this.screen.key([key], () => this.promptMoveSelectedSessionToShortcut(Number(key)));
    }
  }

  move(delta) {
    if (this.focus === 'sessions') {
      this.selectedSessionIndex = clamp(this.selectedSessionIndex + delta, 0, Math.max(0, this.filteredSessions.length - 1));
    } else {
      this.selectedProjectRowIndex = clamp(this.selectedProjectRowIndex + delta, 0, Math.max(0, this.projectRows.length - 1));
      if (this.sessionMode === MODE_CURRENT_PROJECT) {
        this.filteredSessions = this.computeFilteredSessions();
        this.selectedSessionIndex = clamp(this.selectedSessionIndex, 0, Math.max(0, this.filteredSessions.length - 1));
      }
    }
    this.render();
  }

  renderSessions() {
    const lines = [];
    const mode = this.sessionMode === MODE_ALL ? 'All sessions' : `Project: ${shortProjectName(this.getSelectedProjectForAssignment())}`;
    lines.push(`{gray-fg}${escape(mode)} | DB: ${escape(this.dbPath)}{/gray-fg}`, '');
    if (!this.filteredSessions.length) {
      lines.push('{yellow-fg}No sessions match current filter.{/yellow-fg}');
      return lines.join('\n');
    }
    for (const [index, session] of this.filteredSessions.entries()) {
      const selected = this.focus === 'sessions' && index === this.selectedSessionIndex;
      const pointer = selected ? '{green-fg}> {/green-fg}' : '  ';
      const title = selected ? `{bold}${escape(session.title)}{/bold}` : escape(session.title);
      const project = shortProjectName(this.projectById.get(session.project_id));
      lines.push(`${pointer}${this.checkboxForSession(session)} ${title}`);
      lines.push(`    {gray-fg}${escape(project)} · ${escape(shorten(session.directory || session.path || ''))} · ${formatAge(session.time_updated)}{/gray-fg}`);
    }
    return lines.join('\n');
  }

  renderProjects() {
    const lines = [];
    if (!this.projectRows.length) {
      return '{yellow-fg}No OpenCode projects found.{/yellow-fg}';
    }
    for (const [index, row] of this.projectRows.entries()) {
      const selected = this.focus === 'projects' && index === this.selectedProjectRowIndex;
      const pointer = selected ? '{green-fg}> {/green-fg}' : '  ';
      if (row.type === 'project') {
        const shortcutIndex = this.getShortcutProjects().findIndex((project) => project.id === row.project.id);
        const shortcut = shortcutIndex >= 0 ? `[${shortcutIndex + 1}] ` : '';
        const marker = this.collapsedProjectIds.has(row.project.id) ? '▸' : '▾';
        const label = `${marker} ${shortcut}${this.checkboxForProject(row.project)} ${shortProjectName(row.project)} (${row.project.session_count})`;
        const value = selected ? `{bold}${escape(label)}{/bold}` : escape(label);
        lines.push(`${pointer}${value}`);
      } else if (row.type === 'session') {
        const value = selected ? `{bold}${escape(row.session.title)}{/bold}` : escape(row.session.title);
        lines.push(`${pointer}  ├─ ${this.checkboxForSession(row.session)} ${value}`);
      } else {
        lines.push(`    {gray-fg}└─ … ${row.count} more{/gray-fg}`);
      }
    }
    return lines.join('\n');
  }

  renderFooter() {
    const target = this.getSelectedProjectForAssignment();
    const header = `{bold}Focus:{/bold} ${this.focus}   {bold}Target:{/bold} ${escape(shortProjectName(target))}   {bold}Checked:{/bold} ${this.checkedSessionIds.size}   {bold}Search:{/bold} ${this.search ? escape(this.search) : 'none'}`;
    const pathLine = `{bold}Path:{/bold} ${escape(shorten(target?.worktree || 'unknown', 120))}`;
    const status = `{gray-fg}${escape(shorten(this.status, 150))}{/gray-fg}`;
    const hints = [
      '{green-fg}Tab{/green-fg}: switch pane   {green-fg}/{/green-fg}: search   {green-fg}r/R{/green-fg}: reload DB',
      '{green-fg}1-9{/green-fg}: quick move   {green-fg}j/k/arrows{/green-fg}: move   {green-fg}PgUp/PgDn{/green-fg}: jump',
      '{green-fg}[ / ]{/green-fg}: reorder project   {green-fg}Del/Backspace{/green-fg}: delete session/empty project',
      '{green-fg}Space{/green-fg}: check/uncheck   {green-fg}X{/green-fg}: clear checked   {green-fg}A{/green-fg}: move to target   {green-fg}D{/green-fg}: move to Global',
      '{green-fg}C/Enter{/green-fg}: toggle project   {green-fg}N{/green-fg}: new project   {green-fg}e{/green-fg}: edit project name   {green-fg}F{/green-fg}: filter by project',
      '{green-fg}o{/green-fg}: open session   {green-fg}h{/green-fg}: show command   {green-fg}q/Ctrl+C{/green-fg}: quit',
    ];
    return [header, pathLine, status, ...hints].join('\n');
  }

  syncPaneScroll() {
    this.left.setScroll(Math.max(0, this.selectedProjectRowIndex - 2));
    this.right.setScroll(Math.max(0, this.selectedSessionIndex * 2));
  }

  render() {
    this.left.setContent(this.renderProjects());
    this.right.setContent(this.renderSessions());
    this.footer.setContent(this.renderFooter());
    this.left.style.border = {fg: this.focus === 'projects' ? 'green' : 'white'};
    this.right.style.border = {fg: this.focus === 'sessions' ? 'green' : 'white'};
    this.syncPaneScroll();
    this.screen.render();
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function formatAge(epochSeconds) {
  if (!epochSeconds) return 'n/a';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(epochSeconds));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function shorten(value, max = 42) {
  if (!value) return '';
  return value.length <= max ? value : `…${value.slice(-(max - 1))}`;
}

function escape(value) {
  return String(value ?? '').replace(/[{}]/g, '');
}

function resolveUserTerminalCommand() {
  const configured = process.env.TERMINAL || 'xdg-terminal-exec';
  const [command, ...args] = configured.split(/\s+/).filter(Boolean);
  return {command, args};
}

function loadProjectOrder() {
  try {
    if (!fs.existsSync(PROJECT_ORDER_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(PROJECT_ORDER_PATH, 'utf8'));
    return Array.isArray(parsed.projectOrder) ? parsed.projectOrder.filter(Boolean) : [];
  } catch {
    return [];
  }
}

function saveProjectOrder(projectOrder) {
  fs.writeFileSync(PROJECT_ORDER_PATH, `${JSON.stringify({projectOrder}, null, 2)}\n`);
}

new App();
