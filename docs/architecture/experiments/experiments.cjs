// Read-only experiments against the current source. Run from the repo root.
// Nothing here writes into the repository.
const { createTestServer } = require('/home/user/clean-writer/test/helpers/vite-test-server.cjs');

const enc = s => new TextEncoder().encode(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));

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

async function main() {
  const server = await createTestServer();
  const out = {};
  try {
    const bundle = await server.ssrLoadModule('/src/backup/document-bundle.ts');
    const cw = await server.ssrLoadModule('/src/platform/CwdocFileWorkspace.ts');
    const mem = await server.ssrLoadModule('/src/platform/InMemoryWorkspace.ts');
    const compiler = await server.ssrLoadModule('/src/compiler/index.ts');
    const { DEFAULT_APP_STATE } = await server.ssrLoadModule('/src/config/defaults.ts');
    const est = await server.ssrLoadModule('/src/pdf-preview/PdfPreviewPaginationBudget.ts');

    // ---------- A. In-place save coverage ----------
    async function openFresh() {
      const source = {
        displayName: 'Essay',
        listProjectFiles: async () => ['settings.json', 'sections/intro.md'],
        readProjectFile: async p => (p === 'settings.json'
          ? enc(JSON.stringify({ schemaVersion: 5, order: ['intro.md'] }))
          : enc('# Intro\n'))
      };
      const saved = await bundle.createDocumentFromSource(source, new Date(0));
      const parsed = await bundle.parseDocumentBundle(saved.bytes, { supportedSettingsSchemaVersion: 5 });
      const handle = fakeHandle('essay.cwdoc', saved.bytes);
      const session = new cw.CwdocFileWorkspace('essay', 'Essay');
      await session.initialize();
      await bundle.writeDocumentFiles(session, parsed.files);
      session.attachFile(handle, (await handle.getFile()).lastModified);
      return { session, handle };
    }
    const fileList = bytes => bundle.parseDocumentBundle(bytes, { supportedSettingsSchemaVersion: 5 })
      .then(p => p.files.map(f => f.path).sort());

    const ops = {
      control_text_write: s => s.writeSection('sections/intro.md', '# Intro edited\n'),
      upload_image: s => s.writeImage('images/pic.png', new Uint8Array([1, 2, 3])),
      rename_section: s => s.renameSection('intro.md', 'renamed.md'),
      delete_section: s => s.deleteSection('intro.md'),
      move_into_folder: async s => { await s.createFolder('part'); return s.moveSection('intro.md', 'part', 'inside'); },
      create_folder: s => s.createFolder('part')
    };
    out.in_place = {};
    for (const [name, op] of Object.entries(ops)) {
      const { session, handle } = await openFresh();
      const before = handle.disk.writes;
      let result;
      try { result = await op(session); } catch (e) { result = `threw: ${e.message}`; }
      await sleep(2200); // longer than the 1.5 s save debounce
      const autoWrites = handle.disk.writes - before;
      const filesOnDiskAfterDebounce = await fileList(handle.disk.bytes);
      await session.flush();
      const filesAfterFlush = await fileList(handle.disk.bytes);
      out.in_place[name] = { result, autoWritesWithinDebounce: autoWrites, onDiskBeforeFlush: filesOnDiskAfterDebounce, onDiskAfterFlush: filesAfterFlush };
    }

    // ---------- B. Stale version record after rename ----------
    out.stale_version = {};
    for (const [label, firstBody, secondBody] of [
      ['different_size', '# A first version\n', '# new\n'],
      ['same_size', '# AAAAAAAAAAAA\n', '# BBBBBBBBBBBB\n']
    ]) {
      const s = new mem.InMemoryWorkspaceSession(`stale-${label}`, 'stale');
      await s.initialize();
      const created1 = await s.createSection('a.md', firstBody);
      const readBack1 = await s.readSection('a.md');              // records knownVersions for a.md
      const renamed = await s.renameSection('a.md', 'b.md');
      const created2 = await s.createSection('a.md', secondBody);
      let afterCreate;
      try { afterCreate = await s.readSection('a.md'); } catch (e) { afterCreate = `read threw: ${e.message}`; }
      const writeOutcome = await s.writeSectionChecked('a.md', secondBody + 'more');
      out.stale_version[label] = { created1, readBack1, renamed, created2, afterCreate, writeOutcomeAfter: writeOutcome };
    }

    // ---------- C. Concurrent settings: rename racing a settings mutation ----------
    {
      const s = new mem.InMemoryWorkspaceSession('race', 'race');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await s.createSection('c.md', '# C\n');
      // rename walks read-settings -> filesystem (async) -> writeSettingsSnapshot(clone of the original read)
      const renaming = s.renameSection('a.md', 'b.md');
      // a concurrent settings mutation lands during the filesystem step
      await sleep(0);
      const flagging = s.mutateSettings({ type: 'set-path-flag', key: 'pageBreaks', path: 'c.md', enabled: true });
      const [renameOk] = await Promise.all([renaming, flagging]);
      const settings = await s.readSettings();
      out.settings_race = {
        renameOk,
        pageBreaksAfter: settings.pageBreaks,
        orderAfter: settings.order,
        interpretation: settings.pageBreaks.includes('c.md')
          ? 'concurrent flag survived'
          : 'concurrent flag was overwritten by the rename settings write (lost update)'
      };
    }

    // ---------- D. Sanitizer and compile output for hostile input ----------
    const settings = compiler.compileMarkdown ? (await server.ssrLoadModule('/src/compiler/settings.ts')).documentCompileSettings(DEFAULT_APP_STATE) : null;
    const payloads = {
      script: '<script>alert(1)</script>',
      img_onerror: '<img src=x onerror=alert(1)>',
      md_js_link: '[x](javascript:alert(1))',
      raw_js_link: '<a href="javascript:alert(1)">x</a>',
      md_js_image: '![x](javascript:alert(1))',
      svg_onload: '<svg onload=alert(1)><circle r="5"/></svg>',
      svg_style: '<svg><style>body{background:red}</style></svg>',
      raw_style_tag: '<style>body{display:none}</style>',
      iframe: '<iframe src="https://example.com"></iframe>',
      img_fixed_overlay: '<img style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999" src="x">',
      div_fixed_style: '<div style="position:fixed;inset:0">x</div>',
      data_url_link: '<a href="data:text/html,<script>alert(1)</script>">x</a>',
      form_action: '<form action="javascript:alert(1)"><button>x</button></form>',
      object_data: '<object data="javascript:alert(1)"></object>',
      mxss_math: '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)></style></mglyph></table></mtext></math>',
      app_class_names: '<div class="pagedjs_page drawer app-shell">x</div>',
      img_style_allowed_check: '<img src="x" style="color:red">',
      meta_refresh: '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
      base_tag: '<base href="https://evil.example/">',
      link_stylesheet: '<link rel="stylesheet" href="https://evil.example/x.css">',
      external_link_md: '[ext](https://example.com)'
    };
    out.sanitizer = {};
    for (const [name, md] of Object.entries(payloads)) {
      const html = await compiler.compileMarkdown(md, null, settings);
      out.sanitizer[name] = html.trim();
    }

    // ---------- E. Budget estimator on a 1,000-page-scale corpus ----------
    const para = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
    const section = (i) => `## Section ${i}\n\n${para.repeat(12)}\n\n- item one ${i}\n- item two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n`;
    let md = '';
    for (let i = 0; i < 1000; i += 1) md += section(i);
    const compiledLarge = await compiler.compilePreviewDocument(md, null, settings);
    const jobLarge = { html: compiledLarge.html };
    out.budget_estimator_large = {
      sourceCharacters: md.length,
      htmlCharacters: compiledLarge.html.length,
      estimate: est.estimatePdfPreviewBudget(jobLarge)
    };
  } finally {
    await server.close();
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch(e => { console.error('FAILED', e); process.exit(1); });
