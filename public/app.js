(function () {
  const VIEW_BREADCRUMBS = {
    home: 'DataGuard / <strong>Home</strong>',
    import: 'DataGuard / <strong>Import Data</strong>',
    review: 'DataGuard / <strong>Review &amp; Fix</strong>',
    catalogue: 'DataGuard / <strong>Clean Catalogue</strong>',
    reports: 'DataGuard / <strong>Reports</strong>',
    'adv-schema': 'Advanced / <strong>File Format Check</strong>',
    'adv-distribution': 'Advanced / <strong>Data Changes</strong>',
    'adv-history': 'Advanced / <strong>Inspection History</strong>',
    'adv-quality': 'Advanced / <strong>Data Checks</strong>',
    'adv-raw-archive': 'Advanced / <strong>Original Uploads</strong>'
  };

  const FRIENDLY_SOURCES = {
    clothing_baseline: {
      title: 'Expected Format CSV',
      shortDesc: '15 clean products defining expected columns and values.',
      typeLabel: 'CSV'
    },
    clothing_weekly_update: {
      title: 'Weekly Update CSV',
      shortDesc: '16 products with missing prices, duplicates, and invalid entries.',
      typeLabel: 'CSV'
    },
    clothing_schema_drift: {
      title: 'Changed Format CSV',
      shortDesc: '8 records with renamed columns, missing sizes, and text prices.',
      typeLabel: 'CSV'
    },
    clothing_mock_api_response: {
      title: 'Supplier API JSON',
      shortDesc: '14 products with an extra warehouse column and 4 issues.',
      typeLabel: 'JSON'
    }
  };

  const ALLOWED_CATEGORIES = ['Shirts', 'Trousers', 'Jackets', 'Dresses', 'Knitwear', 'Shoes'];
  const ALLOWED_SIZES = ['XS', 'S', 'M', 'L', 'XL'];
  const BASELINE_COL_NAMES = ['product_id', 'product_name', 'category', 'size', 'color', 'price', 'currency', 'updated_at'];
  const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

  const state = {
    currentView: 'home',
    overview: null,
    sources: [],
    runs: [],
    selectedSourceKey: 'clothing_weekly_update',
    lastInspectedRun: null,
    lastMongoArchive: null,
    uploadedDraft: null,
    mongoSummary: null,
    mongoBatches: [],
    activeMongoBatchDetail: null,
    reviewFilterIssue: 'ALL',
    reviewFilterStatus: 'QUARANTINED',
    reviewFilterRunId: null,
    reviewFilterRunMeta: null,
    quarantineRecords: [],
    activeQuarantineItem: null,
    activeDrawerSuggestions: null,
    activeSuggestionField: null,
    activeSuggestionIndex: -1,
    validatedDraftPayload: null,
    allCuratedRecords: [],
    catalogueRecords: [],
    expandedGroup: {
      catalogue: null,
      review: null,
      approved: null
    },
    railExpanded: false,
    homeChartScope: 'ALL',
    selectedAdvSchemaRunId: null,
    userSelectedAdvSchemaRun: false,
    pendingConfirm: null,
    lastFocus: null
  };

  function getDisplayRunNumber(internalId) {
    if (internalId === null || internalId === undefined || internalId === '') return null;
    const targetId = Number(internalId);
    if (!Number.isFinite(targetId)) return null;
    const sortedDesc = [...(state.runs || [])].sort((a, b) => Number(b.id) - Number(a.id));
    const idx = sortedDesc.findIndex((r) => Number(r.id) === targetId);
    return idx >= 0 ? idx + 1 : targetId;
  }

  function fmtRunShort(id) {
    if (id === null || id === undefined || id === '') return '—';
    const n = getDisplayRunNumber(id);
    return n !== null ? `#${n}` : `#${id}`;
  }

  function fmtRunId(id) {
    if (id === null || id === undefined || id === '') return 'Unlinked';
    const n = getDisplayRunNumber(id);
    return n !== null ? `Inspection #${n}` : `Inspection #${id}`;
  }

  const STORAGE_KEY_REVIEW_RUN = 'dataguard.reviewFilterRunId';

  function formatRunSourceDisplay(run) {
    if (!run) return 'Unknown Source';
    const raw = String(run.source_name || '').trim();
    if (raw.startsWith('Uploaded: ')) {
      return raw.slice('Uploaded: '.length).trim();
    }
    const matched = (state.sources || []).find((s) => s.key === run.source_key);
    if (matched && matched.filename) return matched.filename;
    return FRIENDLY_SOURCES[run.source_key]?.title || raw;
  }

  function compareProductIdsNatural(aId, bId) {
    const aParts = String(aId ?? '').trim().split(/(\d+)/);
    const bParts = String(bId ?? '').trim().split(/(\d+)/);
    const len = Math.max(aParts.length, bParts.length);
    for (let i = 0; i < len; i++) {
      const ap = aParts[i] ?? '';
      const bp = bParts[i] ?? '';
      if (ap === bp) continue;
      const aNum = /^\d+$/.test(ap);
      const bNum = /^\d+$/.test(bp);
      if (aNum && bNum) {
        const diff = Number(ap) - Number(bp);
        if (diff !== 0) return diff;
        if (ap.length !== bp.length) return ap.length - bp.length;
      }
      const cmp = ap.localeCompare(bp, undefined, { sensitivity: 'base' });
      if (cmp !== 0) return cmp;
    }
    return 0;
  }

  function extractDatasetFilename(sourceText) {
    const raw = String(sourceText || '')
      .replace(/\s*\(Remediated\)\s*$/i, '')
      .replace(/^Uploaded:\s*/i, '')
      .trim();
    if (!raw) return null;
    if (/^(Manual Catalogue Entry|Unknown|Unknown Source|Custom Clothing Catalogue Batch)/i.test(raw)) {
      return null;
    }
    const fileMatch = raw.match(/\b([A-Za-z0-9._-]+\.(?:csv|json|tsv|xlsx|txt))\b/i);
    return fileMatch ? fileMatch[1] : null;
  }

  function buildDatasetGroups(records, getProductId, viewKey, forceExpand = false) {
    const runsById = new Map((state.runs || []).map((r) => [Number(r.id), r]));
    const sourcesByKey = new Map((state.sources || []).map((s) => [s.key, s]));
    const maxRunByFilename = new Map();

    (state.runs || []).forEach((r) => {
      const src = r.source_key ? sourcesByKey.get(r.source_key) : null;
      const fname = (src && src.filename) || extractDatasetFilename(r.source_name);
      if (fname) {
        const prev = maxRunByFilename.get(fname) || 0;
        if (Number(r.id) > prev) maxRunByFilename.set(fname, Number(r.id));
      }
    });

    const groupsMap = new Map();
    const openKey = state.expandedGroup[viewKey] ?? null;

    records.forEach((rec) => {
      const run = rec.run_id ? runsById.get(Number(rec.run_id)) : null;
      const matchedSrc = run && run.source_key ? sourcesByKey.get(run.source_key) : null;
      const filename = (matchedSrc && matchedSrc.filename)
        || extractDatasetFilename(rec.source_name)
        || (run ? extractDatasetFilename(run.source_name) : null);

      const key = filename || '__OTHER__';
      const label = filename || 'Other Products';
      const inferredRunOrder = Number(rec.run_id || 0)
        || (filename ? (maxRunByFilename.get(filename) || 0) : -1);

      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          key,
          label,
          maxRunOrder: key === '__OTHER__' ? -1 : inferredRunOrder,
          maxRowId: Number(rec.id || 0),
          items: []
        });
      }
      const grp = groupsMap.get(key);
      if (key !== '__OTHER__' && inferredRunOrder > grp.maxRunOrder) {
        grp.maxRunOrder = inferredRunOrder;
      }
      if (Number(rec.id || 0) > grp.maxRowId) {
        grp.maxRowId = Number(rec.id || 0);
      }
      grp.items.push(rec);
    });

    const groups = Array.from(groupsMap.values()).sort((a, b) => {
      if (a.key === '__OTHER__') return 1;
      if (b.key === '__OTHER__') return -1;
      if (b.maxRunOrder !== a.maxRunOrder) return b.maxRunOrder - a.maxRunOrder;
      if (b.maxRowId !== a.maxRowId) return b.maxRowId - a.maxRowId;
      return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
    });

    groups.forEach((grp) => {
      grp.items.sort((a, b) => {
        const cmp = compareProductIdsNatural(getProductId(a), getProductId(b));
        if (cmp !== 0) return cmp;
        const runDiff = Number(b.run_id || 0) - Number(a.run_id || 0);
        if (runDiff !== 0) return runDiff;
        return Number(a.row_number || a.id || 0) - Number(b.row_number || b.id || 0);
      });
      grp.collapsed = forceExpand ? false : (grp.key !== openKey);
    });

    return groups;
  }

  function renderDatasetGroupHeaderRow(group, colSpan) {
    return `
      <tr class="dataset-group-row ${group.collapsed ? 'is-collapsed' : ''}" data-group-key="${esc(group.key)}">
        <td colspan="${colSpan}">
          <button type="button" class="dataset-group-toggle" data-group-key="${esc(group.key)}" aria-expanded="${group.collapsed ? 'false' : 'true'}">
            <span class="dataset-group-inner">
              <svg class="group-chevron" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
              <span class="dataset-group-name mono">${esc(group.label)}</span>
              <span class="dataset-group-count tnum">${group.items.length}</span>
            </span>
          </button>
        </td>
      </tr>
    `;
  }

  function bindDatasetGroupToggles(tbody, viewKey) {
    tbody.querySelectorAll('.dataset-group-toggle').forEach((btn) => {
      btn.addEventListener('click', () => {
        const clickedKey = btn.dataset.groupKey;
        const currentOpen = state.expandedGroup[viewKey] ?? null;
        const nextOpen = currentOpen === clickedKey ? null : clickedKey;
        state.expandedGroup[viewKey] = nextOpen;

        tbody.querySelectorAll('tr.dataset-group-row').forEach((headerRow) => {
          const isOpen = headerRow.dataset.groupKey === nextOpen;
          headerRow.classList.toggle('is-collapsed', !isOpen);
          const toggleBtn = headerRow.querySelector('.dataset-group-toggle');
          if (toggleBtn) toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        });

        tbody.querySelectorAll('tr.product-row').forEach((row) => {
          row.classList.toggle('group-row-hidden', row.dataset.parentGroup !== nextOpen);
        });
      });
    });
  }

  function syncUrlState() {
    const sp = new URLSearchParams(window.location.search);
    sp.set('view', state.currentView || 'home');
    if (state.reviewFilterRunId) {
      sp.set('run_id', String(state.reviewFilterRunId));
      try { sessionStorage.setItem(STORAGE_KEY_REVIEW_RUN, String(state.reviewFilterRunId)); } catch { }
    } else {
      sp.delete('run_id');
      try { sessionStorage.removeItem(STORAGE_KEY_REVIEW_RUN); } catch { }
    }
    const qs = sp.toString();
    const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    try { window.history.replaceState(null, '', nextUrl); } catch { }
  }

  function setActiveReviewPill(status, issue) {
    document.querySelectorAll('#review-filter-pills .pill-btn').forEach((b) => {
      const isMatch = status === 'PROMOTED'
        ? b.dataset.status === 'PROMOTED'
        : (!b.dataset.status && (b.dataset.issue || 'ALL') === issue);
      b.classList.toggle('active', Boolean(isMatch));
    });
  }

  function openReviewForRun(runId) {
    const parsedId = Number(runId);
    state.reviewFilterRunId = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : null;
    state.reviewFilterStatus = 'QUARANTINED';
    state.reviewFilterIssue = 'ALL';
    setActiveReviewPill('QUARANTINED', 'ALL');
    switchView('review');
  }

  function clearReviewRunFilter() {
    state.reviewFilterRunId = null;
    state.reviewFilterRunMeta = null;
    state.reviewFilterStatus = 'QUARANTINED';
    state.reviewFilterIssue = 'ALL';
    setActiveReviewPill('QUARANTINED', 'ALL');
    syncUrlState();
    loadReviewList();
  }

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtNum(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '—';
    return num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function fmtTime(iso) {
    if (!iso) return 'Not yet inspected';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('en-IN', { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function showBanner(msg, type = 'info') {
    const b = document.getElementById('status-banner');
    b.className = `alert-banner ${type}`;
    b.setAttribute('role', type === 'error' ? 'alert' : 'status');
    document.getElementById('status-banner-text').textContent = msg;
    b.classList.remove('hidden');
  }

  function hideBanner() {
    document.getElementById('status-banner').classList.add('hidden');
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function setMobileSidebar(open) {
    const rail = document.getElementById('app-sidebar');
    rail.classList.toggle('open', open);
    document.getElementById('sidebar-scrim').classList.toggle('open', open);
    const btn = document.getElementById('btn-mobile-menu');
    if (btn) {
      const expanded = window.innerWidth <= 768 ? open : Boolean(state.railExpanded);
      btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  function setDesktopRailExpanded(expanded, returnFocus = false) {
    const rail = document.getElementById('app-sidebar');
    const btn = document.getElementById('btn-mobile-menu');
    state.railExpanded = Boolean(expanded);
    rail?.classList.toggle('expanded', state.railExpanded);
    if (btn && window.innerWidth > 768) {
      btn.setAttribute('aria-expanded', state.railExpanded ? 'true' : 'false');
    }
    if (!state.railExpanded && returnFocus && btn) {
      btn.focus();
    }
  }

  // ========================================================================
  // REUSABLE CUSTOM SMOKED-GLASS DROPDOWN COMPONENT
  // ========================================================================
  const customSelectMap = new Map();
  let activeCustomSelect = null;

  function ensureSelectPortal() {
    let portal = document.getElementById('dg-select-portal');
    if (!portal) {
      portal = document.createElement('div');
      portal.id = 'dg-select-portal';
      portal.className = 'dg-select-portal';
      document.body.appendChild(portal);
    }
    return portal;
  }

  function closeAllCustomSelects(restoreFocus = false) {
    if (!activeCustomSelect) return;
    const prev = activeCustomSelect;
    activeCustomSelect = null;
    prev.trigger.setAttribute('aria-expanded', 'false');
    prev.trigger.removeAttribute('aria-activedescendant');
    prev.menu.classList.remove('is-open');
    prev.menu.classList.add('is-closing');
    setTimeout(() => {
      try { prev.menu.remove(); } catch {}
    }, 170);
    if (restoreFocus && typeof prev.trigger.focus === 'function') {
      prev.trigger.focus();
    }
  }

  function syncCustomSelect(selectEl) {
    const entry = customSelectMap.get(selectEl);
    if (!entry) return;
    const { trigger, valEl } = entry;
    const opts = Array.from(selectEl.options || []);
    const selectedOpt = opts.find((o) => o.value === selectEl.value) || opts[selectEl.selectedIndex] || opts[0];
    const displayTxt = selectedOpt ? selectedOpt.textContent.trim() : 'Select…';
    const isPlaceholder = Boolean(selectedOpt && selectedOpt.value === '');

    valEl.textContent = displayTxt;
    valEl.classList.toggle('is-placeholder', isPlaceholder);
    trigger.disabled = Boolean(selectEl.disabled);
    trigger.classList.toggle('field-unresolved', selectEl.classList.contains('field-unresolved'));
  }

  function syncAllCustomSelects() {
    customSelectMap.forEach((_, selectEl) => syncCustomSelect(selectEl));
  }

  function openCustomSelect(selectEl) {
    const entry = customSelectMap.get(selectEl);
    if (!entry || selectEl.disabled) return;
    if (activeCustomSelect && activeCustomSelect.selectEl === selectEl) {
      closeAllCustomSelects(false);
      return;
    }

    closeAllCustomSelects(false);
    hideAllChartTooltips();
    closeSuggestionPopover();

    const portal = ensureSelectPortal();
    // Clean any lingering closing menus synchronously before opening
    portal.querySelectorAll('.dg-select-menu').forEach((m) => m.remove());

    const opts = Array.from(selectEl.options || []);
    if (!opts.length) return;

    const menuId = `dg-listbox-${selectEl.id || Math.random().toString(36).slice(2, 8)}`;
    const menu = document.createElement('div');
    menu.className = 'dg-select-menu';
    menu.id = menuId;
    menu.setAttribute('role', 'listbox');
    const ariaLbl = selectEl.getAttribute('aria-label')
      || entry.trigger.getAttribute('aria-label')
      || 'Options';
    menu.setAttribute('aria-label', ariaLbl);

    menu.innerHTML = opts.map((opt, idx) => {
      const isSelected = opt.value === selectEl.value;
      const optId = `${menuId}-opt-${idx}`;
      return `
        <button type="button"
                class="dg-select-option${isSelected ? ' is-selected' : ''}"
                id="${esc(optId)}"
                role="option"
                data-idx="${idx}"
                data-value="${esc(opt.value)}"
                aria-selected="${isSelected ? 'true' : 'false'}"
                ${opt.disabled ? 'disabled' : ''}>
          <span class="dg-opt-label">${esc(opt.textContent.trim())}</span>
          <svg class="dg-opt-check" viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
        </button>
      `;
    }).join('');

    portal.appendChild(menu);

    const optBtns = Array.from(menu.querySelectorAll('.dg-select-option'));
    let activeIdx = opts.findIndex((o) => o.value === selectEl.value && !o.disabled);
    if (activeIdx < 0) activeIdx = opts.findIndex((o) => !o.disabled);

    const highlightIndex = (idx) => {
      if (!optBtns.length) return;
      const clamped = ((idx % optBtns.length) + optBtns.length) % optBtns.length;
      activeIdx = clamped;
      optBtns.forEach((b, i) => {
        b.classList.toggle('is-active', i === clamped);
      });
      const actEl = optBtns[clamped];
      if (actEl) {
        entry.trigger.setAttribute('aria-activedescendant', actEl.id);
        actEl.scrollIntoView({ block: 'nearest' });
      }
      if (activeCustomSelect && activeCustomSelect.menu === menu) {
        activeCustomSelect.activeIndex = clamped;
      }
    };

    const commitSelection = (idx) => {
      const chosen = optBtns[idx];
      if (!chosen || chosen.disabled) return;
      const newVal = chosen.dataset.value;
      const changed = selectEl.value !== newVal;
      selectEl.value = newVal;
      syncCustomSelect(selectEl);
      closeAllCustomSelects(true);
      if (changed) {
        selectEl.dispatchEvent(new Event('input', { bubbles: true }));
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };

    // Position portal menu neatly inside viewport bounds without clipping
    const rect = entry.trigger.getBoundingClientRect();
    const viewportMaxW = Math.max(120, window.innerWidth - 16);
    const rawMinW = Math.max(Math.round(rect.width), selectEl.classList.contains('glass-select-sm') ? 168 : Math.round(rect.width));
    const minW = Math.min(viewportMaxW, rawMinW);
    const maxW = Math.min(viewportMaxW, Math.max(minW, 380));
    menu.style.minWidth = `${minW}px`;
    menu.style.maxWidth = `${maxW}px`;

    const menuW = Math.min(maxW, Math.max(minW, menu.offsetWidth));
    const menuH = Math.min(264, menu.scrollHeight + 10);
    menu.style.maxHeight = '264px';

    let left = rect.left;
    if (left + menuW > window.innerWidth - 8) {
      left = Math.max(8, rect.right - menuW);
    }
    left = Math.max(8, Math.min(window.innerWidth - menuW - 8, left));

    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < Math.min(menuH, 160) && spaceAbove > spaceBelow;
    const top = openUp
      ? Math.max(8, rect.top - 6 - Math.min(menuH, spaceAbove))
      : Math.min(window.innerHeight - Math.min(menuH, 140) - 8, rect.bottom + 6);

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.classList.toggle('is-drop-up', openUp);

    entry.trigger.setAttribute('aria-controls', menuId);
    entry.trigger.setAttribute('aria-expanded', 'true');
    if (document.activeElement !== entry.trigger) {
      entry.trigger.focus({ preventScroll: true });
    }

    activeCustomSelect = {
      selectEl,
      trigger: entry.trigger,
      menu,
      optBtns,
      activeIndex: activeIdx >= 0 ? activeIdx : 0,
      highlightIndex,
      commitSelection
    };

    highlightIndex(activeIdx >= 0 ? activeIdx : 0);

    optBtns.forEach((btn, idx) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('mouseenter', () => highlightIndex(idx));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        commitSelection(idx);
      });
    });

    requestAnimationFrame(() => {
      menu.classList.add('is-open');
    });
  }

  function initCustomSelect(selectEl) {
    if (!selectEl || customSelectMap.has(selectEl)) return;

    const wrap = document.createElement('div');
    wrap.className = 'dg-select-wrap';
    if (selectEl.classList.contains('glass-select-sm')) wrap.classList.add('dg-select-sm');
    if (selectEl.id === 'adv-schema-select') wrap.classList.add('dg-select-schema');
    if (selectEl.id === 'mongo-archive-prepared-select') wrap.classList.add('dg-select-archive');
    if (selectEl.id === 'catalogue-filter-category') wrap.classList.add('dg-select-cat-filter');

    const parent = selectEl.parentNode;
    if (selectEl.style.maxWidth) {
      wrap.style.maxWidth = selectEl.style.maxWidth;
      selectEl.style.maxWidth = '';
    }
    if (selectEl.style.width) {
      wrap.style.width = selectEl.style.width;
      selectEl.style.width = '';
    }

    parent.insertBefore(wrap, selectEl);
    wrap.appendChild(selectEl);

    selectEl.classList.add('dg-native-select');
    selectEl.setAttribute('tabindex', '-1');
    selectEl.setAttribute('aria-hidden', 'true');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'dg-select-trigger';
    if (selectEl.classList.contains('glass-select-sm')) trigger.classList.add('glass-select-sm');
    trigger.id = `${selectEl.id || `select-${customSelectMap.size}`}-trigger`;
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');

    const labelEl = selectEl.id ? document.querySelector(`label[for="${selectEl.id}"]`) : null;
    if (labelEl) {
      if (!labelEl.id) labelEl.id = `${selectEl.id}-label`;
      trigger.setAttribute('aria-labelledby', `${labelEl.id} ${trigger.id}`);
    } else if (selectEl.getAttribute('aria-label')) {
      trigger.setAttribute('aria-label', selectEl.getAttribute('aria-label'));
    }

    const valSpan = document.createElement('span');
    valSpan.className = 'dg-select-value';
    trigger.appendChild(valSpan);
    trigger.insertAdjacentHTML('beforeend', '<svg class="dg-select-chevron" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>');
    wrap.appendChild(trigger);

    // Override instance .value setter so programmatic writes auto-sync the glass trigger UI
    const protoDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (protoDesc && protoDesc.get && protoDesc.set) {
      Object.defineProperty(selectEl, 'value', {
        configurable: true,
        get() { return protoDesc.get.call(this); },
        set(v) {
          protoDesc.set.call(this, v);
          syncCustomSelect(this);
        }
      });
    }
    selectEl.focus = () => trigger.focus();

    const observer = new MutationObserver(() => syncCustomSelect(selectEl));
    observer.observe(selectEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'disabled']
    });

    selectEl.addEventListener('change', () => syncCustomSelect(selectEl));

    trigger.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openCustomSelect(selectEl);
    });

    trigger.addEventListener('keydown', (e) => {
      const isThisOpen = activeCustomSelect && activeCustomSelect.selectEl === selectEl;
      if (!isThisOpen) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openCustomSelect(selectEl);
        }
        return;
      }

      const moveIdx = (delta) => {
        const len = activeCustomSelect.optBtns.length;
        let next = activeCustomSelect.activeIndex;
        for (let step = 0; step < len; step++) {
          next = (next + delta + len) % len;
          if (!activeCustomSelect.optBtns[next].disabled) break;
        }
        activeCustomSelect.highlightIndex(next);
      };

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveIdx(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveIdx(-1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        const firstIdx = activeCustomSelect.optBtns.findIndex((b) => !b.disabled);
        if (firstIdx >= 0) activeCustomSelect.highlightIndex(firstIdx);
      } else if (e.key === 'End') {
        e.preventDefault();
        for (let i = activeCustomSelect.optBtns.length - 1; i >= 0; i--) {
          if (!activeCustomSelect.optBtns[i].disabled) {
            activeCustomSelect.highlightIndex(i);
            break;
          }
        }
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activeCustomSelect.commitSelection(activeCustomSelect.activeIndex);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAllCustomSelects(true);
      } else if (e.key === 'Tab') {
        closeAllCustomSelects(false);
      }
    });

    customSelectMap.set(selectEl, { wrap, trigger, valEl: valSpan, observer });
    syncCustomSelect(selectEl);
  }

  function initAllCustomSelects() {
    ensureSelectPortal();
    document.querySelectorAll('select.select').forEach((sel) => initCustomSelect(sel));
  }

  function hideAllChartTooltips() {
    document.querySelectorAll('.home-chart-node, .adv-line-node').forEach((n) => n.classList.remove('is-focused'));
    document.getElementById('home-chart-tooltip')?.classList.add('hidden');
    document.getElementById('adv-runs-tooltip')?.classList.add('hidden');
  }

  /**
   * Bind hover/focus/click tooltip lifecycle on chart nodes without pinning after click.
   */
  function bindSplineTooltip({ wrap, tip, nodeSelector, payloads, minBottomPad = 24 }) {
    if (!wrap || !tip) return;
    const nodes = wrap.querySelectorAll(nodeSelector);
    let pointerDownActive = false;

    const hide = () => {
      nodes.forEach((n) => n.classList.remove('is-focused'));
      tip.classList.add('hidden');
    };

    const show = (idx) => {
      const info = payloads[Number(idx)];
      if (!info) return;
      nodes.forEach((n, ni) => n.classList.toggle('is-focused', ni === Number(idx)));
      tip.innerHTML = info.html;
      tip.classList.remove('hidden');
      const wrapW = wrap.clientWidth || 360;
      const maxTipW = Math.min(265, Math.max(160, wrapW - 12));
      tip.style.maxWidth = `${maxTipW}px`;
      const tipW = tip.offsetWidth || maxTipW;
      const rawLeft = info.cxRatio * wrapW - tipW / 2;
      const clampedLeft = Math.max(6, Math.min(wrapW - tipW - 6, rawLeft));
      const wrapH = wrap.clientHeight || 180;
      const tipH = tip.offsetHeight || 56;
      const rawTop = Math.round(info.cyRatio * wrapH - tipH - 12);
      const clampedTop = Math.max(4, Math.min(wrapH - tipH - minBottomPad, rawTop));
      tip.style.left = `${Math.round(clampedLeft)}px`;
      tip.style.top = `${clampedTop}px`;
    };

    wrap.addEventListener('mouseleave', hide);
    nodes.forEach((g) => {
      const idx = g.dataset.idx !== undefined ? g.dataset.idx : g.getAttribute('data-bar-idx');
      const rId = g.getAttribute('data-run-id');
      g.addEventListener('pointerdown', () => {
        pointerDownActive = true;
        hide();
      });
      g.addEventListener('mouseenter', () => show(idx));
      g.addEventListener('mouseleave', () => {
        pointerDownActive = false;
        hide();
      });
      g.addEventListener('focusin', () => {
        if (pointerDownActive) return;
        show(idx);
      });
      g.addEventListener('focusout', hide);
      g.addEventListener('click', () => {
        pointerDownActive = false;
        hide();
        if (typeof g.blur === 'function') g.blur();
        openReviewForRun(rId);
      });
    });
  }

  function switchView(view, opts = {}) {
    closeAllCustomSelects(false);
    hideAllChartTooltips();
    state.currentView = view;
    setMobileSidebar(false);

    document.querySelectorAll('.nav-btn').forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    document.querySelectorAll('.view-section').forEach((sec) => {
      sec.classList.toggle('hidden', sec.id !== `view-${view}`);
    });

    document.getElementById('topbar-breadcrumb').innerHTML = VIEW_BREADCRUMBS[view] || 'DataGuard';
    syncUrlState();
    if (!opts.preserveScroll && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }

    if (view === 'import') renderImportPage();
    if (view === 'review') loadReviewList();
    if (view === 'catalogue') loadCatalogue();
    if (view === 'reports') renderReports();
    if (view === 'adv-schema') renderAdvSchema();
    if (view === 'adv-distribution') renderAdvDistribution();
    if (view === 'adv-history') renderAdvHistory();
    if (view === 'adv-quality') renderAdvQuality();
    if (view === 'adv-raw-archive') loadAdvRawArchive();
  }

  function fmtSchemaLabel(status) {
    if (status === 'COMPATIBLE') return 'Expected Format';
    if (status === 'INCOMPATIBLE_DRIFT') return 'Format Changed';
    if (status === 'DRIFT_WARNING') return 'Format Warning';
    return status || 'Unknown';
  }

  function fmtSchemaBadge(status) {
    const cls = status === 'COMPATIBLE'
      ? 'badge-ok'
      : (status === 'INCOMPATIBLE_DRIFT' ? 'badge-err' : 'badge-warn');
    return `<span class="badge ${cls}">${esc(fmtSchemaLabel(status))}</span>`;
  }

  function plainRunDecision(run) {
    if (!run) return 'Waiting for file';
    if (run.schema_status === 'INCOMPATIBLE_DRIFT') {
      return 'File format changed. Records were held for review.';
    }
    if (run.require_manual_approval) {
      const ready = run.valid_ready_count ?? 0;
      const flagged = (run.missing_count || 0) + (run.duplicate_count || 0) + (run.invalid_count || 0) + (run.schema_quarantined_count || 0);
      return `Checked ${run.total_records} row(s): ${ready} waiting for approval, ${flagged} need fixing.`;
    }
    if (run.quarantined_total > 0) {
      return `${run.quarantined_total} item(s) need review before saving.`;
    }
    return `All ${run.valid_combined} products passed and were saved.`;
  }

  function plainShortStatus(run) {
    if (!run) return 'No inspections yet';
    const unresolved = run.current_unresolved_count ?? run.quarantined_total ?? 0;
    if (unresolved === 0) {
      if (run.schema_status === 'INCOMPATIBLE_DRIFT') return 'All reviewed · Format changed';
      if (run.quarantined_total > 0) return 'All reviewed';
      return 'All checks passed';
    }
    if (run.schema_status === 'INCOMPATIBLE_DRIFT') return 'Format changed · Needs review';
    if (run.require_manual_approval) return 'Waiting for approval';
    return 'Needs review';
  }

  function plainIssueSentence(q) {
    const raw = q.raw_payload || {};
    if (q.issue_type === 'PENDING_APPROVAL') {
      return 'All checks passed. Review details and approve.';
    }
    if (q.issue_type === 'MISSING_VALUE') {
      if (raw.price === null || raw.price === undefined || raw.price === '') {
        return 'Price is missing.';
      }
      return `Missing information (${q.issue_summary}).`;
    }
    if (q.issue_type === 'DUPLICATE') {
      return 'Duplicate product ID — already exists.';
    }
    if (q.issue_type === 'INVALID_ENTRY') {
      const msgs = [];
      if (raw.size && !ALLOWED_SIZES.includes(String(raw.size).trim())) {
        msgs.push('Size must be XS, S, M, L, or XL.');
      }
      if (Number(raw.price) <= 0) {
        msgs.push('Price must be greater than zero.');
      }
      return msgs.length > 0 ? msgs.join(' ') : q.issue_summary;
    }
    if (q.issue_type === 'CATEGORY_DRIFT') {
      return 'Unknown category. Select one below.';
    }
    // SCHEMA_DRIFT
    const notes = ['Format changed (missing size column, text price).'];
    const rawCat = String(raw.product_type || raw.category || '').trim();
    if (rawCat && !ALLOWED_CATEGORIES.includes(rawCat) && rawCat !== 'Outerwear') {
      notes.push(`Unknown category "${rawCat}". Select a valid category.`);
    }
    notes.push('Select a size before approving.');
    return notes.join(' ');
  }

  function plainIssueBadge(issueType) {
    if (issueType === 'PENDING_APPROVAL') return '<span class="badge badge-ok">Waiting for Approval</span>';
    if (issueType === 'MISSING_VALUE') return '<span class="badge badge-err">Missing Price</span>';
    if (issueType === 'DUPLICATE') return '<span class="badge badge-warn">Duplicate ID</span>';
    if (issueType === 'INVALID_ENTRY') return '<span class="badge badge-err">Invalid Entry</span>';
    if (issueType === 'CATEGORY_DRIFT') return '<span class="badge badge-warn">Unknown Category</span>';
    if (issueType === 'SCHEMA_DRIFT') return '<span class="badge badge-err">Format Changed</span>';
    return `<span class="badge badge-neutral">${esc(issueType)}</span>`;
  }

  function updateSidebarDatabaseStatus(sqliteStatus, mongoStatus) {
    const mongoDot = document.getElementById('sidebar-mongo-dot');
    const mongoState = document.getElementById('sidebar-mongo-state');
    const mongoWrap = document.getElementById('sidebar-mongo-status');
    const sqliteDot = document.getElementById('sidebar-sqlite-dot');
    const sqliteState = document.getElementById('sidebar-sqlite-state');

    if (mongoStatus) {
      const mOk = Boolean(mongoStatus.connected);
      mongoDot.className = mOk ? 'status-dot' : 'status-dot warn';
      mongoState.className = mOk ? 'db-status-state ok' : 'db-status-state warn';
      mongoState.textContent = mOk ? 'Connected' : 'Disconnected';
      mongoWrap.title = mOk
        ? `MongoDB Atlas connected (${mongoStatus.target} · DB: ${mongoStatus.database_name})`
        : (mongoStatus.setup_hint || 'MongoDB Atlas disconnected');
    }

    if (sqliteStatus) {
      const sOk = Boolean(sqliteStatus.connected);
      sqliteDot.className = sOk ? 'status-dot' : 'status-dot err';
      sqliteState.className = sOk ? 'db-status-state ok' : 'db-status-state err';
      sqliteState.textContent = sOk ? 'Connected' : 'Unavailable';
    }
  }

  async function refreshAll() {
    try {
      const [overview, sourcesData, mongoRes, allCuratedRes] = await Promise.all([
        api('/api/overview'),
        api('/api/sources'),
        api('/api/mongo/status').catch((err) => ({ mongo: { connected: false, state: 'disconnected', database_name: 'dataguard_raw', target: 'MongoDB Atlas', last_error: err.message } })),
        api('/api/records')
      ]);
      state.overview = overview;
      state.runs = [...(overview.recent_runs || [])].sort((a, b) => Number(b.id) - Number(a.id));
      state.sources = sourcesData.sources || [];
      state.mongoSummary = mongoRes.mongo || null;
      state.allCuratedRecords = allCuratedRes.records || [];

      updateSidebarDatabaseStatus(overview.sqlite_status, state.mongoSummary);

      // Default Schema Comparison to the LATEST persisted run unless user intentionally chose an older run
      if (!state.userSelectedAdvSchemaRun || !state.runs.some((r) => r.id === Number(state.selectedAdvSchemaRunId))) {
        state.selectedAdvSchemaRunId = state.runs[0]?.id || null;
      }

      document.getElementById('badge-review-count').textContent = overview.kpis.active_quarantine_count;
      document.getElementById('badge-catalogue-count').textContent = overview.kpis.curated_record_count;

      renderHome();
      renderImportPage();
      renderReports();
      renderAdvSchema();
      renderAdvDistribution();
      renderAdvHistory();
      renderAdvQuality();

      await Promise.all([loadReviewList(), loadCatalogue()]);
    } catch (err) {
      updateSidebarDatabaseStatus({ connected: false }, state.mongoSummary);
      showBanner(`Unable to load DataGuard data: ${err.message}`, 'error');
    }
  }

  // ========================================================================
  // 1. HOME PAGE
  // ========================================================================
  function buildSmoothSplinePath(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  }

  function renderHomeTrendChart(allSeries) {
    const box = document.getElementById('home-chart-canvas');
    if (!box) return;
    const series = state.homeChartScope === 'RECENT5'
      ? allSeries.slice(-5)
      : allSeries;

    if (!series.length) {
      box.innerHTML = '<div class="empty-state" style="padding:36px 16px;"><h4>No inspection trend yet</h4><p>Import a file to populate live data changes.</p></div>';
      return;
    }

    const w = 620, h = 172, pL = 32, pR = 18, pT = 16, pB = 24;
    const plotW = w - pL - pR;
    const plotH = h - pT - pB;
    const maxV = Math.max(20, Math.ceil(Math.max(...series.map((s) => Number(s.total_records || 0))) / 5) * 5);
    const stepX = series.length > 1 ? plotW / (series.length - 1) : plotW / 2;
    const xAt = (idx) => (series.length === 1 ? pL + plotW / 2 : pL + idx * stepX);
    const yAt = (val) => pT + plotH - (Number(val || 0) / maxV) * plotH;
    const runsById = new Map((state.runs || []).map((r) => [Number(r.id), r]));

    const receivedPts = series.map((r, i) => ({ x: xAt(i), y: yAt(r.total_records) }));
    const validPts = series.map((r, i) => ({ x: xAt(i), y: yAt(r.valid_combined) }));
    const heldPts = series.map((r, i) => ({ x: xAt(i), y: yAt(r.quarantined_total) }));

    const receivedD = buildSmoothSplinePath(receivedPts);
    const validD = buildSmoothSplinePath(validPts);
    const heldD = buildSmoothSplinePath(heldPts);
    const areaD = receivedPts.length > 1
      ? `${receivedD} L ${receivedPts[receivedPts.length - 1].x.toFixed(1)} ${(pT + plotH).toFixed(1)} L ${receivedPts[0].x.toFixed(1)} ${(pT + plotH).toFixed(1)} Z`
      : '';

    let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" class="chart-svg-responsive home-spline-svg" role="img" aria-label="Inspection records trend chart">`;
    svg += `
      <defs>
        <linearGradient id="homeAmberGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#F08A24" stop-opacity="0.34" />
          <stop offset="100%" stop-color="#F08A24" stop-opacity="0.01" />
        </linearGradient>
      </defs>
    `;

    [0, 5, 10, 15, maxV].filter((v, i, a) => a.indexOf(v) === i && v <= maxV).forEach((g) => {
      const y = yAt(g);
      svg += `<line x1="${pL}" y1="${y}" x2="${w - pR}" y2="${y}" stroke="rgba(255,255,255,0.08)" />`;
      svg += `<text x="${pL - 8}" y="${y + 4}" text-anchor="end" font-size="10" fill="rgba(247,245,242,0.52)" font-family="JetBrains Mono, monospace">${g}</text>`;
    });

    const tooltips = [];
    series.forEach((run, i) => {
      const cx = xAt(i);
      const compact = run.id ? fmtRunShort(run.id) : String(run.short_label || '');
      const runObj = runsById.get(Number(run.id));
      const srcName = runObj ? formatRunSourceDisplay(runObj) : (run.label || '');
      svg += `<line x1="${cx}" y1="${pT}" x2="${cx}" y2="${pT + plotH}" stroke="rgba(255,255,255,0.07)" stroke-dasharray="3 4" />`;
      svg += `<text x="${cx}" y="${h - 8}" text-anchor="middle" font-size="10.5" font-weight="500" fill="rgba(247,245,242,0.68)" font-family="JetBrains Mono, monospace">${esc(compact)}</text>`;
      tooltips.push({
        idx: i,
        runId: run.id,
        cxRatio: cx / w,
        cyRatio: Math.max(0.14, Math.min(0.75, receivedPts[i].y / h)),
        label: fmtRunId(run.id),
        source: srcName,
        received: run.total_records,
        valid: run.valid_combined,
        held: run.quarantined_total,
        html: `
          <div class="hct-top"><span class="legend-dot amber-dot"></span><strong>${esc(fmtRunId(run.id))}</strong> · ${run.total_records} rows</div>
          <div class="hct-src">${esc(srcName)}</div>
          <div class="hct-sub mono">${run.valid_combined} valid · ${run.quarantined_total} held</div>
        `
      });
    });

    if (areaD) svg += `<path d="${areaD}" fill="url(#homeAmberGrad)" class="chart-area-reveal" />`;
    svg += `<path d="${heldD}" fill="none" stroke="#F87171" stroke-width="1.6" stroke-dasharray="4 3" opacity="0.82" />`;
    svg += `<path d="${validD}" fill="none" stroke="#2DD4BF" stroke-width="2.2" stroke-linecap="round" class="chart-line-reveal" />`;
    svg += `<path d="${receivedD}" fill="none" stroke="#F08A24" stroke-width="2.75" stroke-linecap="round" class="chart-line-reveal" />`;

    series.forEach((run, i) => {
      const rp = receivedPts[i];
      const vp = validPts[i];
      const tipInfo = tooltips[i];
      const ariaTxt = `${tipInfo.label} (${tipInfo.source}): ${tipInfo.received} received, ${tipInfo.valid} valid, ${tipInfo.held} held`;
      svg += `<g class="home-chart-node" data-idx="${i}" data-run-id="${run.id}" tabindex="0" role="button" aria-label="${esc(ariaTxt)}">`;
      svg += `<circle cx="${vp.x}" cy="${vp.y}" r="3.5" fill="#2DD4BF" stroke="rgba(20,21,24,0.85)" stroke-width="1.5" />`;
      svg += `<circle cx="${rp.x}" cy="${rp.y}" r="4.5" fill="#F08A24" stroke="#FFFFFF" stroke-width="1.6" class="node-amber-dot" />`;
      svg += `<rect x="${rp.x - Math.max(14, stepX / 2)}" y="${pT - 6}" width="${Math.max(28, stepX)}" height="${plotH + 24}" fill="transparent" />`;
      svg += '</g>';
    });
    svg += '</svg>';

    box.innerHTML = `<div class="chart-canvas-wrap">${svg}<div id="home-chart-tooltip" class="chart-tooltip home-chart-tooltip hidden" role="status" aria-live="polite"></div></div>`;

    bindSplineTooltip({
      wrap: box.querySelector('.chart-canvas-wrap'),
      tip: box.querySelector('#home-chart-tooltip'),
      nodeSelector: '.home-chart-node',
      payloads: tooltips,
      minBottomPad: 28
    });
  }

  function renderHome() {
    if (!state.overview) return;
    const { kpis, charts } = state.overview;
    const latestRun = state.runs[0] || null;

    document.getElementById('home-catalogue-count').textContent = fmtNum(kpis.curated_record_count);
    document.getElementById('home-attention-count').textContent = fmtNum(kpis.active_quarantine_count);
    document.getElementById('home-attention-sub').textContent = kpis.active_quarantine_count > 0
      ? 'Across all imports'
      : 'All reviewed';

    const inspCountEl = document.getElementById('home-inspections-count');
    const inspSubEl = document.getElementById('home-inspections-sub');
    if (inspCountEl) inspCountEl.textContent = fmtNum(state.runs.length);
    if (inspSubEl) inspSubEl.textContent = latestRun ? `Latest: ${fmtRunId(latestRun.id)}` : 'Files checked';

    // Sync Mongo summary sublabel & right-panel archive metadata cleanly
    const mongoSubEl = document.getElementById('home-mongo-sub');
    const archiveSummaryEl = document.getElementById('home-archive-summary');
    if (state.mongoSummary?.connected) {
      if (mongoSubEl) mongoSubEl.textContent = `${fmtNum(state.mongoSummary.total_batches)} files · ${fmtNum(state.mongoSummary.total_raw_records)} rows`;
      if (archiveSummaryEl) archiveSummaryEl.textContent = `${fmtNum(state.mongoSummary.total_batches)} archived`;
    } else {
      if (mongoSubEl) mongoSubEl.textContent = 'Original uploads';
      if (archiveSummaryEl) archiveSummaryEl.textContent = `${state.runs.length} total`;
    }

    // Featured Latest Inspection Card
    const latestBadgeEl = document.getElementById('home-latest-run-badge');
    if (latestBadgeEl) latestBadgeEl.textContent = latestRun ? fmtRunId(latestRun.id) : 'None';
    document.getElementById('home-last-source').textContent = latestRun
      ? formatRunSourceDisplay(latestRun)
      : 'No files imported yet';
    document.getElementById('home-last-status').textContent = latestRun
      ? `${plainShortStatus(latestRun)} · ${latestRun.total_records} rows`
      : 'Waiting for import';
    const latestDetailsBtn = document.getElementById('btn-home-latest-details');
    if (latestDetailsBtn) {
      latestDetailsBtn.disabled = !latestRun;
      latestDetailsBtn.onclick = () => { if (latestRun) openReviewForRun(latestRun.id); };
    }

    // Chart + Bottom Split Metrics
    renderHomeTrendChart(charts?.runs_volume_and_quality || []);

    const activeTotal = Number(kpis.curated_record_count || 0) + Number(kpis.active_quarantine_count || 0);
    const cleanPct = activeTotal > 0 ? Math.round((Number(kpis.curated_record_count || 0) / activeTotal) * 100) : 0;
    const latestApproved = latestRun ? (latestRun.current_approved_count ?? latestRun.valid_combined ?? 0) : 0;
    const resolvedPct = latestRun && latestRun.total_records > 0
      ? Math.min(100, Math.round((latestApproved / latestRun.total_records) * 100))
      : 0;

    const cleanPctEl = document.getElementById('home-clean-pct');
    const cleanBarEl = document.getElementById('home-clean-bar');
    const resPctEl = document.getElementById('home-resolved-pct');
    const resBarEl = document.getElementById('home-resolved-bar');
    if (cleanPctEl) cleanPctEl.textContent = `${cleanPct}%`;
    if (cleanBarEl) cleanBarEl.style.width = `${cleanPct}%`;
    if (resPctEl) resPctEl.textContent = `${resolvedPct}%`;
    if (resBarEl) resBarEl.style.width = `${resolvedPct}%`;

    const totalReceived = state.runs.reduce((acc, r) => acc + Number(r.total_records || 0), 0);
    const recTotalEl = document.getElementById('home-total-received');
    const ratioChipEl = document.getElementById('home-latest-ratio');
    const miniBarsEl = document.getElementById('home-mini-bars');
    if (recTotalEl) recTotalEl.textContent = fmtNum(totalReceived);
    if (ratioChipEl) ratioChipEl.textContent = `${fmtNum(kpis.curated_record_count)} clean`;
    if (miniBarsEl) {
      const lastFour = [...state.runs].slice(0, 4).reverse();
      const maxMini = Math.max(1, ...lastFour.map((r) => Number(r.total_records || 0)));
      miniBarsEl.innerHTML = lastFour.map((r) => {
        const pct = Math.max(18, Math.round((Number(r.total_records || 0) / maxMini) * 100));
        return `
          <button type="button" class="mini-bar-col" data-run-id="${r.id}" title="${esc(fmtRunId(r.id))}: ${r.total_records} records">
            <span class="mini-bar-track"><span class="mini-bar-fill" style="height:${pct}%;"></span></span>
            <span class="mini-bar-lbl mono">${esc(fmtRunShort(r.id))}</span>
          </button>
        `;
      }).join('') || '<span class="mono" style="color:var(--text-muted); font-size:11px;">No data</span>';
      miniBarsEl.querySelectorAll('.mini-bar-col').forEach((b) => {
        b.addEventListener('click', () => openReviewForRun(b.dataset.runId));
      });
    }

    // Recent inspections list (latest 3 inspections on Home; full list remains in Inspection History)
    const list = document.getElementById('home-activity-list');
    if (state.runs.length === 0) {
      list.innerHTML = '<div class="empty-state"><h4>No inspections yet</h4><p>Open Import Data to check a file.</p></div>';
    } else {
      list.innerHTML = state.runs.slice(0, 3).map((r) => {
        const label = formatRunSourceDisplay(r);
        const approvedNow = r.current_approved_count ?? r.valid_combined ?? 0;
        const unresolvedNow = r.current_unresolved_count ?? r.quarantined_total ?? 0;
        const origFlagged = Math.max(0, Number(r.quarantined_total || 0) - Number(r.pending_approval_count || 0));
        const origNote = origFlagged > 0 ? ` · ${origFlagged} flagged at inspection` : '';

        const statusBadge = unresolvedNow === 0
          ? `<span class="badge badge-ok">${r.quarantined_total > 0 ? 'Reviewed' : 'Clean'}</span>`
          : '<span class="badge badge-warn">Needs Review</span>';
        const driftDot = r.schema_status === 'INCOMPATIBLE_DRIFT'
          ? '<span class="activity-drift-tag">Format Changed</span>'
          : '';

        const subText = `${r.total_records} received · ${approvedNow} approved · ${unresolvedNow} unresolved · ${fmtTime(r.executed_at)}`;
        const rowTitle = `This inspection only · ${r.total_records} received · ${approvedNow} approved · ${unresolvedNow} unresolved${origNote}`;
        return `
          <div class="activity-row" title="${esc(rowTitle)}">
            <div class="activity-main">
              <div class="activity-title">
                <span class="mono activity-run-id">${esc(fmtRunId(r.id))}</span>
                <span class="activity-filename">${esc(label)}</span>
              </div>
              <div class="activity-sub">${esc(subText)}</div>
            </div>
            <div class="action-group activity-actions">
              ${driftDot}
              ${statusBadge}
              <button type="button" class="btn btn-sm btn-ghost btn-home-inspect" data-id="${r.id}">Details</button>
            </div>
          </div>
        `;
      }).join('');

      list.querySelectorAll('.btn-home-inspect').forEach((btn) => {
        btn.addEventListener('click', () => {
          openReviewForRun(btn.dataset.id);
        });
      });
    }
  }

  // ========================================================================
  // 2. IMPORT DATA PAGE (Preview + Plain Summary + Plain Schema Explanation)
  // ========================================================================
  function parsePreviewRows(src) {
    if (!src || !src.raw_preview) return { headers: [], rows: [], total: 0 };
    if (src.format === 'json') {
      try {
        const parsed = JSON.parse(src.raw_preview);
        const recs = Array.isArray(parsed) ? parsed : (parsed.records || []);
        const headers = recs.length > 0 ? Object.keys(recs[0]) : [];
        return { headers, rows: recs.slice(0, 6), total: recs.length };
      } catch {
        return { headers: [], rows: [], total: 0 };
      }
    }
    const lines = src.raw_preview.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim().length > 0);
    if (lines.length === 0) return { headers: [], rows: [], total: 0 };
    const splitLine = (line) => {
      const out = []; let cur = ''; let q = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') { q = !q; }
        else if (c === ',' && !q) { out.push(cur.trim()); cur = ''; }
        else cur += c;
      }
      out.push(cur.trim());
      return out;
    };
    const headers = splitLine(lines[0]);
    const rows = lines.slice(1, 7).map((ln) => {
      const vals = splitLine(ln);
      const obj = {};
      headers.forEach((h, i) => { obj[h] = vals[i] ?? ''; });
      return obj;
    });
    return { headers, rows, total: Math.max(0, lines.length - 1) };
  }

  function renderImportPage() {
    const grid = document.getElementById('import-sources-grid');
    if (!state.sources.length) return;

    grid.innerHTML = state.sources.map((src) => {
      const info = FRIENDLY_SOURCES[src.key] || { title: src.name, shortDesc: src.description, typeLabel: src.format.toUpperCase() };
      const preview = parsePreviewRows(src);
      const selected = state.selectedSourceKey === src.key;

      return `
        <div class="source-select-card ${selected ? 'selected' : ''}" data-key="${esc(src.key)}">
          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
              <span class="badge badge-neutral badge-plain">${esc(info.typeLabel)} · ${preview.total} rows</span>
            </div>
            <div style="font-size:15px; font-weight:600; color:var(--text-primary); margin-bottom:4px;">${esc(info.title)}</div>
            <p style="font-size:13px; color:var(--text-secondary); line-height:1.45;">${esc(info.shortDesc)}</p>
          </div>
          <div style="display:flex; align-items:center; justify-content:space-between; padding-top:8px; border-top:1px solid var(--border-hairline);">
            <span class="mono" style="color:var(--text-muted);">${esc(src.filename)}</span>
            <button type="button" class="btn btn-sm ${selected ? 'btn-primary' : ''} btn-pick-source" data-key="${esc(src.key)}">
              ${selected ? 'Selected' : 'Select'}
            </button>
          </div>
        </div>
      `;
    }).join('');

    grid.querySelectorAll('.source-select-card, .btn-pick-source').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        state.selectedSourceKey = el.dataset.key;
        renderImportPage();
      });
    });

    // Render clean table preview of selected source
    const activeSrc = state.sources.find((s) => s.key === state.selectedSourceKey) || state.sources[0];
    if (activeSrc) {
      const info = FRIENDLY_SOURCES[activeSrc.key] || { title: activeSrc.name };
      const parsed = parsePreviewRows(activeSrc);
      document.getElementById('import-preview-title').textContent = `Preview: ${info.title}`;
      document.getElementById('import-preview-subtitle').textContent = `Showing ${parsed.rows.length} of ${parsed.total} rows (${activeSrc.filename}).`;

      document.getElementById('import-preview-thead').innerHTML = `<tr>${parsed.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>`;
      document.getElementById('import-preview-tbody').innerHTML = parsed.rows.map((row) => `
        <tr>${parsed.headers.map((h) => {
        const val = row[h];
        if (val === null || val === undefined || val === '') {
          return `<td><span class="cell-missing">MISSING</span></td>`;
        }
        return `<td class="${h.includes('id') || h.includes('date') || h === 'updated_at' ? 'mono nowrap' : ''}">${esc(val)}</td>`;
      }).join('')}</tr>
      `).join('');

      // Show latest run summary for the uploaded dataset or selected prepared source
      const matchingRun = state.lastInspectedRun && (state.lastInspectedRun.source_key === 'custom_upload' || state.lastInspectedRun.source_key === activeSrc.key)
        ? state.lastInspectedRun
        : state.runs.find((r) => r.source_key === activeSrc.key);
      renderImportResultSummary(matchingRun);
    }
  }

  function showUploadError(msg) {
    const errBox = document.getElementById('upload-error-banner');
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
    errBox.focus();
  }

  function clearUploadError() {
    const errBox = document.getElementById('upload-error-banner');
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }

  function resetUploadDraft(closePanel = false) {
    state.uploadedDraft = null;
    clearUploadError();
    const fileInput = document.getElementById('upload-file-input');
    if (fileInput) fileInput.value = '';
    document.getElementById('upload-preview-area').classList.add('hidden');
    document.getElementById('upload-dropzone').classList.remove('hidden');
    if (closePanel) {
      document.getElementById('upload-dataset-panel').classList.add('hidden');
    }
  }

  async function handleSelectedUploadFile(file) {
    clearUploadError();
    if (!file) return;

    const name = String(file.name || '').trim();
    const lower = name.toLowerCase();
    if (!lower.endsWith('.csv') && !lower.endsWith('.json')) {
      showUploadError(`Unsupported file format ("${name}"). Please select a .csv or .json file.`);
      return;
    }
    if (file.size === 0) {
      showUploadError('The selected file is empty. Please choose a CSV or JSON file with product records.');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      showUploadError(`File size (${fmtBytes(file.size)}) exceeds the 2 MB maximum limit.`);
      return;
    }

    try {
      const content = await file.text();
      if (!content || content.trim().length === 0) {
        showUploadError('The selected file contains no data.');
        return;
      }

      const format = lower.endsWith('.json') ? 'json' : 'csv';
      const { preview } = await api('/api/uploads/preview', {
        method: 'POST',
        body: JSON.stringify({ filename: name, format, content })
      });

      state.uploadedDraft = {
        filename: preview.filename,
        format: preview.format,
        sizeBytes: preview.size_bytes,
        content,
        preview
      };

      document.getElementById('upload-file-name').textContent = preview.filename;
      document.getElementById('upload-file-format').textContent = preview.format.toUpperCase();
      document.getElementById('upload-file-size').textContent = fmtBytes(preview.size_bytes);
      document.getElementById('upload-file-count').textContent = `${preview.record_count} record${preview.record_count === 1 ? '' : 's'}`;
      document.getElementById('upload-col-count').textContent = String(preview.columns.length);

      document.getElementById('upload-detected-cols').innerHTML = preview.columns.map((col) => {
        const isExtra = !BASELINE_COL_NAMES.includes(col);
        return `<span class="col-chip ${isExtra ? 'extra' : ''}">${esc(col)}${isExtra ? ' <small>(new)</small>' : ''}</span>`;
      }).join('');

      document.getElementById('upload-preview-thead').innerHTML = `<tr>${preview.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
      document.getElementById('upload-preview-tbody').innerHTML = preview.preview_rows.map((row) => `
        <tr>${preview.columns.map((c) => {
        const val = row[c];
        if (val === null || val === undefined || val === '') {
          return '<td><span class="cell-missing">MISSING</span></td>';
        }
        return `<td class="${c.includes('id') || c === 'updated_at' ? 'mono nowrap' : ''}">${esc(val)}</td>`;
      }).join('')}</tr>
      `).join('');

      document.getElementById('upload-dropzone').classList.add('hidden');
      document.getElementById('upload-preview-area').classList.remove('hidden');
    } catch (err) {
      state.uploadedDraft = null;
      document.getElementById('upload-preview-area').classList.add('hidden');
      document.getElementById('upload-dropzone').classList.remove('hidden');
      showUploadError(err.message);
    }
  }

  function renderImportResultSummary(run) {
    const panel = document.getElementById('import-result-panel');
    if (!run) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');

    const title = formatRunSourceDisplay(run);
    document.getElementById('import-result-title').textContent = `${fmtRunId(run.id)} · ${title}`;
    document.getElementById('import-result-subtitle').textContent = `Checked ${fmtTime(run.executed_at)}`;

    const banner = document.getElementById('import-decision-banner');
    if (run.schema_status === 'INCOMPATIBLE_DRIFT') {
      banner.className = 'alert-banner error';
    } else if (run.require_manual_approval || run.quarantined_total > 0) {
      banner.className = 'alert-banner warning';
    } else {
      banner.className = 'alert-banner success';
    }
    banner.textContent = plainRunDecision(run);

    const mongoNote = document.getElementById('import-mongo-note');
    const ma = state.lastMongoArchive;
    if (ma && state.lastInspectedRun && state.lastInspectedRun.id === run.id) {
      mongoNote.classList.remove('hidden');
      if (ma.archived) {
        mongoNote.className = 'alert-banner info';
        mongoNote.textContent = 'Original files are safely stored.';
      } else {
        mongoNote.className = 'alert-banner warning';
        mongoNote.textContent = `Cloud backup unavailable (${ma.error || 'offline'}). Local checks still finished.`;
      }
    } else {
      mongoNote.classList.add('hidden');
    }

    const diff = run.schema_diff || {};
    const validLabel = run.require_manual_approval ? 'Waiting for Approval' : 'Valid';
    const validCount = run.require_manual_approval ? (run.valid_ready_count ?? 0) : run.valid_combined;
    const volSign = run.volume_shift_pct > 0 ? '+' : '';

    document.getElementById('import-plain-stats').innerHTML = `
      <div class="plain-stat"><div class="plain-stat-label">Received</div><div class="plain-stat-val">${run.total_records}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">${validLabel}</div><div class="plain-stat-val" style="color:var(--status-ok-text);">${validCount}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Missing</div><div class="plain-stat-val" style="color:${run.missing_count > 0 ? 'var(--status-err-text)' : 'var(--text-primary)'};">${run.missing_count}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Duplicates</div><div class="plain-stat-val">${run.duplicate_count}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Invalid</div><div class="plain-stat-val">${run.invalid_count}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">vs Expected Format</div><div class="plain-stat-val" style="color:${diff.has_significant_volume_shift ? 'var(--status-warn-text)' : 'var(--text-primary)'};">${volSign}${run.volume_shift_pct}%</div></div>
    `;

    // Plain-Language Format & Value Summary
    const schemaBox = document.getElementById('import-schema-plain-box');
    const hasFormatChange = (diff.removed_fields?.length || 0) > 0
      || (diff.added_fields?.length || 0) > 0
      || (diff.type_changes?.length || 0) > 0
      || (diff.category_changes?.length || 0) > 0
      || (diff.distribution_shifts?.length || 0) > 0
      || Boolean(diff.has_significant_volume_shift);

    if (hasFormatChange) {
      const prevItems = [];
      const newItems = [];
      const bullets = [];

      (diff.removed_fields || []).forEach((f) => {
        prevItems.push(`${f.field} (${f.expected_type})`);
        if (f.field === 'category') bullets.push('Category column was renamed or removed.');
        else if (f.field === 'size') bullets.push('Size column is missing.');
        else bullets.push(`Expected column "${f.field}" was removed.`);
      });
      (diff.added_fields || []).forEach((f) => {
        newItems.push(`${f.field} (${f.inferred_type})`);
        if (f.field === 'brand') bullets.push('Extra brand column was added.');
        else if (f.field === 'product_type') bullets.push('File used "product_type" instead of "category".');
        else bullets.push(`Extra column "${f.field}" was included.`);
      });
      (diff.type_changes || []).forEach((t) => {
        prevItems.push(`${t.field} (${t.previous_type})`);
        newItems.push(`${t.field} (${t.current_type === 'string' ? 'text' : t.current_type})`);
        bullets.push(`${t.field.charAt(0).toUpperCase() + t.field.slice(1)} format changed from ${t.previous_type} to ${t.current_type === 'string' ? 'text' : t.current_type}.`);
      });
      (diff.category_changes || []).forEach((c) => {
        const hint = c.field === 'size' ? 'select valid size' : 'choose matching category';
        bullets.push(`Unknown ${c.field}: ${c.new_values.join(', ')} (${hint}).`);
      });
      (diff.distribution_shifts || []).forEach((d) => {
        const s = d.shift_pct > 0 ? '+' : '';
        bullets.push(`Average price shifted: ₹${fmtNum(d.baseline_value)} -> ₹${fmtNum(d.current_value)} (${s}${d.shift_pct}%).`);
      });
      if (diff.has_significant_volume_shift) {
        bullets.push(`Row count changed: ${diff.incoming_record_count} vs ${diff.baseline_record_count} expected (${volSign}${diff.volume_shift_pct}%).`);
      }

      schemaBox.innerHTML = `
        <div style="border-top:1px solid var(--border-hairline); padding-top:16px; margin-top:4px;">
          <div style="font-size:14px; font-weight:600; color:var(--text-primary); margin-bottom:4px;">Format &amp; Data Changes</div>
          ${(prevItems.length || newItems.length) ? `
            <div class="schema-compare-simple">
              <div class="schema-col-box">
                <h4>Expected Format</h4>
                <ul class="schema-col-list">${(prevItems.length ? prevItems : ['All expected columns match']).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
              </div>
              <div class="schema-col-box">
                <h4>Uploaded File</h4>
                <ul class="schema-col-list">${(newItems.length ? newItems : ['No extra columns']).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
              </div>
            </div>
          ` : ''}
          <ul style="margin-left:18px; margin-top:8px; font-size:13px; color:var(--text-secondary); display:flex; flex-direction:column; gap:4px;">
            ${bullets.map((b) => `<li>${esc(b)}</li>`).join('')}
          </ul>
        </div>
      `;
      schemaBox.classList.remove('hidden');
    } else {
      schemaBox.classList.add('hidden');
    }

    document.getElementById('btn-import-view-tech').onclick = () => {
      state.selectedAdvSchemaRunId = run.id;
      state.userSelectedAdvSchemaRun = true;
      switchView('adv-schema');
    };
  }

  // ========================================================================
  // 3. REVIEW & FIX PAGE + INDIVIDUAL PRODUCT SIDE PANEL (Phase 4)
  // ========================================================================
  function renderReviewRunBanner(run, runCounts, visibleCount) {
    const banner = document.getElementById('review-run-banner');
    const titleEl = document.getElementById('review-run-banner-title');
    const metaEl = document.getElementById('review-run-banner-meta');

    if (!state.reviewFilterRunId) {
      banner.classList.add('hidden');
      return;
    }

    const runObj = run || state.runs.find((r) => r.id === state.reviewFilterRunId) || null;
    const sourceLabel = runObj ? formatRunSourceDisplay(runObj) : 'Selected Import';
    titleEl.textContent = `${fmtRunId(state.reviewFilterRunId)} — ${sourceLabel}`;

    const parts = [];
    if (runObj) parts.push(`${runObj.total_records} received`);
    if (runCounts) {
      parts.push(`${runCounts.unresolved_count} to review`);
      if (runCounts.promoted_count > 0) {
        parts.push(`${runCounts.promoted_count} approved`);
      }
    } else {
      parts.push(`${visibleCount} shown`);
    }
    if (runObj && runObj.valid_combined > 0) {
      parts.push(`${runObj.valid_combined} passed automatically`);
    }
    if (runObj && runObj.executed_at) {
      parts.push(fmtTime(runObj.executed_at));
    }
    metaEl.textContent = parts.join(' · ');
    banner.classList.remove('hidden');
  }

  async function loadReviewList() {
    const params = new URLSearchParams({
      status: state.reviewFilterStatus,
      issue_type: state.reviewFilterIssue
    });
    if (state.reviewFilterRunId) {
      params.set('run_id', String(state.reviewFilterRunId));
    }
    const { records, run, run_counts: runCounts } = await api(`/api/quarantine?${params.toString()}`);
    state.quarantineRecords = records;
    state.reviewFilterRunMeta = { run: run || null, runCounts: runCounts || null };

    renderReviewRunBanner(run, runCounts, records.length);

    document.getElementById('review-showing-count').textContent = state.reviewFilterRunId
      ? `${records.length} product${records.length === 1 ? '' : 's'} in ${fmtRunId(state.reviewFilterRunId)}`
      : `${records.length} product${records.length === 1 ? '' : 's'}`;
    const tbody = document.getElementById('review-tbody');

    if (records.length === 0) {
      if (state.reviewFilterRunId) {
        const runLabel = fmtRunId(state.reviewFilterRunId);
        const runObj = run || state.runs.find((r) => r.id === state.reviewFilterRunId);
        const promotedCount = runCounts ? runCounts.promoted_count : 0;
        const autoCount = runObj ? runObj.valid_combined : 0;
        const resolvedNote = state.reviewFilterIssue !== 'ALL' || state.reviewFilterStatus !== 'QUARANTINED'
          ? `No items match this filter in ${runLabel}.`
          : `All items in ${runLabel} are reviewed${promotedCount > 0 ? ` (${promotedCount} approved into Clean Catalogue)` : (autoCount > 0 ? ` (${autoCount} already in Clean Catalogue)` : '')}.`;
        tbody.innerHTML = `
          <tr>
            <td colspan="7" class="empty-state">
              <h4>Nothing to review in ${esc(runLabel)}</h4>
              <p>${esc(resolvedNote)}</p>
              <div style="margin-top:12px;">
                <button type="button" class="btn btn-sm" id="btn-empty-clear-run">Show All</button>
              </div>
            </td>
          </tr>`;
        document.getElementById('btn-empty-clear-run').addEventListener('click', clearReviewRunFilter);
      } else {
        tbody.innerHTML = `<tr><td colspan="7" class="empty-state"><h4>Nothing left to review</h4><p>No flagged products match this filter.</p></td></tr>`;
      }
      return;
    }

    const renderReviewRow = (q, parentGroupKey = null, isHidden = false) => {
      const raw = q.raw_payload || {};
      const prodName = raw.product_name || 'Unnamed Product';
      const rawCat = raw.category ?? raw.product_type ?? null;
      const rawSize = raw.size ?? null;
      const rawColor = raw.color ?? '—';
      const rawPrice = raw.price;

      const catCell = !rawCat
        ? '<span class="cell-missing">MISSING</span>'
        : (!ALLOWED_CATEGORIES.includes(String(rawCat))
          ? `<span class="cell-warn">${esc(rawCat)}</span>`
          : esc(rawCat));

      const sizeCell = !rawSize
        ? '<span class="cell-missing">MISSING</span>'
        : (!ALLOWED_SIZES.includes(String(rawSize))
          ? `<span class="cell-warn">${esc(rawSize)}</span>`
          : `<span class="mono">${esc(rawSize)}</span>`);

      let priceCell;
      if (rawPrice === null || rawPrice === undefined || rawPrice === '') {
        priceCell = '<span class="cell-missing">MISSING</span>';
      } else if (typeof rawPrice === 'number' && rawPrice <= 0) {
        priceCell = `<span class="cell-missing">₹${fmtNum(rawPrice)}</span>`;
      } else if (typeof rawPrice === 'string') {
        priceCell = `<span class="cell-warn">${esc(rawPrice)}</span>`;
      } else {
        priceCell = `<span class="mono">₹${fmtNum(rawPrice)}</span>`;
      }

      const actionHtml = q.status === 'QUARANTINED'
        ? `<button type="button" class="btn btn-sm btn-primary btn-open-fix" data-id="${q.id}">Review</button>
           <button type="button" class="btn btn-sm btn-ghost btn-discard-q" data-id="${q.id}" title="Discard duplicate or unwanted record">Discard</button>`
        : `<span class="badge badge-ok">Approved</span>`;

      const runSuffix = (!state.reviewFilterRunId && q.run_id)
        ? ` · ${fmtRunId(q.run_id)}`
        : '';
      const groupAttr = parentGroupKey !== null ? ` data-parent-group="${esc(parentGroupKey)}"` : '';
      const rowCls = `product-row${isHidden ? ' group-row-hidden' : ''}`;

      return `
        <tr class="${rowCls}"${groupAttr}>
          <td>
            <div style="font-weight:600; color:var(--text-primary);">${esc(prodName)}</div>
            <div class="mono" style="color:var(--text-muted); font-size:11.5px;">${esc(q.record_id)}${esc(runSuffix)}</div>
          </td>
          <td>${catCell}</td>
          <td>${sizeCell}</td>
          <td>${esc(rawColor)}</td>
          <td class="num-col">${priceCell}</td>
          <td>${plainIssueBadge(q.issue_type)}</td>
          <td style="text-align:right;"><div class="action-group">${actionHtml}</div></td>
        </tr>
      `;
    };

    if (state.reviewFilterRunId) {
      const sortedFlat = [...records].sort((a, b) => {
        const cmp = compareProductIdsNatural(a.record_id, b.record_id);
        if (cmp !== 0) return cmp;
        return Number(a.row_number || a.id || 0) - Number(b.row_number || b.id || 0);
      });
      tbody.innerHTML = sortedFlat.map((q) => renderReviewRow(q)).join('');
    } else {
      const viewKey = state.reviewFilterStatus === 'PROMOTED' ? 'approved' : 'review';
      const forceExpand = state.reviewFilterIssue !== 'ALL';
      const groups = buildDatasetGroups(records, (q) => q.record_id, viewKey, forceExpand);
      tbody.innerHTML = groups.map((grp) => (
        renderDatasetGroupHeaderRow(grp, 7)
        + grp.items.map((q) => renderReviewRow(q, grp.key, grp.collapsed)).join('')
      )).join('');
      bindDatasetGroupToggles(tbody, viewKey);
    }

    tbody.querySelectorAll('.btn-open-fix').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = state.quarantineRecords.find((r) => r.id === Number(btn.dataset.id));
        if (item) openReviewDrawer(item);
      });
    });

    tbody.querySelectorAll('.btn-discard-q').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = state.quarantineRecords.find((r) => r.id === Number(btn.dataset.id));
        openConfirmModal({
          title: 'Discard Item',
          message: `Remove "${item?.raw_payload?.product_name || item?.record_id}" (${item?.record_id}) without saving to Clean Catalogue?`,
          confirmLabel: 'Discard',
          onConfirm: async () => {
            await api(`/api/quarantine/${item.id}`, { method: 'DELETE' });
            await refreshAll();
            showBanner(`Removed ${item.record_id}.`, 'info');
          }
        });
      });
    });
  }

  const SUGGESTION_FIELD_IDS = {
    product_id: 'fix-product-id',
    category: 'fix-category',
    size: 'fix-size',
    color: 'fix-color',
    price: 'fix-price',
    currency: 'fix-currency',
    updated_at: 'fix-updated-at'
  };

  function getFieldValidationProblem(fieldName) {
    const id = SUGGESTION_FIELD_IDS[fieldName];
    if (!id) return false;
    const val = String(document.getElementById(id).value || '').trim();
    if (val === '') return true;
    if (fieldName === 'price') {
      const num = Number(val);
      return !Number.isFinite(num) || num <= 0 || num > 50000;
    }
    if (fieldName === 'category') return !ALLOWED_CATEGORIES.includes(val);
    if (fieldName === 'size') return !ALLOWED_SIZES.includes(val);
    if (fieldName === 'currency') return val !== 'INR';
    if (fieldName === 'updated_at') return !/^\d{4}-\d{2}-\d{2}$/.test(val);
    if (fieldName === 'product_id') {
      const pool = state.allCuratedRecords.length ? state.allCuratedRecords : state.catalogueRecords;
      return pool.some((r) => String(r.product_id).trim() === val);
    }
    return false;
  }

  function closeSuggestionPopover() {
    const existing = document.getElementById('field-suggestion-popover');
    if (existing) existing.remove();
    if (state.activeSuggestionField) {
      const prevInput = document.getElementById(SUGGESTION_FIELD_IDS[state.activeSuggestionField]);
      if (prevInput) prevInput.setAttribute('aria-expanded', 'false');
    }
    state.activeSuggestionField = null;
    state.activeSuggestionIndex = -1;
  }

  async function refreshDrawerSuggestions() {
    const item = state.activeQuarantineItem;
    if (!item) return;
    const params = new URLSearchParams();
    const cat = document.getElementById('fix-category').value.trim();
    const size = document.getElementById('fix-size').value.trim();
    const prodId = document.getElementById('fix-product-id').value.trim();
    if (cat) params.set('category', cat);
    if (size) params.set('size', size);
    if (prodId) params.set('product_id', prodId);
    try {
      const { suggestions } = await api(`/api/quarantine/${item.id}/suggestions?${params.toString()}`);
      if (state.activeQuarantineItem && state.activeQuarantineItem.id === item.id) {
        state.activeDrawerSuggestions = suggestions;
        if (state.activeSuggestionField) {
          renderSuggestionPopover(state.activeSuggestionField);
        }
      }
    } catch {
      // Non-fatal; manual entry remains available
    }
  }

  function applySuggestionChoice(fieldName, val) {
    const elId = SUGGESTION_FIELD_IDS[fieldName];
    const el = document.getElementById(elId);
    if (!el) return;
    el.value = val;
    closeSuggestionPopover();
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.focus();
  }

  function renderSuggestionPopover(fieldName) {
    const elId = SUGGESTION_FIELD_IDS[fieldName];
    const el = document.getElementById(elId);
    const wrap = el ? el.closest('.suggest-field-wrap') : null;
    if (!el || !wrap) return;

    const existing = document.getElementById('field-suggestion-popover');
    if (existing) existing.remove();

    const fieldSug = state.activeDrawerSuggestions ? state.activeDrawerSuggestions[fieldName] : null;
    const heading = fieldSug?.heading || 'Suggested values';
    const items = fieldSug?.items || [];
    const emptyMsg = fieldSug?.emptyMessage || 'No reliable suggestions exist from validated catalogue data. Enter this field manually.';

    const pop = document.createElement('div');
    pop.id = 'field-suggestion-popover';
    pop.className = 'suggestion-popover';
    pop.setAttribute('role', 'listbox');
    pop.setAttribute('aria-label', heading);

    pop.innerHTML = `
      <div class="suggestion-header">
        <span>${esc(heading)}</span>
        <span style="font-weight:500; text-transform:none; letter-spacing:0;">${items.length ? `${items.length} option${items.length === 1 ? '' : 's'}` : 'Manual entry'}</span>
      </div>
      ${items.length > 0
        ? `<div class="suggestion-list">
            ${items.map((it, idx) => `
              <button type="button" class="suggestion-item" role="option" aria-selected="false" data-value="${esc(it.value)}" data-idx="${idx}">
                <span class="suggestion-val">${esc(it.display)}</span>
                <span class="suggestion-reason">${esc(it.reason)}</span>
              </button>
            `).join('')}
          </div>`
        : `<div class="suggestion-empty">${esc(emptyMsg)}</div>`
      }
    `;

    wrap.appendChild(pop);
    el.setAttribute('aria-expanded', 'true');
    state.activeSuggestionField = fieldName;
    state.activeSuggestionIndex = -1;

    pop.querySelectorAll('.suggestion-item').forEach((btn) => {
      // Prevent input blur before click completes
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        applySuggestionChoice(fieldName, btn.dataset.value);
      });
    });
  }

  function openSuggestionsIfEligible(fieldName) {
    if (!state.activeQuarantineItem) return;
    if (!getFieldValidationProblem(fieldName)) {
      if (state.activeSuggestionField === fieldName) closeSuggestionPopover();
      return;
    }
    renderSuggestionPopover(fieldName);
  }

  function highlightDrawerFields() {
    const fields = [
      { id: 'fix-product-id', type: 'product_id' },
      { id: 'fix-product-name', type: 'text' },
      { id: 'fix-category', type: 'cat' },
      { id: 'fix-size', type: 'size' },
      { id: 'fix-color', type: 'text' },
      { id: 'fix-price', type: 'price' },
      { id: 'fix-currency', type: 'currency' },
      { id: 'fix-updated-at', type: 'date' }
    ];

    const pool = state.allCuratedRecords.length ? state.allCuratedRecords : state.catalogueRecords;
    fields.forEach(({ id, type }) => {
      const el = document.getElementById(id);
      const val = String(el.value || '').trim();
      let bad = val === '';
      if (type === 'price') {
        const num = Number(val);
        bad = val === '' || !Number.isFinite(num) || num <= 0 || num > 50000;
      } else if (type === 'cat') {
        bad = !ALLOWED_CATEGORIES.includes(val);
      } else if (type === 'size') {
        bad = !ALLOWED_SIZES.includes(val);
      } else if (type === 'currency') {
        bad = val !== 'INR';
      } else if (type === 'product_id') {
        bad = val === '' || pool.some((r) => String(r.product_id).trim() === val);
      } else if (type === 'date') {
        bad = !/^\d{4}-\d{2}-\d{2}$/.test(val);
      }
      el.classList.toggle('field-unresolved', bad);
    });
  }

  async function openReviewDrawer(item) {
    closeSuggestionPopover();
    state.lastFocus = document.activeElement;
    state.activeQuarantineItem = item;
    state.activeDrawerSuggestions = null;
    state.validatedDraftPayload = null;

    const raw = item.raw_payload || {};
    const fix = item.suggested_fix || {};

    document.getElementById('drawer-quarantine-id').value = item.id;
    document.getElementById('drawer-product-title').textContent = raw.product_name || 'Flagged Product';
    document.getElementById('drawer-product-id').textContent = `Product ID: ${item.record_id}`;

    // Render Incoming Information with problematic fields clearly highlighted
    const rawCat = raw.category ?? raw.product_type ?? null;
    const rawSize = raw.size ?? null;
    const rawPrice = raw.price;

    const fmtIncomingVal = (val, isBad, badLabel) => {
      if (isBad) return `<span class="cell-missing">${esc(badLabel || val || 'MISSING')}</span>`;
      return esc(val);
    };

    const priceBad = rawPrice === null || rawPrice === undefined || rawPrice === '' || (typeof rawPrice === 'number' && rawPrice <= 0) || typeof rawPrice === 'string';
    const priceDisplay = (rawPrice === null || rawPrice === undefined || rawPrice === '') ? 'MISSING' : (typeof rawPrice === 'number' ? `₹${fmtNum(rawPrice)}` : rawPrice);
    const sizeBad = !rawSize || !ALLOWED_SIZES.includes(String(rawSize));
    const catBad = !rawCat || !ALLOWED_CATEGORIES.includes(String(rawCat));

    document.getElementById('drawer-incoming-box').innerHTML = `
      <div><div class="inc-item-label">Product Name</div><div class="inc-item-val">${esc(raw.product_name || 'MISSING')}</div></div>
      <div><div class="inc-item-label">Category</div><div class="inc-item-val">${fmtIncomingVal(rawCat, catBad, rawCat ? `${rawCat} (unknown)` : 'MISSING')}</div></div>
      <div><div class="inc-item-label">Size</div><div class="inc-item-val">${fmtIncomingVal(rawSize, sizeBad, rawSize ? `${rawSize} (invalid)` : 'MISSING')}</div></div>
      <div><div class="inc-item-label">Colour</div><div class="inc-item-val">${esc(raw.color || 'MISSING')}</div></div>
      <div><div class="inc-item-label">Price</div><div class="inc-item-val">${fmtIncomingVal(priceDisplay, priceBad, priceDisplay)}</div></div>
      <div><div class="inc-item-label">Date</div><div class="inc-item-val mono">${esc(raw.updated_at || 'MISSING')}</div></div>
    `;

    const probBanner = document.getElementById('drawer-problem-banner');
    probBanner.className = item.issue_type === 'PENDING_APPROVAL' ? 'alert-banner info' : 'alert-banner warning';
    probBanner.textContent = plainIssueSentence(item);
    document.getElementById('drawer-validation-error').classList.add('hidden');
    document.getElementById('drawer-validation-ok').classList.add('hidden');

    // Fill safe known values ONLY — leave unresolved values blank!
    document.getElementById('fix-product-id').value = fix.product_id || '';
    document.getElementById('fix-product-name').value = fix.product_name || '';
    document.getElementById('fix-category').value = fix.category || '';
    document.getElementById('fix-size').value = fix.size || '';
    document.getElementById('fix-color').value = fix.color || '';
    document.getElementById('fix-price').value = (fix.price !== null && fix.price !== undefined) ? fix.price : '';
    document.getElementById('fix-currency').value = fix.currency || '';
    document.getElementById('fix-updated-at').value = fix.updated_at || '';

    document.getElementById('btn-approve-product').disabled = true;
    highlightDrawerFields();

    document.getElementById('review-drawer-backdrop').classList.remove('hidden');

    await refreshDrawerSuggestions();

    // Focus the first unresolved input automatically so the user can type or pick a suggestion immediately
    const firstUnresolved = document.querySelector('#review-fix-form .field-unresolved');
    if (firstUnresolved) {
      firstUnresolved.focus();
      if (firstUnresolved.dataset.field && firstUnresolved.tagName !== 'SELECT') {
        openSuggestionsIfEligible(firstUnresolved.dataset.field);
      }
    }
  }

  function closeReviewDrawer() {
    closeAllCustomSelects(false);
    closeSuggestionPopover();
    document.getElementById('review-drawer-backdrop').classList.add('hidden');
    state.activeQuarantineItem = null;
    state.activeDrawerSuggestions = null;
    state.validatedDraftPayload = null;
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      state.lastFocus.focus();
      state.lastFocus = null;
    }
  }

  function validateCorrectionDraft() {
    const payload = {
      product_id: document.getElementById('fix-product-id').value.trim(),
      product_name: document.getElementById('fix-product-name').value.trim(),
      category: document.getElementById('fix-category').value.trim(),
      size: document.getElementById('fix-size').value.trim(),
      color: document.getElementById('fix-color').value.trim(),
      price: document.getElementById('fix-price').value.trim() === '' ? NaN : Number(document.getElementById('fix-price').value),
      currency: document.getElementById('fix-currency').value.trim(),
      updated_at: document.getElementById('fix-updated-at').value.trim()
    };

    const errors = [];
    if (!payload.product_id) errors.push('Product ID is required.');
    if (!payload.product_name) errors.push('Product Name is required.');
    if (!ALLOWED_CATEGORIES.includes(payload.category)) {
      errors.push('Choose a valid category.');
    }
    if (!ALLOWED_SIZES.includes(payload.size)) {
      errors.push('Size must be XS, S, M, L, or XL.');
    }
    if (!payload.color) errors.push('Colour is required.');
    if (payload.currency !== 'INR') errors.push('Currency must be INR.');
    if (Number.isNaN(payload.price)) {
      errors.push('Price is missing.');
    } else if (payload.price <= 0) {
      errors.push('Price must be greater than zero.');
    } else if (payload.price > 50000) {
      errors.push('Price must be 50,000 INR or less.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.updated_at)) {
      errors.push('Date must use YYYY-MM-DD format.');
    }

    // Check duplicate against ALL approved SQLite catalogue IDs (never a filtered subset)
    const pool = state.allCuratedRecords.length ? state.allCuratedRecords : state.catalogueRecords;
    const dupExists = pool.some((r) => r.product_id === payload.product_id);
    if (payload.product_id && dupExists) {
      errors.push(`Duplicate ID "${payload.product_id}" already exists in Clean Catalogue.`);
    }

    const errBox = document.getElementById('drawer-validation-error');
    const okBox = document.getElementById('drawer-validation-ok');
    const approveBtn = document.getElementById('btn-approve-product');

    highlightDrawerFields();

    if (errors.length > 0) {
      state.validatedDraftPayload = null;
      okBox.classList.add('hidden');
      errBox.textContent = errors.join(' ');
      errBox.classList.remove('hidden');
      errBox.focus();
      approveBtn.disabled = true;
      return false;
    }

    state.validatedDraftPayload = payload;
    errBox.classList.add('hidden');
    okBox.innerHTML = `<div><strong>Ready to approve</strong> (${esc(payload.product_name)} · ${esc(payload.category)} · Size ${esc(payload.size)} · ₹${fmtNum(payload.price)}). Click <strong>Approve</strong> to save.</div>`;
    okBox.classList.remove('hidden');
    approveBtn.disabled = false;
    approveBtn.focus();
    return true;
  }

  // ========================================================================
  // 4. CLEAN CATALOGUE (CRUD)
  // ========================================================================
  async function loadCatalogue() {
    const search = document.getElementById('catalogue-search').value;
    const category = document.getElementById('catalogue-filter-category').value;
    const params = new URLSearchParams({ search, category });
    const { records } = await api(`/api/records?${params.toString()}`);
    state.catalogueRecords = records;

    document.getElementById('catalogue-showing-count').textContent = `${records.length} product${records.length === 1 ? '' : 's'}`;
    const tbody = document.getElementById('catalogue-tbody');

    if (records.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state"><h4>No matching products</h4><p>Adjust your search or add a new product.</p></td></tr>`;
      return;
    }

    const forceExpand = Boolean(search.trim()) || category !== 'ALL';
    const groups = buildDatasetGroups(records, (r) => r.product_id, 'catalogue', forceExpand);
    tbody.innerHTML = groups.map((grp) => (
      renderDatasetGroupHeaderRow(grp, 7)
      + grp.items.map((r) => `
        <tr class="product-row${grp.collapsed ? ' group-row-hidden' : ''}" data-parent-group="${esc(grp.key)}">
          <td class="mono nowrap col-prod-id"><strong>${esc(r.product_id)}</strong></td>
          <td class="col-prod-name" style="font-weight:500;">${esc(r.product_name)}</td>
          <td><span class="badge badge-info badge-plain">${esc(r.category)}</span></td>
          <td class="mono nowrap">${esc(r.size)}</td>
          <td class="nowrap">${esc(r.color)}</td>
          <td class="num-col mono">₹${fmtNum(r.price)}</td>
          <td style="text-align:right;">
            <div class="action-group">
              <button type="button" class="btn btn-sm btn-edit-prod" data-id="${r.id}">Edit</button>
              <button type="button" class="btn btn-sm btn-danger btn-del-prod" data-id="${r.id}">Delete</button>
            </div>
          </td>
        </tr>
      `).join('')
    )).join('');
    bindDatasetGroupToggles(tbody, 'catalogue');

    tbody.querySelectorAll('.btn-edit-prod').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rec = state.catalogueRecords.find((r) => r.id === Number(btn.dataset.id));
        if (rec) openProductModal('edit', rec);
      });
    });

    tbody.querySelectorAll('.btn-del-prod').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rec = state.catalogueRecords.find((r) => r.id === Number(btn.dataset.id));
        openConfirmModal({
          title: 'Delete Product',
          message: `Remove "${rec?.product_name}" (${rec?.product_id}) from Clean Catalogue?`,
          confirmLabel: 'Delete',
          onConfirm: async () => {
            await api(`/api/records/${rec.id}`, { method: 'DELETE' });
            await refreshAll();
            showBanner(`Removed "${rec.product_name}" (${rec.product_id}).`, 'info');
          }
        });
      });
    });
  }

  function openProductModal(mode, rec = null) {
    state.lastFocus = document.activeElement;
    document.getElementById('product-modal-error').classList.add('hidden');
    document.getElementById('pm-mode').value = mode;

    if (mode === 'add') {
      document.getElementById('product-modal-title').textContent = 'Add Product';
      document.getElementById('btn-product-modal-submit').textContent = 'Add Product';
      document.getElementById('pm-id').value = '';
      document.getElementById('pm-product-id').value = `CL-2026-${Math.floor(600 + Math.random() * 390)}`;
      document.getElementById('pm-product-name').value = '';
      document.getElementById('pm-category').value = 'Shirts';
      document.getElementById('pm-size').value = 'M';
      document.getElementById('pm-color').value = 'Navy';
      document.getElementById('pm-price').value = '';
      document.getElementById('pm-currency').value = 'INR';
      document.getElementById('pm-updated-at').value = '2026-07-15';
    } else if (rec) {
      document.getElementById('product-modal-title').textContent = `Edit Product · ${rec.product_id}`;
      document.getElementById('btn-product-modal-submit').textContent = 'Save Changes';
      document.getElementById('pm-id').value = rec.id;
      document.getElementById('pm-product-id').value = rec.product_id;
      document.getElementById('pm-product-name').value = rec.product_name;
      document.getElementById('pm-category').value = rec.category;
      document.getElementById('pm-size').value = rec.size;
      document.getElementById('pm-color').value = rec.color;
      document.getElementById('pm-price').value = rec.price;
      document.getElementById('pm-currency').value = rec.currency;
      document.getElementById('pm-updated-at').value = rec.updated_at;
    }

    document.getElementById('product-modal-backdrop').classList.remove('hidden');
    document.getElementById('pm-product-name').focus();
  }

  // ========================================================================
  // 5. SIMPLE REPORTS PAGE
  // ========================================================================
  function renderReports() {
    if (!state.overview) return;
    const { kpis, summaries } = state.overview;
    const runs = [...(state.runs || [])].sort((a, b) => Number(b.id) - Number(a.id));

    document.getElementById('reports-latest-run-badge').textContent = runs[0]
      ? `Latest: ${fmtRunId(runs[0].id)}`
      : 'Latest: None';

    const origReceived = runs.reduce((a, r) => a + r.total_records, 0);
    const validTotal = runs.reduce((a, r) => a + r.valid_combined, 0);
    const dupTotal = runs.reduce((a, r) => a + r.duplicate_count, 0);
    const invTotal = runs.reduce((a, r) => a + r.invalid_count, 0);
    const missingTotal = runs.reduce((a, r) => a + r.missing_count, 0);

    document.getElementById('reports-totals-grid').innerHTML = `
      <div class="plain-stat"><div class="plain-stat-label">Original Records</div><div class="plain-stat-val">${origReceived}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Valid Records</div><div class="plain-stat-val" style="color:var(--status-ok-text);">${validTotal}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Fixed &amp; Approved</div><div class="plain-stat-val" style="color:var(--accent-primary);">${kpis.promoted_quarantine_count}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Need Review</div><div class="plain-stat-val" style="color:var(--status-warn-text);">${kpis.active_quarantine_count}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Missing</div><div class="plain-stat-val">${missingTotal}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Duplicates</div><div class="plain-stat-val">${dupTotal}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Invalid</div><div class="plain-stat-val">${invTotal}</div></div>
      <div class="plain-stat"><div class="plain-stat-label">Format Changes</div><div class="plain-stat-val" style="color:var(--status-err-text);">${kpis.schema_drift_alert_count}</div></div>
    `;

    const cats = summaries.by_category || [];
    const sizes = summaries.by_size || [];

    document.getElementById('reports-cat-tbody').innerHTML = cats.map((c) => `
      <tr>
        <td><strong>${esc(c.category)}</strong></td>
        <td class="num-col">${c.record_count}</td>
        <td class="num-col mono">₹${fmtNum(c.avg_price)}</td>
        <td class="num-col mono">₹${fmtNum(c.min_price)} – ₹${fmtNum(c.max_price)}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="empty-state">No products yet.</td></tr>';

    document.getElementById('reports-size-tbody').innerHTML = sizes.map((s) => `
      <tr>
        <td class="mono"><strong>${esc(s.size)}</strong></td>
        <td class="num-col">${s.record_count}</td>
        <td class="num-col mono">₹${fmtNum(s.avg_price)}</td>
        <td class="num-col mono">₹${fmtNum(s.min_price)} – ₹${fmtNum(s.max_price)}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="empty-state">No products yet.</td></tr>';

    const runsTbody = document.getElementById('reports-runs-tbody');
    if (runsTbody) {
      runsTbody.innerHTML = runs.map((r) => `
        <tr>
          <td class="mono nowrap"><strong>${esc(fmtRunId(r.id))}</strong></td>
          <td>${esc(formatRunSourceDisplay(r))}</td>
          <td class="mono nowrap" style="color:var(--text-muted);">${esc(fmtTime(r.executed_at))}</td>
          <td class="num-col">${r.total_records}</td>
          <td class="num-col" style="color:var(--status-ok-text); font-weight:600;">${r.valid_combined}</td>
          <td class="num-col" style="color:${r.quarantined_total > 0 ? 'var(--status-err-text)' : 'var(--text-muted)'}; font-weight:600;">${r.quarantined_total}</td>
          <td>${fmtSchemaBadge(r.schema_status)}</td>
        </tr>
      `).join('') || '<tr><td colspan="7" class="empty-state">No inspections yet.</td></tr>';
    }
  }

  // ========================================================================
  // 6-9. ADVANCED ANALYSIS VIEWS
  // ========================================================================
  function renderAdvSchema() {
    const sel = document.getElementById('adv-schema-select');
    const badges = document.getElementById('adv-schema-badges');
    const cardsBox = document.getElementById('adv-schema-cards');
    const tbody = document.getElementById('adv-schema-tbody');

    const sortedRuns = [...(state.runs || [])].sort((a, b) => Number(b.id) - Number(a.id));

    if (!sortedRuns.length) {
      sel.innerHTML = '<option value="">No inspections yet</option>';
      cardsBox.innerHTML = '<div class="empty-state">No inspections available.</div>';
      tbody.innerHTML = '';
      return;
    }

    if (!state.userSelectedAdvSchemaRun || !sortedRuns.some((r) => r.id === Number(state.selectedAdvSchemaRunId))) {
      state.selectedAdvSchemaRunId = sortedRuns[0].id;
    }

    sel.innerHTML = sortedRuns.map((r) => `
      <option value="${r.id}" ${r.id === Number(state.selectedAdvSchemaRunId) ? 'selected' : ''}>
        ${esc(fmtRunId(r.id))} — ${esc(formatRunSourceDisplay(r))} (${esc(fmtSchemaLabel(r.schema_status))})
      </option>
    `).join('');

    const run = sortedRuns.find((r) => r.id === Number(state.selectedAdvSchemaRunId)) || sortedRuns[0];
    const diff = run.schema_diff || {};
    const sign = diff.volume_shift_pct > 0 ? '+' : '';

    badges.innerHTML = `
      ${fmtSchemaBadge(run.schema_status)}
      <span class="badge badge-neutral">Rows: ${diff.incoming_record_count} vs ${diff.baseline_record_count} (${sign}${diff.volume_shift_pct}%)</span>
    `;

    const cards = [];
    if (diff.removed_fields?.length) {
      cards.push(`<div class="drift-card err"><strong style="color:var(--status-err-text);">Removed Columns (${diff.removed_fields.length})</strong><div style="font-size:12.5px;">${esc(diff.removed_fields.map((f) => `${f.field} (${f.expected_type})`).join(', '))}</div></div>`);
    }
    if (diff.added_fields?.length) {
      cards.push(`<div class="drift-card info"><strong style="color:var(--status-info-text);">Extra Columns (${diff.added_fields.length})</strong><div style="font-size:12.5px;">${esc(diff.added_fields.map((f) => `${f.field} (${f.inferred_type})`).join(', '))}</div></div>`);
    }
    if (diff.type_changes?.length) {
      cards.push(`<div class="drift-card err"><strong style="color:var(--status-err-text);">Changed Types (${diff.type_changes.length})</strong><div style="font-size:12.5px;">${esc(diff.type_changes.map((t) => `${t.field}: ${t.previous_type} -> ${t.current_type} (sample: ${t.sample_values[0]})`).join('; '))}</div></div>`);
    }
    if (diff.category_changes?.length) {
      cards.push(`<div class="drift-card warn"><strong style="color:var(--status-warn-text);">Unknown Categories</strong><div style="font-size:12.5px;">${esc(diff.category_changes.map((c) => `${c.field}: [${c.new_values.join(', ')}]`).join('; '))}</div></div>`);
    }
    if (diff.distribution_shifts?.length) {
      cards.push(`<div class="drift-card warn"><strong style="color:var(--status-warn-text);">Price Shift</strong><div style="font-size:12.5px;">${esc(diff.distribution_shifts.map((d) => `${d.field} avg ₹${fmtNum(d.baseline_value)} -> ₹${fmtNum(d.current_value)} (${d.shift_pct > 0 ? '+' : ''}${d.shift_pct}%)`).join('; '))}</div></div>`);
    }
    if (diff.has_significant_volume_shift) {
      cards.push(`<div class="drift-card warn"><strong style="color:var(--status-warn-text);">Row Count Change</strong><div style="font-size:12.5px;">${diff.incoming_record_count} uploaded vs ${diff.baseline_record_count} expected (${sign}${diff.volume_shift_pct}%).</div></div>`);
    }

    cardsBox.innerHTML = cards.length
      ? cards.join('')
      : '<div class="alert-banner success" style="grid-column:1 / -1; margin-bottom:0;">All columns, formats, and counts match the expected format.</div>';

    tbody.innerHTML = (diff.column_comparison || []).map((c) => {
      const badgeCls = c.status === 'MATCH' ? 'badge-ok' : (c.status === 'ADDED' ? 'badge-warn' : 'badge-err');
      const statusLabel = c.status === 'MATCH'
        ? 'Match'
        : (c.status === 'ADDED' ? 'Added' : (c.status === 'REMOVED' ? 'Removed' : 'Changed'));
      return `
        <tr>
          <td class="mono">${c.baseline_type === '—' ? '<span style="color:var(--text-muted);">Not expected</span>' : `<strong>${esc(c.column)}</strong> (${esc(c.baseline_type)})`}</td>
          <td class="mono">${c.incoming_type === '—' ? '<span style="color:var(--status-err-text);">Removed</span>' : `<strong>${esc(c.column)}</strong> (${esc(c.incoming_type)})`}</td>
          <td><span class="badge ${badgeCls}">${esc(statusLabel)}</span></td>
          <td class="num-col">${c.null_count}</td>
          <td class="mono" style="color:var(--text-secondary);">${esc(c.sample)}</td>
        </tr>
      `;
    }).join('');
  }

  function renderAdvDistribution() {
    if (!state.overview) return;
    const runsSeries = state.overview.charts.runs_volume_and_quality || [];
    const catSeries = [...(state.overview.charts.category_distribution || [])].sort((a, b) => Number(b.avg_price) - Number(a.avg_price));

    // Chart 1: Smooth spline + soft area chart across all inspections (Received, Valid Clean, Held / Drift)
    const c1 = document.getElementById('adv-chart-runs');
    if (!runsSeries.length) {
      c1.innerHTML = '<div class="empty-state">No inspections yet.</div>';
    } else {
      const w = 560, h = 258, pL = 36, pR = 20, pT = 26, pB = 34, plotW = w - pL - pR, plotH = h - pT - pB;
      const maxV = Math.max(20, Math.ceil(Math.max(...runsSeries.map((s) => Number(s.total_records || 0))) / 5) * 5);
      const yS = (v) => pT + plotH - (Number(v || 0) / maxV) * plotH;
      const stepX = runsSeries.length > 1 ? plotW / (runsSeries.length - 1) : plotW / 2;
      const xAt = (idx) => (runsSeries.length === 1 ? pL + plotW / 2 : pL + idx * stepX);
      const baseLineY = yS(15);
      const runsById = new Map((state.runs || []).map((r) => [Number(r.id), r]));

      const receivedPts = runsSeries.map((r, i) => ({ x: xAt(i), y: yS(r.total_records) }));
      const validPts = runsSeries.map((r, i) => ({ x: xAt(i), y: yS(r.valid_combined) }));
      const heldPts = runsSeries.map((r, i) => ({ x: xAt(i), y: yS(r.quarantined_total) }));

      const receivedD = buildSmoothSplinePath(receivedPts);
      const validD = buildSmoothSplinePath(validPts);
      const heldD = buildSmoothSplinePath(heldPts);
      const receivedAreaD = receivedPts.length > 1
        ? `${receivedD} L ${receivedPts[receivedPts.length - 1].x.toFixed(1)} ${(pT + plotH).toFixed(1)} L ${receivedPts[0].x.toFixed(1)} ${(pT + plotH).toFixed(1)} Z`
        : '';
      const validAreaD = validPts.length > 1
        ? `${validD} L ${validPts[validPts.length - 1].x.toFixed(1)} ${(pT + plotH).toFixed(1)} L ${validPts[0].x.toFixed(1)} ${(pT + plotH).toFixed(1)} Z`
        : '';

      let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" class="chart-svg-responsive adv-spline-svg" role="img" aria-label="Record volume and quality trends by inspection">`;
      svg += `
        <defs>
          <linearGradient id="advAmberArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#F08A24" stop-opacity="0.32" />
            <stop offset="100%" stop-color="#F08A24" stop-opacity="0.01" />
          </linearGradient>
          <linearGradient id="advTealArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#2DD4BF" stop-opacity="0.18" />
            <stop offset="100%" stop-color="#2DD4BF" stop-opacity="0.01" />
          </linearGradient>
        </defs>
      `;

      [0, 5, 10, 15, maxV].filter((v, i, a) => a.indexOf(v) === i && v <= maxV).forEach((g) => {
        const y = yS(g);
        svg += `<line x1="${pL}" y1="${y}" x2="${w - pR}" y2="${y}" stroke="rgba(255,255,255,0.085)" />`;
        svg += `<text x="${pL - 8}" y="${y + 4}" text-anchor="end" font-size="10.5" fill="rgba(247,245,242,0.58)" font-family="JetBrains Mono, monospace">${g}</text>`;
      });

      svg += `<line x1="${pL}" y1="${baseLineY}" x2="${w - pR}" y2="${baseLineY}" stroke="#F08A24" stroke-dasharray="4 3" opacity="0.68" />`;

      const tooltipPayloads = [];
      runsSeries.forEach((run, i) => {
        const cx = xAt(i);
        const pendingCnt = run.pending_approval_count || 0;
        const qualityCnt = run.missing_count + run.duplicate_count + run.invalid_count;
        const sh = run.volume_shift_pct === 0 ? '0%' : `${run.volume_shift_pct > 0 ? '+' : ''}${run.volume_shift_pct}%`;
        const fullRunLabel = run.id ? fmtRunId(run.id) : String(run.short_label || '').replace(/\bRun\b/g, 'Inspection');
        const compactLabel = run.id ? fmtRunShort(run.id) : String(run.short_label || '').replace(/^(?:Inspection|Run)\s*/i, '');
        const fullSourceName = formatRunSourceDisplay(runsById.get(Number(run.id))) || run.label || '';
        const titleText = `${fullRunLabel} — ${fullSourceName} | ${run.total_records} records (${sh} vs expected format) | Valid: ${run.valid_combined}, Held: ${run.quarantined_total} (Waiting: ${pendingCnt}, Quality: ${qualityCnt}, Format: ${run.schema_quarantined_count})`;

        svg += `<line x1="${cx}" y1="${pT}" x2="${cx}" y2="${pT + plotH}" stroke="rgba(255,255,255,0.07)" stroke-dasharray="3 4" />`;
        svg += `<text x="${cx}" y="${h - 9}" text-anchor="middle" font-size="10.5" font-weight="600" fill="rgba(247,245,242,0.72)" font-family="JetBrains Mono, monospace">${esc(compactLabel)}</text>`;

        tooltipPayloads.push({
          idx: i,
          runId: run.id,
          cxRatio: cx / w,
          cyRatio: Math.max(0.12, Math.min(0.76, receivedPts[i].y / h)),
          title: `${fullRunLabel} (${sh} vs expected)`,
          source: fullSourceName,
          summary: `${run.total_records} received · Valid ${run.valid_combined} · Held ${run.quarantined_total} (Wait ${pendingCnt} · Qual ${qualityCnt} · Fmt ${run.schema_quarantined_count})`,
          ariaText: titleText,
          html: `
            <div class="chart-tooltip-title">${esc(`${fullRunLabel} (${sh} vs expected)`)}</div>
            <div class="chart-tooltip-source">${esc(fullSourceName)}</div>
            <div class="chart-tooltip-metrics mono">${esc(`${run.total_records} received · Valid ${run.valid_combined} · Held ${run.quarantined_total} (Wait ${pendingCnt} · Qual ${qualityCnt} · Fmt ${run.schema_quarantined_count})`)}</div>
          `
        });
      });

      if (receivedAreaD) svg += `<path d="${receivedAreaD}" fill="url(#advAmberArea)" class="chart-area-reveal" />`;
      if (validAreaD) svg += `<path d="${validAreaD}" fill="url(#advTealArea)" class="chart-area-reveal" />`;
      svg += `<path d="${heldD}" fill="none" stroke="#F87171" stroke-width="1.9" stroke-dasharray="4 3" opacity="0.88" />`;
      svg += `<path d="${validD}" fill="none" stroke="#2DD4BF" stroke-width="2.35" stroke-linecap="round" class="chart-line-reveal" />`;
      svg += `<path d="${receivedD}" fill="none" stroke="#F08A24" stroke-width="2.8" stroke-linecap="round" class="chart-line-reveal" />`;

      runsSeries.forEach((run, i) => {
        const rp = receivedPts[i];
        const vp = validPts[i];
        const hp = heldPts[i];
        const tipInfo = tooltipPayloads[i];
        const labelY = Math.abs(rp.y - baseLineY) < 11 ? rp.y - 12 : Math.max(13, rp.y - 9);

        svg += `<g class="chart-bar-group adv-line-node" data-bar-idx="${i}" data-run-id="${run.id}" tabindex="0" role="button" aria-label="${esc(tipInfo.ariaText)}">`;
        svg += `<title>${esc(tipInfo.ariaText)}</title>`;
        if (run.quarantined_total > 0) {
          svg += `<circle cx="${hp.x}" cy="${hp.y}" r="3" fill="#F87171" stroke="rgba(20,21,24,0.85)" stroke-width="1.2" />`;
        }
        svg += `<circle cx="${vp.x}" cy="${vp.y}" r="3.4" fill="#2DD4BF" stroke="rgba(20,21,24,0.85)" stroke-width="1.4" />`;
        svg += `<circle cx="${rp.x}" cy="${rp.y}" r="4.5" fill="#F08A24" stroke="#FFFFFF" stroke-width="1.6" class="node-amber-dot" />`;
        svg += `<text x="${rp.x}" y="${labelY}" text-anchor="middle" font-size="10.5" font-weight="600" fill="#F7F5F2" font-family="JetBrains Mono, monospace">${run.total_records}</text>`;
        svg += `<rect x="${rp.x - Math.max(14, stepX / 2)}" y="${pT - 8}" width="${Math.max(28, stepX)}" height="${plotH + 28}" fill="transparent" class="chart-hit-area" />`;
        svg += '</g>';
      });

      svg += '</svg>';
      c1.innerHTML = `<div class="chart-canvas-wrap">${svg}<div id="adv-runs-tooltip" class="chart-tooltip hidden" role="status" aria-live="polite"></div></div>`;

      bindSplineTooltip({
        wrap: c1.querySelector('.chart-canvas-wrap'),
        tip: c1.querySelector('#adv-runs-tooltip'),
        nodeSelector: '.adv-line-node',
        payloads: tooltipPayloads,
        minBottomPad: 24
      });
    }

    // Chart 2
    const c2 = document.getElementById('adv-chart-categories');
    if (!catSeries.length) {
      c2.innerHTML = '<div class="empty-state">No approved products yet.</div>';
    } else {
      const w = 540, rowH = 42, pT = 14, pB = 34, pL = 82, pR = 148, h = Math.max(244, pT + pB + catSeries.length * rowH), plotW = w - pL - pR;
      const maxP = Math.max(4000, Math.ceil(Math.max(...catSeries.map((c) => Number(c.avg_price))) / 1000) * 1000);
      let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="Average price by category">`;
      [0, 1000, 2000, 3000, maxP].filter((v, i, a) => a.indexOf(v) === i && v <= maxP).forEach((t) => {
        const x = pL + (t / maxP) * plotW;
        svg += `<line x1="${x}" y1="${pT}" x2="${x}" y2="${h - pB}" stroke="rgba(255,255,255,0.09)" />`;
        svg += `<text x="${x}" y="${h - 10}" text-anchor="middle" font-size="10.5" fill="rgba(247,245,242,0.58)" font-family="JetBrains Mono, monospace">₹${t.toLocaleString('en-IN')}</text>`;
      });
      catSeries.forEach((item, i) => {
        const y = pT + i * rowH;
        const bw = Math.max(6, (Number(item.avg_price) / maxP) * plotW);
        svg += `<text x="${pL - 10}" y="${y + 21}" text-anchor="end" font-size="12" font-weight="500" fill="#F7F5F2">${esc(item.category)}</text>`;
        svg += `<rect x="${pL}" y="${y + 7}" width="${bw}" height="20" fill="#2DD4BF" rx="5" />`;
        svg += `<text x="${pL + bw + 8}" y="${y + 21}" font-size="11.5" font-weight="500" fill="rgba(247,245,242,0.88)" font-family="JetBrains Mono, monospace">₹${fmtNum(item.avg_price)} (${item.record_count} items)</text>`;
      });
      svg += '</svg>';
      c2.innerHTML = svg;
    }
  }

  function renderAdvHistory() {
    const sorted = [...(state.runs || [])].sort((a, b) => Number(b.id) - Number(a.id));
    const tbody = document.getElementById('adv-history-tbody');
    const cardsBox = document.getElementById('adv-history-cards');

    tbody.innerHTML = sorted.map((r) => `
      <tr>
        <td class="mono nowrap"><strong>${esc(fmtRunId(r.id))}</strong></td>
        <td class="history-source-cell" style="font-weight:500;">${esc(formatRunSourceDisplay(r))}</td>
        <td class="mono nowrap" style="color:var(--text-muted);">${esc(fmtTime(r.executed_at))}</td>
        <td class="num-col">${r.total_records}</td>
        <td class="num-col" style="color:var(--status-ok-text); font-weight:600;">${r.valid_combined}</td>
        <td class="num-col" style="color:${r.quarantined_total > 0 ? 'var(--status-err-text)' : 'var(--text-muted)'}; font-weight:600;">${r.quarantined_total}</td>
        <td class="num-col">${r.volume_shift_pct > 0 ? '+' : ''}${r.volume_shift_pct}%</td>
        <td>${fmtSchemaBadge(r.schema_status)}</td>
        <td style="text-align:right;">
          <div class="action-group">
            <button type="button" class="btn btn-sm btn-primary btn-run-details" data-id="${r.id}">Details</button>
            <button type="button" class="btn btn-sm btn-ghost btn-adv-open-schema" data-id="${r.id}">Format Check</button>
          </div>
        </td>
      </tr>
    `).join('') || '<tr><td colspan="9" class="empty-state">No inspections yet.</td></tr>';

    if (cardsBox) {
      cardsBox.innerHTML = sorted.map((r) => `
        <article class="history-mobile-card">
          <div class="hmc-top">
            <span class="mono activity-run-id">${esc(fmtRunId(r.id))}</span>
            <span class="hmc-date mono">${esc(fmtTime(r.executed_at))}</span>
          </div>
          <div class="hmc-source mono">${esc(formatRunSourceDisplay(r))}</div>
          <div class="hmc-stats">
            <div class="hmc-stat"><span class="hmc-k">Received</span><strong class="tnum">${r.total_records}</strong></div>
            <div class="hmc-stat"><span class="hmc-k">Valid</span><strong class="tnum" style="color:var(--status-ok-text);">${r.valid_combined}</strong></div>
            <div class="hmc-stat"><span class="hmc-k">Held</span><strong class="tnum" style="color:${r.quarantined_total > 0 ? 'var(--status-err-text)' : 'var(--text-muted)'};">${r.quarantined_total}</strong></div>
            <div class="hmc-stat"><span class="hmc-k">Shift</span><strong class="tnum">${r.volume_shift_pct > 0 ? '+' : ''}${r.volume_shift_pct}%</strong></div>
          </div>
          <div class="hmc-footer">
            <div>${fmtSchemaBadge(r.schema_status)}</div>
            <div class="action-group">
              <button type="button" class="btn btn-sm btn-primary btn-run-details" data-id="${r.id}">Details</button>
              <button type="button" class="btn btn-sm btn-ghost btn-adv-open-schema" data-id="${r.id}">Format Check</button>
            </div>
          </div>
        </article>
      `).join('') || '<div class="empty-state">No inspections yet.</div>';
    }

    const bindHistoryRowActions = (root) => {
      if (!root) return;
      root.querySelectorAll('.btn-run-details').forEach((btn) => {
        btn.addEventListener('click', () => {
          openReviewForRun(btn.dataset.id);
        });
      });

      root.querySelectorAll('.btn-adv-open-schema').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.selectedAdvSchemaRunId = Number(btn.dataset.id);
          state.userSelectedAdvSchemaRun = true;
          switchView('adv-schema');
        });
      });
    };

    bindHistoryRowActions(tbody);
    bindHistoryRowActions(cardsBox);
  }

  function renderAdvQuality() {
    const runs = [...(state.runs || [])].sort((a, b) => Number(b.id) - Number(a.id));
    const total = runs.reduce((a, r) => a + r.total_records, 0);
    const valid = runs.reduce((a, r) => a + r.valid_combined, 0);
    const qual = runs.reduce((a, r) => a + r.missing_count + r.duplicate_count + r.invalid_count, 0);
    const drift = runs.reduce((a, r) => a + r.schema_quarantined_count, 0);

    const bar = document.getElementById('adv-dq-bar');
    if (total > 0) {
      bar.innerHTML = `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--text-secondary); margin-bottom:6px; gap:8px; flex-wrap:wrap;">
          <span><strong>${valid}</strong> valid (${((valid / total) * 100).toFixed(1)}%)</span>
          <span><strong>${qual}</strong> data issues · <strong>${drift}</strong> format / category issues</span>
        </div>
        <div class="quality-bar-track">
          <div style="width:${(valid / total) * 100}%; background:var(--chart-valid);"></div>
          <div style="width:${(qual / total) * 100}%; background:var(--chart-quality);"></div>
          <div style="width:${(drift / total) * 100}%; background:var(--chart-drift);"></div>
        </div>
      `;
    } else {
      bar.innerHTML = '';
    }

    document.getElementById('adv-dq-tbody').innerHTML = runs.map((r) => `
      <tr>
        <td class="mono nowrap"><strong>${esc(fmtRunId(r.id))}</strong></td>
        <td>${esc(formatRunSourceDisplay(r))}</td>
        <td class="num-col">${r.total_records}</td>
        <td class="num-col" style="color:var(--status-ok-text); font-weight:600;">${r.valid_combined}</td>
        <td class="num-col">${r.missing_count}</td>
        <td class="num-col">${r.duplicate_count}</td>
        <td class="num-col">${r.invalid_count}</td>
        <td class="num-col">${r.schema_quarantined_count}</td>
      </tr>
    `).join('') || '<tr><td colspan="8" class="empty-state">No data checks yet.</td></tr>';
  }

  // ========================================================================
  // 10. ADVANCED ANALYSIS: ORIGINAL UPLOADS
  // ========================================================================
  async function loadAdvRawArchive() {
    const connEl = document.getElementById('mongo-conn-state');
    const metaEl = document.getElementById('mongo-conn-meta');
    const noticeEl = document.getElementById('mongo-status-notice');
    const archiveBtn = document.getElementById('btn-mongo-archive-prepared');
    const tbody = document.getElementById('mongo-batches-tbody');

    try {
      const [statusRes, batchesRes] = await Promise.all([
        api('/api/mongo/status'),
        api('/api/mongo/batches')
      ]);

      const m = statusRes.mongo;
      state.mongoSummary = m;
      state.mongoBatches = batchesRes.batches || [];
      updateSidebarDatabaseStatus(state.overview?.sqlite_status || { connected: true }, m);

      document.getElementById('mongo-batch-count').textContent = fmtNum(m.total_batches);
      document.getElementById('mongo-raw-count').textContent = fmtNum(m.total_raw_records);

      if (m.connected) {
        connEl.innerHTML = '<span class="badge badge-ok">Connected</span>';
        metaEl.textContent = `${m.target} · DB: ${m.database_name}`;
        noticeEl.classList.add('hidden');
        archiveBtn.disabled = false;
      } else {
        connEl.innerHTML = '<span class="badge badge-warn">Disconnected</span>';
        metaEl.textContent = `${m.target} · DB: ${m.database_name}`;
        noticeEl.className = 'alert-banner warning';
        noticeEl.textContent = m.setup_hint || 'Cloud backup is disconnected. Local inspection continues normally.';
        noticeEl.classList.remove('hidden');
        archiveBtn.disabled = true;
      }

      if (!m.connected) {
        tbody.innerHTML = '<tr><td colspan="8" class="empty-state"><h4>Cloud Storage Disconnected</h4><p>Check your connection settings, then click Refresh.</p></td></tr>';
        document.getElementById('mongo-batch-detail-panel').classList.add('hidden');
        return;
      }

      if (state.mongoBatches.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" class="empty-state"><h4>No files saved yet</h4><p>Import a file or save a copy above.</p></td></tr>';
        return;
      }

      tbody.innerHTML = state.mongoBatches.map((b) => {
        const cols = (b.detectedSchema && b.detectedSchema.columnOrder) ? b.detectedSchema.columnOrder : [];
        const runText = b.pipelineRunId
          ? `<button type="button" class="btn btn-sm btn-ghost mono btn-mongo-jump-run" data-run-id="${b.pipelineRunId}">${esc(fmtRunId(b.pipelineRunId))}</button>`
          : '<span style="color:var(--text-muted);">Unlinked</span>';
        const statusCls = b.archiveStatus === 'LINKED_TO_RUN' ? 'badge-ok' : (b.archiveStatus === 'TEST_UNPROCESSED' ? 'badge-warn' : 'badge-info');
        const statusLabel = b.archiveStatus === 'LINKED_TO_RUN'
          ? 'Linked'
          : (b.archiveStatus === 'TEST_UNPROCESSED' ? 'Test Copy' : b.archiveStatus);
        const cleanSourceName = String(b.sourceName || '').replace(/^Uploaded:\s*/i, '').trim() || b.originalFilename;
        return `
          <tr>
            <td>
              <div style="font-weight:600; color:var(--text-primary);">${esc(cleanSourceName)}</div>
              <div class="mono" style="font-size:11.5px; color:var(--text-muted);">${esc(b.originalFilename)}</div>
            </td>
            <td><span class="badge badge-neutral badge-plain">${esc(String(b.fileFormat || '').toUpperCase())}</span></td>
            <td class="mono nowrap" style="color:var(--text-muted);">${esc(fmtTime(b.importedAt))}</td>
            <td class="num-col">${b.rowCount}</td>
            <td class="mono" style="font-size:11.5px; color:var(--text-secondary);">${cols.length} cols (${esc(cols.slice(0, 4).join(', '))}${cols.length > 4 ? '…' : ''})</td>
            <td>${runText}</td>
            <td><span class="badge ${statusCls}" title="${esc(b.archiveStatus)}">${esc(statusLabel)}</span></td>
            <td style="text-align:right;"><button type="button" class="btn btn-sm btn-mongo-inspect-batch" data-id="${esc(b._id)}">Inspect</button></td>
          </tr>
        `;
      }).join('');

      tbody.querySelectorAll('.btn-mongo-inspect-batch').forEach((btn) => {
        btn.addEventListener('click', () => loadMongoBatchDetail(btn.dataset.id));
      });
      tbody.querySelectorAll('.btn-mongo-jump-run').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.selectedAdvSchemaRunId = Number(btn.dataset.runId);
          state.userSelectedAdvSchemaRun = true;
          switchView('adv-schema');
        });
      });
    } catch (err) {
      connEl.innerHTML = '<span class="badge badge-err">Error</span>';
      noticeEl.className = 'alert-banner error';
      noticeEl.textContent = `Unable to check cloud storage: ${err.message}`;
      noticeEl.classList.remove('hidden');
    }
  }

  async function loadMongoBatchDetail(batchId) {
    try {
      const data = await api(`/api/mongo/batches/${encodeURIComponent(batchId)}`);
      state.activeMongoBatchDetail = data;
      const { batch, records } = data;

      document.getElementById('mongo-detail-title').textContent = `Saved File: ${batch.originalFilename}`;
      document.getElementById('mongo-detail-meta').textContent = `Batch ID: ${batch._id} · Fingerprint: ${batch.schemaFingerprint} · Hash: ${String(batch.contentHash || '').slice(0, 14)}… · ${fmtRunId(batch.pipelineRunId)}`;

      const cols = batch.detectedSchema?.columnOrder || [];
      const colMap = batch.detectedSchema?.columns || {};
      document.getElementById('mongo-detail-schema-tbody').innerHTML = cols.map((col) => {
        const info = colMap[col] || {};
        return `
          <tr>
            <td class="mono"><strong>${esc(col)}</strong></td>
            <td class="mono">${esc(info.type || 'string')}</td>
            <td class="num-col">${info.nullCount ?? 0}</td>
            <td class="mono" style="color:var(--text-secondary);">${esc((info.samples || []).join(', ') || '—')}</td>
          </tr>
        `;
      }).join('');

      const recTbody = document.getElementById('mongo-detail-records-tbody');
      recTbody.innerHTML = records.map((r, idx) => {
        const keys = Object.keys(r.payload || {});
        const prodId = r.lineage?.product_id || '—';
        let statusHtml = '<span class="badge badge-neutral">Original Only</span>';
        if (r.lineage?.curated_record) statusHtml = '<span class="badge badge-ok">In Clean Catalogue</span>';
        else if (r.lineage?.quarantine_record) statusHtml = '<span class="badge badge-warn">Needs Review</span>';
        return `
          <tr>
            <td class="num-col mono">${r.rowNumber}</td>
            <td class="mono"><strong>${esc(prodId)}</strong></td>
            <td class="mono" style="font-size:11.5px; color:var(--text-secondary);">${esc(keys.join(', '))}</td>
            <td>${statusHtml}</td>
            <td style="text-align:right;"><button type="button" class="btn btn-sm btn-mongo-compare-row" data-idx="${idx}">Compare</button></td>
          </tr>
        `;
      }).join('');

      recTbody.querySelectorAll('.btn-mongo-compare-row').forEach((btn) => {
        btn.addEventListener('click', () => {
          const rec = records[Number(btn.dataset.idx)];
          if (rec) renderRecordLineageComparison(rec);
        });
      });

      document.getElementById('mongo-lineage-box').classList.add('hidden');
      document.getElementById('mongo-batch-detail-panel').classList.remove('hidden');
      document.getElementById('mongo-batch-detail-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      showBanner(`Unable to load file details: ${err.message}`, 'error');
    }
  }

  function renderRecordLineageComparison(rawDoc) {
    const qRec = rawDoc.lineage?.quarantine_record || null;
    const cRec = rawDoc.lineage?.curated_record || null;

    document.getElementById('mongo-lineage-grid').innerHTML = `
      <div class="lineage-card">
        <div class="lineage-card-title">1. Original Record</div>
        <div class="lineage-card-sub">Original upload (Row #${rawDoc.rowNumber}, unchanged)</div>
        <pre class="json-code-box">${esc(JSON.stringify(rawDoc.payload, null, 2))}</pre>
      </div>
      <div class="lineage-card">
        <div class="lineage-card-title">2. Review Record</div>
        <div class="lineage-card-sub">Needs Review entry</div>
        <pre class="json-code-box">${qRec ? esc(JSON.stringify(qRec, null, 2)) : 'No review entry — passed checks directly or not processed.'}</pre>
      </div>
      <div class="lineage-card">
        <div class="lineage-card-title">3. Clean Catalogue Record</div>
        <div class="lineage-card-sub">Approved product data</div>
        <pre class="json-code-box">${cRec ? esc(JSON.stringify(cRec, null, 2)) : 'Not in Clean Catalogue yet.'}</pre>
      </div>
    `;
    document.getElementById('mongo-lineage-box').classList.remove('hidden');
  }

  // ========================================================================
  // CONFIRMATION MODAL & EVENT BINDING
  // ========================================================================
  function closeAllModals() {
    closeAllCustomSelects(false);
    document.getElementById('product-modal-backdrop').classList.add('hidden');
    document.getElementById('confirm-modal-backdrop').classList.add('hidden');
    state.pendingConfirm = null;
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      state.lastFocus.focus();
      state.lastFocus = null;
    }
  }

  function openConfirmModal({ title, message, confirmLabel, requiredPhrase = null, onConfirm }) {
    state.lastFocus = document.activeElement;
    state.pendingConfirm = onConfirm;
    document.getElementById('confirm-modal-title').textContent = title;
    document.getElementById('confirm-modal-message').textContent = message;
    const proc = document.getElementById('confirm-modal-proceed');
    proc.textContent = confirmLabel || 'Confirm';

    const wrap = document.getElementById('confirm-type-wrap');
    const inp = document.getElementById('confirm-type-input');
    const lbl = document.getElementById('confirm-type-label');

    if (requiredPhrase) {
      lbl.innerHTML = `Type <code class="mono">${esc(requiredPhrase)}</code> to confirm:`;
      inp.value = '';
      inp.dataset.requiredPhrase = requiredPhrase;
      wrap.classList.remove('hidden');
      proc.disabled = true;
    } else {
      inp.value = '';
      delete inp.dataset.requiredPhrase;
      wrap.classList.add('hidden');
      proc.disabled = false;
    }

    document.getElementById('confirm-modal-backdrop').classList.remove('hidden');
    (requiredPhrase ? inp : document.getElementById('confirm-modal-cancel')).focus();
  }

  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    document.getElementById('btn-mobile-menu').addEventListener('click', () => {
      if (window.innerWidth <= 768) {
        const opening = !document.getElementById('app-sidebar').classList.contains('open');
        setMobileSidebar(opening);
      } else {
        setDesktopRailExpanded(!state.railExpanded);
      }
    });
    document.getElementById('btn-sidebar-close').addEventListener('click', () => {
      if (window.innerWidth <= 768) setMobileSidebar(false);
      else setDesktopRailExpanded(false, true);
    });
    document.getElementById('sidebar-scrim').addEventListener('click', () => setMobileSidebar(false));
    document.getElementById('status-banner-close').addEventListener('click', hideBanner);

    // Home navigation & chart filter
    document.getElementById('btn-home-see-history').addEventListener('click', () => switchView('adv-history'));
    document.getElementById('btn-home-quality-link')?.addEventListener('click', () => switchView('adv-quality'));
    document.getElementById('btn-home-dist-link')?.addEventListener('click', () => switchView('adv-distribution'));
    document.getElementById('btn-home-raw-link')?.addEventListener('click', () => switchView('adv-raw-archive'));
    document.querySelectorAll('.quick-act-btn[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.goto));
    });
    document.getElementById('home-chart-scope')?.addEventListener('change', (e) => {
      state.homeChartScope = e.target.value;
      renderHomeTrendChart(state.overview?.charts?.runs_volume_and_quality || []);
    });

    // Import page: Upload File (CSV / JSON)
    const uploadPanel = document.getElementById('upload-dataset-panel');
    const uploadInput = document.getElementById('upload-file-input');
    const uploadDropzone = document.getElementById('upload-dropzone');

    document.getElementById('btn-toggle-upload').addEventListener('click', () => {
      const opening = uploadPanel.classList.contains('hidden');
      if (opening) {
        uploadPanel.classList.remove('hidden');
        uploadPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        document.getElementById('btn-choose-file').focus();
      } else {
        resetUploadDraft(true);
      }
    });

    document.getElementById('btn-choose-file').addEventListener('click', () => {
      uploadInput.value = '';
      uploadInput.click();
    });

    uploadInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) handleSelectedUploadFile(file);
    });

    uploadDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      uploadDropzone.classList.add('drag-over');
    });
    uploadDropzone.addEventListener('dragleave', () => {
      uploadDropzone.classList.remove('drag-over');
    });
    uploadDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      uploadDropzone.classList.remove('drag-over');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleSelectedUploadFile(file);
    });

    document.getElementById('btn-upload-remove').addEventListener('click', () => resetUploadDraft(false));
    document.getElementById('btn-upload-close').addEventListener('click', () => resetUploadDraft(true));
    document.getElementById('btn-upload-cancel').addEventListener('click', () => resetUploadDraft(true));
    document.getElementById('btn-upload-cancel-empty').addEventListener('click', () => resetUploadDraft(true));
    document.getElementById('btn-upload-cancel-footer').addEventListener('click', () => resetUploadDraft(true));

    document.getElementById('btn-inspect-upload').addEventListener('click', async () => {
      if (!state.uploadedDraft) return;
      const btn = document.getElementById('btn-inspect-upload');
      btn.disabled = true;
      btn.textContent = 'Inspecting…';
      clearUploadError();
      try {
        const { run, mongo_archive } = await api('/api/uploads/inspect', {
          method: 'POST',
          body: JSON.stringify({
            filename: state.uploadedDraft.filename,
            format: state.uploadedDraft.format,
            content: state.uploadedDraft.content
          })
        });
        state.lastInspectedRun = run;
        state.lastMongoArchive = mongo_archive || null;
        state.selectedAdvSchemaRunId = run.id;
        state.userSelectedAdvSchemaRun = true;
        await refreshAll();
        renderImportResultSummary(run);
        showBanner(plainRunDecision(run), run.schema_status === 'INCOMPATIBLE_DRIFT' ? 'warning' : 'info');
        document.getElementById('import-result-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (err) {
        showUploadError(`Inspection failed: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Inspect File';
      }
    });

    // Import page: Inspect Prepared Sample Dataset
    document.getElementById('btn-inspect-data').addEventListener('click', async () => {
      const btn = document.getElementById('btn-inspect-data');
      btn.disabled = true;
      btn.textContent = 'Inspecting…';
      try {
        const { run, mongo_archive } = await api('/api/pipeline/run', {
          method: 'POST',
          body: JSON.stringify({ source_key: state.selectedSourceKey, auto_remap: false })
        });
        state.lastInspectedRun = run;
        state.lastMongoArchive = mongo_archive || null;
        state.selectedAdvSchemaRunId = run.id;
        state.userSelectedAdvSchemaRun = true;
        await refreshAll();
        showBanner(plainRunDecision(run), run.schema_status === 'INCOMPATIBLE_DRIFT' ? 'warning' : 'success');
      } catch (err) {
        showBanner(`Inspection failed: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Inspect Data';
      }
    });

    document.getElementById('btn-import-go-review').addEventListener('click', () => switchView('review'));

    document.getElementById('btn-run-all-stages').addEventListener('click', async () => {
      try {
        await api('/api/pipeline/run-all', { method: 'POST' });
        state.lastInspectedRun = null;
        await refreshAll();
        showBanner('All 4 sample files inspected.', 'success');
      } catch (err) {
        showBanner(`Re-inspection failed: ${err.message}`, 'error');
      }
    });

    document.getElementById('btn-reset-demo').addEventListener('click', () => {
      openConfirmModal({
        title: 'Reset Demo Data',
        message: 'Clear current products, review items, and history to start fresh.',
        confirmLabel: 'Reset Data',
        requiredPhrase: 'RESET DATAGUARD',
        onConfirm: async () => {
          await api('/api/pipeline/reset', { method: 'POST' });
          state.lastInspectedRun = null;
          await refreshAll();
          showBanner('Demo data reset.', 'info');
        }
      });
    });

    document.getElementById('btn-review-clear-run').addEventListener('click', clearReviewRunFilter);

    // Review & Fix filter pills
    document.querySelectorAll('#review-filter-pills .pill-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#review-filter-pills .pill-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        if (btn.dataset.status === 'PROMOTED') {
          state.reviewFilterStatus = 'PROMOTED';
          state.reviewFilterIssue = 'ALL';
        } else {
          state.reviewFilterStatus = 'QUARANTINED';
          state.reviewFilterIssue = btn.dataset.issue || 'ALL';
        }
        loadReviewList();
      });
    });

    // Review & Fix side panel
    document.getElementById('btn-drawer-close').addEventListener('click', closeReviewDrawer);
    document.getElementById('btn-drawer-cancel').addEventListener('click', closeReviewDrawer);

    ['fix-product-id', 'fix-product-name', 'fix-category', 'fix-size', 'fix-color', 'fix-price', 'fix-currency', 'fix-updated-at'].forEach((id) => {
      const el = document.getElementById(id);
      const fieldName = el.dataset.field || null;

      if (fieldName) {
        el.addEventListener('focus', () => openSuggestionsIfEligible(fieldName));
        el.addEventListener('click', () => openSuggestionsIfEligible(fieldName));
        el.addEventListener('keydown', (e) => {
          const pop = document.getElementById('field-suggestion-popover');
          if (!pop || state.activeSuggestionField !== fieldName) return;
          const items = Array.from(pop.querySelectorAll('.suggestion-item'));
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeSuggestionPopover();
            return;
          }
          if (!items.length) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            state.activeSuggestionIndex = (state.activeSuggestionIndex + 1) % items.length;
            items.forEach((b, i) => b.setAttribute('aria-selected', i === state.activeSuggestionIndex ? 'true' : 'false'));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            state.activeSuggestionIndex = state.activeSuggestionIndex <= 0 ? items.length - 1 : state.activeSuggestionIndex - 1;
            items.forEach((b, i) => b.setAttribute('aria-selected', i === state.activeSuggestionIndex ? 'true' : 'false'));
          } else if (e.key === 'Enter' && state.activeSuggestionIndex >= 0) {
            e.preventDefault();
            const picked = items[state.activeSuggestionIndex];
            if (picked) applySuggestionChoice(fieldName, picked.dataset.value);
          }
        });
      }

      const handleEdit = () => {
        state.validatedDraftPayload = null;
        document.getElementById('btn-approve-product').disabled = true;
        document.getElementById('drawer-validation-ok').classList.add('hidden');
        highlightDrawerFields();
        if (fieldName === 'category' || fieldName === 'size') {
          refreshDrawerSuggestions();
        }
        if (fieldName) {
          if (getFieldValidationProblem(fieldName) && document.activeElement === el) {
            renderSuggestionPopover(fieldName);
          } else if (!getFieldValidationProblem(fieldName) && state.activeSuggestionField === fieldName) {
            closeSuggestionPopover();
          }
        }
      };

      el.addEventListener('input', handleEdit);
      el.addEventListener('change', handleEdit);
    });

    document.addEventListener('mousedown', (e) => {
      if (!state.activeSuggestionField) return;
      if (!e.target.closest('.suggest-field-wrap')) {
        closeSuggestionPopover();
      }
    });

    // Step 1: Save Correction (Revalidate!)
    document.getElementById('review-fix-form').addEventListener('submit', (e) => {
      e.preventDefault();
      validateCorrectionDraft();
    });

    // Step 2: Approve & Save to Catalogue (Persist in SQLite!)
    document.getElementById('btn-approve-product').addEventListener('click', async () => {
      if (!state.activeQuarantineItem || !state.validatedDraftPayload) return;
      const btn = document.getElementById('btn-approve-product');
      const qId = state.activeQuarantineItem.id;
      const payload = state.validatedDraftPayload;
      btn.disabled = true;
      btn.textContent = 'Saving…';
      try {
        await api(`/api/quarantine/${qId}/resolve`, {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        closeReviewDrawer();
        await refreshAll();
        showBanner(`Approved "${payload.product_name}" (${payload.product_id}).`, 'success');
      } catch (err) {
        const errBox = document.getElementById('drawer-validation-error');
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
        errBox.focus();
      } finally {
        btn.textContent = 'Approve';
      }
    });

    // Clean Catalogue CRUD
    document.getElementById('catalogue-search').addEventListener('input', loadCatalogue);
    document.getElementById('catalogue-filter-category').addEventListener('change', loadCatalogue);
    document.getElementById('btn-add-product').addEventListener('click', () => openProductModal('add'));
    document.getElementById('btn-product-modal-close').addEventListener('click', closeAllModals);
    document.getElementById('btn-product-modal-cancel').addEventListener('click', closeAllModals);

    document.getElementById('product-modal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const mode = document.getElementById('pm-mode').value;
      const id = document.getElementById('pm-id').value;
      const errBox = document.getElementById('product-modal-error');

      const payload = {
        product_id: document.getElementById('pm-product-id').value.trim(),
        product_name: document.getElementById('pm-product-name').value.trim(),
        category: document.getElementById('pm-category').value,
        size: document.getElementById('pm-size').value,
        color: document.getElementById('pm-color').value.trim(),
        price: Number(document.getElementById('pm-price').value),
        currency: 'INR',
        updated_at: document.getElementById('pm-updated-at').value.trim()
      };

      const errs = [];
      if (!payload.product_id) errs.push('Product ID is required.');
      if (!payload.product_name) errs.push('Product Name is required.');
      if (!payload.color) errs.push('Colour is required.');
      if (!Number.isFinite(payload.price) || payload.price <= 0 || payload.price > 50000) errs.push('Price must be a positive number up to 50,000 INR.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.updated_at)) errs.push('Updated Date must be YYYY-MM-DD.');

      if (errs.length) {
        errBox.textContent = errs.join(' ');
        errBox.classList.remove('hidden');
        errBox.focus();
        return;
      }

      try {
        if (mode === 'add') {
          await api('/api/records', { method: 'POST', body: JSON.stringify(payload) });
          showBanner(`Added "${payload.product_name}" (${payload.product_id}) to Clean Catalogue.`, 'success');
        } else {
          await api(`/api/records/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showBanner(`Updated "${payload.product_name}" (${payload.product_id}).`, 'success');
        }
        closeAllModals();
        await refreshAll();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
        errBox.focus();
      }
    });

    // Reports & Advanced Analysis links
    document.getElementById('btn-reports-to-schema').addEventListener('click', () => switchView('adv-schema'));
    document.getElementById('btn-reports-to-dist').addEventListener('click', () => switchView('adv-distribution'));
    document.getElementById('adv-schema-select').addEventListener('change', (e) => {
      state.selectedAdvSchemaRunId = Number(e.target.value);
      state.userSelectedAdvSchemaRun = true;
      renderAdvSchema();
    });

    // Raw Source Archive (MongoDB) controls
    document.getElementById('btn-mongo-refresh').addEventListener('click', loadAdvRawArchive);
    document.getElementById('btn-mongo-detail-close').addEventListener('click', () => {
      document.getElementById('mongo-batch-detail-panel').classList.add('hidden');
    });
    document.getElementById('btn-mongo-archive-prepared').addEventListener('click', async () => {
      const sourceKey = document.getElementById('mongo-archive-prepared-select').value;
      try {
        const { mongo_archive } = await api('/api/mongo/archive-prepared', {
          method: 'POST',
          body: JSON.stringify({ source_key: sourceKey })
        });
        showBanner(mongo_archive.message || 'Archived raw source batch to MongoDB.', 'success');
        await loadAdvRawArchive();
      } catch (err) {
        showBanner(`MongoDB archive failed: ${err.message}`, 'error');
      }
    });

    // Confirmation modal
    document.getElementById('confirm-modal-close').addEventListener('click', closeAllModals);
    document.getElementById('confirm-modal-cancel').addEventListener('click', closeAllModals);
    document.getElementById('confirm-type-input').addEventListener('input', (e) => {
      const req = e.target.dataset.requiredPhrase;
      if (!req) return;
      document.getElementById('confirm-modal-proceed').disabled = e.target.value.trim() !== req;
    });
    document.getElementById('confirm-modal-proceed').addEventListener('click', async () => {
      const fn = state.pendingConfirm;
      closeAllModals();
      if (typeof fn === 'function') {
        try { await fn(); } catch (err) { showBanner(`Action failed: ${err.message}`, 'error'); }
      }
    });

    document.addEventListener('pointerdown', (e) => {
      if (activeCustomSelect
          && !activeCustomSelect.menu.contains(e.target)
          && !activeCustomSelect.trigger.contains(e.target)) {
        closeAllCustomSelects(false);
      }
      if (window.innerWidth > 768 && state.railExpanded) {
        const rail = document.getElementById('app-sidebar');
        const toggleBtn = document.getElementById('btn-mobile-menu');
        if (rail && !rail.contains(e.target) && (!toggleBtn || !toggleBtn.contains(e.target))) {
          setDesktopRailExpanded(false);
        }
      }
    });

    window.addEventListener('resize', () => closeAllCustomSelects(false));
    window.addEventListener('scroll', (e) => {
      if (activeCustomSelect && !activeCustomSelect.menu.contains(e.target)) {
        closeAllCustomSelects(false);
      }
    }, true);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (activeCustomSelect) {
          closeAllCustomSelects(true);
          return;
        }
        if (state.activeSuggestionField) {
          closeSuggestionPopover();
          return;
        }
        if (!document.getElementById('review-drawer-backdrop').classList.contains('hidden')) {
          closeReviewDrawer();
          return;
        }
        const prodOpen = !document.getElementById('product-modal-backdrop').classList.contains('hidden');
        const confOpen = !document.getElementById('confirm-modal-backdrop').classList.contains('hidden');
        if (prodOpen || confOpen) {
          closeAllModals();
          return;
        }
        if (window.innerWidth <= 768) {
          setMobileSidebar(false);
        } else if (state.railExpanded) {
          setDesktopRailExpanded(false, true);
        }
      }
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const sp = new URLSearchParams(window.location.search);
    const urlRunId = sp.get('run_id');
    const urlView = sp.get('view');
    let savedRunId = null;
    try { savedRunId = sessionStorage.getItem(STORAGE_KEY_REVIEW_RUN); } catch { }
    const restoredRunId = urlRunId && /^\d+$/.test(urlRunId)
      ? Number(urlRunId)
      : (savedRunId && /^\d+$/.test(savedRunId) ? Number(savedRunId) : null);
    if (restoredRunId && restoredRunId > 0) {
      state.reviewFilterRunId = restoredRunId;
    }

    initAllCustomSelects();
    bindEvents();
    await refreshAll();
    syncAllCustomSelects();

    if (urlView && VIEW_BREADCRUMBS[urlView]) {
      switchView(urlView);
    } else {
      syncUrlState();
    }
  });
})();
