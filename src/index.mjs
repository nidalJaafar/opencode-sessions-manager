#!/usr/bin/env node
import {audit, DEFAULT_DB_PATH} from './opencode-db.mjs';
import {reexecWithOpenTuiRuntimeIfNeeded} from './opentui-runtime.mjs';
import {renderPreview, runTui} from './tui.mjs';

const args = process.argv.slice(2);
const options = {
  dbPath: DEFAULT_DB_PATH,
  projectOrderPath: 'project-order.json',
  preview: false,
  audit: false,
};

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--db') {
    options.dbPath = args[++i];
  } else if (arg === '--project-order') {
    options.projectOrderPath = args[++i];
  } else if (arg === '--preview') {
    options.preview = true;
  } else if (arg === '--audit') {
    options.audit = true;
  } else if (arg === '--help' || arg === '-h') {
    printHelp();
    process.exit(0);
  } else {
    console.error(`Unknown option: ${arg}`);
    printHelp();
    process.exit(1);
  }
}

try {
  if (options.audit) {
    const result = audit({dbPath: options.dbPath});
    console.log('OCSM audit');
    console.log(`Projects: ${result.projectCount}`);
    console.log(`Sessions: ${result.sessionCount}`);
    console.log(`Empty projects: ${result.emptyProjects.length}`);
    console.log(`Global sessions: ${result.globalSessions.length}`);
    console.log(`Missing project worktrees: ${result.missingProjectWorktrees.length}`);
    console.log(`Missing session paths: ${result.missingSessionPaths.length}`);
    console.log(`Suggested moves: ${result.suggestions.length}`);
    if (result.latestBackup?.path) {
      console.log(`Latest backup: ${result.latestBackup.path}`);
    }
  } else if (options.preview) {
    process.stdout.write(renderPreview({dbPath: options.dbPath, projectOrderPath: options.projectOrderPath}));
  } else {
    reexecWithOpenTuiRuntimeIfNeeded();
    await runTui({dbPath: options.dbPath, projectOrderPath: options.projectOrderPath});
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

function printHelp() {
  console.log(`Usage: ocsm [--db path] [--project-order path] [--preview] [--audit]\n\nOpenTUI terminal interface for organizing OpenCode sessions.`);
}
