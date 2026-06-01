import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {reexecWithOpenTuiRuntimeIfNeeded} from '../src/opentui-runtime.mjs';

const scriptPath = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const appDir = path.dirname(path.dirname(scriptPath));

test('reexecWithOpenTuiRuntimeIfNeeded runs bun fallback from package root', () => {
  const calls = [];
  const processLike = {
    versions: {},
    env: {},
    argv: ['node', scriptPath],
    exit(code) {
      throw new Error(`EXIT:${code}`);
    },
  };
  const spawnSync = (command, args, options) => {
    calls.push({command, args, options});
    if (command === 'bun') {
      return {error: {code: 'ENOENT'}};
    }
    return {status: 0};
  };

  assert.throws(() => reexecWithOpenTuiRuntimeIfNeeded({processLike, spawnSync}), /EXIT:0/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, 'bun');
  assert.equal(calls[1].command, 'mise');
  assert.equal(calls[0].options.cwd, appDir);
  assert.equal(calls[1].options.cwd, appDir);
});

test('reexecWithOpenTuiRuntimeIfNeeded runs bun from package root when bun exists', () => {
  const calls = [];
  const processLike = {
    versions: {},
    env: {},
    argv: ['node', scriptPath, '--help'],
    exit(code) {
      throw new Error(`EXIT:${code}`);
    },
  };
  const spawnSync = (command, args, options) => {
    calls.push({command, args, options});
    return {status: 0};
  };

  assert.throws(() => reexecWithOpenTuiRuntimeIfNeeded({processLike, spawnSync}), /EXIT:0/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'bun');
  assert.deepEqual(calls[0].args, [scriptPath, '--help']);
  assert.equal(calls[0].options.cwd, appDir);
});
