// Second round of read-only experiments. Nothing is written into the repository.
const { createTestServer } = require('/home/user/clean-writer/test/helpers/vite-test-server.cjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const server = await createTestServer();
  const out = {};
  try {
    const mem = await server.ssrLoadModule('/src/platform/InMemoryWorkspace.ts');
    const bundle = await server.ssrLoadModule('/src/backup/document-bundle.ts');
    const cw = await server.ssrLoadModule('/src/platform/CwdocFileWorkspace.ts');
    const { ProjectService } = await server.ssrLoadModule('/src/services/ProjectService.ts');

    // B2. Stale version, WITHOUT an intermediate read. Does a failed create leave a conflict for the next write?
    {
      const s = new mem.InMemoryWorkspaceSession('stale-b2', 'stale');
      await s.initialize();
      await s.createSection('a.md', '# A first version\n');
      await s.readSection('a.md');
      await s.renameSection('a.md', 'b.md');
      const create = await s.createSection('a.md', '# new file\n');
      const sizeAfterFailedCreate = (await s.readSection('a.md').catch(() => null)) === '' ? 0 : 'nonzero';
      const writeOutcome = await s.writeSectionChecked('a.md', '# new file\n');
      out.stale_version_no_read = { create, sizeAfterFailedCreate, writeOutcomeWithoutHealingRead: writeOutcome };
    }

    // B3. Does a rename also leave the OLD path's version record alive for a later read-then-write of a NEW file?
    {
      const s = new mem.InMemoryWorkspaceSession('stale-b3', 'stale');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await s.readSection('a.md');
      await s.renameSection('a.md', 'b.md');
      // Create a new file the normal way: the user-facing path is ProjectService.createSection, which
      // appends order and refreshes the tree. Compare outcomes at the session layer and the service layer.
      const sessionLevel = await s.createSection('a.md', '# Again\n');
      out.stale_version_service_context = { sessionLevel };
    }

    // C2. Concurrent settings race, swept over several start delays so the two operations overlap
    //     differently. A lost update would show as the flag being absent after both complete.
    {
      const results = [];
      for (const delay of [0, 1, 2, 3, 5, 8, 13]) {
        const s = new mem.InMemoryWorkspaceSession(`race-${delay}`, 'race');
        await s.initialize();
        await s.createSection('a.md', '# A\n');
        await s.createSection('c.md', '# C\n');
        const renaming = s.renameSection('a.md', 'b.md');
        await sleep(delay);
        const flagging = s.mutateSettings({ type: 'set-path-flag', key: 'pageBreaks', path: 'c.md', enabled: true });
        const [renamed] = await Promise.all([renaming, flagging]);
        const settings = await s.readSettings();
        results.push({ delay, renamed, flagSurvived: settings.pageBreaks.includes('c.md') });
      }
      out.settings_race_sweep = results;
    }

    // C3. The same race through the public service path (ProjectService.moveSection reads settings first).
    {
      const s = new mem.InMemoryWorkspaceSession('race-service', 'race');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await s.createSection('c.md', '# C\n');
      const { state } = await server.ssrLoadModule('/src/state.ts');
      const moving = ProjectService.renameSection(s, 'a.md', 'b.md');
      await sleep(1);
      const flagging = ProjectService.togglePageBreak(s, 'c.md');
      const [ok, flagOk] = await Promise.all([moving, flagging]);
      const settings = await s.readSettings();
      out.service_race = { renameOk: ok, flagOk, pageBreaksAfter: settings.pageBreaks, orderAfter: settings.order };
    }

    // D2. Empty folder round trip through a .cwdoc: folders have no file in the bundle.
    {
      const s = new mem.InMemoryWorkspaceSession('folder-rt', 'folder');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await ProjectService.createFolder(s, 'part');
      const created = await s.listSections();
      const saved = await bundle.createDocumentFromSource(s, new Date(0));
      const parsed = await bundle.parseDocumentBundle(saved.bytes, { supportedSettingsSchemaVersion: 5 });
      const reopened = new mem.InMemoryWorkspaceSession('folder-rt-2', 'folder');
      await reopened.initialize();
      await bundle.writeDocumentFiles(reopened, parsed.files);
      out.folder_round_trip = {
        before: created.map(n => `${n.path}${n.isDir ? '/' : ''}`),
        bundleFiles: parsed.files.map(f => f.path),
        afterReopen: (await reopened.listSections()).map(n => `${n.path}${n.isDir ? '/' : ''}`),
        orderAfterReopen: (await reopened.readSettings()).order
      };
    }

    // E2. Budget estimator on a 2.2 M-character corpus of the same shape as the phase-0 typing corpus.
    {
      const compiler = await server.ssrLoadModule('/src/compiler/index.ts');
      const est = await server.ssrLoadModule('/src/pdf-preview/PdfPreviewPaginationBudget.ts');
      const { DEFAULT_APP_STATE } = await server.ssrLoadModule('/src/config/defaults.ts');
      const { documentCompileSettings } = await server.ssrLoadModule('/src/compiler/settings.ts');
      const settings = documentCompileSettings(DEFAULT_APP_STATE);
      const para = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
      let md = '';
      let i = 0;
      while (md.length < 2_199_592) {
        i += 1;
        md += `## Heading ${i}\n\n${para.repeat(8)}\n\n- one\n- two\n\n`;
        if (i % 10 === 0) md += '| a | b |\n|---|---|\n| 1 | 2 |\n\n';
      }
      const compiled = await compiler.compilePreviewDocument(md, null, settings);
      out.budget_typing_shape = { sourceCharacters: md.length, estimate: est.estimatePdfPreviewBudget({ html: compiled.html }) };
    }
  } finally {
    await server.close();
  }
  console.log(JSON.stringify(out, null, 2));
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
