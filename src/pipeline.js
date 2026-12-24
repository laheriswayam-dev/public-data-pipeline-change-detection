const ALLOWED_CATEGORIES = ['Shirts', 'Trousers', 'Jackets', 'Dresses', 'Knitwear', 'Shoes'];
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB safe upload limit

const BASELINE_COLUMNS = [
  { name: 'product_id', type: 'string', required: true },
  { name: 'product_name', type: 'string', required: true },
  { name: 'category', type: 'string', required: true, categories: ALLOWED_CATEGORIES },
  { name: 'size', type: 'string', required: true, validValues: ['XS', 'S', 'M', 'L', 'XL'] },
  { name: 'color', type: 'string', required: true, categories: ['Navy', 'Charcoal', 'Olive', 'Ivory', 'Black', 'Sand', 'Burgundy'] },
  { name: 'price', type: 'number', required: true, min: 1, max: 50000 },
  { name: 'currency', type: 'string', required: true, categories: ['INR'] },
  { name: 'updated_at', type: 'date', required: true }
];

const CATEGORICAL_FIELDS = ['category', 'product_type', 'size', 'color', 'currency'];

function parseCSVLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseCSV(text) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return { headers: [], records: [] };
  }

  const headers = parseCSVLine(lines[0]);
  const records = [];

  for (let i = 1; i < lines.length; i++) {
    const values = parseCSVLine(lines[i]);
    const row = {};
    headers.forEach((header, idx) => {
      const raw = values[idx] !== undefined ? values[idx] : '';
      if (raw === '') {
        row[header] = null;
      } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
        row[header] = Number(raw);
      } else {
        row[header] = raw;
      }
    });
    records.push(row);
  }

  return { headers, records };
}

function parseDatasetSource(content, format = 'csv') {
  if (format === 'json') {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    const records = Array.isArray(parsed) ? parsed : (parsed.records || []);
    const headerSet = new Set();
    records.forEach((r) => {
      if (r && typeof r === 'object') {
        Object.keys(r).forEach((k) => headerSet.add(k));
      }
    });
    return {
      metadata: Array.isArray(parsed) ? { dataset_label: 'SYNTHETIC DEMONSTRATION DATA' } : {
        dataset_label: parsed.dataset_label || 'SYNTHETIC DEMONSTRATION DATA',
        api_version: parsed.api_version || null,
        source_name: parsed.source_name || null,
        endpoint: parsed.endpoint || null,
        fetched_at: parsed.fetched_at || null
      },
      headers: Array.from(headerSet),
      records
    };
  }

  const { headers, records } = parseCSV(content);
  return {
    metadata: { dataset_label: 'SYNTHETIC DEMONSTRATION DATA' },
    headers,
    records
  };
}

function isValidISODate(val) {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
    return false;
  }
  const [y, m, d] = val.trim().split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function parseCurrencyString(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val !== 'string') return NaN;
  const cleaned = val.replace(/[₹$,\s]/g, '').trim();
  if (/^-?\d+(\.\d+)?$/.test(cleaned)) {
    return Number(cleaned);
  }
  return NaN;
}

function inferValueType(val) {
  if (val === null || val === undefined || val === '') return 'null';
  if (typeof val === 'number' && Number.isFinite(val)) return 'number';
  if (typeof val === 'boolean') return 'boolean';
  const str = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return 'date';
  if (/^-?\d+(\.\d+)?$/.test(str)) return 'number';
  return 'string';
}

function inferSchemaProfile(headers, records) {
  const columns = {};
  const colNames = headers && headers.length > 0
    ? headers
    : Array.from(records.reduce((acc, r) => {
        Object.keys(r || {}).forEach((k) => acc.add(k));
        return acc;
      }, new Set()));

  colNames.forEach((col) => {
    const typeCounts = {};
    const categoryCounts = {};
    let nullCount = 0;
    const samples = [];
    const numericValues = [];
    const parsedCurrencyValues = [];

    records.forEach((rec) => {
      const val = rec ? rec[col] : undefined;
      const t = inferValueType(val);
      if (t === 'null') {
        nullCount++;
      } else {
        typeCounts[t] = (typeCounts[t] || 0) + 1;
        if (samples.length < 3) samples.push(val);
        if (t === 'number') {
          numericValues.push(Number(val));
          parsedCurrencyValues.push(Number(val));
        } else if (col === 'price') {
          const parsedNum = parseCurrencyString(val);
          if (Number.isFinite(parsedNum)) parsedCurrencyValues.push(parsedNum);
        }
        const strVal = String(val).trim();
        categoryCounts[strVal] = (categoryCounts[strVal] || 0) + 1;
      }
    });

    let dominantType = 'string';
    const types = Object.keys(typeCounts);
    if (types.length === 1) {
      dominantType = types[0];
    } else if (types.length > 1) {
      dominantType = types.sort((a, b) => typeCounts[b] - typeCounts[a])[0];
      if (typeCounts.string && typeCounts.number) {
        dominantType = 'mixed (number/string)';
      }
    }

    const numericMean = numericValues.length > 0
      ? Number((numericValues.reduce((a, b) => a + b, 0) / numericValues.length).toFixed(2))
      : null;

    const effectivePriceMean = parsedCurrencyValues.length > 0
      ? Number((parsedCurrencyValues.reduce((a, b) => a + b, 0) / parsedCurrencyValues.length).toFixed(2))
      : numericMean;

    columns[col] = {
      name: col,
      type: dominantType,
      typeCounts,
      nullCount,
      nonNullCount: records.length - nullCount,
      samples,
      categories: CATEGORICAL_FIELDS.includes(col) ? categoryCounts : {},
      numericMean,
      effectivePriceMean
    };
  });

  return {
    recordCount: records.length,
    columnOrder: colNames,
    columns
  };
}

function compareSchemas(baselineProfile, incomingProfile, previousProfile = null) {
  const baseCols = baselineProfile.columns || {};
  const incCols = incomingProfile.columns || {};
  const prevCols = previousProfile ? (previousProfile.columns || {}) : baseCols;

  const addedFields = [];
  const removedFields = [];
  const typeChanges = [];
  const categoryChanges = [];
  const distributionShifts = [];

  const allowedCategories = BASELINE_COLUMNS.find((c) => c.name === 'category').categories;

  Object.keys(baseCols).forEach((colName) => {
    if (!incCols[colName]) {
      removedFields.push({
        field: colName,
        expected_type: baseCols[colName].type,
        required: BASELINE_COLUMNS.some((c) => c.name === colName && c.required)
      });
    } else {
      const baseType = baseCols[colName].type;
      const incType = incCols[colName].type;
      if (baseType !== incType && incCols[colName].nonNullCount > 0) {
        typeChanges.push({
          field: colName,
          previous_type: baseType,
          current_type: incType,
          sample_values: incCols[colName].samples
        });
      }

      // Check category domain drift on matching columns
      const baseSpec = BASELINE_COLUMNS.find((c) => c.name === colName);
      const allowedList = baseSpec && (baseSpec.categories || baseSpec.validValues)
        ? (baseSpec.categories || baseSpec.validValues)
        : [];

      if (allowedList.length > 0 && CATEGORICAL_FIELDS.includes(colName)) {
        const currentCats = Object.keys(incCols[colName].categories || {});
        const unexpected = currentCats.filter((c) => !allowedList.includes(c));
        if (unexpected.length > 0) {
          categoryChanges.push({
            field: colName,
            allowed_values: allowedList,
            new_values: unexpected,
            counts: unexpected.reduce((acc, v) => {
              acc[v] = incCols[colName].categories[v];
              return acc;
            }, {})
          });
        }
      }

      // Check price distribution shift (even when formatted as string currency like "₹4,899")
      const baseMean = baseCols[colName].effectivePriceMean ?? baseCols[colName].numericMean;
      const incMean = incCols[colName].effectivePriceMean ?? incCols[colName].numericMean;
      if (baseMean !== null && incMean !== null && baseMean > 0) {
        const pctShift = Number((((incMean - baseMean) / baseMean) * 100).toFixed(1));
        if (Math.abs(pctShift) >= 20) {
          distributionShifts.push({
            field: colName,
            metric: 'mean_price_inr',
            baseline_value: baseMean,
            current_value: incMean,
            shift_pct: pctShift
          });
        }
      }
    }
  });

  // Detect added fields and check if product_type (renamed category) introduces new categories
  Object.keys(incCols).forEach((colName) => {
    if (!baseCols[colName]) {
      addedFields.push({
        field: colName,
        inferred_type: incCols[colName].type,
        sample_values: incCols[colName].samples
      });

      if (colName === 'product_type') {
        const currentCats = Object.keys(incCols[colName].categories || {});
        const unexpected = currentCats.filter((c) => !allowedCategories.includes(c));
        if (unexpected.length > 0) {
          categoryChanges.push({
            field: 'product_type (renamed from category)',
            allowed_values: allowedCategories,
            new_values: unexpected,
            counts: unexpected.reduce((acc, v) => {
              acc[v] = incCols[colName].categories[v];
              return acc;
            }, {})
          });
        }
      }
    }
  });

  const previousRunDiff = {
    added_vs_previous: Object.keys(incCols).filter((c) => !prevCols[c]),
    removed_vs_previous: Object.keys(prevCols).filter((c) => !incCols[c])
  };

  const baseCount = baselineProfile.recordCount || 1;
  const incCount = incomingProfile.recordCount || 0;
  const volumeShiftPct = Number((((incCount - baseCount) / baseCount) * 100).toFixed(1));
  const hasSignificantVolumeShift = Math.abs(volumeShiftPct) >= 25;

  const hasBreakingSchemaDrift =
    removedFields.some((f) => f.required) ||
    typeChanges.some((t) => BASELINE_COLUMNS.some((c) => c.name === t.field && c.required));

  let schemaStatus = 'COMPATIBLE';
  if (hasBreakingSchemaDrift) {
    schemaStatus = 'INCOMPATIBLE_DRIFT';
  } else if (
    addedFields.length > 0 ||
    categoryChanges.length > 0 ||
    distributionShifts.length > 0 ||
    hasSignificantVolumeShift
  ) {
    schemaStatus = 'DRIFT_WARNING';
  }

  return {
    schema_status: schemaStatus,
    is_compatible: !hasBreakingSchemaDrift,
    baseline_record_count: baselineProfile.recordCount,
    incoming_record_count: incCount,
    volume_delta: incCount - baselineProfile.recordCount,
    volume_shift_pct: volumeShiftPct,
    has_significant_volume_shift: hasSignificantVolumeShift,
    added_fields: addedFields,
    removed_fields: removedFields,
    type_changes: typeChanges,
    category_changes: categoryChanges,
    distribution_shifts: distributionShifts,
    previous_run_diff: previousRunDiff,
    column_comparison: buildColumnComparisonTable(baselineProfile, incomingProfile)
  };
}

function buildColumnComparisonTable(baselineProfile, incomingProfile) {
  const allCols = Array.from(
    new Set([
      ...(baselineProfile.columnOrder || []),
      ...(incomingProfile.columnOrder || [])
    ])
  );

  return allCols.map((col) => {
    const b = baselineProfile.columns[col];
    const inc = incomingProfile.columns[col];
    let status = 'MATCH';
    if (!b && inc) status = 'ADDED';
    else if (b && !inc) status = 'REMOVED';
    else if (b && inc && b.type !== inc.type && inc.nonNullCount > 0) status = 'TYPE_CHANGED';

    return {
      column: col,
      baseline_type: b ? b.type : '—',
      incoming_type: inc ? inc.type : '—',
      null_count: inc ? inc.nullCount : 0,
      status,
      sample: inc && inc.samples.length > 0 ? String(inc.samples[0]) : '—'
    };
  });
}

const EXPLICIT_CATEGORY_MAP = {
  Outerwear: 'Jackets'
};

function buildSuggestedFix(rawRow) {
  const allowedCategories = BASELINE_COLUMNS.find((c) => c.name === 'category').categories;
  const allowedSizes = BASELINE_COLUMNS.find((c) => c.name === 'size').validValues;
  const allowedCurrencies = BASELINE_COLUMNS.find((c) => c.name === 'currency').categories;

  const unresolvedFields = [];
  const appliedRules = [];

  // Product ID & Name: preserve raw values only; never invent
  const product_id = rawRow.product_id !== null && rawRow.product_id !== undefined && String(rawRow.product_id).trim() !== ''
    ? String(rawRow.product_id).trim()
    : null;
  if (!product_id) unresolvedFields.push('product_id');

  const product_name = rawRow.product_name !== null && rawRow.product_name !== undefined && String(rawRow.product_name).trim() !== ''
    ? String(rawRow.product_name).trim()
    : null;
  if (!product_name) unresolvedFields.push('product_name');

  // Category: ONLY keep approved value or apply documented EXPLICIT_CATEGORY_MAP. Never invent a default!
  const rawCat = String(rawRow.category ?? rawRow.product_type ?? '').trim();
  let category = null;
  if (allowedCategories.includes(rawCat)) {
    category = rawCat;
    if (!rawRow.category && rawRow.product_type) {
      appliedRules.push(`Field mapped via explicit rule: product_type -> category ("${rawCat}")`);
    }
  } else if (rawCat && Object.prototype.hasOwnProperty.call(EXPLICIT_CATEGORY_MAP, rawCat)) {
    category = EXPLICIT_CATEGORY_MAP[rawCat];
    appliedRules.push(`Category mapped via explicit rule: "${rawCat}" -> "${category}" (suggestion)`);
  } else {
    category = null;
    unresolvedFields.push('category');
  }

  // Size: NEVER invent a default size when missing or invalid!
  const rawSize = rawRow.size !== null && rawRow.size !== undefined ? String(rawRow.size).trim() : '';
  let size = null;
  if (allowedSizes.includes(rawSize)) {
    size = rawSize;
  } else {
    size = null;
    unresolvedFields.push('size');
  }

  // Color: preserve raw value only
  const color = rawRow.color !== null && rawRow.color !== undefined && String(rawRow.color).trim() !== ''
    ? String(rawRow.color).trim()
    : null;
  if (!color) unresolvedFields.push('color');

  // Price: only parse valid positive currency strings (e.g. "₹4,899"); never invent missing prices or auto-flip negative prices
  let price = null;
  if (rawRow.price !== null && rawRow.price !== undefined && String(rawRow.price).trim() !== '') {
    const parsedPrice = parseCurrencyString(rawRow.price);
    if (Number.isFinite(parsedPrice) && parsedPrice > 0 && parsedPrice <= 50000) {
      price = Number(parsedPrice.toFixed(2));
      if (typeof rawRow.price === 'string') {
        appliedRules.push(`Currency string parsed: "${rawRow.price}" -> ${price} (suggestion)`);
      }
    } else {
      unresolvedFields.push('price');
    }
  } else {
    unresolvedFields.push('price');
  }

  // Currency: preserve valid baseline currency only
  const rawCurrency = rawRow.currency !== null && rawRow.currency !== undefined ? String(rawRow.currency).trim() : '';
  let currency = null;
  if (allowedCurrencies.includes(rawCurrency)) {
    currency = rawCurrency;
  } else {
    unresolvedFields.push('currency');
  }

  // Updated At: preserve valid ISO date only
  const rawDate = rawRow.updated_at !== null && rawRow.updated_at !== undefined ? String(rawRow.updated_at).trim() : '';
  let updated_at = null;
  if (isValidISODate(rawDate)) {
    updated_at = rawDate;
  } else {
    unresolvedFields.push('updated_at');
  }

  return {
    is_suggestion: true,
    unresolved_fields: unresolvedFields,
    applied_rules: appliedRules,
    product_id,
    product_name,
    category,
    size,
    color,
    price,
    currency,
    updated_at
  };
}

function evaluateAndCleanRecords(records, existingCuratedRecords, schemaComparison, options = {}) {
  const autoRemapDriftedSchema = Boolean(options.autoRemapDriftedSchema);
  const existingIds = new Set(existingCuratedRecords.map((r) => String(r.product_id).trim()));
  const seenBatchIds = new Set();

  const validRecords = [];
  const quarantinedRecords = [];
  const counts = {
    total: records.length,
    valid_combined: 0,
    missing_count: 0,
    duplicate_count: 0,
    invalid_count: 0,
    schema_quarantined_count: 0
  };

  const allowedCategories = BASELINE_COLUMNS.find((c) => c.name === 'category').categories;
  const allowedSizes = BASELINE_COLUMNS.find((c) => c.name === 'size').validValues;
  const allowedCurrencies = BASELINE_COLUMNS.find((c) => c.name === 'currency').categories;

  records.forEach((rawRow, index) => {
    const rowNumber = index + 1;
    let workingRow = { ...rawRow };

    // Optional auto-remap for clothing_schema_drift.csv (explicit safe mappings only; never invents missing size or unknown categories)
    if (autoRemapDriftedSchema) {
      if (!workingRow.category && workingRow.product_type) {
        const mappedCat = EXPLICIT_CATEGORY_MAP[String(workingRow.product_type).trim()] || workingRow.product_type;
        workingRow.category = mappedCat;
      }
      if (typeof workingRow.price === 'string') {
        const parsed = parseCurrencyString(workingRow.price);
        if (Number.isFinite(parsed)) workingRow.price = parsed;
      }
    }

    // 1. Check for breaking schema drift at row/batch level
    if (!schemaComparison.is_compatible && !autoRemapDriftedSchema) {
      const driftReasons = [];
      if (schemaComparison.removed_fields.length > 0) {
        driftReasons.push(
          `Missing required columns: ${schemaComparison.removed_fields.map((f) => f.field).join(', ')}`
        );
      }
      if (schemaComparison.added_fields.length > 0) {
        driftReasons.push(
          `Unannounced columns: ${schemaComparison.added_fields.map((f) => f.field).join(', ')}`
        );
      }
      if (schemaComparison.type_changes.length > 0) {
        driftReasons.push(
          `Type changed on ${schemaComparison.type_changes
            .map((t) => `${t.field} (${t.previous_type} -> ${t.current_type}: "${workingRow[t.field]}")`)
            .join(', ')}`
        );
      }
      const incomingCat = String(workingRow.category || workingRow.product_type || '').trim();
      if (incomingCat && !allowedCategories.includes(incomingCat)) {
        driftReasons.push(`Category distribution drift "${incomingCat}"`);
      }

      counts.schema_quarantined_count++;
      quarantinedRecords.push({
        row_number: rowNumber,
        record_id: workingRow.product_id || `ROW-${rowNumber}`,
        issue_type: 'SCHEMA_DRIFT',
        issue_summary: driftReasons.join(' | ') || 'Incompatible upstream schema change detected',
        raw_payload: rawRow,
        suggested_fix: buildSuggestedFix(rawRow)
      });
      return;
    }

    // 2. Check for Missing Values on required baseline columns
    const missingFields = [];
    BASELINE_COLUMNS.forEach((col) => {
      if (col.required) {
        const val = workingRow[col.name];
        if (val === null || val === undefined || String(val).trim() === '') {
          missingFields.push(col.name);
        }
      }
    });

    if (missingFields.length > 0) {
      counts.missing_count++;
      quarantinedRecords.push({
        row_number: rowNumber,
        record_id: workingRow.product_id || `ROW-${rowNumber}`,
        issue_type: 'MISSING_VALUE',
        issue_summary: `Missing required field(s): ${missingFields.join(', ')}`,
        raw_payload: rawRow,
        suggested_fix: buildSuggestedFix(rawRow)
      });
      return;
    }

    const prodId = String(workingRow.product_id).trim();

    // 3. Check for Duplicates (within current batch or against existing curated dataset)
    if (seenBatchIds.has(prodId) || existingIds.has(prodId)) {
      const dupReason = seenBatchIds.has(prodId)
        ? `Duplicate product_id "${prodId}" within the same incoming batch`
        : `Duplicate product_id "${prodId}" already exists in the curated catalogue dataset`;
      counts.duplicate_count++;
      const dupSuggestion = buildSuggestedFix(rawRow);
      dupSuggestion.product_id = null;
      if (!dupSuggestion.unresolved_fields.includes('product_id')) {
        dupSuggestion.unresolved_fields.unshift('product_id');
      }
      dupSuggestion.applied_rules.push('Duplicate product_id requires manual unique ID assignment or discard');
      quarantinedRecords.push({
        row_number: rowNumber,
        record_id: prodId,
        issue_type: 'DUPLICATE',
        issue_summary: dupReason,
        raw_payload: rawRow,
        suggested_fix: dupSuggestion
      });
      return;
    }

    // 4. Check for Invalid Entries (invalid sizes, negative or non-numeric prices, invalid dates)
    const size = String(workingRow.size).trim();
    const numPrice = typeof workingRow.price === 'number'
      ? workingRow.price
      : (/^-?\d+(\.\d+)?$/.test(String(workingRow.price).trim())
          ? Number(String(workingRow.price).trim())
          : NaN);
    const dateStr = String(workingRow.updated_at).trim();

    const invalidReasons = [];
    if (!allowedSizes.includes(size)) {
      invalidReasons.push(`Invalid size "${size}" (allowed: ${allowedSizes.join(', ')})`);
    }
    if (!Number.isFinite(numPrice)) {
      invalidReasons.push(`price "${workingRow.price}" is not a valid number`);
    } else if (numPrice <= 0) {
      invalidReasons.push(`Negative or zero price (${numPrice} INR) is invalid`);
    } else if (numPrice > 50000) {
      invalidReasons.push(`price ${numPrice} INR exceeds catalogue threshold [1, 50000]`);
    }
    if (!isValidISODate(dateStr)) {
      invalidReasons.push(`updated_at "${dateStr}" is not a valid YYYY-MM-DD calendar date`);
    }

    if (invalidReasons.length > 0) {
      counts.invalid_count++;
      quarantinedRecords.push({
        row_number: rowNumber,
        record_id: prodId,
        issue_type: 'INVALID_ENTRY',
        issue_summary: invalidReasons.join(' | '),
        raw_payload: rawRow,
        suggested_fix: buildSuggestedFix(rawRow)
      });
      return;
    }

    // 5. Check for Category Drift (unexpected category or currency values)
    const category = String(workingRow.category).trim();
    const currency = String(workingRow.currency).trim();

    if (!allowedCategories.includes(category) || !allowedCurrencies.includes(currency)) {
      const catReasons = [];
      if (!allowedCategories.includes(category)) {
        catReasons.push(`category "${category}" not in baseline set [${allowedCategories.join(', ')}]`);
      }
      if (!allowedCurrencies.includes(currency)) {
        catReasons.push(`currency "${currency}" not in baseline set [${allowedCurrencies.join(', ')}]`);
      }
      counts.schema_quarantined_count++;
      quarantinedRecords.push({
        row_number: rowNumber,
        record_id: prodId,
        issue_type: 'CATEGORY_DRIFT',
        issue_summary: `Unrecognized category value: ${catReasons.join('; ')}`,
        raw_payload: rawRow,
        suggested_fix: buildSuggestedFix(rawRow)
      });
      return;
    }

    // Record passed all schema and quality gates
    seenBatchIds.add(prodId);
    counts.valid_combined++;

    validRecords.push({
      product_id: prodId,
      product_name: String(workingRow.product_name).trim(),
      category,
      size,
      color: String(workingRow.color).trim(),
      price: Number(numPrice.toFixed(2)),
      currency,
      updated_at: dateStr
    });
  });

  return {
    counts: {
      ...counts,
      quarantined_total: quarantinedRecords.length
    },
    validRecords,
    quarantinedRecords
  };
}

function validateSingleCuratedRecord(input) {
  const errors = [];
  const product_id = String(input.product_id || '').trim();
  const product_name = String(input.product_name || '').trim();
  const category = String(input.category || '').trim();
  const size = String(input.size || '').trim();
  const color = String(input.color || '').trim();
  const currency = String(input.currency || 'INR').trim();
  const updated_at = String(input.updated_at || '').trim();
  const price = Number(input.price);

  if (!product_id) errors.push('Product ID is required.');
  if (!product_name) errors.push('Product name is required.');
  if (!color) errors.push('Color is required.');

  const allowedCategories = BASELINE_COLUMNS.find((c) => c.name === 'category').categories;
  if (!allowedCategories.includes(category)) {
    errors.push(`Category must be one of: ${allowedCategories.join(', ')}.`);
  }

  const allowedSizes = BASELINE_COLUMNS.find((c) => c.name === 'size').validValues;
  if (!allowedSizes.includes(size)) {
    errors.push(`Size must be one of: ${allowedSizes.join(', ')}.`);
  }

  const allowedCurrencies = BASELINE_COLUMNS.find((c) => c.name === 'currency').categories;
  if (!allowedCurrencies.includes(currency)) {
    errors.push(`Currency must be one of: ${allowedCurrencies.join(', ')}.`);
  }

  if (!Number.isFinite(price) || price <= 0 || price > 50000) {
    errors.push('Price must be a valid positive number between 1 and 50000.');
  }

  if (!isValidISODate(updated_at)) {
    errors.push('Updated date must be a valid YYYY-MM-DD date.');
  }

  return {
    isValid: errors.length === 0,
    errors,
    record: {
      product_id,
      product_name,
      category,
      size,
      color,
      price: Number.isFinite(price) ? Number(price.toFixed(2)) : 0,
      currency: currency || 'INR',
      updated_at
    }
  };
}

function sanitizeUploadFilename(rawFilename) {
  const raw = String(rawFilename || '').trim();
  if (!raw) {
    const err = new Error('Please choose a CSV or JSON file to upload.');
    err.statusCode = 400;
    throw err;
  }
  if (raw.includes('\0') || raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    const err = new Error('Invalid filename: path traversal characters are not allowed.');
    err.statusCode = 400;
    throw err;
  }
  const cleaned = raw.replace(/[^a-zA-Z0-9._ -]/g, '_').trim();
  if (!cleaned || cleaned.startsWith('.')) {
    const err = new Error('Invalid filename. Please use a standard .csv or .json filename.');
    err.statusCode = 400;
    throw err;
  }
  const lower = cleaned.toLowerCase();
  let format = null;
  if (lower.endsWith('.csv')) format = 'csv';
  else if (lower.endsWith('.json')) format = 'json';
  else {
    const err = new Error('Unsupported file format. Only .csv and .json files are accepted.');
    err.statusCode = 400;
    throw err;
  }
  return { filename: cleaned, format };
}

function parseCSVLineStrict(line, rowNum) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (inQuotes) {
    const err = new Error(`Malformed CSV: unclosed quotation mark on line ${rowNum}.`);
    err.statusCode = 400;
    throw err;
  }
  result.push(current.trim());
  return result;
}

function validateAndParseUploadedDataset({ filename, content, format: explicitFormat }) {
  const { filename: safeName, format: extFormat } = sanitizeUploadFilename(filename);
  const format = explicitFormat ? String(explicitFormat).toLowerCase() : extFormat;
  if (format !== 'csv' && format !== 'json') {
    const err = new Error('Unsupported file format. Only .csv and .json files are accepted.');
    err.statusCode = 400;
    throw err;
  }
  if (format !== extFormat) {
    const err = new Error(`File extension ".${extFormat}" does not match declared format "${format}".`);
    err.statusCode = 400;
    throw err;
  }

  if (typeof content !== 'string') {
    const err = new Error('Uploaded file content must be readable UTF-8 text.');
    err.statusCode = 400;
    throw err;
  }

  const sizeBytes = Buffer.byteLength(content, 'utf8');
  if (sizeBytes === 0 || content.trim().length === 0) {
    const err = new Error('The uploaded file is empty. Choose a CSV or JSON file containing product records.');
    err.statusCode = 400;
    throw err;
  }
  if (sizeBytes > MAX_UPLOAD_BYTES) {
    const err = new Error(`File exceeds the 2 MB maximum upload limit (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB received).`);
    err.statusCode = 400;
    throw err;
  }

  if (format === 'json') {
    let parsedJson;
    try {
      parsedJson = JSON.parse(content);
    } catch (parseErr) {
      const err = new Error(`Invalid JSON syntax: ${parseErr.message}`);
      err.statusCode = 400;
      throw err;
    }

    let records;
    if (Array.isArray(parsedJson)) {
      records = parsedJson;
    } else if (parsedJson && typeof parsedJson === 'object' && Array.isArray(parsedJson.records)) {
      records = parsedJson.records;
    } else {
      const err = new Error('Invalid JSON structure: root must be a JSON array of product objects or an object containing a "records" array.');
      err.statusCode = 400;
      throw err;
    }

    if (records.length === 0) {
      const err = new Error('Invalid JSON: dataset contains 0 product records.');
      err.statusCode = 400;
      throw err;
    }

    for (let i = 0; i < records.length; i++) {
      const item = records[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        const err = new Error(`Invalid JSON structure: item #${i + 1} is not a product object.`);
        err.statusCode = 400;
        throw err;
      }
    }

    const parsed = parseDatasetSource(parsedJson, 'json');
    if (parsed.headers.length === 0) {
      const err = new Error('Invalid JSON: product objects have no columns or fields.');
      err.statusCode = 400;
      throw err;
    }

    return {
      filename: safeName,
      format: 'json',
      size_bytes: sizeBytes,
      headers: parsed.headers,
      records: parsed.records,
      metadata: parsed.metadata
    };
  }

  // Strict CSV validation using the same delimiter/quote semantics
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length < 2) {
    const err = new Error('Malformed CSV: file must contain a header row and at least one product data row.');
    err.statusCode = 400;
    throw err;
  }

  const headers = parseCSVLineStrict(lines[0], 1);
  if (headers.length < 2) {
    const err = new Error('Malformed CSV: expected comma-separated columns in the header row.');
    err.statusCode = 400;
    throw err;
  }
  if (headers.some((h) => h === '')) {
    const err = new Error('Malformed CSV: header row contains an empty column name.');
    err.statusCode = 400;
    throw err;
  }
  const seenHeaders = new Set();
  for (const h of headers) {
    if (seenHeaders.has(h)) {
      const err = new Error(`Malformed CSV: duplicate column header "${h}".`);
      err.statusCode = 400;
      throw err;
    }
    seenHeaders.add(h);
  }

  for (let i = 1; i < lines.length; i++) {
    const vals = parseCSVLineStrict(lines[i], i + 1);
    if (vals.length !== headers.length) {
      const err = new Error(`Malformed CSV: row ${i + 1} has ${vals.length} column(s), expected ${headers.length}.`);
      err.statusCode = 400;
      throw err;
    }
  }

  const parsed = parseDatasetSource(normalized, 'csv');
  return {
    filename: safeName,
    format: 'csv',
    size_bytes: sizeBytes,
    headers: parsed.headers,
    records: parsed.records,
    metadata: parsed.metadata
  };
}

function generateCorrectionFieldSuggestions({
  rawPayload = {},
  draft = {},
  issueType = '',
  sourceName = '',
  curatedRecords = [],
  quarantineRecords = []
}) {
  const allowedCategories = BASELINE_COLUMNS.find((c) => c.name === 'category').categories;
  const allowedSizes = BASELINE_COLUMNS.find((c) => c.name === 'size').validValues;
  const allowedCurrencies = BASELINE_COLUMNS.find((c) => c.name === 'currency').categories;

  const validCurated = (Array.isArray(curatedRecords) ? curatedRecords : []).filter((r) => (
    r &&
    allowedCategories.includes(String(r.category || '').trim()) &&
    allowedSizes.includes(String(r.size || '').trim()) &&
    Number.isFinite(Number(r.price)) &&
    Number(r.price) > 0 &&
    Number(r.price) <= 50000
  ));

  const draftCat = String(draft.category || '').trim();
  const rawCat = String(rawPayload.category ?? rawPayload.product_type ?? '').trim();
  const targetCategory = allowedCategories.includes(draftCat)
    ? draftCat
    : (allowedCategories.includes(rawCat)
        ? rawCat
        : (EXPLICIT_CATEGORY_MAP[rawCat] || null));

  const draftSize = String(draft.size || '').trim();
  const rawSize = String(rawPayload.size || '').trim();
  const targetSize = allowedSizes.includes(draftSize)
    ? draftSize
    : (allowedSizes.includes(rawSize) ? rawSize : null);

  // 1. Price suggestions: strictly positive prices from comparable validated SQLite records
  const priceSuggestions = (() => {
    if (!targetCategory) {
      return {
        heading: 'Suggested prices',
        items: [],
        emptyMessage: 'Select a valid Category first so DataGuard can look up comparable validated product prices.'
      };
    }

    const sameCat = validCurated.filter((r) => String(r.category).trim() === targetCategory);
    if (sameCat.length === 0) {
      return {
        heading: 'Suggested prices',
        items: [],
        emptyMessage: `No validated ${targetCategory} records exist in Clean Catalogue yet. Enter the verified supplier price manually.`
      };
    }

    const priceMap = new Map();
    sameCat.forEach((r) => {
      const p = Number(Number(r.price).toFixed(2));
      const sameSizeMatch = Boolean(targetSize && String(r.size).trim() === targetSize);
      if (!priceMap.has(p)) {
        priceMap.set(p, {
          price: p,
          sameSizeCount: 0,
          totalCount: 0,
          sampleSameSize: null,
          sampleAny: null
        });
      }
      const entry = priceMap.get(p);
      entry.totalCount++;
      if (!entry.sampleAny) entry.sampleAny = r;
      if (sameSizeMatch) {
        entry.sameSizeCount++;
        if (!entry.sampleSameSize) entry.sampleSameSize = r;
      }
    });

    const ranked = Array.from(priceMap.values()).sort((a, b) => {
      if ((b.sameSizeCount > 0) !== (a.sameSizeCount > 0)) {
        return (b.sameSizeCount > 0 ? 1 : 0) - (a.sameSizeCount > 0 ? 1 : 0);
      }
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
      return a.price - b.price;
    }).slice(0, 5);

    return {
      heading: 'Suggested prices',
      items: ranked.map((entry) => {
        const rep = entry.sampleSameSize || entry.sampleAny;
        const sizeNote = entry.sameSizeCount > 0 && targetSize ? `, Size ${targetSize}` : (rep.size ? `, Size ${rep.size}` : '');
        const multiNote = entry.totalCount > 1 ? ` (${entry.totalCount} products, e.g. ${rep.product_id})` : ` ("${rep.product_name}", ${rep.product_id})`;
        return {
          value: String(entry.price),
          display: `₹${entry.price.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`,
          reason: `Observed in comparable ${targetCategory} product${sizeNote}${multiNote}`
        };
      }),
      emptyMessage: ''
    };
  })();

  // 2. Category suggestions: documented explicit mapping rules + observed valid catalogue categories
  const categorySuggestions = (() => {
    const items = [];
    const seen = new Set();

    if (rawCat && Object.prototype.hasOwnProperty.call(EXPLICIT_CATEGORY_MAP, rawCat)) {
      const mapped = EXPLICIT_CATEGORY_MAP[rawCat];
      seen.add(mapped);
      items.push({
        value: mapped,
        display: mapped,
        reason: `Explicit documented rule: "${rawCat}" -> "${mapped}" (confirm manually)`
      });
    }

    const counts = new Map();
    validCurated.forEach((r) => {
      const cat = String(r.category).trim();
      counts.set(cat, (counts.get(cat) || 0) + 1);
    });

    Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .forEach(([cat, cnt]) => {
        if (!seen.has(cat)) {
          seen.add(cat);
          items.push({
            value: cat,
            display: cat,
            reason: `Observed in ${cnt} validated Clean Catalogue product${cnt === 1 ? '' : 's'}`
          });
        }
      });

    if (validCurated.length > 0) {
      allowedCategories.forEach((cat) => {
        if (!seen.has(cat)) {
          seen.add(cat);
          const driftNote = rawCat && !allowedCategories.includes(rawCat)
            ? ` (no auto-mapping from "${rawCat}")`
            : '';
          items.push({
            value: cat,
            display: cat,
            reason: `Supported schema category — 0 validated products yet${driftNote}`
          });
        }
      });
    }

    return {
      heading: 'Suggested categories',
      items,
      emptyMessage: items.length === 0
        ? 'No validated category evidence in Clean Catalogue yet. Choose a supported category manually.'
        : ''
    };
  })();

  // 3. Size suggestions: standard sizes observed in valid products of the target category
  const sizeSuggestions = (() => {
    if (!targetCategory) {
      return {
        heading: 'Suggested sizes',
        items: [],
        emptyMessage: 'Select a valid Category first to see sizes observed in comparable validated products.'
      };
    }

    const sameCat = validCurated.filter((r) => String(r.category).trim() === targetCategory);
    if (sameCat.length === 0) {
      return {
        heading: 'Suggested sizes',
        items: [],
        emptyMessage: `No validated ${targetCategory} size history in Clean Catalogue yet. Select XS–XL manually.`
      };
    }

    const counts = new Map();
    const exampleBySize = new Map();
    sameCat.forEach((r) => {
      const sz = String(r.size).trim();
      counts.set(sz, (counts.get(sz) || 0) + 1);
      if (!exampleBySize.has(sz)) exampleBySize.set(sz, r);
    });

    const items = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || allowedSizes.indexOf(a[0]) - allowedSizes.indexOf(b[0]))
      .map(([sz, cnt]) => {
        const rep = exampleBySize.get(sz);
        return {
          value: sz,
          display: sz,
          reason: `Observed in ${cnt} comparable ${targetCategory} product${cnt === 1 ? '' : 's'} (e.g. ${rep.product_id})`
        };
      });

    return {
      heading: 'Suggested sizes',
      items,
      emptyMessage: ''
    };
  })();

  // 4. Colour suggestions: observed colours from comparable validated products
  const colorSuggestions = (() => {
    const pool = targetCategory
      ? validCurated.filter((r) => String(r.category).trim() === targetCategory)
      : validCurated;

    const effectivePool = pool.length > 0 ? pool : validCurated;
    if (effectivePool.length === 0) {
      return {
        heading: 'Suggested colours',
        items: [],
        emptyMessage: 'No validated colour records exist in Clean Catalogue yet. Enter colour manually.'
      };
    }

    const counts = new Map();
    const exampleByColor = new Map();
    effectivePool.forEach((r) => {
      const c = String(r.color || '').trim();
      if (!c) return;
      counts.set(c, (counts.get(c) || 0) + 1);
      if (!exampleByColor.has(c)) exampleByColor.set(c, r);
    });

    const items = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([col, cnt]) => {
        const scopeLabel = pool.length > 0 && targetCategory
          ? `comparable ${targetCategory} product${cnt === 1 ? '' : 's'}`
          : `validated Clean Catalogue product${cnt === 1 ? '' : 's'}`;
        return {
          value: col,
          display: col,
          reason: `Observed in ${cnt} ${scopeLabel} (e.g. ${exampleByColor.get(col).product_id})`
        };
      });

    return {
      heading: 'Suggested colours',
      items,
      emptyMessage: items.length === 0 ? 'No colour evidence available. Enter colour manually.' : ''
    };
  })();

  // 5. Currency suggestions: valid currencies supported by baseline schema & validated records
  const currencySuggestions = (() => {
    const curCounts = new Map();
    validCurated.forEach((r) => {
      const cur = String(r.currency || '').trim();
      if (allowedCurrencies.includes(cur)) {
        curCounts.set(cur, (curCounts.get(cur) || 0) + 1);
      }
    });
    const items = allowedCurrencies.map((cur) => {
      const cnt = curCounts.get(cur) || 0;
      return {
        value: cur,
        display: cur,
        reason: cnt > 0
          ? `Supported baseline currency (used in ${cnt} validated Clean Catalogue products)`
          : 'Supported baseline schema currency'
      };
    });
    return { heading: 'Suggested currency', items, emptyMessage: '' };
  })();

  // 6. Product ID suggestions: unused ID candidates only when resolving missing/duplicate ID
  const productIdSuggestions = (() => {
    const usedIds = new Set();
    validCurated.forEach((r) => usedIds.add(String(r.product_id || '').trim()));
    (Array.isArray(curatedRecords) ? curatedRecords : []).forEach((r) => {
      if (r && r.product_id) usedIds.add(String(r.product_id).trim());
    });
    (Array.isArray(quarantineRecords) ? quarantineRecords : []).forEach((q) => {
      if (q && q.record_id) usedIds.add(String(q.record_id).trim());
      if (q && q.raw_payload && q.raw_payload.product_id) usedIds.add(String(q.raw_payload.product_id).trim());
    });

    const rawId = String(rawPayload.product_id || '').trim();
    const isDuplicateIssue = issueType === 'DUPLICATE' || (rawId && usedIds.has(rawId));
    const currentDraftId = String(draft.product_id || '').trim();
    if (!isDuplicateIssue && currentDraftId && !usedIds.has(currentDraftId)) {
      return {
        heading: 'Suggested product IDs',
        items: [],
        emptyMessage: 'Current Product ID is unique.'
      };
    }

    if (!rawId && usedIds.size === 0) {
      return {
        heading: 'Suggested product IDs',
        items: [],
        emptyMessage: 'No existing product ID pattern found. Enter a unique Product ID manually.'
      };
    }

    const items = [];
    const prefixMatch = rawId.match(/^([A-Z]+-\d{4}-)(\d+)$/);
    const yearPrefix = prefixMatch ? prefixMatch[1] : 'CL-2026-';

    // Candidate 1: next unused numeric suffix following observed CL-YYYY-NNN IDs
    let maxNum = prefixMatch ? Number(prefixMatch[2]) : 200;
    usedIds.forEach((id) => {
      const m = id.match(/^CL-\d{4}-(\d+)$/);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    });
    let nextNum = maxNum + 1;
    let nextSeqId = `${yearPrefix}${nextNum}`;
    while (usedIds.has(nextSeqId)) {
      nextNum++;
      nextSeqId = `${yearPrefix}${nextNum}`;
    }
    items.push({
      value: nextSeqId,
      display: nextSeqId,
      reason: `Unused sequential ID candidate (not in Clean Catalogue or Quarantine; confirm before saving)`
    });

    // Candidate 2: explicit suffix derived from duplicate ID (if original duplicate ID exists)
    if (rawId) {
      let suffixN = 1;
      let altId = `${rawId}-R${suffixN}`;
      while (usedIds.has(altId)) {
        suffixN++;
        altId = `${rawId}-R${suffixN}`;
      }
      items.push({
        value: altId,
        display: altId,
        reason: `Unused derivative of "${rawId}" (preserves reference with unique suffix)`
      });
    }

    return {
      heading: 'Suggested unused IDs',
      items,
      emptyMessage: ''
    };
  })();

  // 7. Date suggestions: strictly valid YYYY-MM-DD evidence from raw row, same source, or Clean Catalogue
  const dateSuggestions = (() => {
    const items = [];
    const seen = new Set();

    const rawDate = String(rawPayload.updated_at || '').trim();
    if (isValidISODate(rawDate)) {
      seen.add(rawDate);
      items.push({
        value: rawDate,
        display: rawDate,
        reason: 'Valid ISO date from incoming supplier record'
      });
    }

    // Valid dates from same supplier source in Clean Catalogue or Quarantine
    const sameSourceCuratedDates = validCurated
      .filter((r) => sourceName && String(r.source_name || '').includes(sourceName.split(' (')[0]) && isValidISODate(r.updated_at))
      .map((r) => r.updated_at)
      .sort()
      .reverse();
    sameSourceCuratedDates.forEach((dt) => {
      if (!seen.has(dt) && items.length < 3) {
        seen.add(dt);
        items.push({
          value: dt,
          display: dt,
          reason: `Observed in validated records from "${sourceName.split(' (')[0]}"`
        });
      }
    });

    // Latest dates observed across validated Clean Catalogue
    const allCuratedDates = validCurated
      .map((r) => r.updated_at)
      .filter((dt) => isValidISODate(dt))
      .sort()
      .reverse();
    allCuratedDates.forEach((dt) => {
      if (!seen.has(dt) && items.length < 3) {
        seen.add(dt);
        items.push({
          value: dt,
          display: dt,
          reason: 'Latest observed updated_at date in Clean Catalogue'
        });
      }
    });

    return {
      heading: 'Suggested dates',
      items,
      emptyMessage: items.length === 0
        ? 'No valid historical YYYY-MM-DD date evidence available. Enter the verified date manually.'
        : ''
    };
  })();

  return {
    product_id: productIdSuggestions,
    category: categorySuggestions,
    size: sizeSuggestions,
    color: colorSuggestions,
    price: priceSuggestions,
    currency: currencySuggestions,
    updated_at: dateSuggestions
  };
}

module.exports = {
  ALLOWED_CATEGORIES,
  MAX_UPLOAD_BYTES,
  BASELINE_COLUMNS,
  CATEGORICAL_FIELDS,
  EXPLICIT_CATEGORY_MAP,
  parseCSV,
  parseDatasetSource,
  sanitizeUploadFilename,
  validateAndParseUploadedDataset,
  isValidISODate,
  parseCurrencyString,
  inferSchemaProfile,
  compareSchemas,
  buildSuggestedFix,
  generateCorrectionFieldSuggestions,
  evaluateAndCleanRecords,
  validateSingleCuratedRecord
};
