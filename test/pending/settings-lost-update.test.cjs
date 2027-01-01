// Pending regression test for audit defect 2.3 (settings lost update).
// Fix: Stage 1a. Until then this test is expected to FAIL. Run with: npm run test:pending
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { createTestServer } = require('../helpers/vite-test-server.cjs');

let server;
let mem;

before(async () => {
  server = await createTestServer();
  mem = await server.ssrLoadModule('/src/platform/InMemoryWorkspace.ts');
});

after(async () => {
  await server?.close();
});

// Forced interleave: a settings mutation lands after a rename has read its settings snapshot but before the
// rename writes its own (stale) snapshot back. The flag must survive the rename.
test('a settings flag written during a rename survives the rename (defect 2.3, InMemory)', async () => {
  const session = new mem.InMemoryWorkspaceSession('race', 'race');
  await session.initialize();
  await session.createSection('a.md', '# A\n');
  await session.createSection('c.md', '# C\n');

  const originalGetSettings = session.getSettings.bind(session);
  let injected = null;
  session.getSettings = async () => {
    const snapshot = await originalGetSettings();
    if (!injected) {
      // The rename has now read its snapshot; the flag write lands inside the filesystem window.
      injected = session.mutateSettings({ type: 'set-path-flag', key: 'pageBreaks', path: 'c.md', enabled: true });
    }
    return snapshot;
  };

  const renameOk = await session.renameSection('a.md', 'b.md');
  await injected;
  session.getSettings = originalGetSettings;

  const settings = await session.readSettings();
  assert.equal(renameOk, true);
  assert.ok(settings.pageBreaks.includes('c.md'),
    `concurrent pageBreaks flag was lost; pageBreaks=${JSON.stringify(settings.pageBreaks)}`);
});
