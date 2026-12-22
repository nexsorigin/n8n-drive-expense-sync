'use strict';
// Bridge tests with a fake `codex` binary: no ChatGPT sign-in, no plan usage.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const bridge = require('./codex-bridge.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// A stand-in for `codex exec`: records its arguments and stdin, checks the images exist,
// then writes the answer given by FAKE_CODEX_MODE to --output-last-message.
const FAKE = path.join(TMP, 'fake-codex');
fs.writeFileSync(
  FAKE,
  `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'login') process.exit(process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME + '/ok') ? 0 : 1);
let stdin = '';
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const at = (flag) => args[args.indexOf(flag) + 1];
  const images = args.find((a) => a.startsWith('--image=')).slice(8).split(',');
  fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify({ args, stdin, images: images.map((p) => fs.existsSync(p)), home: process.env.CODEX_HOME, apiKey: process.env.OPENAI_API_KEY || null }));
  const mode = process.env.FAKE_CODEX_MODE;
  if (mode === 'fail') { console.log(JSON.stringify({ type: 'error', message: 'You have hit your usage limit.' })); process.exit(1); }
  if (mode === 'hang') { setTimeout(() => {}, 60000); return; }
  const answer = mode === 'garbage' ? 'not json' : JSON.stringify({
    is_purchase_document: true, document_type: 'sales_invoice', seller_name: 'Example Supplier Inc.',
    seller_tin: '123-456-789-00000', invoice_number: '000123', invoice_date: '2026-08-09',
    total_amount: '1778.22', currency: 'PHP', description: 'Office supplies', confidence: 'high', issues: [] });
  fs.writeFileSync(at('--output-last-message'), answer);
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2100, cached_input_tokens: 0, output_tokens: 180 } }));
});
`,
  { mode: 0o755 },
);

const LOG = path.join(TMP, 'fake.log');
fs.mkdirSync(path.join(TMP, 'home'));
const cfg = (extra) =>
  Object.assign(
    bridge.loadConfig({ CODEX_BIN: FAKE, CODEX_BRIDGE_HOME: path.join(TMP, 'home'), CODEX_BRIDGE_TOKEN: 't'.repeat(32), CODEX_TIMEOUT_SECONDS: '20' }),
    extra || {},
  );
const fakeLog = () => JSON.parse(fs.readFileSync(LOG, 'utf8'));

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

// A real one-page PDF, made with macOS's cupsfilter when available.
function samplePdf() {
  const txt = path.join(TMP, 'inv.txt');
  fs.writeFileSync(txt, 'SALES INVOICE No. 000123\nTOTAL PHP 1,778.22\n');
  return execFileSync('cupsfilter', [txt], { stdio: ['ignore', 'pipe', 'ignore'] });
}
const onMac = process.platform === 'darwin';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

test('codex exec runs locked down: read-only, ephemeral, no user config, tools off', () => {
  const args = bridge.buildCodexArgs(cfg({ model: 'gpt-x', effort: 'low' }), '/w', ['/w/page-1.png', '/w/page-2.png']);
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--no-subagents', '--skip-git-repo-check', '--json']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  for (const f of ['shell_tool', 'unified_exec', 'browser_use', 'computer_use', 'apps', 'plugins', 'view_image']) {
    assert.ok(args.join(' ').includes(`--disable ${f}`), f);
  }
  assert.ok(args.includes('web_search="disabled"'));
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-x');
  assert.equal(args[args.length - 1], '--image=/w/page-1.png,/w/page-2.png');
});

test('scans an image and returns a validated result', async () => {
  await withEnv({ FAKE_LOG: LOG, FAKE_CODEX_MODE: 'ok', OPENAI_API_KEY: 'sk-should-not-leak' }, async () => {
    const r = await bridge.scanFile({ bytes: PNG, declaredMimeType: 'image/png' }, cfg());
    assert.equal(r.status, 'ok');
    assert.equal(r.fields.tin, '12345678900000');
    assert.deepEqual(r.usage, { inputTokens: 2100, outputTokens: 180, cachedInputTokens: 0 });
    const log = fakeLog();
    assert.deepEqual(log.images, [true]);
    assert.match(log.stdin, /Philippines/);
    assert.equal(log.home, path.join(TMP, 'home'));
    assert.equal(log.apiKey, null, 'OPENAI_API_KEY must not reach codex');
  });
});

test('PDFs are rendered to page images first', { skip: !onMac && 'needs macOS (swiftc, cupsfilter)' }, async () => {
  await withEnv({ FAKE_LOG: LOG, FAKE_CODEX_MODE: 'ok' }, async () => {
    const r = await bridge.scanFile({ bytes: samplePdf(), declaredMimeType: 'application/pdf' }, cfg());
    assert.equal(r.status, 'ok');
    const log = fakeLog();
    assert.deepEqual(log.images, [true]);
    assert.match(log.args.join(' '), /page-1\.png/);
  });
});

test('Codex failures, bad output and timeouts become error results', async () => {
  await withEnv({ FAKE_LOG: LOG, FAKE_CODEX_MODE: 'fail' }, async () => {
    const r = await bridge.scanFile({ bytes: PNG, declaredMimeType: 'image/png' }, cfg());
    assert.equal(r.status, 'error');
    assert.match(r.reason, /usage limit/);
  });
  await withEnv({ FAKE_LOG: LOG, FAKE_CODEX_MODE: 'garbage' }, async () => {
    const r = await bridge.scanFile({ bytes: PNG, declaredMimeType: 'image/png' }, cfg());
    assert.equal(r.status, 'error');
    assert.match(r.reason, /valid JSON/);
  });
  await withEnv({ FAKE_LOG: LOG, FAKE_CODEX_MODE: 'hang' }, async () => {
    const r = await bridge.scanFile({ bytes: PNG, declaredMimeType: 'image/png' }, cfg({ timeoutMs: 1500 }));
    assert.equal(r.status, 'error');
    assert.match(r.reason, /did not finish/);
  });
  const signedOut = await bridge.scanFile({ bytes: PNG, declaredMimeType: 'image/png' }, cfg({ codexHome: path.join(TMP, 'no-such-home') }));
  assert.equal(signedOut.status, 'error');
  assert.match(signedOut.reason, /bin\/ez codex-login/);
  const brokenHeic = await bridge.scanFile({ bytes: Buffer.from('....ftypheic....'), declaredMimeType: 'image/heic' }, cfg());
  assert.equal(brokenHeic.status, 'error');
  assert.match(brokenHeic.reason, /Could not turn the image\/heic file into page images/);
  const svg = await bridge.scanFile({ bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), declaredMimeType: 'image/svg+xml' }, cfg());
  assert.equal(svg.status, 'unsupported');
});

test('HEIC, TIFF and BMP photos become JPEG pages, shrunk but never enlarged', { skip: !onMac && 'needs macOS (sips)' }, async () => {
  const src = path.join(TMP, 'tiny.png');
  fs.writeFileSync(src, PNG);
  const dims = (file) => {
    const info = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { encoding: 'utf8' });
    return [/pixelWidth:\s*(\d+)/, /pixelHeight:\s*(\d+)/].map((re) => Number(re.exec(info)[1]));
  };
  const make = (format, w, h) => {
    const sized = path.join(TMP, `sized-${w}.png`);
    execFileSync('sips', ['-z', String(h), String(w), src, '--out', sized], { stdio: 'ignore' });
    const out = path.join(TMP, `photo-${w}.${format}`);
    execFileSync('sips', ['-s', 'format', format, sized, '--out', out], { stdio: 'ignore' });
    return fs.readFileSync(out);
  };
  for (const [format, mime] of [['heic', 'image/heic'], ['tiff', 'image/tiff'], ['bmp', 'image/bmp']]) {
    for (const [w, h, expected] of [[3200, 1600, [2400, 1200]], [800, 600, [800, 600]]]) {
      const bytes = make(format, w, h);
      const work = fs.mkdtempSync(path.join(TMP, 'pages-'));
      const check = require('../scanner/lib').checkScannable({ bytes, declaredMimeType: 'application/octet-stream' });
      assert.deepEqual(check, { ok: true, mimeType: mime }, `${format} is recognised from its bytes`);
      const pages = bridge.preparePages(bytes, mime, work);
      assert.equal(pages.images.length, 1);
      assert.match(pages.images[0], /page-1\.jpg$/);
      assert.deepEqual(dims(pages.images[0]), expected, `${format} ${w}x${h}`);
    }
  }
  await withEnv({ FAKE_LOG: LOG, FAKE_CODEX_MODE: 'ok' }, async () => {
    const r = await bridge.scanFile({ bytes: make('heic', 1200, 900), declaredMimeType: 'image/heic' }, cfg());
    assert.equal(r.status, 'ok');
    assert.deepEqual(fakeLog().images, [true]);
    assert.match(fakeLog().args.join(' '), /page-1\.jpg/);
  });
});

test('HTTP server: token required, scans serialised, body checked', async () => {
  let running = 0;
  let maxRunning = 0;
  const fakeScan = async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 50));
    running--;
    return { status: 'ok', reason: '', fields: {}, issues: [] };
  };
  const c = cfg();
  const server = bridge.createServer(c, fakeScan);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, token) =>
    fetch(`${base}/scan`, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, token ? { 'x-bridge-token': token } : {}),
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await post({ data: PNG.toString('base64') })).status, 401);
    assert.equal((await post({ data: PNG.toString('base64') }, 'wrong-token')).status, 401);
    assert.equal((await post('not json', c.token)).status, 400);
    assert.equal((await post({ mimeType: 'image/png' }, c.token)).status, 400);
    const results = await Promise.all([1, 2, 3].map(() => post({ data: PNG.toString('base64'), mimeType: 'image/png' }, c.token)));
    for (const r of results) assert.equal((await r.json()).status, 'ok');
    assert.equal(maxRunning, 1, 'scans must run one at a time');
  } finally {
    server.close();
  }
});
