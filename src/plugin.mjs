import {tool} from '@opencode-ai/plugin';
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_DB_PATH,
  createProject,
  deleteEmptyProject,
  deleteSession,
  loadOpenCodeData,
  moveSessions,
  renameProject,
  shortProjectName,
} from './opencode-db.mjs';

const schema = tool.schema;

function resolveDbPath(dbPath) {
  return dbPath?.trim() || DEFAULT_DB_PATH;
}

function resolveBackupDir(backupDir) {
  return backupDir?.trim() || DEFAULT_BACKUP_DIR;
}

function jsonResult(title, payload) {
  return {
    title,
    output: JSON.stringify(payload, null, 2),
    metadata: payload,
  };
}

function filterSessions(sessions, projectsById, {query, projectId}) {
  const normalizedQuery = query?.trim().toLowerCase();
  return sessions.filter((session) => {
    if (projectId && session.project_id !== projectId) return false;
    if (!normalizedQuery) return true;
    const project = projectsById.get(session.project_id);
    const haystack = `${session.id} ${session.title} ${session.directory || ''} ${session.path || ''} ${shortProjectName(project)}`.toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

function summarizeData({sessions, projects}, args) {
  const projectsById = new Map(projects.map((project) => [project.id, project]));
  const filteredSessions = filterSessions(sessions, projectsById, args);
  return {
    dbPath: resolveDbPath(args.dbPath),
    projectCount: projects.length,
    sessionCount: sessions.length,
    filteredSessionCount: filteredSessions.length,
    projects: projects.map((project) => ({
      id: project.id,
      name: shortProjectName(project),
      worktree: project.worktree,
      sessionCount: Number(project.session_count || 0),
    })),
    sessions: args.includeSessions === false ? undefined : filteredSessions.map((session) => ({
      id: session.id,
      title: session.title,
      projectId: session.project_id,
      projectName: shortProjectName(projectsById.get(session.project_id)),
      directory: session.directory,
      path: session.path,
      updated: session.time_updated,
    })),
  };
}

export const OcsmPlugin = async () => {
  return {
    tool: {
      ocsm_list: tool({
        description: 'List OpenCode projects and sessions from the local OpenCode SQLite database. Use this before any session move, delete, or project rename.',
        args: {
          dbPath: schema.string().optional().describe(`OpenCode DB path. Defaults to ${DEFAULT_DB_PATH}`),
          query: schema.string().optional().describe('Optional case-insensitive filter over session title, id, path, directory, and project name.'),
          projectId: schema.string().optional().describe('Optional project id to filter sessions.'),
          includeSessions: schema.boolean().optional().describe('Set false to return only projects and counts.'),
        },
        async execute(args) {
          const dbPath = resolveDbPath(args.dbPath);
          const data = loadOpenCodeData(dbPath);
          return jsonResult('OpenCode sessions/projects', summarizeData(data, {...args, dbPath}));
        },
      }),

      ocsm_move_sessions: tool({
        description: 'Move one or more OpenCode sessions to an existing native OpenCode project by updating session.project_id. Creates a DB backup and runs SQLite integrity_check.',
        args: {
          sessionIds: schema.array(schema.string()).min(1).describe('OpenCode session ids to move.'),
          targetProjectId: schema.string().describe('Existing OpenCode project id to move sessions into.'),
          dbPath: schema.string().optional().describe(`OpenCode DB path. Defaults to ${DEFAULT_DB_PATH}`),
          backupDir: schema.string().optional().describe(`Backup directory. Defaults to ${DEFAULT_BACKUP_DIR}`),
        },
        async execute(args) {
          const result = moveSessions({
            dbPath: resolveDbPath(args.dbPath),
            backupDir: resolveBackupDir(args.backupDir),
            sessionIds: args.sessionIds,
            targetProjectId: args.targetProjectId,
          });
          return jsonResult('Moved OpenCode sessions', result);
        },
      }),

      ocsm_create_project: tool({
        description: 'Create or reuse a native OpenCode project for an existing directory. Creates a DB backup and runs SQLite integrity_check when inserting.',
        args: {
          worktree: schema.string().describe('Existing directory path for the project worktree.'),
          name: schema.string().optional().describe('Optional project display name.'),
          dbPath: schema.string().optional().describe(`OpenCode DB path. Defaults to ${DEFAULT_DB_PATH}`),
          backupDir: schema.string().optional().describe(`Backup directory. Defaults to ${DEFAULT_BACKUP_DIR}`),
        },
        async execute(args) {
          const result = createProject({
            dbPath: resolveDbPath(args.dbPath),
            backupDir: resolveBackupDir(args.backupDir),
            worktree: args.worktree,
            name: args.name ?? null,
          });
          return jsonResult(result.created ? 'Created OpenCode project' : 'OpenCode project already exists', result);
        },
      }),

      ocsm_rename_project: tool({
        description: 'Rename an OpenCode project display name by updating project.name only. Does not change worktree/path. Creates a DB backup and runs SQLite integrity_check.',
        args: {
          projectId: schema.string().describe('OpenCode project id to rename. Global cannot be renamed.'),
          name: schema.string().min(1).describe('New project display name.'),
          dbPath: schema.string().optional().describe(`OpenCode DB path. Defaults to ${DEFAULT_DB_PATH}`),
          backupDir: schema.string().optional().describe(`Backup directory. Defaults to ${DEFAULT_BACKUP_DIR}`),
        },
        async execute(args) {
          const result = renameProject({
            dbPath: resolveDbPath(args.dbPath),
            backupDir: resolveBackupDir(args.backupDir),
            projectId: args.projectId,
            name: args.name,
          });
          return jsonResult('Renamed OpenCode project', result);
        },
      }),

      ocsm_delete_session: tool({
        description: 'Delete a single OpenCode session. Creates a DB backup and runs SQLite integrity_check.',
        args: {
          sessionId: schema.string().describe('OpenCode session id to delete.'),
          dbPath: schema.string().optional().describe(`OpenCode DB path. Defaults to ${DEFAULT_DB_PATH}`),
          backupDir: schema.string().optional().describe(`Backup directory. Defaults to ${DEFAULT_BACKUP_DIR}`),
        },
        async execute(args) {
          const result = deleteSession({
            dbPath: resolveDbPath(args.dbPath),
            backupDir: resolveBackupDir(args.backupDir),
            sessionId: args.sessionId,
          });
          return jsonResult('Deleted OpenCode session', result);
        },
      }),

      ocsm_delete_empty_project: tool({
        description: 'Delete a native OpenCode project only if it has zero sessions. Refuses Global and non-empty projects. Creates a DB backup and runs SQLite integrity_check.',
        args: {
          projectId: schema.string().describe('OpenCode project id to delete. Must not be Global and must have zero sessions.'),
          dbPath: schema.string().optional().describe(`OpenCode DB path. Defaults to ${DEFAULT_DB_PATH}`),
          backupDir: schema.string().optional().describe(`Backup directory. Defaults to ${DEFAULT_BACKUP_DIR}`),
        },
        async execute(args) {
          const result = deleteEmptyProject({
            dbPath: resolveDbPath(args.dbPath),
            backupDir: resolveBackupDir(args.backupDir),
            projectId: args.projectId,
          });
          return jsonResult('Deleted empty OpenCode project', result);
        },
      }),
    },
  };
};

export default OcsmPlugin;
