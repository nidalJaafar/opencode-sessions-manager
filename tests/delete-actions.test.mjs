import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {deleteSession, deleteEmptyProject, loadOpenCodeData, moveSessions, renameProject} from '../src/opencode-db.mjs';

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsm-test-'));
  const dbPath = path.join(dir, 'opencode.db');
  execFileSync('sqlite3', [dbPath, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE project (
      id text PRIMARY KEY,
      worktree text NOT NULL,
      vcs text,
      name text,
      icon_url text,
      icon_color text,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      time_initialized integer,
      sandboxes text NOT NULL,
      commands text,
      icon_url_override text
    );
    CREATE TABLE session (
      id text PRIMARY KEY,
      project_id text NOT NULL,
      parent_id text,
      slug text NOT NULL,
      directory text NOT NULL,
      title text NOT NULL,
      version text NOT NULL,
      share_url text,
      summary_additions integer,
      summary_deletions integer,
      summary_files integer,
      summary_diffs text,
      revert text,
      permission text,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      time_compacting integer,
      time_archived integer,
      workspace_id text,
      path text,
      agent text,
      model text,
      cost real DEFAULT 0 NOT NULL,
      tokens_input integer DEFAULT 0 NOT NULL,
      tokens_output integer DEFAULT 0 NOT NULL,
      tokens_reasoning integer DEFAULT 0 NOT NULL,
      tokens_cache_read integer DEFAULT 0 NOT NULL,
      tokens_cache_write integer DEFAULT 0 NOT NULL,
      CONSTRAINT fk_session_project_id_project_id_fk FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
    );
    CREATE TABLE session_message (
      id text PRIMARY KEY,
      session_id text NOT NULL,
      type text NOT NULL,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      data text NOT NULL,
      CONSTRAINT fk_session_message_session_id_session_id_fk FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );
    INSERT INTO project (id, worktree, name, time_created, time_updated, sandboxes) VALUES
      ('global', '/', 'Global', 1, 1, '[]'),
      ('p1', '/tmp/project-one', 'Project One', 1, 1, '[]'),
      ('p2', '/tmp/project-two', 'Project Two', 1, 1, '[]');
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, path) VALUES
      ('s1', 'p1', 'session-1', '/tmp/project-one', 'Session One', '1', 1, 1, ''),
      ('s2', 'p1', 'session-2', '/tmp/project-one', 'Session Two', '1', 1, 1, ''),
      ('s3', 'p2', 'session-3', '/tmp/project-two', 'Session Three', '1', 1, 1, '');
  `], {encoding: 'utf8'});
  return {dir, dbPath, backupDir: path.join(dir, 'backups')};
}

test('deleteSession removes only the targeted session and creates a backup', () => {
  const {dbPath, backupDir} = makeTempDb();
  const result = deleteSession({dbPath, sessionId: 's2', backupDir});

  assert.equal(result.deleted, true);
  assert.match(result.backupPath, /backups\/opencode-.*\.db$/);
  assert.equal(result.integrity, 'ok');

  const {sessions, projects} = loadOpenCodeData(dbPath);
  assert.deepEqual(sessions.map((session) => session.id).sort(), ['s1', 's3']);
  assert.equal(projects.find((project) => project.id === 'p1')?.session_count, 1);
  assert.equal(projects.find((project) => project.id === 'p2')?.session_count, 1);
});

test('deleteEmptyProject rejects non-empty projects and deletes empty ones', () => {
  const {dbPath, backupDir} = makeTempDb();

  assert.throws(() => deleteEmptyProject({dbPath, projectId: 'p1', backupDir}), /Move them first/);
  deleteSession({dbPath, sessionId: 's1', backupDir});
  deleteSession({dbPath, sessionId: 's2', backupDir});

  const result = deleteEmptyProject({dbPath, projectId: 'p1', backupDir});
  assert.equal(result.deleted, true);
  assert.equal(result.integrity, 'ok');

  const {projects} = loadOpenCodeData(dbPath);
  assert.equal(projects.some((project) => project.id === 'p1'), false);
});


test('moveSessions updates project id plus directory/path for OpenCode history visibility', () => {
  const {dbPath, backupDir} = makeTempDb();
  execFileSync('sqlite3', [dbPath, "UPDATE session SET directory='/home/ammarove', path='home/ammarove' WHERE id='s1';"], {encoding: 'utf8'});

  const result = moveSessions({dbPath, sessionIds: ['s1'], targetProjectId: 'p2', backupDir});

  assert.equal(result.changed, 1);
  assert.equal(result.integrity, 'ok');
  const row = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, "SELECT project_id, directory, path FROM session WHERE id='s1';"], {encoding: 'utf8'}))[0];
  assert.equal(row.project_id, 'p2');
  assert.equal(row.directory, '/tmp/project-two');
  assert.equal(row.path, '');
  const compatibilityRows = JSON.parse(execFileSync('sqlite3', ['-json', dbPath, "SELECT type, data FROM session_message WHERE session_id='s1';"], {encoding: 'utf8'}));
  assert.equal(compatibilityRows.length, 1);
  assert.equal(compatibilityRows[0].type, 'model-switched');
  assert.match(compatibilityRows[0].data, /unknown/);
});

test('renameProject updates project display name and creates a backup', () => {
  const {dbPath, backupDir} = makeTempDb();
  const result = renameProject({dbPath, projectId: 'p1', name: 'Renamed Project', backupDir});

  assert.equal(result.renamed, true);
  assert.equal(result.project.id, 'p1');
  assert.equal(result.project.name, 'Renamed Project');
  assert.match(result.backupPath, /backups\/opencode-.*\.db$/);
  assert.equal(result.integrity, 'ok');

  const {projects} = loadOpenCodeData(dbPath);
  assert.equal(projects.find((project) => project.id === 'p1')?.name, 'Renamed Project');
});

test('renameProject rejects blank names and Global project', () => {
  const {dbPath, backupDir} = makeTempDb();

  assert.throws(() => renameProject({dbPath, projectId: 'p1', name: '   ', backupDir}), /Project name is required/);
  assert.throws(() => renameProject({dbPath, projectId: 'global', name: 'Other', backupDir}), /Global project cannot be renamed/);
});
