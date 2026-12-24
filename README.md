# DataGuard — Public Data Pipeline Change Detection

DataGuard is a database-backed data pipeline monitoring, schema drift detection, and dataset curation application built for the **Public Data Pipeline Change Detection** project.

All prepared datasets and saved API responses in this repository are **SYNTHETIC DEMONSTRATION DATA** representing a recurring **Clothing Product Catalogue Data Pipeline**.

---

## 1. Two-Database Architecture & Core Capabilities

Research and analytics teams regularly ingest recurring dataset releases (CSV files) and online partner API responses (JSON). Upstream providers frequently rename columns, alter data types, introduce unexpected category values, or change record volumes without warning.

DataGuard uses a **deliberate two-database (polyglot) architecture** so each storage engine solves the problem it fits best without duplicating curated records:

- **MongoDB + Mongoose (`dataguard_raw`) — Raw Supplier Archive & Schema Snapshots:** Stores every incoming supplier file as a `SourceBatch` document and every original incoming row as an immutable `RawSourceRecord` document using `Schema.Types.Mixed` so added columns, renamed fields (`product_type`), missing fields, and currency strings (`"₹4,899"`) are preserved verbatim before cleaning.
- **SQLite (`data/dataguard.db` via `node:sqlite`) — Approved Curated Catalogue, Quarantine & Pipeline History:** Stores only validated, approved products (`curated_records`), active/resolved quarantine remediation items (`quarantine_records`), and chronological run audits (`pipeline_runs`). Curated SQLite records are never duplicated into MongoDB.

Core capabilities:

- **Custom CSV / JSON Upload:** Upload local `.csv` or `.json` catalogues (up to `2 MB`) directly on the **Import Data** page with strict validation, live preview, and mandatory manual approval (`UPLOAD → INSPECT → REVIEW → VALIDATE → APPROVE`) before any record enters SQLite.
- **Schema Comparison & Drift Detection:** Compares every incoming batch against the reference baseline schema (`product_id`, `product_name`, `category`, `size`, `color`, `price`, `currency`, `updated_at`), flagging added columns, removed columns, and data type changes.
- **Distribution & Volume Shift Detection:** Flags unexpected category values (supported categories: `Shirts`, `Trousers`, `Jackets`, `Dresses`, `Knitwear`, `Shoes`), price distribution shifts, and significant record-volume shifts ($\ge 25\%$ vs. baseline).
- **Data Cleaning Checks:** Detects missing required values, duplicate product IDs (within the incoming batch and against existing curated records), invalid sizes, negative prices, and malformed dates.
- **Quarantine & Guided Remediation:** Automatically quarantines incompatible batches and defective records before they can corrupt the curated dataset, providing normalized remediation suggestions for manual review and promotion.
- **Raw Source Archive (`Advanced Analysis → Raw Source Archive`):** Inspect MongoDB connection status, archived batches, detected schema snapshots, and side-by-side **Raw (MongoDB) vs. Quarantine (SQLite) vs. Final Curated (SQLite)** record provenance.
- **Deliverable Exports:** Automatically generates `output/cleaned_curated_dataset.csv`, `output/cleaned_curated_dataset.json`, and `output/pipeline_report.md`.

---

## 2. Synthetic Demonstration Datasets (`datasets/`)

All prepared datasets are labeled **SYNTHETIC DEMONSTRATION DATA**:

1. **`datasets/clothing_baseline.csv` (15 records):**
   - Clean product records across 5 categories (`Shirts`, `Trousers`, `Jackets`, `Dresses`, `Knitwear`) and 5 standard sizes (`XS`, `S`, `M`, `L`, `XL`).
   - Establishes the accepted baseline schema, data types, category/price distributions, and record volume (`15` rows).
2. **`datasets/clothing_weekly_update.csv` (16 records):**
   - Recurring weekly catalogue update matching the baseline schema (`+6.7%` volume).
   - Contains **10 valid product records** (combined into the curated dataset) and **6 quality anomalies** isolated in Quarantine:
     - **2 duplicate product IDs** (`CL-2026-203` intra-batch duplicate; `CL-2026-104` existing baseline duplicate)
     - **2 missing prices** (`CL-2026-211`, `CL-2026-212`)
     - **1 invalid size** (`XXL_CUSTOM` on `CL-2026-213`)
     - **1 negative price** (`-899` on `CL-2026-214`)
3. **`datasets/clothing_schema_drift.csv` (8 records):**
   - Upstream release with breaking schema and distribution changes:
     - `category` renamed to `product_type`
     - `size` column removed
     - `brand` column added
     - `price` changed from numeric to currency strings (`"₹1,299"`, `"₹4,899"`, etc.)
     - New product categories (`Footwear`, `Outerwear`, `Accessories`) and `+96.9%` mean price shift
     - `-46.7%` record-volume decrease (`8` records vs. `15` baseline)
   - All 8 incompatible records are quarantined under `SCHEMA_DRIFT`.
4. **`datasets/clothing_mock_api_response.json` (14 records):**
   - Saved JSON API response containing an added optional column (`warehouse_code`), **10 valid product records**, and **4 quarantined anomalies** (duplicate ID `CL-2026-401`, missing `price`, invalid `FREE_SIZE` + negative price `-1450`, and unexpected `Footwear` category).

---

## 3. Setup, Running the Application & Tests

**Prerequisites:**
- **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`, `node:http`, and `node:test`)
- **MongoDB** (optional for SQLite-only operation; required to enable live Raw Source Archiving): install and start **MongoDB Community Server** locally (`127.0.0.1:27017`) or configure a **MongoDB Atlas** URI.

### Setup & Workflow

1. **Install or configure MongoDB** (create a **MongoDB Atlas** cluster or run local Community Server on `127.0.0.1:27017`).
2. **Configure `.env`:** Copy `.env.example` to `.env` and set `MONGODB_URI` (Atlas SRV URI or `mongodb://127.0.0.1:27017/dataguard_raw`; never commit `.env`).
3. **Install npm dependencies:**
   ```bash
   npm install
   ```
4. **Start DataGuard (`http://localhost:3400`):**
   ```bash
   npm start
   ```
5. **Import a sample dataset** on **Import Data** (upload a local CSV/JSON or inspect one of the 4 prepared files).
6. **Inspect the raw MongoDB archive** under **Advanced Analysis → Raw Source Archive** (or connect MongoDB Compass to `dataguard_raw` to view `sourcebatches` and `rawsourcerecords`).
7. **Correct and approve data into SQLite** via **Review & Fix** → **Clean Catalogue**.

### Running Automated Tests

```bash
# Runs SQLite pipeline tests + MongoDB/Mongoose tests
# (Live MongoDB round-trip test executes automatically when MongoDB is reachable)
npm test
```

See [`docs/MONGODB_MONGOOSE_GUIDE.md`](docs/MONGODB_MONGOOSE_GUIDE.md) for detailed Mongoose schema, model, Mixed payload, and CRUD examples from DataGuard, and [`docs/screenshots/`](docs/screenshots/) for consolidated visual demonstration evidence.

---

## 4. Engineering Practices

DataGuard emphasizes clear architectural separation between immutable raw archival (MongoDB Atlas) and approved curated state (SQLite), minimal targeted changes, explicit error reporting without silent fallbacks, and automated end-to-end verification (`npm test`).
