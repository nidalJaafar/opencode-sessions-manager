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

export function moveSessions({dbPath = DEFAULT_DB_PATH, sessionIds, targetProjectId, backupDir = DEFAULT_BACKUP_DIR, rewrite = false, fixDirectory = true}) {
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

  const hasSessionMessageTable = sqlJson(dbPath, "select name from sqlite_master where type='table' and name='session_message' limit 1;").length > 0;
  const backupPath = backupDb(dbPath, backupDir);
  const statements = ['BEGIN;'];
  for (const session of changes) {
    statements.push(`UPDATE session SET project_id=${sqlString(targetProjectId)} WHERE id=${sqlString(session.id)};`);
    if (rewrite) {
      const computed = computeDirectoryRewrite(session, target);
      if (computed.shouldRewrite) {
        statements.push(`UPDATE session SET directory=${sqlString(computed.newDirectory)}, path=${computed.newPath == null ? 'NULL' : sqlString(computed.newPath)} WHERE id=${sqlString(session.id)};`);
      } else if (fixDirectory && target.worktree) {
        // directory doesn't start under source worktree — just point it at target worktree
        // so OpenCode's history view (which filters by directory) can find the session
        statements.push(`UPDATE session SET directory=${sqlString(target.worktree)}, path='' WHERE id=${sqlString(session.id)};`);
      }
    } else if (fixDirectory && target.worktree) {
      // rewrite is off but we still need directory to match target worktree for OpenCode history
      statements.push(`UPDATE session SET directory=${sqlString(target.worktree)}, path='' WHERE id=${sqlString(session.id)};`);
    }
    if (hasSessionMessageTable) {
      statements.push(`
        INSERT INTO session_message (id, session_id, type, time_created, time_updated, data)
        SELECT
          'evt_ocsm_' || lower(hex(randomblob(12))),
          s.id,
          'model-switched',
          coalesce(s.time_updated, cast(strftime('%s','now') as integer) * 1000),
          coalesce(s.time_updated, cast(strftime('%s','now') as integer) * 1000),
          '{"model":{"id":"unknown","providerID":"unknown","variant":"default"},"time":{"created":' || coalesce(s.time_updated, cast(strftime('%s','now') as integer) * 1000) || '}}'
        FROM session s
        WHERE s.id=${sqlString(session.id)}
          AND NOT EXISTS (SELECT 1 FROM session_message sm WHERE sm.session_id=s.id);
      `);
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
  return {shouldRewrite: true, newDirectory, newPath: suffix};
}

export function listBackups(backupDir = DEFAULT_BACKUP_DIR) {
  if (!fs.existsSync(backupDir)) {
    return [];
  }
  return fs.readdirSync(backupDir, {withFileTypes: true})
    .filter((entry) => entry.isFile() && entry.name.startsWith('opencode-') && entry.name.endsWith('.db'))
    .map((entry) => {
      const backupPath = path.join(backupDir, entry.name);
      const stat = fs.statSync(backupPath);
      return {path: backupPath, size: stat.size, modTime: stat.mtimeMs};
    })
    .sort((a, b) => b.modTime - a.modTime);
}

export function restoreBackup({dbPath = DEFAULT_DB_PATH, backupPath}) {
  assertDb(dbPath);
  if (!backupPath) {
    throw new Error('Backup path is required.');
  }
  if (!fs.existsSync(backupPath)) {
    throw new Error(`Backup not found: ${backupPath}`);
  }
  const safetyCopy = backupDb(dbPath, path.dirname(backupPath));
  fs.copyFileSync(backupPath, dbPath);
  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {restored: true, backupPath, safetyCopy, integrity};
}

export function restoreLatestBackup({dbPath = DEFAULT_DB_PATH, backupDir = DEFAULT_BACKUP_DIR} = {}) {
  const backups = listBackups(backupDir);
  if (!backups.length) {
    throw new Error('No backups found.');
  }
  return restoreBackup({dbPath, backupPath: backups[0].path});
}

export function audit({dbPath = DEFAULT_DB_PATH} = {}) {
  const data = loadOpenCodeData(dbPath);
  const result = {
    projectCount: data.projects.length,
    sessionCount: data.sessions.length,
    emptyProjects: [],
    globalSessions: [],
    missingSessionPaths: [],
    missingProjectWorktrees: [],
    suggestions: [],
    latestBackup: listBackups()[0] ?? null,
  };
  for (const project of data.projects) {
    if (project.id !== 'global' && Number(project.session_count || 0) === 0) {
      result.emptyProjects.push(project);
    }
    if (project.id !== 'global' && project.worktree && (!fs.existsSync(project.worktree) || !fs.statSync(project.worktree).isDirectory())) {
      result.missingProjectWorktrees.push(project);
    }
  }
  for (const session of data.sessions) {
    if (session.project_id === 'global') {
      result.globalSessions.push(session);
    }
    const sessionPath = session.directory || session.path || '';
    if (sessionPath && (!fs.existsSync(sessionPath) || !fs.statSync(sessionPath).isDirectory())) {
      result.missingSessionPaths.push(session);
    }
    let best = null;
    for (const project of data.projects) {
      if (project.id === 'global' || project.id === session.project_id || !project.worktree || !sessionPath) {
        continue;
      }
      const root = project.worktree.replace(/\/+$/, '');
      if (sessionPath === project.worktree || sessionPath.startsWith(`${root}/`)) {
        if (!best || project.worktree.length > best.worktree.length) {
          best = project;
        }
      }
    }
    if (best) {
      result.suggestions.push({
        sessionId: session.id,
        sessionTitle: session.title,
        fromProjectId: session.project_id,
        targetProjectId: best.id,
        reason: 'session path is under project worktree',
      });
    }
  }
  return result;
}

export function mergeProjects({dbPath = DEFAULT_DB_PATH, sourceProjectId, targetProjectId, backupDir = DEFAULT_BACKUP_DIR}) {
  assertDb(dbPath);
  if (!sourceProjectId || !targetProjectId) {
    throw new Error('Source and target project IDs are required.');
  }
  if (sourceProjectId === 'global') {
    throw new Error('Global project cannot be merged away.');
  }
  if (sourceProjectId === targetProjectId) {
    throw new Error('Source and target projects must differ.');
  }
  const projects = sqlJson(dbPath, `select id, worktree, coalesce(name, '') as name from project where id in (${sqlString(sourceProjectId)},${sqlString(targetProjectId)});`);
  const byId = new Map(projects.map((project) => [project.id, project]));
  const source = byId.get(sourceProjectId);
  const target = byId.get(targetProjectId);
  if (!source) {
    throw new Error(`Source project not found: ${sourceProjectId}`);
  }
  if (!target) {
    throw new Error(`Target project not found: ${targetProjectId}`);
  }
  const moved = Number(sqlJson(dbPath, `select count(*) as count from session where project_id=${sqlString(sourceProjectId)};`)[0]?.count || 0);
  const backupPath = backupDb(dbPath, backupDir);
  sqlExec(dbPath, [
    'BEGIN;',
    `UPDATE session SET project_id=${sqlString(targetProjectId)} WHERE project_id=${sqlString(sourceProjectId)};`,
    `DELETE FROM project WHERE id=${sqlString(sourceProjectId)};`,
    'COMMIT;',
  ].join('\n'));
  const integrity = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], {encoding: 'utf8'}).trim();
  return {moved, deleted: true, source, target, backupPath, integrity};
}

export function shortProjectName(project) {
  if (!project) return 'Unknown';
  if (project.id === 'global') return 'Global';
  const value = project.name || project.worktree || project.id;
  return value.split('/').filter(Boolean).slice(-1)[0] || value;
}
