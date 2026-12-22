'use strict';
// Guards against committing secrets. Checks every file git would commit (tracked files
// plus untracked files that are not ignored) for:
//   - any real value from .env (values that differ from the .env.example defaults);
//   - common credential formats (API keys, private keys, OAuth/JWT tokens);
//   - sensitive file names;
// and checks that the files holding secrets are git-ignored.
// Failures name the .env key and file, never the secret itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT, readEnvFile } = require('../scripts/env.js');

const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
let isRepo = true;
try {
  git(['rev-parse', '--is-inside-work-tree']);
} catch (e) {
  isRepo = false;
}

function commitSet() {
  const files = new Set(
    (git(['ls-files']) + git(['ls-files', '--others', '--exclude-standard']))
      .split('\n')
      .filter(Boolean),
  );
  return [...files].filter((f) => fs.existsSync(path.join(ROOT, f)) && fs.statSync(path.join(ROOT, f)).isFile());
}

function readText(file) {
  const buf = fs.readFileSync(path.join(ROOT, file));
  if (buf.length > 5 * 1024 * 1024 || buf.includes(0)) return null; // skip binaries and huge files
  return buf.toString('utf8');
}

const skipNoRepo = !isRepo && 'not a git repository';

test('no real .env value appears in files git would commit', { skip: skipNoRepo || (!fs.existsSync(path.join(ROOT, '.env')) && 'no .env') }, () => {
  const env = readEnvFile(path.join(ROOT, '.env'));
  const defaults = readEnvFile(path.join(ROOT, '.env.example'));
  const secrets = Object.entries(env).filter(([key, value]) => value && value.length >= 6 && value !== defaults[key]);

  const leaks = [];
  for (const file of commitSet()) {
    const text = readText(file);
    if (text === null) continue;
    for (const [key, value] of secrets) {
      if (text.includes(value)) leaks.push(`${key} in ${file}`);
    }
  }
  assert.deepEqual(leaks, [], `Real .env values found in files to be committed: ${leaks.join(', ')}`);
});

const PATTERNS = [
  ['OpenAI-style API key', /\bsk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{20,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ['Slack token', /\bxox[abpr]-[A-Za-z0-9-]{10,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Google OAuth token', /\bya29\.[A-Za-z0-9_-]{20,}/],
  ['Google refresh token', /\b1\/\/[A-Za-z0-9_-]{30,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['Private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // Drive/Sheets IDs: "1" + 32 or 43 URL-safe characters. The lookahead skips UUIDs (n8n node IDs).
  ['Google Drive/Sheets ID', /\b1(?![0-9a-f]{7}-[0-9a-f]{4}-)[A-Za-z0-9_-]{32,43}\b/],
];

test('no credential-shaped strings in files git would commit', { skip: skipNoRepo }, () => {
  const found = [];
  for (const file of commitSet()) {
    const text = readText(file);
    if (text === null) continue;
    for (const [label, re] of PATTERNS) {
      if (re.test(text)) found.push(`${label} in ${file}`);
    }
  }
  assert.deepEqual(found, [], `Possible secrets in files to be committed: ${found.join(', ')}`);
});

test('no sensitive files would be committed', { skip: skipNoRepo }, () => {
  const sensitive = /(^|\/)(\.env(\.(?!example$)[^/]*)?|auth\.json|credentials[^/]*\.json|client_secret[^/]*\.json|service-account[^/]*\.json|token\.json|[^/]*\.(pem|key|p12))$/;
  const bad = commitSet().filter((f) => sensitive.test(f));
  assert.deepEqual(bad, [], `Sensitive files would be committed: ${bad.join(', ')}`);
});

test('files that hold secrets are git-ignored', { skip: skipNoRepo }, () => {
  const mustIgnore = ['.env', '.env.local', '.codex-bridge/auth.json', '.cache/codex-bridge.log', 'backups/20261222-120000/n8n-data.tar.gz', 'backups/20261222-120000/credentials/x.json', '.n8n-import/workflows/x.json', 'credentials.json', 'client_secret_1.json', 'key.pem'];
  const notIgnored = mustIgnore.filter((p) => {
    try {
      git(['check-ignore', '-q', '--no-index', p]);
      return false;
    } catch (e) {
      return true;
    }
  });
  assert.deepEqual(notIgnored, [], `Not git-ignored: ${notIgnored.join(', ')}`);
});

test('the patterns catch what they should (self-check)', () => {
  const hits = (s) => PATTERNS.filter(([, re]) => re.test(s)).map(([label]) => label);
  assert.deepEqual(hits('key=sk-proj-' + 'a'.repeat(30)), ['OpenAI-style API key']);
  // Built from pieces so this file does not itself contain a match.
  assert.deepEqual(hits('-----BEGIN RSA PRIV' + 'ATE KEY-----'), ['Private key']);
  assert.deepEqual(hits('doc 1' + 'x'.repeat(40)), ['Google Drive/Sheets ID']);
  assert.deepEqual(hits('node id 18e3c3c6-1ba7-4019-acf5-ac685503b3a2 and TIN 12345678900000'), []);
});
