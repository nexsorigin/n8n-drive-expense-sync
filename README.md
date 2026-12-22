# n8n Drive Expense Sync

An n8n workflow that discovers invoice PDFs and images in nested Google Drive folders, parses bookkeeping information from structured filenames, and synchronizes expenses with Google Sheets.

The workflow prevents duplicate expenses, supports optional business-registry enrichment, verifies spreadsheet writes, maintains audit and exception logs, and removes spreadsheet expenses whose invoices are no longer represented in Google Drive.

## Features

- Dynamically scans nested Google Drive folders:

  ```text
  Receipt/
  └── <Year>/
      └── <Month>/
          └── invoice-file
  ```

- Supports PDF and image invoices.
- Extracts bookkeeping fields from structured filenames.
- Reads invoices that aren't named to the convention with the AI Invoice Scanner, then renames them to the convention.
- Validates invoice dates, amounts, TINs, and invoice numbers.
- Preserves leading zeros in identifiers.
- Prevents duplicates using Tax Identifier Number and Invoice Number.
- Inserts expenses even when the TIN is not present in the Business Registry.
- Optionally populates Client and Category from the Business Registry.
- Fills Description from the AI scan. It stays empty for files that already follow the filename convention.
- Formats expense dates as `YYYY-MM-DD`.
- Displays amounts as Philippine peso currency, such as `₱1,227.00`.
- Keeps amounts numeric so spreadsheet totals continue working.
- Verifies inserted rows before recording a successful audit.
- Removes expenses whose TIN and Invoice Number are no longer represented in Drive.
- Records processing results in dedicated audit and exception sheets.
- Includes safeguards against accidental bulk deletion.
- Uses a manual trigger by default for controlled testing and deployment.

## Supported Files

Google Drive discovery accepts:

- PDF
- JPEG/JPG
- PNG
- GIF
- WebP
- HEIC/HEIF
- TIFF
- BMP
- Other files with a Google Drive MIME type beginning with `image/`

Correctly named files are read from their filename alone; their contents are not scanned. Files with any other name are read by the [AI Invoice Scanner](#ai-invoice-scanner) if they are PDF, JPEG, PNG, GIF, WebP, HEIC/HEIF, TIFF or BMP. iPhone photos (HEIC) work as they are. Other image types go to the Exception Queue.

## Filename Convention

Invoice filenames must contain exactly five non-empty fields separated by `|`:

```text
Company|TIN|MMDDYY|InvoiceNumber|AmountCents.ext
```

Example using fictional data:

```text
Example Supplier|12345678900000|080926|000123|177822.pdf
```

This is interpreted as:

| Field | Value |
|---|---|
| Company | `Example Supplier` |
| Tax Identifier Number | `12345678900000` |
| Invoice date | `2026-08-09` |
| Invoice number | `000123` |
| Amount | `₱1,778.22` |

### Date encoding

Filename dates use six digits in `MMDDYY` format:

```text
080926
```

Spreadsheet dates are written and displayed as:

```text
2026-08-09
```

### Amount encoding

The final two digits represent decimal places:

```text
177822 → 1778.22 → ₱1,778.22
```

Amounts remain numeric in Google Sheets so totals and other arithmetic formulas continue working.

## AI Invoice Scanner

`workflows/ai-invoice-scanner.json` is a separate n8n workflow. It reads an invoice PDF or image with Codex, using your ChatGPT plan, and returns the bookkeeping fields, so you don't have to type them into the filename by hand. The sync workflow, or anything else, calls it once for each Drive file.

It returns:

- seller name
- TIN, digits only, branch code included
- invoice number, with leading zeros kept
- invoice date
- total amount, in pesos and in cents
- currency
- a short description of what was bought
- the model's confidence

It also suggests a filename in the `Company|TIN|MMDDYY|InvoiceNumber|AmountCents.ext` convention. The sync workflow renames the Drive file to it once the expense is recorded (see [Renaming scanned files](#renaming-scanned-files)). If the file already follows that convention, the scanner compares the scanned values with the filename and reports any mismatch.

### How it works

n8n runs in Docker, but your Codex sign-in stays on your Mac. A small **Codex bridge** (`bridge/codex-bridge.js`) runs on the Mac and handles the scanning:

1. n8n sends it each file over HTTP.
2. The bridge runs `codex exec` with the file's pages attached.
3. It returns the checked fields.

```mermaid
flowchart LR
    A[Called with fileId] --> B[Download from Drive]
    B --> C{Supported type and size?}
    C -->|Yes| D[POST to Codex bridge on the Mac]
    D --> E[PDF pages to PNG]
    E --> F[codex exec, ChatGPT sign-in]
    F --> G[Validate and normalise fields]
    C -->|No| H[Unsupported or error result]
    G --> I[Scan Results]
    H --> I
```

- **Sign-in.** The bridge has its own Codex login in `.codex-bridge/`, separate from the login your editor uses. Create it once with `bin/ez codex-login`, which opens your browser to sign in with ChatGPT; Codex then refreshes it automatically. On ChatGPT Business or Enterprise you can instead put a Codex access token in `.env` as `CODEX_ACCESS_TOKEN`. Plus does not offer those tokens.
- **Locked down.** Each scan runs Codex read-only, in an empty temporary folder, without saving a session, and without your personal Codex config, hooks or plugins. Its tools are switched off: shell, browser, computer use, apps, plugins, web search and sub-agents. Codex only looks at the attached page images and must answer in a fixed JSON schema. Text inside the invoice is treated as document content, and over-long free text is dropped and flagged.
- **Network.** The bridge listens only on `127.0.0.1`. The n8n container reaches it at `host.docker.internal`, and every request must carry `CODEX_BRIDGE_TOKEN`, which n8n stores as the **Codex bridge token** credential.
- **PDFs.** Codex reads images, not PDFs, so the bridge renders the first 4 pages to PNG. It uses a small Swift helper (`bridge/pdf2png.swift`) built on macOS's own PDF engine, compiled into `.cache/` on first use; this needs the Xcode Command Line Tools. If a PDF is longer, the result notes which pages were not read.
- **File types.** Supported: PDF, JPEG, PNG, GIF, WebP, HEIC/HEIF (iPhone photos), TIFF and BMP, up to 20 MB. The type is detected from the file's bytes, not the name. The bridge converts everything except JPEG and PNG with macOS's built-in `sips` before Codex sees it. Photos and scans become JPEG, shrunk (never enlarged) to a 2400 px long edge, the same as rendered PDF pages. Other types, such as SVG, come back as `unsupported`.
- **One at a time.** Scans run one after another, to stay within your plan's limits. If Codex fails (for example, you've hit your plan's usage limit), the file gets an `error` result and the sync retries it on the next run.

### Result

Each input file produces one item:

```json
{
  "fileId": "…",
  "fileName": "IMG_2041.pdf",
  "mimeType": "application/pdf",
  "status": "ok",
  "reason": "",
  "fields": {
    "documentType": "sales_invoice",
    "sellerName": "Example Supplier Inc.",
    "tin": "12345678900000",
    "invoiceNumber": "000123",
    "invoiceDate": "2026-08-09",
    "amount": 1778.22,
    "amountCents": 177822,
    "currency": "PHP",
    "description": "Office supplies",
    "confidence": "high"
  },
  "issues": [],
  "suggestedFilename": "Example Supplier Inc.|12345678900000|080926|000123|177822.pdf",
  "filenameCheck": { "status": "no_convention", "reason": "…", "mismatches": [] },
  "model": "codex",
  "usage": { "inputTokens": 2100, "outputTokens": 180, "cachedInputTokens": 0 },
  "scannedAt": "2026-12-22T09:00:00.000Z"
}
```

| `status` | Meaning |
|---|---|
| `ok` | TIN, invoice number, date and amount were all read, and none is low confidence |
| `needs_review` | A required field is missing or invalid, the confidence is low, or the currency isn't PHP. See `reason` and `issues` |
| `not_invoice` | The file doesn't look like an invoice or receipt |
| `unsupported` | The file type or size can't be scanned |
| `error` | The download failed, the bridge couldn't be reached, Codex failed or isn't signed in, or the reply couldn't be used. See `reason` |

`filenameCheck.status` is one of:

- `match`: the scan agrees with the filename.
- `mismatch`: they differ; `mismatches` lists which fields.
- `no_convention`: the filename doesn't follow the convention.

Results come back in no fixed order, so match them to your files by `fileId`.

### How the sync uses it

`workflows/invoice-to-spreadsheet.json` ("Invoice to Spreadsheet (AI Scanner)") is the sync workflow with the scanner wired in.

**Which files get scanned.** Only files whose names don't follow the convention are sent to the scanner. Files that are named correctly are handled exactly as before, and don't use your plan's allowance.

**What happens with each scan result:**

- `ok`: the expense is inserted like any other. Description is filled from the scan. Client and Category still come from the Business Registry. Once the row is verified, the Drive file is renamed to the convention.
- Same TIN and invoice number as an existing row, or as another file in the same run: logged as a duplicate and skipped.
- `needs_review`, `not_invoice` or `unsupported`: goes to the Exception Queue as `AI Scan — Needs Review`. That file is not scanned again. To scan it again, either rename it to the convention or delete its `AI Scan — Needs Review` rows.
- `error`: goes to the Exception Queue as `AI Scan — Failed`, and is retried on the next run.

**How scanned files are remembered.** The sync now reads the Automation Audit Log. That log records the Drive file ID for every inserted row, which lets the sync:

- skip files it has already inserted from an earlier scan, and
- keep their rows during removal sync. Removal used to rely only on filenames, so it would have deleted these rows.

### Renaming scanned files

After a scanned expense is inserted and its row reads back correctly, the sync renames the Drive file, for example `IMG_2041.jpg` → `Fuel Co Inc.|99988877700000|110226|0101|150050.jpg`. Later runs read the file from its name: no second scan, and the name alone protects the row during removal sync.

- Only verified `ok` scans are renamed. Files that need review, failed, or were skipped as duplicates keep their names.
- The file stays in the same folder and keeps its extension. Only the name changes.
- Before renaming, the sync checks that the new name parses back to exactly the TIN, invoice number, date and amount it inserted. If it wouldn't, for example because the invoice number contains `/` or `|`, which a filename field can't hold, the file keeps its name and the audit log records `Rename skipped` with the reason. The expense stays linked to the file through the audit log.
- A successful rename adds a `Renamed in Drive` row to the audit log. If Drive refuses the rename, the Exception Queue gets a `Rename Failed` row with the name to use, and you can rename the file by hand.

### Setup

1. Copy `.env.example` to `.env` and fill in your Google IDs.
2. Start n8n and the bridge. The first start creates `CODEX_BRIDGE_TOKEN` in `.env`:

   ```bash
   bin/ez start
   ```

3. Sign the bridge in to Codex with your ChatGPT account. This opens your browser:

   ```bash
   bin/ez codex-login
   ```

4. Import the workflows into n8n (see [Importing into n8n](#importing-into-n8n)):

   ```bash
   bin/ez import
   ```

5. To test, put a Drive file ID in the scanner's **Test File** node and run **Manual Test**.

You can check the bridge at any time with `bin/ez bridge status`, and see its log with `bin/ez bridge logs`. `bin/ez stop` stops the bridge along with n8n. Scans need the bridge running, so your Mac must be awake when the sync runs.

### Importing into n8n

The files in `workflows/` contain placeholders such as `<GOOGLE_SHEETS_SPREADSHEET_ID>` instead of real IDs. With n8n running, `bin/ez import` does the following:

1. Fills in the placeholders from `.env`.
2. Creates or updates the **Codex bridge token** credential.
3. Imports both workflows. They keep fixed IDs (`aiInvoiceScanner` and `invoiceSyncAi001`), so running the import again updates them in place.
4. Publishes the scanner. n8n 2.x only runs sub-workflows that are published; the scanner has no schedule or webhook, so publishing it starts nothing on its own.
5. Restarts n8n.
6. Deletes the filled-in copies.

The sync workflow stays unpublished.

### Plan usage and privacy

- **Where files go.** Every scanned file is sent to OpenAI through Codex, under your ChatGPT account. The ChatGPT Terms of Use and Privacy Policy apply.
- **Usage limits.** Scans count against your plan's Codex allowance, which on Plus has five-hour and weekly limits. Each result's `usage` field shows the tokens a scan used.
- **Avoiding repeat scans.** Only new files with unconventional names are scanned, and files that needed review are not scanned again. This keeps usage down.
- **No API billing.** The bridge removes `OPENAI_API_KEY` from Codex's environment, so a key in your shell can't switch scans to per-call API billing.

### Development

The scanner logic is in `scanner/lib.js` and the bridge is in `bridge/`. The scanner workflow's Code nodes are generated from `lib.js`, so don't edit them in n8n. The project has no npm dependencies.

```bash
npm test             # offline tests with a fake codex: no sign-in, no plan usage
npm run build        # regenerate workflows/ai-invoice-scanner.json after changing scanner/lib.js
bin/scan invoice.pdf # scan local files exactly like the bridge does; uses your plan
```

## Workflow Overview

```mermaid
flowchart TD
    A[Manual Trigger] --> B[Ensure Date and Amount Formats]
    B --> C[List Year Folders]
    C --> D[List Month Folders]
    D --> E[List Invoice PDFs and Images]
    E --> F[Read Business Registry]
    F --> G[Read Existing Expenses]

    G --> H[Parse, Validate, Match and Deduplicate]
    H --> I{Valid New Expense?}
    I -->|Yes| J[Append Expense]
    I -->|No| K{Duplicate?}
    K -->|Yes| L[Log Duplicate Skip]
    K -->|No| M[Append Review Exception]

    J --> N[Read Back Expenses]
    N --> O[Verify Insertions]
    O --> P{Write Verified?}
    P -->|Yes| Q[Append Processing Audit]
    P -->|No| M
    Q --> Q1[Plan File Renames]
    Q1 --> Q2{Rename Needed?}
    Q2 -->|Yes| Q3[Rename Drive File]
    Q3 -->|Renamed| Q4[Append Rename Audit]
    Q3 -->|Failed| Q5[Append Rename Exception]
    Q2 -->|No, name would not read back| Q4

    G --> R[Identify Removed Drive Expenses]
    R --> S[Delete Expense Row]
    S --> T[Read Expenses After Removals]
    T --> U[Verify Removed Expenses]
    U --> V{Removal Verified?}
    V -->|Yes| W[Append Removal Audit]
    V -->|No| X[Append Removal Exception]
```

## Google Sheets Structure

### Expenses

Headers are expected on row 3, with data beginning on row 4.

| Column | Header |
|---:|---|
| A | Date |
| B | Tax Identifier Number |
| C | Invoice Number |
| D | Client |
| E | Description |
| F | Category |
| G | Amount |

TIN and Invoice Number are written as strings to preserve leading zeros.

### Business Registry

| Column | Header |
|---:|---|
| A | Tax Identifier Number |
| B | Registered Business Name |
| C | Category |
| D | Address |

A missing, incomplete, or non-unique Business Registry match does not prevent expense insertion. When no usable match exists, Client and Category remain blank.

### Automation Audit Log

| Column | Header |
|---:|---|
| A | Processing Timestamp |
| B | Source File ID |
| C | Original Filename |
| D | TIN |
| E | Invoice Number |
| F | Invoice Date |
| G | Amount |
| H | Status |
| I | Expenses Row |
| J | Message |

### Automation Exception Queue

| Column | Header |
|---:|---|
| A | Processing Timestamp |
| B | Source File ID |
| C | Original Filename |
| D | Status |
| E | Reason |
| F | TIN |
| G | Invoice Number |
| H | Invoice Date |
| I | Amount |

## Duplicate Detection

An expense is considered a duplicate when the following pair already exists in the Expenses sheet:

```text
Tax Identifier Number + Invoice Number
```

Duplicate records are not inserted again. They are recorded as skipped processing events.

## Drive-to-Sheet Removal Synchronization

The workflow compares every populated expense against the currently discovered Drive invoices.

An expense is eligible for removal when:

1. It has a non-empty TIN.
2. It has a non-empty Invoice Number.
3. No currently discovered Drive filename contains the same TIN and Invoice Number.

Rows are deleted from bottom to top to prevent row-number shifts.

After deletion, the Expenses sheet is read again to verify that the record is gone. Successful removals are written to the audit log; failures are written to the exception queue.

### Removal safeguards

Reconciliation stops without deleting anything when:

- Drive discovery returns no PDF or image files.
- No valid TIN and Invoice Number pairs can be extracted from Drive filenames.
- The number of proposed removals exceeds the configured bulk-removal safety threshold.

The default threshold is the greater of:

```text
10 rows
```

or:

```text
25% of populated expense rows
```

Review this behavior carefully before publishing the workflow.

## Validation Rules

A filename is routed to the exception queue when:

- It does not contain exactly five non-empty fields.
- The TIN contains characters other than digits.
- The invoice date is not a valid `MMDDYY` date.
- The amount is not a valid whole-number cent value.
- The amount exceeds the supported numeric range.
- Spreadsheet insertion cannot be verified.

A missing Business Registry match is not considered an exception.

## Requirements

- A self-hosted or managed n8n instance.
- Google Drive OAuth2 credentials.
- Google Sheets OAuth2 credentials.
- A Google Drive `Receipt` folder using the expected year/month hierarchy.
- A Google Sheets workbook containing:
  - `Expenses`
  - `Business Registry`
  - `Automation Audit Log`
  - `Automation Exception Queue`

## OAuth Permissions

### Google Drive

The workflow reads files and renames AI-scanned files, so it needs this scope:

```text
https://www.googleapis.com/auth/drive
```

This is the default scope of n8n's Google Drive OAuth2 credential. If you set custom scopes to `drive.readonly`, renames fail and show up as `Rename Failed` in the Exception Queue. Everything else keeps working.

The workflow never moves, edits the contents of, or deletes Drive files. The only change it makes is renaming files it has scanned and recorded.

### Google Sheets

The workflow requires spreadsheet read and write access so it can:

- Read existing expenses.
- Read the Business Registry.
- Append expenses.
- Delete stale expense rows.
- Apply date and currency formats.
- Write audit and exception records.
- Read rows back for verification.

## Installation

1. Download or clone the repository:

   ```bash
   git clone https://github.com/<your-account>/n8n-drive-expense-sync.git
   ```

2. Open your n8n instance.

3. Create a new workflow.

4. Select:

   ```text
   More actions → Import → From file
   ```

5. Import the workflow JSON.

6. Connect your own Google Drive and Google Sheets credentials manually.

7. Replace all environment-specific placeholders:
   - Receipt root-folder ID
   - Spreadsheet ID
   - Sheet names, if different
   - Credential references

8. Confirm that the Expenses table uses:

   ```text
   Header row: 3
   First data row: 4
   ```

9. Run the Drive discovery and read-only validation nodes first.

10. Test with controlled, non-production invoice files.

11. Verify:
    - Date conversion
    - Currency formatting
    - TIN and Invoice Number preservation
    - Duplicate detection
    - Business Registry lookup
    - Expense insertion
    - Insertion readback
    - Audit logging
    - Exception routing
    - Removal identification and verification

12. Publish or activate the workflow only after all checks pass.

## Backups

n8n keeps everything in the Docker volume `n8n_n8n_data`: workflows, credentials, the encryption key that protects those credentials, settings and run history. `bin/ez stop` never deletes it. To save a copy:

```bash
bin/ez backup
```

This works whether n8n is running or stopped. If n8n is running, it is paused for the few seconds the copy takes, so the database is captured consistently. Each backup goes in `backups/<date-time>/`:

| File | What it is |
|---|---|
| `n8n-data.tar.gz` | The whole volume. This is what you restore. |
| `workflows/` | Each workflow as JSON, for reading or importing one at a time. |
| `credentials/` | Each credential as JSON, still encrypted. |
| `RESTORE.txt` | The exact restore commands for this backup. |

Before finishing, the command opens the archived database and runs an integrity check.

**Keep backups private.** The archive holds the encryption key next to the encrypted credentials, which together unlock your Google sign-ins. `backups/` is git-ignored, and only your user can read it. Don't put it in a shared or synced folder. Set `EZ_BACKUP_DIR` to save backups somewhere else. Old backups are not deleted automatically.

**To restore**, follow `RESTORE.txt` in the backup folder. It replaces the volume with the archived one:

```bash
bin/ez stop
docker volume rm n8n_n8n_data
docker volume create n8n_n8n_data
docker run --rm --user 0 -v n8n_n8n_data:/data -v "$PWD/backups/<date-time>":/backup:ro \
  --entrypoint tar docker.n8n.io/n8nio/n8n:stable -xzf /backup/n8n-data.tar.gz -C /data
bin/ez start
```

## Recommended Deployment Process

1. Keep the workflow on a Manual Trigger.
2. Test Drive discovery without downstream writes.
3. Test parsing with synthetic filenames.
4. Test malformed and duplicate routes.
5. Test a valid insertion against a non-production record.
6. Confirm that spreadsheet formulas remain intact.
7. Review the removal-candidate count.
8. Publish only after insertion and removal verification succeeds.
9. Add a scheduled trigger only after the manual workflow is stable.

## Limitations

- Only files without a conventional name are scanned. For correctly named files, the filename is trusted and Description stays empty.
- The scanner reads PDF, JPEG, PNG, GIF, WebP, HEIC/HEIF, TIFF and BMP. Other image types, such as SVG or AVIF, need converting to JPEG first. Format conversion uses macOS's `sips`, so the bridge must run on a Mac.
- Expenses that came from an AI scan are linked to their Drive files only through the Automation Audit Log. **Do not delete `Inserted (AI scan)` rows from the audit log.** Without them, the removal sync treats those expenses as missing from Drive and deletes them, within the bulk-removal limit. A later run then scans and re-inserts them.
- Files with malformed filenames are renamed only after a successful AI scan whose new name reads back to the recorded values. Other files keep their names.
- Client and Category may remain blank when the TIN is unavailable in the Business Registry.
- Drive removal synchronization is based on TIN and Invoice Number, not only the Drive file ID.
- The workflow assumes two folder levels beneath `Receipt`: year and month.
- Existing spreadsheet values stored as text may require separate normalization before number formatting applies.

## Status

The workflow should remain inactive and unpublished until its credentials, resource identifiers, spreadsheet structure, and controlled test cases have been configured and verified.