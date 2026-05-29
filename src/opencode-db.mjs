import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export const DEFAULT_DB_PATH = path.join(os.homedir(), '.local/share/opencode/opencode.db');
export const DEFAULT_BACKUP_DIR = path.join(os.homedir(), '.local/share/opencode/backups');

export function sqlJson(dbPath, sql) {
  const out = execFileSync('sqlite3', ['-json', dbPath, sql], {encoding: 'utf8'});
  return out.trim() ? JSON.parse(out) : [];
}

export function sqlExec(dbPath, sql) {
  execFileSync('sqlite3', [dbPath, sql], {encoding: 'utf8'});
}

export function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function assertDb(dbPath = DEFAULT_DB_PATH) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`OpenCode DB not found: ${dbPath}`);
  }
}

export function loadOpenCodeData(dbPath = DEFAULT_DB_PATH) {
  assertDb(dbPath);
  const sessions = sqlJson(dbPath, `
    select
      s.id,
      s.title,
      s.project_id,
      s.directory,
      s.path,
      s.workspace_id,
      s.time_created,
      s.time_updated,
      p.name as project_name,
      p.worktree as project_worktree
    from session s
    left join project p on p.id = s.project_id
    order by s.time_updated desc;
  `);

  const projects = sqlJson(dbPath, `
    select
      p.id,
      case
        when p.id = 'global' then 'Global'
        when p.name is not null and p.name != '' then p.name
        else p.worktree
      end as name,
      p.worktree,
      p.vcs,
      p.time_updated,
      count(s.id) as session_count
    from project p
    left join session s on s.project_id = p.id
    group by p.id
    order by case when p.id = 'global' then 0 else 1 end, lower(coalesce(p.name, p.worktree));
  `);

  return {sessions, projects};
}

export function backupDb(dbPath = DEFAULT_DB_PATH, backupDir = DEFAULT_BACKUP_DIR) {
  const dir = path.resolve(backupDir);
  fs.mkdirSync(dir, {recursive: true});
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(dir, `opencode-${timestamp}.db`);
  fs.copyFileSync(dbPath, out);
  return out;
}

export function moveSessions({dbPath = DEFAULT_DB_PATH, sessionIds, targetProjectId, backupDir = DEFAULT_BACKUP_DIR, rewrite = false}) {
  assertDb(dbPath);
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    throw new Error('No session IDs provided.');
  }
  const target = sqlJson(dbPath, `select id, worktree from project where id=${sqlString(targetProjectId)} limit 1;`)[0];
  if (!target) {
    throw new Error(`Target project not found: ${targetProjectId}`);
  }

  const uniqueIds = [...new Set(sessionIds)];
  const idList = uniqueIds.map(sqlString).join(',');
  const sessions = sqlJson(dbPath, `
    select s.id, s.title, s.project_id, s.directory, s.path, p.worktree as project_worktree
    from session s
    left join project p on p.id = s.project_id
    where s.id in (${idList});
  `);
  const found = new Set(sessions.map((s) => s.id));
  const missing = uniqueIds.filter((id) => !found.has(id));
  if (missing.length) {
    throw new Error(`Unknown session IDs: ${missing.join(', ')}`);
  }

  const changes = sessions.filter((session) => session.project_id !== targetProjectId);
  if (!changes.length) {
    return {changed: 0, backupPath: null, integrity: 'not-run', changes: []};
  }

  const backupPath = backupDb(dbPath, backupDir);
  const statements = ['BEGIN;'];
  for (const session of changes) {
    statements.push(`UPDATE session SET project_id=${sqlString(targetProjectId)} WHERE id=${sqlString(session.id)};`);
    if (rewrite) {
      const computed = computeDirectoryRewrite(session, target);
      if (computed.shouldRewrite) {
        statements.push(`UPDATE session SET directory=${sqlString(computed.newDirectory)}, path=${computed.newPath == null ? 'NULL' : sqlString(computed.newPath)} WHERE id=${sqlString(session.id)};`);
      }
    }
  }
  statements.push('COMMIT;');
  sqlExec(dbPath, statements.join('\n'));

  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {
    changed: changes.length,
    backupPath,
    integrity,
    changes: changes.map((session) => ({
      id: session.id,
      title: session.title,
      fromProjectId: session.project_id,
      toProjectId: targetProjectId,
    })),
  };
}


export function deleteSession({dbPath = DEFAULT_DB_PATH, sessionId, backupDir = DEFAULT_BACKUP_DIR}) {
  assertDb(dbPath);
  if (!sessionId) {
    throw new Error('Session ID is required.');
  }

  const session = sqlJson(dbPath, `
    select id, title, project_id, directory, path
    from session
    where id=${sqlString(sessionId)}
    limit 1;
  `)[0];
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const backupPath = backupDb(dbPath, backupDir);
  sqlExec(dbPath, `delete from session where id=${sqlString(sessionId)};`);
  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {deleted: true, session, backupPath, integrity};
}

export function renameProject({dbPath = DEFAULT_DB_PATH, projectId, name, backupDir = DEFAULT_BACKUP_DIR}) {
  assertDb(dbPath);
  if (!projectId) {
    throw new Error('Project ID is required.');
  }
  if (projectId === 'global') {
    throw new Error('Global project cannot be renamed.');
  }
  const trimmedName = String(name ?? '').trim();
  if (!trimmedName) {
    throw new Error('Project name is required.');
  }

  const project = sqlJson(dbPath, `select id, worktree, name from project where id=${sqlString(projectId)} limit 1;`)[0];
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const backupPath = backupDb(dbPath, backupDir);
  const now = Date.now();
  sqlExec(dbPath, `update project set name=${sqlString(trimmedName)}, time_updated=${now} where id=${sqlString(projectId)};`);
  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {renamed: true, project: {...project, name: trimmedName}, backupPath, integrity};
}

export function createProject({dbPath = DEFAULT_DB_PATH, worktree, backupDir = DEFAULT_BACKUP_DIR, name = null}) {
  assertDb(dbPath);
  if (!worktree || !String(worktree).trim()) {
    throw new Error('Project path is required.');
  }

  const resolvedWorktree = path.resolve(String(worktree).replace(/^~/, os.homedir()));
  if (!fs.existsSync(resolvedWorktree)) {
    throw new Error(`Path does not exist: ${resolvedWorktree}`);
  }
  if (!fs.statSync(resolvedWorktree).isDirectory()) {
    throw new Error(`Path is not a directory: ${resolvedWorktree}`);
  }

  const existing = sqlJson(dbPath, `select id, worktree, name from project where worktree=${sqlString(resolvedWorktree)} limit 1;`)[0];
  if (existing) {
    return {created: false, project: existing, backupPath: null, integrity: 'not-run'};
  }

  const id = crypto.createHash('sha1').update(`${resolvedWorktree}:${Date.now()}:${crypto.randomUUID()}`).digest('hex');
  const now = Date.now();
  const vcs = detectVcs(resolvedWorktree);
  const backupPath = backupDb(dbPath, backupDir);
  sqlExec(dbPath, `
    insert into project (id, worktree, vcs, name, icon_url, icon_color, time_created, time_updated, time_initialized, sandboxes, commands, icon_url_override)
    values (${sqlString(id)}, ${sqlString(resolvedWorktree)}, ${vcs ? sqlString(vcs) : 'NULL'}, ${name ? sqlString(name) : 'NULL'}, NULL, NULL, ${now}, ${now}, NULL, '[]', NULL, NULL);
  `);
  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {
    created: true,
    project: {id, worktree: resolvedWorktree, name, vcs},
    backupPath,
    integrity,
  };
}

function detectVcs(worktree) {
  try {
    execFileSync('git', ['-C', worktree, 'rev-parse', '--is-inside-work-tree'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
    return 'git';
  } catch {
    return null;
  }
}


export function deleteEmptyProject({dbPath = DEFAULT_DB_PATH, projectId, backupDir = DEFAULT_BACKUP_DIR}) {
  assertDb(dbPath);
  if (!projectId) {
    throw new Error('Project ID is required.');
  }
  if (projectId === 'global') {
    throw new Error('Global project cannot be deleted.');
  }

  const project = sqlJson(dbPath, `select id, worktree, name from project where id=${sqlString(projectId)} limit 1;`)[0];
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }
  const sessionCount = Number(sqlJson(dbPath, `select count(*) as count from session where project_id=${sqlString(projectId)};`)[0]?.count || 0);
  if (sessionCount > 0) {
    throw new Error(`Project has ${sessionCount} session(s). Move them first, then delete.`);
  }

  const backupPath = backupDb(dbPath, backupDir);
  sqlExec(dbPath, `delete from project where id=${sqlString(projectId)};`);
  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {deleted: true, project, backupPath, integrity};
}

export function computeDirectoryRewrite(session, targetProject) {
  const sourceRoot = session.project_worktree;
  const targetRoot = targetProject.worktree;
  if (!sourceRoot || !targetRoot || sourceRoot === '/' || targetRoot === '/') {
    return {shouldRewrite: false, newDirectory: session.directory, newPath: session.path};
  }
  if (!(session.directory || '').startsWith(sourceRoot)) {
    return {shouldRewrite: false, newDirectory: session.directory, newPath: session.path};
  }
  const suffix = session.directory.slice(sourceRoot.length).replace(/^\/+/, '');
  const newDirectory = suffix ? path.join(targetRoot, suffix) : targetRoot;
  return {shouldRewrite: true, newDirectory, newPath: suffix || null};
}

export function shortProjectName(project) {
  if (!project) return 'Unknown';
  if (project.id === 'global') return 'Global';
  const value = project.name || project.worktree || project.id;
  return value.split('/').filter(Boolean).slice(-1)[0] || value;
}
