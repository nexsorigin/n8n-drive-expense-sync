#!/usr/bin/env node
/*
 * Codex bridge: lets the n8n scanner workflow read invoices with `codex exec`,
 * using a ChatGPT-plan sign-in that stays on this Mac.
 *
 *   node bridge/codex-bridge.js serve    listen on 127.0.0.1 for scan requests from n8n
 *   node bridge/codex-bridge.js login    sign Codex in for the bridge (opens the browser)
 *   node bridge/codex-bridge.js status   show whether the bridge's Codex login works
 *
 * The bridge keeps its own Codex login in .codex-bridge/ (CODEX_BRIDGE_HOME), separate
 * from the Codex login your editor uses. With CODEX_ACCESS_TOKEN set in .env (a Codex
 * access token, available on ChatGPT Business and Enterprise), it signs in with that.
 *
 * Every scan runs `codex exec` read-only, with no saved session, outside your user config,
 * and with its tools disabled. Codex only looks at the attached page images and answers
 * in the JSON schema from scanner/lib.js.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');
const lib = require('../scanner/lib.js');
const { ROOT, loadEnv } = require('../scripts/env.js');

const DEFAULT_PORT = 48760;
const CACHE_DIR = path.join(ROOT, '.cache');
const PDF2PNG_SRC = path.join(__dirname, 'pdf2png.swift');
const PDF2PNG_BIN = path.join(CACHE_DIR, 'pdf2png');
const MAX_PDF_PAGES = 4;
const MAX_IMAGE_EDGE = 2400; // same cap pdf2png applies to rendered pages
const NOT_SIGNED_IN = 'Codex is not signed in for the bridge. On the Mac running the bridge, run: bin/ez codex-login';

// Codex tools that have no business running while reading an invoice.
const DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'remote_plugin',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'image_generation',
  'multi_agent',
  'view_image',
  'sleep_tool',
  'tool_suggest',
];

// ---------------------------------------------------------------- configuration

function findCodexBin() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, 'codex');
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  // Fall back to the copy bundled with the ChatGPT/Codex VS Code extension (newest first).
  const extDir = path.join(os.homedir(), '.vscode', 'extensions');
  if (fs.existsSync(extDir)) {
    const versions = fs
      .readdirSync(extDir)
      .filter((d) => d.startsWith('openai.chatgpt-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const d of versions) {
      const binDir = path.join(extDir, d, 'bin');
      if (!fs.existsSync(binDir)) continue;
      for (const platform of fs.readdirSync(binDir)) {
        const candidate = path.join(binDir, platform, 'codex');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function loadConfig(env) {
  env = env || loadEnv();
  return {
    port: Number(env.CODEX_BRIDGE_PORT || DEFAULT_PORT),
    token: env.CODEX_BRIDGE_TOKEN || '',
    codexHome: path.resolve(ROOT, env.CODEX_BRIDGE_HOME || '.codex-bridge'),
    codexBin: env.CODEX_BIN || findCodexBin(),
    model: env.CODEX_MODEL || '',
    effort: env.CODEX_REASONING_EFFORT || '',
    accessToken: env.CODEX_ACCESS_TOKEN || '',
    timeoutMs: Number(env.CODEX_TIMEOUT_SECONDS || 240) * 1000,
  };
}

function codexEnv(cfg) {
  const env = Object.assign({}, process.env, { CODEX_HOME: cfg.codexHome });
  // Never let an API key in the shell switch the bridge to per-call API billing.
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  delete env.CODEX_ACCESS_TOKEN;
  return env;
}

// ---------------------------------------------------------------- codex login

function loginStatus(cfg) {
  if (!cfg.codexBin) return { ok: false, message: 'Codex CLI not found. Install it (npm i -g @openai/codex) or set CODEX_BIN in .env.' };
  if (!fs.existsSync(cfg.codexHome)) return { ok: false, message: NOT_SIGNED_IN };
  const r = spawnSync(cfg.codexBin, ['login', 'status'], { env: codexEnv(cfg), encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, message: NOT_SIGNED_IN };
  // Codex prints the status on stderr.
  return { ok: true, message: `${r.stdout || ''}${r.stderr || ''}`.trim() || 'Signed in' };
}

function ensureCodexHome(cfg) {
  fs.mkdirSync(cfg.codexHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(cfg.codexHome, 0o700);
}

// Signs in with CODEX_ACCESS_TOKEN when it is set and the bridge is not signed in yet.
function loginWithAccessTokenIfNeeded(cfg) {
  if (!cfg.accessToken || loginStatus(cfg).ok) return;
  ensureCodexHome(cfg);
  execFileSync(cfg.codexBin, ['login', '--with-access-token'], { env: codexEnv(cfg), input: cfg.accessToken, stdio: ['pipe', 'ignore', 'pipe'] });
}

// ---------------------------------------------------------------- pages

function ensurePdf2png() {
  const fresh = fs.existsSync(PDF2PNG_BIN) && fs.statSync(PDF2PNG_BIN).mtimeMs >= fs.statSync(PDF2PNG_SRC).mtimeMs;
  if (fresh) return PDF2PNG_BIN;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  execFileSync('swiftc', ['-O', PDF2PNG_SRC, '-o', PDF2PNG_BIN], { stdio: ['ignore', 'ignore', 'pipe'] });
  return PDF2PNG_BIN;
}

// Writes the file into workDir as image(s) Codex can be shown. Returns { images, notes }.
function preparePages(bytes, mimeType, workDir) {
  if (mimeType === lib.PDF_TYPE) {
    const pdf = path.join(workDir, 'document.pdf');
    fs.writeFileSync(pdf, bytes);
    const out = execFileSync(ensurePdf2png(), [pdf, workDir, String(MAX_PDF_PAGES), '200'], { encoding: 'utf8' }).trim();
    const [rendered, total] = out.split(/\s+/).map(Number);
    const images = [];
    for (let i = 1; i <= rendered; i++) images.push(path.join(workDir, `page-${i}.png`));
    const notes = total > rendered ? [`Only the first ${rendered} of ${total} PDF pages were read.`] : [];
    return { images, notes };
  }
  if (mimeType === 'image/jpeg' || mimeType === 'image/png') {
    const file = path.join(workDir, mimeType === 'image/png' ? 'page-1.png' : 'page-1.jpg');
    fs.writeFileSync(file, bytes);
    return { images: [file], notes: [] };
  }
  // Everything else (GIF, WebP, HEIC/HEIF, TIFF, BMP): convert with macOS's sips so Codex
  // gets a format it documents. GIF and WebP become PNG; photos and scans become JPEG,
  // shrunk (never enlarged) to the same 2400 px long edge as rendered PDF pages.
  const src = path.join(workDir, 'source' + (lib.extensionFor('', mimeType) || '.img'));
  fs.writeFileSync(src, bytes);
  const toPng = mimeType === 'image/gif' || mimeType === 'image/webp';
  const out = path.join(workDir, toPng ? 'page-1.png' : 'page-1.jpg');
  const args = toPng ? ['-s', 'format', 'png'] : ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85'];
  const longEdge = imageLongEdge(src);
  if (!toPng && longEdge > MAX_IMAGE_EDGE) args.push('-Z', String(MAX_IMAGE_EDGE));
  execFileSync('sips', args.concat([src, '--out', out]), { stdio: 'ignore' });
  // sips exits 0 even when it cannot read the input, so check that it wrote something.
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error('sips could not read the image');
  return { images: [out], notes: [] };
}

// Long edge in pixels, or 0 if sips cannot read the file.
function imageLongEdge(file) {
  const info = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { encoding: 'utf8' });
  const dims = ['pixelWidth', 'pixelHeight'].map((k) => Number((new RegExp(k + ':\\s*(\\d+)').exec(info) || [])[1] || 0));
  return Math.max(dims[0], dims[1]);
}

// ---------------------------------------------------------------- codex exec

function buildCodexArgs(cfg, workDir, images) {
  const args = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--no-subagents',
    '--sandbox', 'read-only',
    '--cd', workDir,
    '--output-schema', path.join(workDir, 'schema.json'),
    '--output-last-message', path.join(workDir, 'answer.json'),
    '--json',
    '--color', 'never',
    '-c', 'web_search="disabled"',
  ];
  for (const feature of DISABLED_FEATURES) args.push('--disable', feature);
  if (cfg.model) args.push('--model', cfg.model);
  if (cfg.effort) args.push('-c', `model_reasoning_effort="${cfg.effort}"`);
  // One `=`-joined value so the image list cannot swallow other arguments.
  args.push(`--image=${images.join(',')}`);
  return args; // the prompt is sent on stdin
}

function lastErrorMessage(stdout, stderr) {
  let message = '';
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line);
      const m = (event.error && event.error.message) || (event.type === 'error' && event.message);
      if (m) message = m;
    } catch (e) {
      /* not JSON */
    }
  }
  if (!message) message = stderr.trim().split('\n').filter(Boolean).pop() || 'unknown error';
  return message.replace(/\s+/g, ' ').slice(0, 300);
}

function usageFrom(stdout) {
  let usage = null;
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event.usage && typeof event.usage === 'object') usage = event.usage;
    } catch (e) {
      /* not JSON */
    }
  }
  return usage
    ? { inputTokens: usage.input_tokens ?? null, outputTokens: usage.output_tokens ?? null, cachedInputTokens: usage.cached_input_tokens ?? null }
    : null;
}

function runCodex(cfg, workDir, images) {
  fs.writeFileSync(path.join(workDir, 'schema.json'), JSON.stringify(lib.EXTRACTION_SCHEMA));
  return new Promise((resolve) => {
    const child = spawn(cfg.codexBin, buildCodexArgs(cfg, workDir, images), {
      cwd: workDir,
      env: codexEnv(cfg),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const cap = (s, chunk) => (s.length > 1_000_000 ? s : s + chunk);
    child.stdout.on('data', (c) => (stdout = cap(stdout, c.toString())));
    child.stderr.on('data', (c) => (stderr = cap(stderr, c.toString())));
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, cfg.timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, message: `Could not start Codex: ${e.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) return resolve({ ok: false, message: `Codex did not finish within ${cfg.timeoutMs / 1000}s.` });
      if (code !== 0) return resolve({ ok: false, message: `Codex failed: ${lastErrorMessage(stdout, stderr)}` });
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(path.join(workDir, 'answer.json'), 'utf8'));
      } catch (e) {
        return resolve({ ok: false, message: 'Codex did not return valid JSON.' });
      }
      resolve({ ok: true, raw, usage: usageFrom(stdout) });
    });
    child.stdin.end(lib.SCAN_INSTRUCTIONS);
  });
}

// ---------------------------------------------------------------- scanning

// Scans one file. Always resolves to a result for lib.finalizeResult().
async function scanFile({ bytes, declaredMimeType }, cfg) {
  const check = lib.checkScannable({ bytes, declaredMimeType });
  if (!check.ok) return Object.assign(lib.errorResult(check.reason), { status: check.status, mimeType: check.mimeType });
  if (!cfg.codexBin) return lib.errorResult('Codex CLI not found on the bridge machine.');
  if (!fs.existsSync(cfg.codexHome)) return lib.errorResult(NOT_SIGNED_IN);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-scan-'));
  try {
    let pages;
    try {
      pages = preparePages(bytes, check.mimeType, workDir);
    } catch (e) {
      return lib.errorResult(`Could not turn the ${check.mimeType} file into page images: ${String(e.message).slice(0, 200)}`);
    }
    if (!pages.images.length) return lib.errorResult('The document has no pages to read.');

    const run = await runCodex(cfg, workDir, pages.images);
    if (!run.ok) {
      const message = /not logged in|login|sign in|unauthori[sz]ed|401/i.test(run.message) ? `${run.message} ${NOT_SIGNED_IN}` : run.message;
      return Object.assign(lib.errorResult(message), { mimeType: check.mimeType });
    }

    const result = lib.interpretExtraction(run.raw, new Date());
    result.issues = pages.notes.concat(result.issues);
    result.model = `codex${cfg.model ? ` (${cfg.model})` : ''}`;
    result.usage = run.usage;
    result.mimeType = check.mimeType;
    return result;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

// One scan at a time keeps within the plan's rate limits.
let queue = Promise.resolve();
function enqueue(task) {
  const next = queue.then(task, task);
  queue = next.catch(() => {});
  return next;
}

// ---------------------------------------------------------------- HTTP server

function tokensMatch(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createServer(cfg, scan) {
  scan = scan || ((input) => scanFile(input, cfg));
  const maxBody = Math.ceil(lib.MAX_FILE_BYTES * 1.4) + 1024 * 1024;

  return http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/scan') return send(404, { error: 'not found' });
    if (!tokensMatch(req.headers['x-bridge-token'], cfg.token)) return send(401, { error: 'bad or missing x-bridge-token' });

    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBody) {
        send(413, { error: 'file too large' });
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        return send(400, { error: 'body must be JSON' });
      }
      if (typeof body.data !== 'string' || !body.data) return send(400, { error: 'missing base64 "data"' });
      const bytes = Buffer.from(body.data, 'base64');
      const started = Date.now();
      const result = await enqueue(() => scan({ bytes, declaredMimeType: String(body.mimeType || '') }));
      console.log(`${new Date().toISOString()} scan ${result.status} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      send(200, result);
    });
  });
}

// ---------------------------------------------------------------- CLI

function main() {
  const cmd = process.argv[2];
  const cfg = loadConfig();

  if (cmd === 'status') {
    const s = loginStatus(cfg);
    console.log(`codex: ${cfg.codexBin || 'not found'}\nlogin home: ${cfg.codexHome}\n${s.message}`);
    process.exit(s.ok ? 0 : 1);
  }

  if (cmd === 'login') {
    if (!cfg.codexBin) return console.error(loginStatus(cfg).message), process.exit(1);
    ensureCodexHome(cfg);
    if (cfg.accessToken) {
      loginWithAccessTokenIfNeeded(cfg);
      console.log(loginStatus(cfg).message);
      return;
    }
    const child = spawn(cfg.codexBin, ['login'], { env: codexEnv(cfg), stdio: 'inherit' });
    child.on('close', (code) => process.exit(code || 0));
    return;
  }

  if (cmd === 'serve') {
    if (!cfg.token || cfg.token.length < 24) {
      console.error('Set CODEX_BRIDGE_TOKEN in .env (at least 24 characters; bin/ez bridge start creates one).');
      process.exit(1);
    }
    try {
      loginWithAccessTokenIfNeeded(cfg);
    } catch (e) {
      console.error('Signing in with CODEX_ACCESS_TOKEN failed.');
    }
    const status = loginStatus(cfg);
    if (!status.ok) console.error(`warning: ${status.message}`);
    createServer(cfg).listen(cfg.port, '127.0.0.1', () => {
      console.log(`codex bridge listening on 127.0.0.1:${cfg.port} (codex: ${cfg.codexBin || 'not found'})`);
    });
    return;
  }

  console.log('Usage: node bridge/codex-bridge.js serve|login|status');
  process.exit(cmd ? 1 : 0);
}

if (require.main === module) main();

module.exports = { loadConfig, findCodexBin, buildCodexArgs, preparePages, ensurePdf2png, scanFile, createServer, DISABLED_FEATURES };
