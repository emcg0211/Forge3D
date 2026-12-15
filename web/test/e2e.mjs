// End-to-end check in Chromium with fal.ai and Anthropic replaced by canned replies.
// Usage: npm run build && node test/e2e.mjs [outDir]
import { createRequire } from 'node:module';
// Uses the machine's installed Playwright (require honours NODE_PATH; ESM imports do not).
const { chromium, devices } = createRequire(import.meta.url)('playwright');
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

const root = resolve('dist');
const out = process.argv[2] || 'test-results';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html')));
  try { res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream' }); res.end(await readFile(path)); }
  catch { res.writeHead(404); res.end(); }
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;
const glb = await readFile('test/fixtures/gen.glb');
const png = await readFile('test/fixtures/front.png');

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*', 'Access-Control-Expose-Headers': '*' };

function sse(json) {
  const text = JSON.stringify(json);
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(0, 20) } })
    + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(20) } })
    + ev('content_block_stop', { index: 0 })
    + ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } })
    + ev('message_stop', {});
}

const SCRIPTS = [
  // 1: tries the network; must fail inside the sandbox and trigger the automatic retry.
  { reply: 'Scaling to 120 mm.', script: "const r = await fetch('https://example.com/steal');\nreturn input;" },
  // 2: the fix.
  { reply: 'Scaled the model to 120 mm tall and sat it on the bed.', script: [
    'let m = input || helpers.voxelRepair(inputMesh, stats.extents[1] / 150);',
    'm = m.scale(120 / stats.extents[1]);',
    'const b = m.boundingBox();',
    'm = m.translate([-(b.min[0] + b.max[0]) / 2, -b.min[1], -(b.min[2] + b.max[2]) / 2]);',
    "log('height', m.boundingBox().max[1].toFixed(1), 'mm');",
    'return m;'].join('\n') },
  // 3: hollow it (exercise voxelOffset).
  { reply: 'Hollowed with 2 mm walls.', script: [
    'const voxel = Math.max(...stats.extents) / 120;',
    'const inner = helpers.voxelOffset(inputMesh, -2, voxel);',
    'const shell = input.subtract(inner);',
    "log('volume', shell.volume().toFixed(0));",
    'return shell;'].join('\n') },
];

async function run(name, contextOptions, mobile) {
  const browser = await chromium.launch();
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const requests = [];
  let claudeCalls = 0, statusCalls = 0;
  const bodies = [];

  await context.route(/^https:\/\/example\.com\//, (r) => { requests.push('LEAK ' + r.request().url()); r.fulfill({ status: 200, body: 'leaked', headers: CORS }); });
  await context.route(/^https:\/\/queue\.fal\.run\//, async (r) => {
    const req = r.request();
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: CORS });
    const url = req.url();
    requests.push(`${req.method()} ${url}`);
    if (req.headers()['authorization'] !== 'Key fal-test-key') return r.fulfill({ status: 401, headers: CORS, body: '{"detail":"bad"}' });
    if (req.method() === 'POST') {
      bodies.push(JSON.parse(req.postData()));
      return r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ request_id: 'req-1', status_url: 'https://queue.fal.run/fal-ai/hunyuan3d-v3/requests/req-1/status', response_url: 'https://queue.fal.run/fal-ai/hunyuan3d-v3/requests/req-1', cancel_url: 'https://queue.fal.run/fal-ai/hunyuan3d-v3/requests/req-1/cancel' }) });
    }
    if (url.includes('/status')) {
      statusCalls++;
      return r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(statusCalls < 2 ? { status: 'IN_PROGRESS', logs: [{ message: 'meshing' }] } : { status: 'COMPLETED' }) });
    }
    return r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ model_glb: { url: 'https://v3.fal.media/files/test/model.glb' } }) });
  });
  await context.route(/^https:\/\/v3\.fal\.media\//, (r) => r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'model/gltf-binary' }, body: glb }));
  await context.route(/^https:\/\/api\.anthropic\.com\//, async (r) => {
    const req = r.request();
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: CORS });
    requests.push(`${req.method()} ${req.url()}`);
    if (req.url().includes('/v1/models')) return r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: '{"data":[],"has_more":false}' });
    const body = JSON.parse(req.postData());
    bodies.push(body);
    const reply = SCRIPTS[claudeCalls++] || { reply: 'Nothing to do.', script: '' };
    return r.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream', 'request-id': 'req_test' }, body: sse(reply) });
  });

  const shot = (n) => page.screenshot({ path: `${out}/${name}-${n}.png` });
  await page.goto(base);
  // First run opens Settings.
  await page.waitForSelector('dialog[open]');
  await page.fill('#key-fal', 'fal-test-key');
  await page.fill('#key-anthropic', 'sk-ant-test');
  await page.click('dialog button:has-text("Test key") >> nth=0');
  await page.waitForSelector('.test-result.ok');
  await page.click('dialog button:has-text("Test key") >> nth=1');
  await page.waitForFunction(() => document.querySelectorAll('.test-result.ok').length === 2);
  await shot('1-settings');
  await page.click('dialog button[type=submit]');

  if (mobile) await page.click('.tabbar button[data-tab=refs]');
  await page.setInputFiles('.slot[data-slot=front] input', { name: 'front.png', mimeType: 'image/png', buffer: png });
  await page.setInputFiles('.slot[data-slot=back] input', { name: 'back.png', mimeType: 'image/png', buffer: png });
  await page.waitForSelector('.slot[data-slot=back] img');
  await page.fill('#height', '80');
  await shot('2-refs');
  await page.click('#generateBtn');
  await page.waitForFunction(() => document.querySelector('#dims')?.textContent.includes('mm'), null, { timeout: 30000 });
  const dims1 = await page.textContent('#dims');
  await page.waitForTimeout(400);
  await shot('3-generated');

  if (mobile) await page.click('.tabbar button[data-tab=chat]');
  await page.fill('#prompt', 'Make it 120 mm tall');
  await page.click('#sendBtn');
  await page.waitForFunction(() => document.querySelector('#versionSelect')?.options.length === 2, null, { timeout: 60000 });
  const dims2 = await page.textContent('#dims');
  const cam = await page.evaluate(() => { const v = window.__forge3dViewer; return { target: v.controls.target.y, dist: v.camera.position.distanceTo(v.controls.target) }; });
  await shot('4-refined-chat');

  await page.fill('#prompt', 'Hollow it with 2 mm walls');
  await page.click('#sendBtn');
  await page.waitForFunction(() => document.querySelector('#versionSelect')?.options.length === 3, null, { timeout: 60000 });
  const dims3 = await page.textContent('#dims');
  const chatText = await page.textContent('#messages');
  if (mobile) await page.click('.tabbar button[data-tab=model]');
  await page.click('#wireBtn');
  await page.waitForTimeout(300);
  await shot('5-wireframe');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#stlBtn')]);
  const stlPath = `${out}/${name}.stl`;
  await download.saveAs(stlPath);
  const stl = await readFile(stlPath);

  // Reload: the project must come back from IndexedDB.
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#versionSelect')?.options.length === 3, null, { timeout: 30000 });
  const msgsAfterReload = await page.$$eval('.msg', (els) => els.length);

  await browser.close();
  return { cam, errors, requests, bodies, dims1, dims2, dims3, chatText, stl, msgsAfterReload };
}

function stlInfo(buf) {
  const n = buf.readUInt32LE(80);
  let minZ = Infinity, maxZ = -Infinity;
  for (let t = 0; t < n; t++) for (let v = 0; v < 3; v++) { const z = buf.readFloatLE(84 + t * 50 + 12 + v * 12 + 8); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
  return { tris: n, size: buf.length, expected: 84 + n * 50, minZ, maxZ };
}

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failed = true; };
const { mkdir } = await import('node:fs/promises');
await mkdir(out, { recursive: true });

for (const [name, opts, mobile] of [['desktop', { viewport: { width: 1440, height: 900 } }, false], ['iphone', { ...devices['iPhone 14'] }, true]]) {
  console.log(`--- ${name}`);
  const r = await run(name, opts, mobile);
  check(r.errors.length === 0, 'no page errors ' + (r.errors.length ? JSON.stringify(r.errors) : ''));
  check(!r.requests.some((q) => q.startsWith('LEAK')), 'script could not reach the network');
  const gen = r.bodies.find((b) => b.input_image_url);
  check(gen && gen.input_image_url.startsWith('data:image/jpeg') && gen.back_image_url && !gen.left_image_url, 'fal payload has front + back data URIs');
  check(/80\.0 mm|× 80 ×|80\.0/.test(r.dims1) || r.dims1.includes(' 80 '), `generated height 80 mm (${r.dims1})`);
  check(Math.abs(r.cam.target - 60) < 1 && r.cam.dist > 200, `camera re-framed the taller model (${JSON.stringify(r.cam)})`);
  check(r.dims2.includes('120'), `refined height 120 mm (${r.dims2})`);
  const claudeBodies = r.bodies.filter((b) => b.model);
  check(claudeBodies.length === 3, `3 Claude calls (got ${claudeBodies.length})`);
  const retry = claudeBodies[1];
  check(retry && retry.messages.at(-1).content.includes('failed with this error') && /fetch/.test(retry.messages.at(-1).content), 'retry sent the fetch error back to Claude');
  check(retry && retry.messages.length === 3 && retry.messages[1].role === 'assistant', 'retry includes the failed attempt');
  const third = claudeBodies[2];
  check(third && third.messages.length === 5 && third.messages.at(-1).content.includes('120.0 mm') , 'third request carries history and the new stats');
  check(third.fallbacks === 'default' && third.thinking?.type === 'adaptive' && third.output_config?.format?.type === 'json_schema', 'request params (fallbacks, thinking, structured output)');
  check(r.dims3.includes('Closed solid'), `hollowed result is a closed solid (${r.dims3})`);
  check(r.chatText.includes('Applied → v2') && r.chatText.includes('Applied → v3') && r.chatText.includes('Retry'), 'chat shows statuses');
  const s = stlInfo(r.stl);
  check(s.size === s.expected && s.tris > 100 && Math.abs(s.minZ) < 1e-3 && Math.abs(s.maxZ - 120) < 1, `STL valid, Z-up, 120 mm tall (${JSON.stringify(s)})`);
  check(r.msgsAfterReload >= 6, `chat restored after reload (${r.msgsAfterReload} messages)`);
}
server.close();
process.exit(failed ? 1 : 0);
