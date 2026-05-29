import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_BACKUP_DIR,
  DEFAULT_DB_PATH,
  computeDirectoryRewrite,
  loadOpenCodeData,
  moveSessions,
  sqlString,
} from './opencode-db.mjs';

function usage() {
  console.log(`Usage:
  node src/remap-sessions.mjs preview <mapping.json>
  node src/remap-sessions.mjs apply <mapping.json>

Notes:
- preview is read-only
- apply creates a timestamped backup before modifying opencode.db
- default behavior updates only session.project_id
- set applyDirectoryRewrite=true to also rewrite session.directory/path where safe
`);
}

const [, , mode, mappingPathArg] = process.argv;
if (!mode || !mappingPathArg || !['preview', 'apply'].includes(mode)) {
  usage();
  process.exit(1);
}

const mappingPath = path.resolve(mappingPathArg);
const mapping = JSON.parse(fs.readFileSync(mappingPath, 'utf8'));
const dbPath = mapping.dbPath || DEFAULT_DB_PATH;
const backupDir = mapping.backupDir || DEFAULT_BACKUP_DIR;
const {sessions, projects} = loadOpenCodeData(dbPath);
const projectsById = new Map(projects.map((p) => [p.id, p]));
const projectsByWorktree = new Map(projects.map((p) => [p.worktree, p]));

const moves = [];
for (const session of sessions) {
  for (const rule of mapping.rules || []) {
    if (!matchesRule(session, rule.match || {})) continue;
    const target = resolveTarget(rule.target || {}, projectsById, projectsByWorktree);
    if (session.project_id === target.id && !mapping.includeNoops) break;
    const rewrite = mapping.applyDirectoryRewrite ? computeDirectoryRewrite(session, target) : {shouldRewrite: false};
    moves.push({ruleName: rule.name || '(unnamed rule)', session, target, rewrite});
    break;
  }
}

if (!moves.length) {
  console.log('No sessions matched the mapping rules.');
  process.exit(0);
}

printPreview(moves);

if (mode === 'preview') process.exit(0);

const byTarget = new Map();
for (const move of moves) {
  const ids = byTarget.get(move.target.id) || [];
  ids.push(move.session.id);
  byTarget.set(move.target.id, ids);
}

let total = 0;
let lastBackup = null;
for (const [targetProjectId, sessionIds] of byTarget.entries()) {
  const result = moveSessions({
    dbPath,
    sessionIds,
    targetProjectId,
    backupDir,
    rewrite: Boolean(mapping.applyDirectoryRewrite),
  });
  total += result.changed;
  lastBackup = result.backupPath || lastBackup;
}

console.log(`\nApplied ${total} session move(s).`);
console.log(`Latest backup: ${lastBackup || 'none; no changes needed'}`);

function matchesRule(session, match) {
  if (match.fromProjectId && session.project_id !== match.fromProjectId) return false;
  if (match.directoryStartsWith && !(session.directory || '').startsWith(match.directoryStartsWith)) return false;
  if (match.pathStartsWith && !String(session.path || '').startsWith(match.pathStartsWith)) return false;
  if (match.titleIncludes && !String(session.title || '').toLowerCase().includes(String(match.titleIncludes).toLowerCase())) return false;
  if (match.titleRegex && !(new RegExp(match.titleRegex, 'i')).test(String(session.title || ''))) return false;
  if (match.sessionIds && Array.isArray(match.sessionIds) && !match.sessionIds.includes(session.id)) return false;
  return true;
}

function resolveTarget(target, byId, byWorktree) {
  if (target.projectId) {
    const project = byId.get(target.projectId);
    if (!project) throw new Error(`Unknown target projectId: ${target.projectId}`);
    return project;
  }
  if (target.projectWorktree) {
    const project = byWorktree.get(target.projectWorktree);
    if (!project) throw new Error(`Unknown target projectWorktree: ${target.projectWorktree}`);
    return project;
  }
  throw new Error('Each rule target must define projectId or projectWorktree');
}

function printPreview(moves) {
  console.log(`Matched ${moves.length} session(s):\n`);
  for (const move of moves) {
    console.log(`- ${move.session.id}`);
    console.log(`  title: ${move.session.title}`);
    console.log(`  rule: ${move.ruleName}`);
    console.log(`  from: ${move.session.project_id} :: ${move.session.directory}`);
    console.log(`  to:   ${move.target.id} :: ${move.target.worktree}`);
    if (move.rewrite.shouldRewrite) {
      console.log(`  rewrite directory -> ${move.rewrite.newDirectory}`);
      console.log(`  rewrite path      -> ${move.rewrite.newPath ?? 'NULL'}`);
    }
    console.log('');
  }
}
