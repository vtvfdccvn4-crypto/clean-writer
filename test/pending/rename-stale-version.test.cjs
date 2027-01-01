// Pending regression test for audit defect 2.2 (stale version record after rename).
// Fix: Stage 1b. Until then this test is expected to FAIL. Run with: npm run test:pending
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

test('creating a file at an old name after a rename succeeds and keeps its content (defect 2.2)', async () => {
  const session = new mem.InMemoryWorkspaceSession('stale', 'stale');
  await session.initialize();
  await session.createSection('a.md', '# A first version\n');
  await session.readSection('a.md'); // records a version for a.md, as the editor does
  assert.equal(await session.renameSection('a.md', 'b.md'), true);

  const created = await session.createSection('a.md', '# new\n');
  assert.equal(created.success, true, 'create at the old name was refused after a rename');
  assert.equal(await session.readSection('a.md'), '# new\n');
});

test('a write at the old name after a rename and a create is not reported as a conflict (defect 2.2)', async () => {
  const session = new mem.InMemoryWorkspaceSession('stale-write', 'stale-write');
  await session.initialize();
  await session.createSection('a.md', '# A\n');
  await session.readSection('a.md');
  await session.renameSection('a.md', 'b.md');
  await session.createSection('a.md', '# fresh\n');

  const outcome = await session.writeSectionChecked('a.md', '# fresh, edited\n');
  assert.equal(outcome, 'saved');
});
