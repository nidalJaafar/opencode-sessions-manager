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

test('resolveOpenMode defaults to terminal', async () => {
  const tui = await import('../src/tui.mjs');

  assert.equal(tui.resolveOpenMode({}), 'terminal');
});

test('resolveOpenMode supports same tty mode', async () => {
  const tui = await import('../src/tui.mjs');

  assert.equal(tui.resolveOpenMode({OCSM_OPEN_MODE: 'tty'}), 'tty');
});

test('tty open mode returns same-terminal launch action', async () => {
  const tui = await import('../src/tui.mjs');
  const model = new tui.OcsmModel();
  model.focus = 'sessions';
  model.sessions = [{id: 'ses_123', directory: process.cwd(), title: 'Session'}];
  model.filteredSessions = model.sessions;

  assert.deepEqual(model.openSelectedSession({OCSM_OPEN_MODE: 'tty'}), {
    type: 'open-session-tty',
    command: 'opencode',
    args: ['-s', 'ses_123'],
    cwd: process.cwd(),
  });
});

test('prompt input accepts spaces', async () => {
  const tui = await import('../src/tui.mjs');
  const model = new tui.OcsmModel();

  model.handlePromptKey('a');
  model.handlePromptKey('space');
  model.handlePromptKey('b');

  assert.equal(model.promptValue, 'a b');
});
