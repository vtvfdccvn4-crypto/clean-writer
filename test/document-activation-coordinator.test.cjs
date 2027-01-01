const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { createTestServer } = require('./helpers/vite-test-server.cjs');

let server;
let DocumentActivationCoordinator;

before(async () => {
  server = await createTestServer();
  ({ DocumentActivationCoordinator } = await server.ssrLoadModule('/src/ui/DocumentActivationCoordinator.ts'));
});

after(async () => {
  await server?.close();
});

/** Fake editor: `loads` decides whether activation makes the requested file the current document. */
function createHarness({ onActivate }) {
  const state = { activeFile: null, currentFilePath: null, activateCalls: 0, errors: [] };
  const coordinator = new DocumentActivationCoordinator({
    flushCurrentDocument: async () => {},
    setActiveFile: path => { state.activeFile = path; },
    activate: async () => {
      state.activateCalls += 1;
      await onActivate(state);
    },
    reportError: (reason, error) => state.errors.push({ reason, error }),
    isCurrentDocument: path => state.currentFilePath === path && state.activeFile === path,
    isActiveFile: path => state.activeFile === path,
  });
  return { coordinator, state };
}

test('an open superseded by deselecting its file resolves quietly (WebKit trash smoke)', async () => {
  const { coordinator, state } = createHarness({
    onActivate: s => {
      // The file is deleted while it is opening: the selection is cleared, and no newer navigation starts.
      s.activeFile = null;
    },
  });
  await coordinator.openDocument('sections/Gone.md');
  assert.equal(state.activateCalls, 1, 'a deselected open should not retry');
});

test('an open whose file stays selected but never loads still fails', async () => {
  const { coordinator, state } = createHarness({ onActivate: () => {} });
  await assert.rejects(coordinator.openDocument('sections/Stuck.md'), /Unable to activate document: sections\/Stuck\.md/);
  assert.equal(state.activateCalls, 3);
});

test('an open that loads on the first attempt completes', async () => {
  const { coordinator, state } = createHarness({
    onActivate: s => { s.currentFilePath = s.activeFile; },
  });
  await coordinator.openDocument('sections/Ready.md');
  assert.equal(state.activateCalls, 1);
});
