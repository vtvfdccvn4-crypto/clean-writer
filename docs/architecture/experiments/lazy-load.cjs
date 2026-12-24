const { chromium } = require('playwright');
(async () => {
  const { createServer } = await import('file:///home/user/clean-writer/node_modules/vite/dist/node/index.js');
  const server = await createServer({ configFile: '/home/user/clean-writer/vite.web.config.ts', root: '/home/user/clean-writer', logLevel: 'error', server: { host: '127.0.0.1', port: 5299, strictPort: true, hmr: false } });
  await server.listen();
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text().slice(0, 160)); });
    page.on('pageerror', e => errors.push('pageerror: ' + e.message.slice(0, 160)));
    let blockChunk = false;
    await page.route('**/*', route => {
      const url = route.request().url();
      if (blockChunk && /setupWritingTools/.test(url)) return route.abort('failed');
      return route.continue();
    });
    await page.goto('http://127.0.0.1:5299/', { waitUntil: 'load' });
    await page.waitForFunction(() => window.__CLEAR_WRITER_READY__ === true, null, { timeout: 90000 });
    blockChunk = true;
    const probe = label => page.evaluate(label => ({
      label,
      notices: [...document.querySelectorAll('body *')].filter(n => n.children.length === 0 && /temporarily unavailable/.test(n.textContent || '')).map(n => n.textContent.trim()).slice(0, 3),
      outlineButton: !!document.querySelector('#btn-activity-outline')
    }), label);
    const results = [await probe('after load')];
    for (let i = 1; i <= 2; i += 1) {
      await page.evaluate(() => { [...document.querySelectorAll('body *')].filter(n => n.children.length === 0 && /temporarily unavailable/.test(n.textContent || '')).forEach(n => (n.closest('[class*="notice"]') || n).remove()); document.querySelector('#btn-activity-outline')?.click(); });
      await page.waitForTimeout(1000);
      results.push(await probe(`network blocked, click ${i}`));
    }
    blockChunk = false;
    for (let i = 1; i <= 2; i += 1) {
      await page.evaluate(() => { [...document.querySelectorAll('body *')].filter(n => n.children.length === 0 && /temporarily unavailable/.test(n.textContent || '')).forEach(n => (n.closest('[class*="notice"]') || n).remove()); document.querySelector('#btn-activity-outline')?.click(); });
      await page.waitForTimeout(1000);
      results.push(await probe(`network restored, click ${i}`));
    }
    console.log(JSON.stringify({ results, consoleErrors: errors.slice(0, 12) }, null, 2));
  } finally {
    await browser.close();
    await server.close();
  }
})().catch(e => { console.error('FAILED', e); process.exit(1); });
