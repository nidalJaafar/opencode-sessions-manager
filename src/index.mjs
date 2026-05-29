#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = ['run', './cmd/ocsm', ...process.argv.slice(2)];

function run(command, commandArgs) {
  return spawnSync(command, commandArgs, {
    cwd: packageRoot,
    stdio: 'inherit',
    env: process.env,
  });
}

let result = run('go', args);
if (result.error?.code === 'ENOENT') {
  result = run('mise', ['exec', '--', 'go', ...args]);
}

if (result.error) {
  console.error(`Failed to launch Bubble Tea OCSM: ${result.error.message}`);
  console.error('Install Go 1.25+ or run `mise install` in the package directory.');
  process.exit(1);
}

process.exit(result.status ?? 1);
