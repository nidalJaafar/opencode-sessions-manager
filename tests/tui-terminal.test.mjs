import test from 'node:test';
import assert from 'node:assert/strict';

test('resolveUserTerminalCommand preserves terminal arguments', async () => {
  const tui = await import('../src/tui.mjs');

  assert.equal(typeof tui.resolveUserTerminalCommand, 'function');
  assert.deepEqual(tui.resolveUserTerminalCommand('kitty --class ocsm'), {
    command: 'kitty',
    args: ['--class', 'ocsm'],
  });
});
