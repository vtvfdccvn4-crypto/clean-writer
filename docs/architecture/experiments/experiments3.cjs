const { createTestServer } = require('/home/user/clean-writer/test/helpers/vite-test-server.cjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const server = await createTestServer();
  const out = {};
  try {
    const mem = await server.ssrLoadModule('/src/platform/InMemoryWorkspace.ts');
    const { ProjectService } = await server.ssrLoadModule('/src/services/ProjectService.ts');
    // Stale version, strictly without any read between the rename and the next write.
    {
      const s = new mem.InMemoryWorkspaceSession('s3a', 's');
      await s.initialize();
      await s.createSection('a.md', '# A first version\n');
      await s.readSection('a.md');
      await s.renameSection('a.md', 'b.md');
      const create = await s.createSection('a.md', '# new file\n');
      const write = await s.writeSectionChecked('a.md', '# new file\n');
      out.stale_no_read = { create, writeOutcomeNoRead: write };
    }
    // Race with synchronous starts: both operations are in flight before either awaits.
    const sweep = [];
    for (let k = 0; k < 5; k += 1) {
      const s = new mem.InMemoryWorkspaceSession(`s3r-${k}`, 'r');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await s.createSection('c.md', '# C\n');
      const renaming = s.renameSection('a.md', 'b.md');
      const flagging = s.mutateSettings({ type: 'set-path-flag', key: 'pageBreaks', path: 'c.md', enabled: true });
      const [renamed] = await Promise.all([renaming, flagging]);
      const st = await s.readSettings();
      sweep.push({ renamed, flagSurvived: st.pageBreaks.includes('c.md') });
    }
    out.race_sync_start = sweep;
    // Service-level race with a synchronous start: rename vs togglePageBreak.
    {
      const s = new mem.InMemoryWorkspaceSession('s3svc', 'r');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await s.createSection('c.md', '# C\n');
      const p1 = ProjectService.renameSection(s, 'a.md', 'b.md');
      const p2 = ProjectService.togglePageBreak(s, 'c.md');
      const [r1, r2] = await Promise.all([p1, p2]);
      const st = await s.readSettings();
      out.service_race_sync = { renameOk: r1, flagOk: r2, pageBreaksAfter: st.pageBreaks };
    }
    // Move with a valid target, to exercise moveSection's settings path.
    {
      const s = new mem.InMemoryWorkspaceSession('s3m', 'm');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await ProjectService.createFolder(s, 'part');
      const moved = await ProjectService.moveSection(s, 'a.md', 'part', 'inside');
      out.move_into_folder = { moved, files: (await s.listSections()).map(n => `${n.path}${n.isDir ? '/' : ''}`), order: (await s.readSettings()).order };
    }
  } finally { await server.close(); }
  console.log(JSON.stringify(out, null, 2));
})().catch(e => { console.error('FAILED', e); process.exit(1); });
