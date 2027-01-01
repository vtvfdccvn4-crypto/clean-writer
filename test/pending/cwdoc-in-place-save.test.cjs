// Pending regression tests for the .cwdoc in-place save (audit defect 2.1 and the save-ordering and retry
// requirements of migration Stage 1c). Until Stage 1c lands, the scheduling test is expected to FAIL.
// The ordering and retry tests may already pass on current code; they guard the Stage 1c fix.
// Run with: npm run test:pending
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { createTestServer } = require('../helpers/vite-test-server.cjs');

let server;
let bundle;
let cwdoc;

before(async () => {
  server = await createTestServer();
  bundle = await server.ssrLoadModule('/src/backup/document-bundle.ts');
  cwdoc = await server.ssrLoadModule('/src/platform/CwdocFileWorkspace.ts');
});

after(async () => {
  await server?.close();
});

const SAVE_WAIT_MS = 2000; // longer than the 1.5 s save delay

/** A FileSystemFileHandle stand-in. `gate` holds the next write open; `failNextWrite` rejects the next write. */
function fakeHandle(name, initial) {
  const disk = { bytes: initial, modified: 1, writes: 0 };
  const handle = {
    name,
    disk,
    gate: null,
    failNextWrite: false,
    async getFile() {
      return new File([disk.bytes], name, { lastModified: disk.modified });
    },
    async createWritable() {
      let pending = null;
      const fail = handle.failNextWrite;
      handle.failNextWrite = false;
      const gate = handle.gate;
      handle.gate = null;
      return {
        async write(data) { pending = new Uint8Array(data); },
        async close() {
          if (gate) await gate;
          if (fail) throw new Error('disk write failed');
          disk.bytes = pending;
          disk.modified += 1;
          disk.writes += 1;
        },
        async abort() {}
      };
    }
  };
  return handle;
}

async function openDocument(handle) {
  const session = new cwdoc.CwdocFileWorkspace('essay', 'Essay');
  await session.initialize();
  await session.createSection('intro.md', '# Intro\n');
  await session.createFolder('part');
  session.attachFile(handle, (await handle.getFile()).lastModified);
  return session;
}

async function sectionsOnDisk(bytes) {
  const parsed = await bundle.parseDocumentBundle(bytes, { supportedSettingsSchemaVersion: 5 });
  const decoder = new TextDecoder();
  const out = {};
  for (const file of parsed.files) {
    if (file.path.startsWith('sections/')) out[file.path] = decoder.decode(file.data);
  }
  return out;
}

async function seededHandle() {
  const seed = new cwdoc.CwdocFileWorkspace('essay', 'Essay');
  await seed.initialize();
  await seed.createSection('intro.md', '# Intro\n');
  const saved = await bundle.createDocumentFromSource(seed, new Date(0));
  return fakeHandle('essay.cwdoc', saved.bytes);
}

test('every mutation schedules an in-place save, not only text edits (defect 2.1)', async t => {
  const operations = {
    'image upload': s => s.writeImage('images/pic.png', new Uint8Array([1, 2, 3])),
    'section rename': s => s.renameSection('intro.md', 'renamed.md'),
    'section delete': s => s.deleteSection('intro.md'),
  };
  for (const [label, operation] of Object.entries(operations)) {
    await t.test(label, async () => {
      const handle = await seededHandle();
      const session = await openDocument(handle);
      const writesBefore = handle.disk.writes;
      await operation(session);
      await new Promise(resolve => setTimeout(resolve, SAVE_WAIT_MS));
      assert.ok(handle.disk.writes > writesBefore,
        `${label} did not write to the file without an explicit flush`);
      session.onSaveError = null;
    });
  }
});

test('a slower earlier save cannot overwrite a later save (Stage 1c ordering)', async () => {
  const handle = await seededHandle();
  const session = await openDocument(handle);

  let releaseFirst;
  handle.gate = new Promise(resolve => { releaseFirst = resolve; });
  await session.writeSection('sections/intro.md', '# A\n');
  const firstSave = session.flush();

  await session.writeSection('sections/intro.md', '# B\n');
  const secondSave = session.flush();

  releaseFirst();
  await Promise.all([firstSave, secondSave]);
  const onDisk = await sectionsOnDisk(handle.disk.bytes);
  assert.equal(onDisk['sections/intro.md'], '# B\n');
});

test('a retry after a failed save writes the latest accepted state (Stage 1c retry)', async () => {
  const handle = await seededHandle();
  const session = await openDocument(handle);

  await session.writeSection('sections/intro.md', '# A\n');
  handle.failNextWrite = true;
  await assert.rejects(session.flush());

  await session.writeSection('sections/intro.md', '# B\n');
  await session.flush();
  const onDisk = await sectionsOnDisk(handle.disk.bytes);
  assert.equal(onDisk['sections/intro.md'], '# B\n');
});
