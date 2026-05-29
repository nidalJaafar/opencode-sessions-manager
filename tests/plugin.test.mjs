import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import OcsmPlugin, {OcsmPlugin as NamedOcsmPlugin} from '../src/plugin.mjs';

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsm-plugin-test-'));
  const dbPath = path.join(dir, 'opencode.db');
  execFileSync('sqlite3', [dbPath, `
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
      tokens_cache_write integer DEFAULT 0 NOT NULL
    );
    INSERT INTO project (id, worktree, name, time_created, time_updated, sandboxes) VALUES
      ('global', '/', 'Global', 1, 1, '[]'),
      ('p1', '/tmp/project-one', 'Project One', 1, 1, '[]'),
      ('p2', '/tmp/project-two', 'Project Two', 1, 1, '[]');
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, path) VALUES
      ('s1', 'p1', 'session-1', '/tmp/project-one', 'Session One', '1', 1, 2, ''),
      ('s2', 'p1', 'session-2', '/tmp/project-one', 'Session Two', '1', 1, 1, '');
  `], {encoding: 'utf8'});
  return {dir, dbPath, backupDir: path.join(dir, 'backups')};
}

test('plugin exports OpenCode server plugin with expected ocsm tools', async () => {
  assert.equal(OcsmPlugin, NamedOcsmPlugin);
  const hooks = await OcsmPlugin({});
  assert.deepEqual(Object.keys(hooks.tool).sort(), [
    'ocsm_create_project',
    'ocsm_delete_empty_project',
    'ocsm_delete_session',
    'ocsm_list',
    'ocsm_move_sessions',
    'ocsm_rename_project',
  ]);
});

test('ocsm_list plugin tool reads projects and filtered sessions', async () => {
  const {dbPath} = makeTempDb();
  const hooks = await OcsmPlugin({});
  const result = await hooks.tool.ocsm_list.execute({dbPath, query: 'Two'}, {});
  const parsed = JSON.parse(result.output);

  assert.equal(parsed.projectCount, 3);
  assert.equal(parsed.sessionCount, 2);
  assert.equal(parsed.filteredSessionCount, 1);
  assert.equal(parsed.sessions[0].id, 's2');
});

test('ocsm_rename_project plugin tool mutates with backup and integrity check', async () => {
  const {dbPath, backupDir} = makeTempDb();
  const hooks = await OcsmPlugin({});
  const result = await hooks.tool.ocsm_rename_project.execute({dbPath, backupDir, projectId: 'p1', name: 'New Name'}, {});
  const parsed = JSON.parse(result.output);

  assert.equal(parsed.renamed, true);
  assert.match(parsed.backupPath, /backups\/opencode-.*\.db$/);
  assert.equal(parsed.integrity, 'ok');

  const list = JSON.parse((await hooks.tool.ocsm_list.execute({dbPath, includeSessions: false}, {})).output);
  assert.equal(list.projects.find((project) => project.id === 'p1')?.name, 'New Name');
});
