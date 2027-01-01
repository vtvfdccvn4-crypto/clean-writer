// Pending browser regression test for audit defect 2.4 (sticky lazy-load failure of the writing tools).
// When the writing-tools chunk fails to load once, every later click must be able to retry it (Stage 1d).
// Today the first click shows the notice and later clicks stay silent until reload. Expected to FAIL until
// Stage 1d lands. Needs the bundled Chromium; run with: npm run test:pending
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');

test('a failed writing-tools load can be retried by a later click (defect 2.4)', { timeout: 240000 }, async () => {
  const { chromium } = require('playwright');
  const { createServer } = await import(path.join(REPO, 'node_modules/vite/dist/node/index.js'));
  const server = await createServer({
    configFile: path.join(REPO, 'vite.web.config.ts'),
    root: REPO,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 5299, strictPort: true, hmr: false }
  });
  await server.listen();
  const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:5299/', { waitUntil: 'load' });
    await page.waitForFunction(() => window.__CLEAR_WRITER_READY__ === true, null, { timeout: 90000 });
    // The writing-tools chunk is only requested on first click, so intercepting after boot is enough.
    let blockChunk = false;
    const chunkRequests = [];
    page.on('request', request => { if (/setupWritingTools/.test(request.url())) chunkRequests.push(request.url()); });
    await page.route('**/*', route => {
      if (blockChunk && /setupWritingTools/.test(route.request().url())) return route.abort('failed');
      return route.fallback();
    });

    const noticeVisible = () => page.evaluate(() =>
      [...document.querySelectorAll('body *')].some(n => n.children.length === 0 && /temporarily unavailable/.test(n.textContent || '')));
    const clearNotices = () => page.evaluate(() => {
      [...document.querySelectorAll('body *')]
        .filter(n => n.children.length === 0 && /temporarily unavailable/.test(n.textContent || ''))
        .forEach(n => (n.closest('[class*="notice"]') || n).remove());
    });
    const clickOutline = () => page.evaluate(() => document.querySelector('#btn-activity-outline')?.click());

    blockChunk = true;
    await clickOutline();
    await page.waitForTimeout(1000);
    assert.equal(await noticeVisible(), true, 'the first failed load should show the notice');
    await clearNotices();

    blockChunk = false; // the network is back
    await clickOutline();
    await page.waitForTimeout(1500);
    assert.equal(await noticeVisible(), false, 'the notice should not reappear once the network is back');
    // Retry evidence: the chunk must be requested again after the network returns. Before the fix, the cached
    // rejected promise means no new request is made, so only the first (failed) attempt is recorded.
    assert.ok(chunkRequests.length >= 2,
      `the writing-tools chunk was not requested again after the network returned (requests=${chunkRequests.length})`);
  } finally {
    await browser.close();
    await server.close();
  }
});
