# Loan Data Verification Copilot

[![3rd Place Winner](https://img.shields.io/badge/🏆_3rd_Place-Intain_Campus_FinTech_Challenge_2026-gold?style=for-the-badge)](https://github.com/mridulrajgaria/loan-data-verification-copilot)
[![Live Demo](https://img.shields.io/badge/Live_App-Vercel-000000?style=for-the-badge&logo=vercel)](https://loan-data-verification-copilot-alpha.vercel.app/)
[![API Status](https://img.shields.io/badge/REST_API-Render-46E3B7?style=for-the-badge&logo=render&logoColor=black)](https://loan-copilot-api.onrender.com/api/health)

**End-to-end loan tape ingestion, deterministic rule validation, human-in-the-loop underwriting review, and SHA-256 cryptographic attestation.**

> **Awarded 3rd Place** at the **Intain Campus FinTech Challenge 2026 (Full Stack Track)** — built to solve a real secondary-mortgage data problem: loan tapes arrive messy from servicers, manual spreadsheet fixes destroy audit trails, and downstream buyers need mathematical proof that the numbers they underwrite haven't been silently altered.

---

## Live Deployment

Try the full system in your browser — no local setup required:

- **Web App (Vercel):** https://loan-data-verification-copilot-alpha.vercel.app/
- **API Health (Render):** https://loan-copilot-api.onrender.com/api/health *(Note: Render free tier may take ~30s on cold start)*

**Quick 60-second walkthrough in the live UI:**
1. Start in **02. Underwriting Review** — open any flagged exception, run **AI Explain** or **AI Suggest Fix**, and submit a binding **Approve / Reject / Correct** decision.
2. Switch to **01. Data Operations** (top-right persona switcher) — upload a custom CSV loan tape (plus optional servicer update & document manifest CSVs from [`data/`](./data)) or clear the slate with **Reset Database**.
3. Switch to **03. Verification Portal** — inspect sealed loans, recompute SHA-256 record hashes live, trigger the **Tamper Simulator** to see 1-byte DB corruption caught immediately, and export verified JSON or the chronological CSV audit trail.

---

## Visual Walkthrough (Tracing `LN-0102000` End-to-End)

### 1. Data Control Room (`OPERATOR`)
Multi-CSV tape ingestion (primary tape + optional servicer updates & document manifest), portfolio composition metrics, and natural-language rule drafting.

![Data Control Room - Operator Workspace](docs/screenshots/Screenshot%202026-09-26%20160109.png)

<details>
<summary>View ingested tape provenance (SHA-256 file hash) & high-priority exception preview</summary>

![Tape Lineage and Exceptions Requiring Review](docs/screenshots/Screenshot%202026-09-26%20160124.png)

</details>

### 2. Underwriting Review & Forensic Lineage (`REVIEWER`)
Flagged exceptions appear alongside a **side-by-side diff of the verbatim CSV row vs. normalized DB record** (`LN-0102000`, interest rate `-1.75%` violating `RULE_INTEREST_RATE_RANGE`).

![Underwriting Review Workspace - Forensic Comparison](docs/screenshots/Screenshot%202026-09-26%20160419.png)

Claude generates a **read-only diagnostic & proposed patch** (`interestRate: 1.75`), which the reviewer explicitly populates into the **Human Review Decision** form — linking the `AIRecommendation` ID inside an atomic `ReviewAction` transaction:

![AI Review Assist - Advisory Only](docs/screenshots/Screenshot%202026-09-26%20160809.png)

![Human Review Decision and Audit Sign-Off](docs/screenshots/Screenshot%202026-09-26%20160826.png)

### 3. Verification Portal, Tamper Detection & Audit Ledger (`AUDITOR`)
Once resolved and sealed, `LN-0102000` enters the **Verified Records Ledger** with its deterministic SHA-256 digest (`91ce7e52...`), alongside open-exception severity metrics and JSON/CSV/Audit exports.

![Verification Portal - Sealed Ledger and Severity Breakdown](docs/screenshots/Screenshot%202026-09-26%20160926.png)

Live hash recomputation confirms integrity (`Exact Match`), while injecting a simulated 1-byte SQLite mutation immediately trips `TAMPER DETECTED`:

![Hash Verification Exact Match](docs/screenshots/Screenshot%202026-09-26%20160948.png)

![Cryptographic Tamper Detected](docs/screenshots/Screenshot%202026-09-26%20161015.png)

Every step — `UPLOAD`, `IMPORT`, `EXCEPTION_CREATED`, `VALIDATE`, and `ACCEPT_AI_FIX` — is traceable in the **Immutable Audit Trail**:

![Immutable Audit Trail Modal for LN-0102000](docs/screenshots/Screenshot%202026-09-26%20162141.png)

---

## Why This Architecture Matters

Most loan-validation demos are CRUD wrappers around an LLM prompt. This project is engineered around **strict financial data boundaries**:

### 1. Single Mutating Chokepoint (`POST /api/exceptions/:id/decision`)
There is **no** generic `PUT /api/loans/:id` or `PATCH /api/exceptions/:id` route anywhere in the backend. Every loan field edit, override approval, or rejection must pass through one atomic `prisma.$transaction`:
- Increments `NormalizedLoan.currentVersion`
- Captures serialized `beforeState` and `afterState` JSON snapshots in an immutable `ReviewAction`
- Re-evaluates remaining open exceptions to transition loan status (`APPROVED` / `REJECTED`)
- Appends a tamper-evident entry to `AuditLog`

### 2. Read-Only AI Containment
Anthropic Claude (`reviewAssistant.js`) powers four workflows — exception explanation, field-level patch suggestion, batch executive summaries, and natural-language rule drafting — **with zero write access to loan or verified tables**.
- Every AI output is persisted first to `AIRecommendation` with `acceptedByReviewer = null`.
- Nothing changes on a loan until a human explicitly accepts or modifies the suggestion via the decision chokepoint.
- If `ANTHROPIC_API_KEY` is omitted or an upstream response is malformed, the service degrades gracefully to deterministic rule-based fallbacks.

### 3. Normalization ≠ Silent Correction
`normalizationService.js` standardizes formats (ISO 8601 dates, 2-letter uppercase state codes, numeric parsing) while preserving bad values in `rawUnparsedValues`. It **never** silently fixes inverted dates, negative balances, or DPD mismatches — catching and explaining those anomalies belongs strictly to the validation engine.

### 4. Non-Nullable Lineage & Canonical SHA-256 Sealing
- **Full Chain of Custody:** Every `NormalizedLoan` holds non-nullable foreign keys to `RawLoanRecord` (verbatim CSV row + 1-indexed `rowNumber`) and `RawUpload` (file-level SHA-256 `fileHash`).
- **Deterministic Attestation:** Sealing a loan (`POST /api/loans/:id/verify`) serializes canonical loan fields with recursive alphabetical key sorting (`canonicalJson`) and stores its SHA-256 digest (`recordHash`) in `VerifiedLoan`.
- **Independent Verification:** `GET /api/verified-loans/:id/verify-hash` recomputes the hash directly from canonical fields and compares it against the sealed digest — demonstrated live via `POST /api/verified-loans/:id/simulate-tamper`.

---

## System Pipeline

```
  [CSV Loan Tape + Optional Servicer & Manifest Feeds]
                         │
                         ▼
         1. Ingestion & Lineage (ingestionService)
            • SHA-256 raw file hash -> RawUpload
            • Verbatim CSV rows -> RawLoanRecord
                         │
                         ▼
         2. Format Normalization (normalizationService)
            • Coerce types & ISO dates -> NormalizedLoan
            • Unparseable inputs preserved in rawUnparsedValues
                         │
                         ▼
         3. 15-Rule Validation Engine (engine.js + validation_rules.json)
            • Ranges, DPD servicing matrix, duplicate triplets,
              stale records (>180d), cross-source & manifest checks
            • Clean loans -> VALID (auto-seals initial batch)
            • Violations  -> FLAGGED + Exception rows
                         │
                         ▼
         4. Underwriting Workbench (AI Read-Only + Human Chokepoint)
            • Claude suggests fixes -> AIRecommendation (untrusted)
            • Reviewer submits decision -> atomic ReviewAction + AuditLog
                         │
                         ▼
         5. Cryptographic Seal (verificationService)
            • Recursive key-sorted canonical JSON -> SHA-256 VerifiedLoan
            • Independent hash verification & export (JSON / Audit CSV)
```

---

## Three Role-Based Workspaces

Role switching is header-driven (`x-user-id`, `x-user-role`) so reviewers and engineers can test real RBAC enforcement directly from the UI or `curl` (e.g., an `AUDITOR` attempting ingestion or adjudication receives `403 Forbidden`):

| Workspace | Persona | Role | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **01. Data Operations** | Panya Kapoor | `OPERATOR` | Multi-CSV tape ingestion, raw vs. normalized lineage view, portfolio composition metrics, NL rule drafting, DB reset |
| **02. Underwriting Review** | Mridul Rajgaria | `REVIEWER` | Prioritized exception queue, AI failure explanations & fix patches, batch AI risk briefing, atomic adjudication, loan sealing |
| **03. Verification Portal** | Rohan Mehta | `AUDITOR` | Sealed loan ledger, severity breakdown, live SHA-256 re-verification, DB tamper simulator, verified JSON & audit CSV exports |

*(An `ADMIN` actor `usr-admin-01` is also seeded for full-access API testing.)*

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 18, Vite 5, Tailwind CSS 3, Lucide Icons |
| **Backend** | Node.js, Express 4, Zod (schema validation), Multer, `csv-parser`, sliding-window rate limiter |
| **Database & ORM** | Prisma 5 + SQLite (10-entity relational schema with cascade lineage) |
| **AI Layer** | `@anthropic-ai/sdk` (`claude-3-5-sonnet-20241022`) with 10s timeout & deterministic fallback |
| **Testing** | Node native test runner (`node:test`, `node:assert/strict`) + modular E2E verification scripts |

---

## Local Setup

### Prerequisites
- Node.js 18+
- Optional: `ANTHROPIC_API_KEY` in `backend/.env` for live Claude calls (the app runs fully without it using deterministic fallbacks)

### 1. Start the Backend
```bash
cd backend
npm install
npx prisma db push
npm start
# API listening on http://localhost:4000
```

### 2. Start the Frontend
```bash
cd frontend
npm install
npm run dev
# App running on http://localhost:5173
```

### 3. Seed Data (Optional)
Startup does not overwrite or auto-seed your local DB. To populate the 2,000-loan synthetic portfolio with 14 injected anomaly types, trigger:
```bash
curl -X POST http://localhost:4000/api/bootstrap-seed
```
You can also clear the database anytime using **Reset Database** in **01. Data Operations** (or `POST /api/reset-data`), or upload [`data/loan_tape.csv`](./data/loan_tape.csv), [`data/servicer_update.csv`](./data/servicer_update.csv), and [`data/document_manifest.csv`](./data/document_manifest.csv) directly through the UI.

---

## Tests & Verification

```bash
# Core 15-rule validation engine unit suite (16/16 tests)
node --test backend/src/validation/engine.test.js

# Modular integration checks
node backend/test-ingestion.js           # Streaming CSV ingestion & raw/normalized lineage
node backend/test-batch-validation.js    # 2,000-loan batch validation across 15 rules
node backend/test-ai-assistant.js        # Read-only AI isolation & atomic ReviewAction ledger
node backend/test-verification.js        # Canonical JSON key-order invariance & tamper detection
node backend/test-security.js            # Zod input bounds & RBAC 403 enforcement
node backend/test-nl-rule-comments.js    # Reviewer comments & NL rule generation
```

---

## Project Structure

```
Loan-Data-Verification-Copilot/
├── backend/
│   ├── prisma/schema.prisma             # 10-entity relational schema (RawUpload -> VerifiedLoan)
│   ├── src/
│   │   ├── ai/reviewAssistant.js        # Read-only Claude wrapper + deterministic fallbacks
│   │   ├── middleware/                  # Header RBAC auth, Zod validator, rate limiter
│   │   ├── routes/                      # uploads, exceptions (+ /decision), verification, dashboard
│   │   ├── schemas/validationSchemas.js # Strict request & pagination schemas
│   │   ├── services/                    # ingestion, normalization, verification (SHA-256), audit
│   │   ├── validation/                  # 15-rule engine, batchValidator, validation_rules.json, tests
│   │   └── server.js                    # Express app, bootstrap-seed & reset-data endpoints
│   └── test-*.js                        # Domain & security integration tests
├── frontend/
│   └── src/
│       ├── components/                  # Operator, Reviewer, Consumer dashboards + Lineage/Audit modals
│       ├── api.js                       # API client with dynamic persona header injection
│       └── App.jsx                      # Workspace switcher & global search shell
├── data/                                # Synthetic loan tape, servicer updates & document manifest CSVs
├── docs/screenshots/                    # End-to-end UI walkthrough screenshots
├── scripts/                             # Synthetic anomaly generator & E2E export runner
├── sample-output/                       # Sample verified JSON & audit trail CSV exports
├── ARCHITECTURE.md                      # Deep-dive system & data model notes
└── AI_DEVELOPMENT_LOG.md                # Prompt engineering constraints & verification log
```

---

## Deep Dives

- **[Architecture Note](./ARCHITECTURE.md)** — Schema rationale, non-nullable lineage constraints, and transactional invariants.
- **[AI Development Log](./AI_DEVELOPMENT_LOG.md)** — Prompt boundary design and module-by-module verification workflow.
- **[Pitch Deck](./pitch_deck.html)** — Competition presentation deck ([PDF](./pitch_deck.pdf)).
