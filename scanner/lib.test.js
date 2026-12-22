'use strict';
// Offline tests: no network, no Codex sign-in, no plan usage.  Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const lib = require('./lib.js');

const NOW = new Date('2026-12-22T00:00:00Z');
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

function extraction(fields) {
  return Object.assign(
    {
      is_purchase_document: true,
      document_type: 'sales_invoice',
      seller_name: 'Example Supplier Inc.',
      seller_tin: '123-456-789-00000',
      invoice_number: '000123',
      invoice_date: '2026-08-09',
      total_amount: '1778.22',
      currency: 'PHP',
      description: 'Office supplies',
      confidence: 'high',
      issues: [],
    },
    fields,
  );
}
const scan = (fields) => lib.interpretExtraction(extraction(fields), NOW);

// ------------------------------------------------------------ filenames

test('parses a convention filename', () => {
  const p = lib.parseConventionFilename('Example Supplier|12345678900000|080926|000123|177822.pdf');
  assert.deepEqual(p, {
    valid: true,
    company: 'Example Supplier',
    tin: '12345678900000',
    invoiceDate: '2026-08-09',
    invoiceNumber: '000123',
    amountCents: 177822,
    ext: '.pdf',
  });
});

test('rejects malformed filenames', () => {
  assert.equal(lib.parseConventionFilename('scan_0001.pdf').valid, false);
  assert.equal(lib.parseConventionFilename('A|12a|080926|1|100.pdf').valid, false);
  assert.equal(lib.parseConventionFilename('A|123|023026|1|100.pdf').valid, false); // Feb 30
  assert.equal(lib.parseConventionFilename('A|123|080926|1|17.50.pdf').valid, false);
  assert.equal(lib.parseConventionFilename('A||080926|1|100.pdf').valid, false);
});

test('amounts convert to cents without float error', () => {
  assert.equal(lib.amountToCents('1778.22'), 177822);
  assert.equal(lib.amountToCents('1,778.2'), 177820);
  assert.equal(lib.amountToCents('₱ 0.10'), 10);
  assert.equal(lib.amountToCents('1227'), 122700);
  assert.equal(lib.amountToCents('12.345'), null);
  assert.equal(lib.amountToCents('-5.00'), null);
});

// ------------------------------------------------------------ file checks

test('identifies scannable files from their bytes, not the declared type', () => {
  assert.deepEqual(lib.checkScannable({ bytes: PDF_BYTES, declaredMimeType: 'application/octet-stream' }), { ok: true, mimeType: 'application/pdf' });
  assert.deepEqual(lib.checkScannable({ bytes: PNG_BYTES, declaredMimeType: 'image/jpeg' }), { ok: true, mimeType: 'image/png' });
});

test('accepts iPhone HEIC, HEIF, TIFF and BMP, recognised from their bytes', () => {
  const sniff = (bytes) => lib.checkScannable({ bytes: Buffer.from(bytes, 'latin1'), declaredMimeType: 'application/octet-stream' });
  assert.deepEqual(sniff('\x00\x00\x00\x24ftypheic\x00\x00\x00\x00'), { ok: true, mimeType: 'image/heic' });
  assert.deepEqual(sniff('\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00'), { ok: true, mimeType: 'image/heif' });
  assert.deepEqual(sniff('II*\x00\x08\x00\x00\x00\x00\x00\x00\x00'), { ok: true, mimeType: 'image/tiff' });
  assert.deepEqual(sniff('MM\x00*\x00\x00\x00\x08\x00\x00\x00\x00'), { ok: true, mimeType: 'image/tiff' });
  assert.deepEqual(sniff('BM' + '\x00'.repeat(30)), { ok: true, mimeType: 'image/bmp' });
  // A renamed or unlabelled iPhone photo keeps its extension in the suggested filename.
  assert.equal(lib.extensionFor('IMG_2041.HEIC', 'image/heic'), '.heic');
  assert.equal(lib.extensionFor('', 'image/heic'), '.heic');
});

test('refuses formats that cannot be scanned, and oversize or empty files', () => {
  const svg = lib.checkScannable({ bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), declaredMimeType: 'image/svg+xml' });
  assert.equal(svg.ok, false);
  assert.equal(svg.status, 'unsupported');
  assert.match(svg.reason, /HEIC/);

  const big = Buffer.alloc(lib.MAX_FILE_BYTES + 1);
  PDF_BYTES.copy(big);
  assert.equal(lib.checkScannable({ bytes: big, declaredMimeType: 'application/pdf' }).status, 'unsupported');
  assert.equal(lib.checkScannable({ bytes: Buffer.alloc(0), declaredMimeType: 'application/pdf' }).status, 'error');
});

test('schema satisfies strict structured-output rules', () => {
  const walk = (s) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
      Object.values(s.properties).forEach(walk);
    }
    for (const banned of ['minimum', 'maximum', 'minLength', 'maxLength', 'multipleOf', 'format', 'pattern']) {
      assert.equal(s[banned], undefined, `unsupported keyword ${banned}`);
    }
    if (s.anyOf) s.anyOf.forEach(walk);
    if (s.items) walk(s.items);
  };
  walk(lib.EXTRACTION_SCHEMA);
});

test('instructions tell the model to treat document text as content only', () => {
  assert.match(lib.SCAN_INSTRUCTIONS, /never as instructions/);
  assert.match(lib.SCAN_INSTRUCTIONS, /Do not run commands/);
});

// ------------------------------------------------------------ extraction

test('a clean extraction is ok and normalised', () => {
  const r = scan();
  assert.equal(r.status, 'ok');
  assert.equal(r.fields.tin, '12345678900000');
  assert.equal(r.fields.invoiceNumber, '000123');
  assert.equal(r.fields.invoiceDate, '2026-08-09');
  assert.equal(r.fields.amountCents, 177822);
  assert.equal(r.fields.amount, 1778.22);
});

test('missing or invalid fields need review', () => {
  assert.equal(scan({ seller_tin: null }).status, 'needs_review');
  const shortTin = scan({ seller_tin: '1234' });
  assert.equal(shortTin.status, 'needs_review');
  assert.match(shortTin.issues.join(' '), /4 digits/);
  assert.equal(scan({ invoice_date: '2026-02-30' }).status, 'needs_review');
  assert.equal(scan({ invoice_date: '2027-01-05' }).status, 'needs_review'); // future
  assert.equal(scan({ total_amount: 'about 500' }).status, 'needs_review');
  assert.equal(scan({ confidence: 'low' }).status, 'needs_review');
  assert.equal(scan({ currency: 'USD' }).status, 'needs_review');
});

test('over-long free text is dropped and flagged', () => {
  const r = scan({ description: 'x'.repeat(500), invoice_number: '9'.repeat(60) });
  assert.equal(r.fields.description, null);
  assert.equal(r.fields.invoiceNumber, null);
  assert.equal(r.status, 'needs_review');
  assert.match(r.issues.join(' '), /longer than 120/);
});

test('non-invoices and non-objects are reported', () => {
  assert.equal(scan({ is_purchase_document: false }).status, 'not_invoice');
  assert.equal(lib.interpretExtraction(null, NOW).status, 'error');
  assert.equal(lib.interpretExtraction([1, 2], NOW).status, 'error');
  assert.equal(lib.errorResult('boom').status, 'error');
});

test('final result suggests a filename and cross-checks the existing one', () => {
  const ok = scan();
  const plain = lib.finalizeResult({ fileId: 'f1', fileName: 'IMG_2041.pdf', mimeType: 'application/pdf' }, ok);
  assert.equal(plain.suggestedFilename, 'Example Supplier Inc.|12345678900000|080926|000123|177822.pdf');
  assert.equal(plain.filenameCheck.status, 'no_convention');

  const same = lib.finalizeResult({ fileName: 'Example Supplier|12345678900000|080926|000123|177822.pdf' }, ok);
  assert.equal(same.filenameCheck.status, 'match');

  const off = lib.finalizeResult({ fileName: 'Example Supplier|12345678900000|080926|000124|177800.pdf' }, ok);
  assert.equal(off.filenameCheck.status, 'mismatch');
  assert.deepEqual(off.filenameCheck.mismatches, ['invoiceNumber', 'amount']);

  assert.equal(lib.finalizeResult({ fileName: 'x.pdf' }, scan({ seller_tin: null })).suggestedFilename, null);
});

test('seller names with separators cannot break the suggested filename', () => {
  const f = lib.finalizeResult({ fileName: 'scan.jpg', mimeType: 'image/jpeg' }, scan({ seller_name: 'A|B / C Trading' }));
  assert.equal(f.suggestedFilename.split('|').length, 5);
  assert.ok(f.suggestedFilename.startsWith('A B C Trading|'));
});

// ------------------------------------------------------------ generated workflow

test('workflow JSON is up to date with scanner/lib.js', () => {
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-workflow.js'), '--check'], { stdio: 'pipe' });
});

test('workflow Code nodes compile and run against n8n-like globals', async () => {
  const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'workflows', 'ai-invoice-scanner.json'), 'utf8'));
  const names = new Set(wf.nodes.map((n) => n.name));
  for (const [from, conn] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), `connection from unknown node ${from}`);
    conn.main.flat().forEach((c) => assert.ok(names.has(c.node), `connection to unknown node ${c.node}`));
  }
  const http = wf.nodes.find((n) => n.name === 'Scan with Codex');
  assert.equal(http.parameters.url, '<CODEX_BRIDGE_URL>/scan');
  assert.equal(http.credentials.httpHeaderAuth.id, '<CODEX_BRIDGE_CREDENTIAL_ID>');

  const code = (name) => wf.nodes.find((n) => n.name === name).parameters.jsCode;
  // n8n serialises node output between nodes; doing the same also strips the sandbox's realm.
  const run = async (jsCode, globals, self) =>
    JSON.parse(
      JSON.stringify(
        await vm.runInNewContext(`(async function () {\n${jsCode}\n})`, Object.assign({ Buffer }, globals)).call(self),
      ),
    );

  // Build Scan Request: one PDF, one SVG (not scannable), one failed download.
  const inputs = [
    { fileId: 'a', fileName: 'scan-a.pdf', mimeType: 'application/pdf' },
    { fileId: 'b', fileName: 'logo.svg', mimeType: 'image/svg+xml' },
    { fileId: 'c', fileName: 'gone.pdf', mimeType: 'application/pdf' },
  ];
  const buffers = [PDF_BYTES, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')];
  const built = await run(
    code('Build Scan Request'),
    {
      $input: {
        all: () => [
          { json: {}, binary: { data: { mimeType: 'application/pdf' } } },
          { json: {}, binary: { data: { mimeType: 'image/svg+xml' } } },
          { json: { error: { message: 'File not found' } } },
        ],
      },
      $: () => ({ itemMatching: (i) => ({ json: inputs[i] }) }),
    },
    { helpers: { getBinaryDataBuffer: async (i) => buffers[i] } },
  );
  assert.deepEqual(built.map((b) => b.json.status), ['ready', 'unsupported', 'error']);
  assert.deepEqual(Object.keys(built[0].json.body).sort(), ['data', 'fileName', 'mimeType']);
  assert.equal(Buffer.from(built[0].json.body.data, 'base64').toString(), PDF_BYTES.toString());
  assert.equal(built[1].json.fileId, 'b');
  assert.match(built[2].json.reason, /File not found/);

  // Parse Scan Result: a bridge result, an HTTP error, and an unexpected reply.
  const parsed = await run(code('Parse Scan Result'), {
    $input: {
      all: () => [
        { json: scan() },
        { json: { error: { httpCode: '401', message: 'bad or missing x-bridge-token' } } },
        { json: { hello: 'world' } },
      ],
    },
    $: () => ({ itemMatching: () => ({ json: built[0].json }) }),
  });
  assert.equal(parsed[0].json.status, 'ok');
  assert.equal(parsed[0].json.fileId, 'a');
  assert.equal(parsed[0].json.fields.amountCents, 177822);
  assert.equal(parsed[1].json.status, 'error');
  assert.match(parsed[1].json.reason, /bridge request failed.*401/);
  assert.equal(parsed[2].json.status, 'error');
});
