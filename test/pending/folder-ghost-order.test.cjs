// Pending regression test for audit defect 2.8 (folder ghost order entry after a .cwdoc round trip).
// The expected behaviour depends on product decision D-15; this test asserts only that the settings order
// never names a folder that the reopened document does not contain. Fix assignment: see MIGRATION_STRATEGY.md,
// "Defect 2.8". Until then this test is expected to FAIL. Run with: npm run test:pending
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { createTestServer } = require('../helpers/vite-test-server.cjs');

let server;
let bundle;
let mem;

before(async () => {
  server = await createTestServer();
  bundle = await server.ssrLoadModule('/src/backup/document-bundle.ts');
  mem = await server.ssrLoadModule('/src/platform/InMemoryWorkspace.ts');
});

after(async () => {
  await server?.close();
});

test('a reopened .cwdoc has no order entry for a folder it does not contain (defect 2.8)', async () => {
  const original = new mem.InMemoryWorkspaceSession('ghost', 'ghost');
  await original.initialize();
  await original.createSection('intro.md', '# Intro\n');
  await original.createFolder('part'); // empty folder: a .cwdoc holds files only, so it does not survive
  const settings = await original.readSettings();
  await original.writeSettingsSnapshot({ ...settings, order: ['part', 'intro.md'] });

  const saved = await bundle.createDocumentFromSource(original, new Date(0));
  const parsed = await bundle.parseDocumentBundle(saved.bytes, { supportedSettingsSchemaVersion: 5 });
  const reopened = new mem.InMemoryWorkspaceSession('ghost-reopened', 'ghost');
  await reopened.initialize();
  await bundle.writeDocumentFiles(reopened, parsed.files);

  const nodes = await reopened.listSections();
  const folderPaths = nodes.filter(node => node.isDir).map(node => node.path);
  const reopenedSettings = await reopened.readSettings();
  const ghosts = reopenedSettings.order.filter(entry => entry === 'part' && !folderPaths.includes('part'));
  assert.deepEqual(ghosts, [], `order still names the missing folder: ${JSON.stringify(reopenedSettings.order)}`);
});
