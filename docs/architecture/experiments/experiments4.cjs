const { createTestServer } = require('/home/user/clean-writer/test/helpers/vite-test-server.cjs');
(async () => {
  const server = await createTestServer();
  const out = {};
  try {
    const mem = await server.ssrLoadModule('/src/platform/InMemoryWorkspace.ts');
    const { ProjectService } = await server.ssrLoadModule('/src/services/ProjectService.ts');
    // Deterministic interleave: the rename's own readSettings() returns, then a concurrent settings
    // mutation is started, so it lands inside the rename's filesystem window.
    async function trial(label, makeOp) {
      const s = new mem.InMemoryWorkspaceSession(`s4-${label}`, 'r');
      await s.initialize();
      await s.createSection('a.md', '# A\n');
      await s.createSection('c.md', '# C\n');
      const original = s.getSettings;
      let fired = false;
      let concurrent;
      s.getSettings = async function patched() {
        const value = await original.call(this);
        if (!fired) {
          fired = true;
          concurrent = s.mutateSettings({ type: 'set-path-flag', key: 'pageBreaks', path: 'c.md', enabled: true });
        }
        return value;
      };
      const op = await makeOp(s);
      if (concurrent) await concurrent;
      s.getSettings = original;
      const st = await s.readSettings();
      return { op, flagSurvived: st.pageBreaks.includes('c.md'), pageBreaksAfter: st.pageBreaks };
    }
    out.rename_vs_flag = await trial('rename', s => s.renameSection('a.md', 'b.md'));
    out.delete_vs_flag = await trial('delete', s => s.deleteSection('a.md'));
    out.service_rename_vs_flag = await trial('svc-rename', s => ProjectService.renameSection(s, 'a.md', 'b.md'));
  } finally { await server.close(); }
  console.log(JSON.stringify(out, null, 2));
})().catch(e => { console.error('FAILED', e); process.exit(1); });
