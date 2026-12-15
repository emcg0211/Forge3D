// End-to-end check of the Claude.ai edition, with a stand-in for the page's `window.claude`
// (sample + downloads). Usage: npx vite build --mode claude && node test/e2e-claude.mjs [outDir]
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const root = resolve('dist-claude');
const out = process.argv[2] || 'test-results';
await mkdir(out, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html')));
  try { res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream' }); res.end(await readFile(path)); }
  catch { res.writeHead(404); res.end(); }
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;

const REPLIES = [
  { reply: 'Scaling to 120 mm.', script: "await fetch('https://example.com/x');\nreturn input;" },
  { reply: 'Scaled to 120 mm tall.', script: 'let m = input.scale(120 / stats.extents[1]);\nconst b = m.boundingBox();\nm = m.translate([-(b.min[0]+b.max[0])/2, -b.min[1], -(b.min[2]+b.max[2])/2]);\nlog("height", m.boundingBox().max[1].toFixed(1));\nreturn m;' },
];

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failed = true; };

for (const [name, opts] of [['claude-desktop', { viewport: { width: 1280, height: 820 } }], ['claude-iphone', { ...devices['iPhone 14'] }]]) {
  console.log('---', name);
  const browser = await chromium.launch();
  const context = await browser.newContext(opts);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => { errors.push('outside request: ' + r.request().url()); r.abort(); });
  await page.exposeFunction('__nextReply', (inputJSON) => {
    const input = JSON.parse(inputJSON);
    const i = Math.min(REPLIES.length - 1, input.filter((t) => t.role === 'assistant').length);
    return JSON.stringify({ reply: REPLIES[i], input });
  });
  await page.addInitScript(() => {
    window.__calls = []; window.__saved = [];
    const sample = async () => ({ text: '', truncated: false });
    sample.json = async (input, opts) => {
      const r = JSON.parse(await window.__nextReply(JSON.stringify(input)));
      window.__calls.push({ input, opts: { modelTier: opts.modelTier, cache: opts.cache } });
      opts.onText?.({ text: JSON.stringify(r.reply), delta: JSON.stringify(r.reply) });
      return r.reply;
    };
    const downloads = { save: async ({ filename, data }) => { window.__saved.push({ filename, size: data.size }); return { status: 'saved' }; } };
    window.claude = { use: async (n) => ({ sample, downloads }[n] || null) };
  });
  await page.goto(base);
  await page.waitForSelector('.import-btn', { state: 'attached' });
  await page.waitForTimeout(500);
  check(!(await page.$('dialog[open]')), 'no key dialog on first run');
  if (name.includes('iphone')) await page.click('.tabbar button[data-tab=refs]');
  await page.screenshot({ path: `${out}/${name}-1-import.png` });
  await page.fill('#height', '80');
  const early = await page.$$eval('.toast:not(.hidden):not(.ok)', (els) => els.map((e) => e.textContent));
  errors.push(...early.map((t) => 'error toast: ' + t));
  await page.setInputFiles('.import-btn input', 'test/fixtures/gen.glb');
  await page.waitForFunction(() => document.querySelector('#dims')?.textContent.includes('mm'), null, { timeout: 30000 });
  const dims1 = await page.textContent('#dims');
  if (name.includes('iphone')) await page.click('.tabbar button[data-tab=chat]');
  await page.fill('#prompt', 'Make it 120 mm tall');
  await page.click('#sendBtn');
  await page.waitForFunction(() => document.querySelector('#versionSelect')?.options.length === 2, null, { timeout: 60000 });
  const dims2 = await page.textContent('#dims');
  await page.screenshot({ path: `${out}/${name}-2-refined.png` });
  if (name.includes('iphone')) await page.click('.tabbar button[data-tab=model]');
  await page.click('#stlBtn');
  await page.waitForFunction(() => window.__saved.length === 1, null, { timeout: 10000 });
  const saved = await page.evaluate(() => window.__saved);
  const calls = await page.evaluate(() => window.__calls);
  const toasts = await page.$$eval('.toast:not(.hidden):not(.ok)', (els) => els.map((e) => e.textContent));
  errors.push(...toasts.map((t) => 'error toast: ' + t));
  // Rename uses the in-page dialog (prompt() is blocked inside Claude.ai).
  await page.click('#projectName');
  await page.fill('dialog[open] input', 'Owl');
  await page.click('dialog[open] button[type=submit]');
  await page.waitForFunction(() => document.querySelector('#projectName').textContent === 'Owl', null, { timeout: 5000 }).catch(() => {});
  const title = await page.textContent('#projectName');
  await browser.close();

  check(errors.length === 0, 'no errors or outside requests ' + (errors.length ? JSON.stringify(errors) : ''));
  check(dims1.includes('80.0'), `imported at 80 mm (${dims1.slice(0, 40)})`);
  check(dims2.includes('120'), `refined to 120 mm (${dims2.slice(0, 40)})`);
  check(calls.length === 2 && calls[0].opts.modelTier === 'complex' && calls[0].opts.cache === false, 'two Claude calls (first + automatic retry) on the complex tier, uncached');
  check(calls[0].input[0].content.includes('mesh-editing engine') && calls[0].input.at(-1).content.includes('Request: Make it 120 mm tall'), 'instructions sent as the first turn, request last');
  check(calls[1].input.at(-1).content.includes('failed with this error') && calls[1].input.at(-1).content.includes('fetch'), 'retry carries the blocked-fetch error');
  check(saved[0]?.filename.endsWith('-v2.stl') && saved[0].size > 1000, `STL saved through downloads (${JSON.stringify(saved)})`);
  check(title === 'Owl', 'rename through in-page dialog');
}
server.close();
process.exit(failed ? 1 : 0);
