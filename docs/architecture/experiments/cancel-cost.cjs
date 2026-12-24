const { chromium } = require('playwright');
(async () => {
  const { createServer } = await import('file:///home/user/clean-writer/node_modules/vite/dist/node/index.js');
  const server = await createServer({ configFile: '/home/user/clean-writer/vite.web.config.ts', root: '/home/user/clean-writer', logLevel: 'error', server: { host: '127.0.0.1', port: 5299, strictPort: true, hmr: false } });
  await server.listen();
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:5299/', { waitUntil: 'load' });
    await page.waitForFunction(() => window.__CLEAR_WRITER_READY__ === true, null, { timeout: 90000 });
    const result = await page.evaluate(async () => {
      const { IsolatedPaginationHost } = await import('/src/pdf-preview/IsolatedPaginationHost.ts');
      const { createIsolatedJob, countIsolatedFrames } = await import('/test/fixtures/helpers/isolated-pagination.ts');
      const SMALL = '@page { size: 100mm 150mm; margin: 10mm; } body { font: 11pt serif; }';
      const doc = n => Array.from({ length: n }, (_, i) => `<h1>S${i}</h1><p>${'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(20)}</p>`).join('');
      const out = {};
      for (const n of [160, 600]) {
        const html = doc(n);
        const host = new IsolatedPaginationHost();
        host.prewarm();
        const job = () => createIsolatedJob(html, { css: SMALL });
        const timed = async (label, fn) => { const t = performance.now(); const r = await fn(); return { label, ms: Math.round(performance.now() - t), status: r?.status ?? r }; };
        const rec = {};
        // 1. Warm sequential jobs (the baseline the phase-0 numbers came from).
        rec.warmSequential = [];
        for (let i = 0; i < 3; i += 1) rec.warmSequential.push(await timed('warm', () => host.requestPrintArtifact(job())));
        // 2. Cancel during frame load, then one more job.
        const c = new AbortController();
        const cancelled = await timed('cancelled', () => host.requestPrintArtifact(job(), e => { if (e.phase === 'load-pagination-frame') c.abort(); }, c.signal));
        rec.afterCancel = [cancelled, await timed('next-after-cancel', () => host.requestPrintArtifact(job()))];
        // 3. Typing-style burst: a new request supersedes the previous one every 400 ms.
        host.dispose();
        host.prewarm();
        const burst = [];
        let prev = null;
        const t0 = performance.now();
        for (let i = 0; i < 6; i += 1) {
          if (prev) prev.abort();
          const ctl = new AbortController();
          prev = ctl;
          burst.push(host.requestPrintArtifact(job(), undefined, ctl.signal).then(r => ({ i, status: r.status, atMs: Math.round(performance.now() - t0) })));
          await new Promise(r => setTimeout(r, 400));
        }
        rec.typingBurst = await Promise.all(burst);
        rec.burstTotalMs = Math.round(performance.now() - t0);
        rec.framesOnPageAfterBurst = countIsolatedFrames();
        out[`sections_${n}`] = rec;
        host.dispose();
      }
      return out;
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await browser.close();
    await server.close();
  }
})().catch(e => { console.error('FAILED', e); process.exit(1); });
