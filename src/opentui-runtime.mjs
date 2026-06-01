import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync as nodeSpawnSync} from 'node:child_process';

export function reexecWithOpenTuiRuntimeIfNeeded({
  processLike = process,
  spawnSync = nodeSpawnSync,
  moduleUrl = import.meta.url,
} = {}) {
  if (processLike.versions.bun) {
    return;
  }
  if (processLike.env.OCSM_OPENTUI_REEXEC === '1') {
    throw new Error('OpenTUI requires Bun for this version of @opentui/core; Node FFI cannot load its usize bindings. Install Bun with `mise install` or run with `bun src/index.mjs`.');
  }

  const appDir = path.dirname(path.dirname(fileURLToPath(moduleUrl)));
  const childEnv = {...processLike.env, OCSM_OPENTUI_REEXEC: '1'};
  let result = spawnSync('bun', processLike.argv.slice(1), {
    stdio: 'inherit',
    cwd: appDir,
    env: childEnv,
  });
  if (result.error?.code === 'ENOENT') {
    result = spawnSync('mise', ['exec', '--', 'bun', ...processLike.argv.slice(1)], {
      stdio: 'inherit',
      cwd: appDir,
      env: childEnv,
    });
  }
  if (result.error?.code === 'ENOENT') {
    throw new Error('OpenTUI requires Bun for this version of @opentui/core. Install it with `mise install` in this checkout, then run `npm start` again.');
  }
  if (result.error) {
    throw new Error(`Failed to relaunch with Bun for OpenTUI: ${result.error.message}`);
  }
  processLike.exit(result.status ?? 1);
}
