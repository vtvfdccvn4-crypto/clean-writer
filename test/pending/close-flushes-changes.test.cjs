// Pending regression test for the close path (migration Stage 1e): closing a document must wait for its
// pending save, so an edit made just before close is on disk when close resolves.
// Until Stage 1e lands, this test is expected to FAIL. Run with: npm run test:pending
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { createTestServer } = require('../helpers/vite-test-server.cjs');

let server;
let state;
let projectSession;
let cwdoc;
let bundle;

before(async () => {
  server = await createTestServer({ server: { hmr: { port: 24698 } } });
  ({ state } = await server.ssrLoadModule('/src/state.ts'));
  ({ projectSession } = await server.ssrLoadModule('/src/services/ProjectSessionStore.ts'));
  cwdoc = await server.ssrLoadModule('/src/platform/CwdocFileWorkspace.ts');
  bundle = await server.ssrLoadModule('/src/backup/document-bundle.ts');
});

after(async () => {
  projectSession.close();
  await server?.close();
});

function fakeHandle(name, initial) {
  const disk = { bytes: initial, modified: 1, writes: 0 };
  return {
    name,
    disk,
    async getFile() { return new File([disk.bytes], name, { lastModified: disk.modified }); },
    async createWritable() {
      let pending = null;
      return {
        async write(data) { pending = new Uint8Array(data); },
        async close() { disk.bytes = pending; disk.modified += 1; disk.writes += 1; },
        async abort() {}
      };
    }
  };
}

test('closing a document after an edit leaves the edit on disk (close does not flush; Stage 1e)', async () => {
  const seed = new cwdoc.CwdocFileWorkspace('essay', 'Essay');
  await seed.initialize();
  await seed.createSection('intro.md', '# Intro\n');
  const saved = await bundle.createDocumentFromSource(seed, new Date(0));
  const handle = fakeHandle('essay.cwdoc', saved.bytes);

  const session = new cwdoc.CwdocFileWorkspace('essay', 'Essay');
  await session.initialize();
  await session.createSection('intro.md', '# Intro\n');
  session.attachFile(handle, (await handle.getFile()).lastModified);
  await projectSession.activate({ id: 'essay', displayName: 'Essay' }, session);

  await session.writeSection('sections/intro.md', '# Edited just before close\n');
  await projectSession.close(); // must await the flush; it currently returns without waiting

  const parsed = await bundle.parseDocumentBundle(handle.disk.bytes, { supportedSettingsSchemaVersion: 5 });
  const intro = parsed.files.find(file => file.path === 'sections/intro.md');
  assert.equal(new TextDecoder().decode(intro.data), '# Edited just before close\n');
});
