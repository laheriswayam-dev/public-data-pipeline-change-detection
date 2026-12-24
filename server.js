const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const http = require('node:http');
const fs = require('node:fs');
const { URL } = require('node:url');
const { DataGuardDB, PREPARED_SOURCES } = require('./src/db');
const {
  parseDatasetSource,
  validateAndParseUploadedDataset,
  inferSchemaProfile
} = require('./src/pipeline');
const { connectMongo, disconnectMongo } = require('./src/mongodb/connection');
const archiveService = require('./src/mongodb/archiveService');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) {
        const err = new Error('Upload payload exceeds the maximum allowed size.');
        err.statusCode = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (parseErr) {
        const err = new Error('Invalid JSON request body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJSON(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function createServer(dbInstance) {
  const db = dbInstance || new DataGuardDB();
  db.seedInitialGuidedPipelineIfEmpty();

  const publicDir = path.join(__dirname, 'public');
  const datasetsDir = path.join(__dirname, 'datasets');
  const outputDir = db.outputDir || path.join(__dirname, 'output');

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;
      const method = req.method.toUpperCase();

      // API Routes
      if (pathname === '/api/overview' && method === 'GET') {
        const analytics = db.getSummaryAndAnalytics();
        const runs = db.listRuns();
        return sendJSON(res, 200, {
          ...analytics,
          recent_runs: runs
        });
      }

      if (pathname === '/api/sources' && method === 'GET') {
        const sourcesWithPreview = PREPARED_SOURCES.map((src) => {
          const fullPath = path.join(datasetsDir, src.filename);
          const rawContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
          return {
            ...src,
            raw_preview: rawContent
          };
        });
        return sendJSON(res, 200, { sources: sourcesWithPreview });
      }

      if (pathname === '/api/uploads/preview' && method === 'POST') {
        const body = await readBody(req);
        const preview = db.previewUploadedDataset({
          filename: body.filename,
          content: body.content,
          format: body.format
        });
        return sendJSON(res, 200, { preview });
      }

      if (pathname === '/api/uploads/inspect' && method === 'POST') {
        const body = await readBody(req);
        const validated = validateAndParseUploadedDataset({
          filename: body.filename,
          content: body.content,
          format: body.format
        });
        const schemaProfile = inferSchemaProfile(validated.headers, validated.records);
        const sourceDisplayName = body.source_name
          ? String(body.source_name).trim()
          : `Uploaded: ${validated.filename}`;

        // 1. Archive immutable raw batch & rows into MongoDB (graceful failure if MongoDB unavailable)
        const mongoArchive = await archiveService.archiveIncomingSource({
          sourceName: sourceDisplayName,
          originalFilename: validated.filename,
          fileFormat: validated.format,
          content: body.content,
          records: validated.records,
          schemaProfile
        });

        // 2. Run existing SQLite pipeline (manual approval required; curated_records remains unchanged)
        const run = db.inspectUploadedDataset({
          filename: validated.filename,
          content: body.content,
          format: validated.format,
          sourceName: sourceDisplayName
        });

        // 3. Link MongoDB batch to SQLite pipeline run ID
        if (mongoArchive.archived && mongoArchive.batch_id) {
          await archiveService.linkBatchToPipelineRun(mongoArchive.batch_id, run.id);
          mongoArchive.pipeline_run_id = run.id;
        }

        return sendJSON(res, 201, { run, mongo_archive: mongoArchive });
      }

      if (pathname === '/api/pipeline/run' && method === 'POST') {
        const body = await readBody(req);
        if (body.source_key) {
          const sourceSpec = PREPARED_SOURCES.find((s) => s.key === body.source_key);
          let mongoArchive = null;
          if (sourceSpec) {
            const rawContent = fs.readFileSync(path.join(datasetsDir, sourceSpec.filename), 'utf8');
            const parsed = parseDatasetSource(rawContent, sourceSpec.format);
            const schemaProfile = inferSchemaProfile(parsed.headers, parsed.records);
            mongoArchive = await archiveService.archiveIncomingSource({
              sourceName: sourceSpec.name,
              originalFilename: sourceSpec.filename,
              fileFormat: sourceSpec.format,
              content: rawContent,
              records: parsed.records,
              schemaProfile
            });
          }

          const run = db.runPreparedSource(body.source_key, {
            autoRemapDriftedSchema: Boolean(body.auto_remap)
          });

          if (mongoArchive && mongoArchive.archived && mongoArchive.batch_id) {
            await archiveService.linkBatchToPipelineRun(mongoArchive.batch_id, run.id);
            mongoArchive.pipeline_run_id = run.id;
          }
          return sendJSON(res, 201, { run, mongo_archive: mongoArchive });
        }
        if (body.content) {
          const fmt = String(body.format || 'csv').toLowerCase();
          const sourceName = body.source_name || 'Custom Clothing Catalogue Batch [SYNTHETIC DEMONSTRATION DATA]';
          const parsed = parseDatasetSource(body.content, fmt);
          const schemaProfile = inferSchemaProfile(parsed.headers, parsed.records);

          const mongoArchive = await archiveService.archiveIncomingSource({
            sourceName,
            originalFilename: body.filename || `custom_batch.${fmt}`,
            fileFormat: fmt,
            content: body.content,
            records: parsed.records,
            schemaProfile
          });

          const run = db.executePipelineRun({
            sourceKey: 'custom_upload',
            sourceName,
            format: fmt,
            content: body.content,
            autoRemapDriftedSchema: Boolean(body.auto_remap),
            requireManualApproval: Boolean(body.require_manual_approval)
          });

          if (mongoArchive.archived && mongoArchive.batch_id) {
            await archiveService.linkBatchToPipelineRun(mongoArchive.batch_id, run.id);
            mongoArchive.pipeline_run_id = run.id;
          }
          return sendJSON(res, 201, { run, mongo_archive: mongoArchive });
        }
        return sendJSON(res, 400, { error: 'Please provide either source_key or custom content.' });
      }

      // MongoDB Raw Source Archive Inspection APIs (never exposes MONGODB_URI or credentials)
      if (pathname === '/api/mongo/status' && method === 'GET') {
        const summary = await archiveService.getArchiveSummary();
        return sendJSON(res, 200, { mongo: summary });
      }

      if (pathname === '/api/mongo/batches' && method === 'GET') {
        const limit = Number(parsedUrl.searchParams.get('limit')) || 50;
        const result = await archiveService.listSourceBatches({ limit });
        const sqliteRuns = db.listRuns();
        const runsById = new Map(sqliteRuns.map((r) => [r.id, r]));
        const enriched = result.batches.map((b) => {
          const linkedRun = b.pipelineRunId ? runsById.get(b.pipelineRunId) : null;
          return {
            ...b,
            linked_run: linkedRun
              ? {
                  id: linkedRun.id,
                  schema_status: linkedRun.schema_status,
                  valid_combined: linkedRun.valid_combined,
                  quarantined_total: linkedRun.quarantined_total,
                  executed_at: linkedRun.executed_at
                }
              : null
          };
        });
        return sendJSON(res, 200, {
          connected: result.connected,
          status: result.status,
          batches: enriched
        });
      }

      if (pathname === '/api/mongo/archive-prepared' && method === 'POST') {
        const body = await readBody(req);
        const sourceSpec = PREPARED_SOURCES.find((s) => s.key === body.source_key);
        if (!sourceSpec) {
          return sendJSON(res, 400, { error: 'Unknown prepared source_key.' });
        }
        const rawContent = fs.readFileSync(path.join(datasetsDir, sourceSpec.filename), 'utf8');
        const parsed = parseDatasetSource(rawContent, sourceSpec.format);
        const schemaProfile = inferSchemaProfile(parsed.headers, parsed.records);
        const latestRun = db.listRuns().find((r) => r.source_key === sourceSpec.key);

        const mongoArchive = await archiveService.archiveIncomingSource({
          sourceName: sourceSpec.name,
          originalFilename: sourceSpec.filename,
          fileFormat: sourceSpec.format,
          content: rawContent,
          records: parsed.records,
          schemaProfile,
          pipelineRunId: latestRun ? latestRun.id : null
        });

        const statusCode = mongoArchive.archived ? 201 : 503;
        return sendJSON(res, statusCode, { mongo_archive: mongoArchive });
      }

      const mongoBatchMatch = pathname.match(/^\/api\/mongo\/batches\/([a-fA-F0-9]{24})$/);
      if (mongoBatchMatch && method === 'GET') {
        const batchId = mongoBatchMatch[1];
        const limit = Number(parsedUrl.searchParams.get('limit')) || 100;
        const skip = Number(parsedUrl.searchParams.get('skip')) || 0;
        const { batch, records } = await archiveService.getSourceBatchById(batchId, { limit, skip });

        // Cross-reference SQLite quarantine & curated records read-only for clear provenance distinction
        const curatedAll = db.listCuratedRecords();
        const quarantineAll = db.listQuarantineRecords({ status: 'ALL', issue_type: 'ALL' });
        const curatedByProdId = new Map(curatedAll.map((r) => [r.product_id, r]));
        const linkedRun = batch.pipelineRunId ? db.getRunById(batch.pipelineRunId) : null;

        const recordsWithLineage = records.map((rawDoc) => {
          const prodId = rawDoc.payload && rawDoc.payload.product_id ? String(rawDoc.payload.product_id).trim() : null;
          const matchingQuarantine = prodId
            ? quarantineAll.find((q) => q.record_id === prodId && (!batch.pipelineRunId || q.run_id === batch.pipelineRunId))
              || quarantineAll.find((q) => q.record_id === prodId)
            : null;
          const matchingCurated = prodId ? curatedByProdId.get(prodId) || null : null;
          return {
            ...rawDoc,
            lineage: {
              product_id: prodId,
              quarantine_record: matchingQuarantine
                ? {
                    id: matchingQuarantine.id,
                    status: matchingQuarantine.status,
                    issue_type: matchingQuarantine.issue_type,
                    issue_summary: matchingQuarantine.issue_summary,
                    suggested_fix: matchingQuarantine.suggested_fix,
                    resolved_at: matchingQuarantine.resolved_at
                  }
                : null,
              curated_record: matchingCurated
                ? {
                    id: matchingCurated.id,
                    product_id: matchingCurated.product_id,
                    product_name: matchingCurated.product_name,
                    category: matchingCurated.category,
                    size: matchingCurated.size,
                    color: matchingCurated.color,
                    price: matchingCurated.price,
                    currency: matchingCurated.currency,
                    updated_at: matchingCurated.updated_at,
                    source_name: matchingCurated.source_name
                  }
                : null
            }
          };
        });

        return sendJSON(res, 200, {
          batch,
          linked_run: linkedRun
            ? {
                id: linkedRun.id,
                source_name: linkedRun.source_name,
                schema_status: linkedRun.schema_status,
                total_records: linkedRun.total_records,
                valid_combined: linkedRun.valid_combined,
                quarantined_total: linkedRun.quarantined_total,
                executed_at: linkedRun.executed_at
              }
            : null,
          records: recordsWithLineage
        });
      }

      if (mongoBatchMatch && method === 'DELETE') {
        const result = await archiveService.deleteEligibleTestBatch(mongoBatchMatch[1]);
        return sendJSON(res, 200, result);
      }

      const mongoStatusMatch = pathname.match(/^\/api\/mongo\/batches\/([a-fA-F0-9]{24})\/status$/);
      if (mongoStatusMatch && method === 'PATCH') {
        const body = await readBody(req);
        const updated = await archiveService.updateBatchStatus(mongoStatusMatch[1], body.archiveStatus);
        return sendJSON(res, 200, { batch: updated });
      }

      if (pathname === '/api/pipeline/run-all' && method === 'POST') {
        const runs = db.runAllPreparedSources();
        return sendJSON(res, 200, { runs, message: 'Guided 4-stage clothing catalogue pipeline reset and executed.' });
      }

      if (pathname === '/api/pipeline/reset' && method === 'POST') {
        db.resetAllData();
        return sendJSON(res, 200, { message: 'Pipeline database reset to empty state.' });
      }

      if (pathname === '/api/runs' && method === 'GET') {
        return sendJSON(res, 200, { runs: db.listRuns() });
      }

      const runMatch = pathname.match(/^\/api\/runs\/(\d+)$/);
      if (runMatch && method === 'GET') {
        const run = db.getRunById(Number(runMatch[1]));
        if (!run) return sendJSON(res, 404, { error: 'Pipeline run not found.' });
        return sendJSON(res, 200, { run });
      }

      // Curated Records CRUD
      if (pathname === '/api/records' && method === 'GET') {
        const records = db.listCuratedRecords({
          category: parsedUrl.searchParams.get('category'),
          size: parsedUrl.searchParams.get('size'),
          color: parsedUrl.searchParams.get('color'),
          search: parsedUrl.searchParams.get('search')
        });
        return sendJSON(res, 200, { records });
      }

      if (pathname === '/api/records' && method === 'POST') {
        const body = await readBody(req);
        const record = db.addCuratedRecord(body);
        return sendJSON(res, 201, { record });
      }

      const recordMatch = pathname.match(/^\/api\/records\/(\d+)$/);
      if (recordMatch && method === 'PUT') {
        const body = await readBody(req);
        const record = db.updateCuratedRecord(Number(recordMatch[1]), body);
        return sendJSON(res, 200, { record });
      }

      if (recordMatch && method === 'DELETE') {
        const result = db.deleteCuratedRecord(Number(recordMatch[1]));
        return sendJSON(res, 200, result);
      }

      // Quarantine Queue Management
      if (pathname === '/api/quarantine' && method === 'GET') {
        const runIdRaw = parsedUrl.searchParams.get('run_id');
        const runId = runIdRaw && /^\d+$/.test(runIdRaw.trim()) ? Number(runIdRaw.trim()) : null;
        const records = db.listQuarantineRecords({
          status: parsedUrl.searchParams.get('status'),
          issue_type: parsedUrl.searchParams.get('issue_type'),
          run_id: runId
        });
        const run = runId ? db.getRunById(runId) : null;
        const runCounts = runId ? db.getRunQuarantineCounts(runId) : null;
        return sendJSON(res, 200, { records, run, run_counts: runCounts });
      }

      const quarantineSuggestionsMatch = pathname.match(/^\/api\/quarantine\/(\d+)\/suggestions$/);
      if (quarantineSuggestionsMatch && method === 'GET') {
        const overrides = {};
        if (parsedUrl.searchParams.has('category')) overrides.category = parsedUrl.searchParams.get('category');
        if (parsedUrl.searchParams.has('size')) overrides.size = parsedUrl.searchParams.get('size');
        if (parsedUrl.searchParams.has('product_id')) overrides.product_id = parsedUrl.searchParams.get('product_id');
        const suggestions = db.getQuarantineFieldSuggestions(Number(quarantineSuggestionsMatch[1]), overrides);
        return sendJSON(res, 200, { suggestions });
      }

      const quarantineResolveMatch = pathname.match(/^\/api\/quarantine\/(\d+)\/resolve$/);
      if (quarantineResolveMatch && method === 'POST') {
        const body = await readBody(req);
        const result = db.resolveQuarantineRecord(Number(quarantineResolveMatch[1]), body);
        return sendJSON(res, 200, result);
      }

      const quarantineDeleteMatch = pathname.match(/^\/api\/quarantine\/(\d+)$/);
      if (quarantineDeleteMatch && method === 'DELETE') {
        const result = db.deleteQuarantineRecord(Number(quarantineDeleteMatch[1]));
        return sendJSON(res, 200, result);
      }

      // Downloads for submission deliverables
      if (pathname === '/api/export/csv' && method === 'GET') {
        db.exportCleanedOutputs();
        const csvFile = path.join(outputDir, 'cleaned_curated_dataset.csv');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="cleaned_curated_dataset.csv"'
        });
        return res.end(fs.readFileSync(csvFile, 'utf8'));
      }

      if (pathname === '/api/export/json' && method === 'GET') {
        db.exportCleanedOutputs();
        const jsonFile = path.join(outputDir, 'cleaned_curated_dataset.json');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="cleaned_curated_dataset.json"'
        });
        return res.end(fs.readFileSync(jsonFile, 'utf8'));
      }

      if (pathname === '/api/export/report' && method === 'GET') {
        db.exportCleanedOutputs();
        const mdFile = path.join(outputDir, 'pipeline_report.md');
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="pipeline_report.md"'
        });
        return res.end(fs.readFileSync(mdFile, 'utf8'));
      }

      // Serve design system tokens directly as single source of truth
      if (pathname === '/design-system/tokens.css' && method === 'GET') {
        const tokensPath = path.join(__dirname, 'design-system', 'dataguard', 'tokens.css');
        if (fs.existsSync(tokensPath)) {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
          return res.end(fs.readFileSync(tokensPath, 'utf8'));
        }
      }

      // Serve clean SVG favicon to avoid 404 console errors
      if (pathname === '/favicon.ico' && method === 'GET') {
        const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0F766E"/><text x="16" y="21" text-anchor="middle" font-family="Inter,system-ui,sans-serif" font-size="14" font-weight="700" fill="#FFFFFF">DG</text></svg>';
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
        return res.end(svgIcon);
      }

      // Serve static files from /public
      let safePath = pathname === '/' ? '/index.html' : pathname;
      const resolvedPath = path.normalize(path.join(publicDir, safePath));
      if (resolvedPath.startsWith(publicDir) && fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        const ext = path.extname(resolvedPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        return res.end(fs.readFileSync(resolvedPath));
      }

      return sendJSON(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJSON(res, status, { error: err.message || 'Internal server error' });
    }
  });

  return { server, db };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 3400;
  const { server } = createServer();
  server.listen(PORT, () => {
    console.log(`DataGuard server listening on http://localhost:${PORT}`);
    connectMongo({ timeoutMs: 6000 }).then((res) => {
      if (res.connected) {
        console.log(`MongoDB raw archive connected (database: ${res.status.database_name}, target: ${res.status.target})`);
      } else {
        console.log('MongoDB raw archive unavailable (SQLite continues running normally).');
      }
    });
  });

  const gracefulShutdown = async () => {
    await disconnectMongo();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
}

module.exports = { createServer };
