/* Kufar+ Multisearch local presets store (Step 4.3, v2.7.0).
 * Stores presets strictly in chrome.storage.local (kpMultisearchPresetsV1).
 * Exposes globalThis.KufarPlusMultisearchStore and module.exports for Node.js tests. */
(() => {
  'use strict';

  const STORAGE_KEY = 'kpMultisearchPresetsV1';
  const MAX_SOURCES = 5;
  const MAX_PRESETS = 20;
  const MAX_MINUS_WORDS = 50;
  const MAX_LAST_VISIT_IDS = 500;
  const VALID_REGIONS = new Set(['', '7', '5', '1', '2', '3', '4', '6']);
  const VALID_CONDITIONS = new Set(['', 'new', 'used']);
  const VALID_SORTS = new Set(['newest', 'oldest', 'price_asc', 'price_desc', 'deal_score']);
  const VALID_MAX_AGE_HOURS = new Set([0, 24, 72, 168]);

  function isKufarHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
    return h === 'kufar.by' || (h.endsWith('.kufar.by') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.kufar\.by$/.test(h));
  }

  function cleanText(value, maxLen = 60) {
    return String(value ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function normalizeMinusWords(rawList) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const cleaned = cleanText(item, 60).toLocaleLowerCase('ru-RU').trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= MAX_MINUS_WORDS) break;
    }
    return out;
  }

  function normalizeVisitIds(rawList) {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const id = String(item ?? '').trim();
      if (!id || id.length > 24 || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_LAST_VISIT_IDS) break;
    }
    return out;
  }

  function defaultFilters() {
    return {
      region: '',
      priceMin: '',
      priceMax: '',
      condition: '',
      sort: 'newest',
      showHidden: false,
      onlyNew: false,
      maxAgeHours: 0,
      minusWords: []
    };
  }

  function normalizeFilters(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const region = VALID_REGIONS.has(String(src.region ?? '')) ? String(src.region ?? '') : '';
    const condition = VALID_CONDITIONS.has(String(src.condition ?? '')) ? String(src.condition ?? '') : '';
    const sort = VALID_SORTS.has(String(src.sort ?? '')) ? String(src.sort ?? '') : 'newest';
    const rawAge = Number(src.maxAgeHours);
    const maxAgeHours = VALID_MAX_AGE_HOURS.has(rawAge) ? rawAge : 0;
    const parseBound = v => {
      if (v === '' || v === null || v === undefined) return '';
      const n = Number(String(v).replace(/\s+/g, '').replace(',', '.'));
      return Number.isFinite(n) && n >= 0 ? String(Math.floor(n)) : '';
    };
    return {
      region,
      priceMin: parseBound(src.priceMin),
      priceMax: parseBound(src.priceMax),
      condition,
      sort,
      showHidden: src.showHidden === true,
      onlyNew: src.onlyNew === true,
      maxAgeHours,
      minusWords: normalizeMinusWords(src.minusWords)
    };
  }

  function extractSourceLabelFromUrl(rawUrl) {
    try {
      const u = new URL(String(rawUrl || '').trim());
      if (u.protocol !== 'https:' || !isKufarHost(u.hostname)) return '';
      const q = cleanText(u.searchParams.get('query') || u.searchParams.get('q') || '', 48);
      if (q) return q;
      const segs = u.pathname.split('/').filter(Boolean).filter(s => s !== 'l' && !/^(?:r|s|p)~/.test(s));
      if (segs.length) {
        let seg = segs[segs.length - 1];
        try { seg = decodeURIComponent(seg); } catch { /* ignore */ }
        const nice = cleanText(seg.replace(/[-_]+/g, ' '), 48);
        if (nice) return nice;
      }
      return u.hostname.toLowerCase();
    } catch {
      return '';
    }
  }

  function normalizeSource(raw, idx = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const type = raw.type === 'url' ? 'url' : 'keyword';
    let value = '';
    let label = '';
    if (type === 'url') {
      try {
        const u = new URL(String(raw.value || '').trim());
        if (u.protocol !== 'https:' || u.username || u.password || !isKufarHost(u.hostname)) return null;
        value = u.href;
      } catch {
        return null;
      }
      label = cleanText(raw.label, 48) || extractSourceLabelFromUrl(value) || 'Поиск на Куфаре';
    } else {
      value = cleanText(raw.value, 80);
      if (!value) return null;
      label = cleanText(raw.label, 48) || value.slice(0, 48);
    }
    const id = cleanText(raw.id, 48) || `src_${idx}_${Math.random().toString(36).slice(2, 6)}`;
    return { id, type, value, label };
  }

  function makeDefaultPreset() {
    return {
      id: 'default',
      name: 'Основная подборка',
      sources: [],
      filters: defaultFilters(),
      lastVisitSeenIds: [],
      lastVisitAt: 0
    };
  }

  function normalizeStore(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const presets = [];
    const seenIds = new Set();

    for (const p of Array.isArray(src.presets) ? src.presets : []) {
      if (!p || typeof p !== 'object') continue;
      const id = cleanText(p.id, 48) || `preset_${presets.length + 1}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const name = cleanText(p.name, 50) || `Подборка ${presets.length + 1}`;
      const sources = [];
      const seenSrc = new Set();
      for (const s of Array.isArray(p.sources) ? p.sources : []) {
        const clean = normalizeSource(s, sources.length);
        if (!clean) continue;
        const key = `${clean.type}|${clean.type === 'keyword' ? clean.value.toLowerCase() : clean.value}`;
        if (seenSrc.has(key)) continue;
        seenSrc.add(key);
        sources.push(clean);
        if (sources.length >= MAX_SOURCES) break;
      }
      const rawVisitAt = Number(p.lastVisitAt);
      presets.push({
        id,
        name,
        sources,
        filters: normalizeFilters(p.filters),
        lastVisitSeenIds: normalizeVisitIds(p.lastVisitSeenIds),
        lastVisitAt: Number.isFinite(rawVisitAt) && rawVisitAt > 0 ? Math.floor(rawVisitAt) : 0
      });
      if (presets.length >= MAX_PRESETS) break;
    }

    if (!presets.length) presets.push(makeDefaultPreset());
    const activeId = seenIds.has(String(src.activePresetId || '')) ? String(src.activePresetId) : presets[0].id;
    return { activePresetId: activeId, presets };
  }

  function cloneStore(store) {
    const s = normalizeStore(store);
    return {
      activePresetId: s.activePresetId,
      presets: s.presets.map(p => ({
        ...p,
        sources: p.sources.map(src => ({ ...src })),
        filters: { ...p.filters, minusWords: [...(p.filters?.minusWords || [])] },
        lastVisitSeenIds: [...(p.lastVisitSeenIds || [])],
        lastVisitAt: Number(p.lastVisitAt) || 0
      }))
    };
  }

  function getActivePreset(store) {
    const s = normalizeStore(store);
    return s.presets.find(p => p.id === s.activePresetId) || s.presets[0];
  }

  function addSourceToPreset(store, presetId, rawSource) {
    const next = cloneStore(store);
    const preset = next.presets.find(p => p.id === presetId) || next.presets.find(p => p.id === next.activePresetId) || next.presets[0];
    const clean = normalizeSource(rawSource, preset.sources.length);
    if (!clean) {
      return {
        ok: false,
        store: next,
        error: rawSource?.type === 'url'
          ? 'Вставьте корректную ссылку на поиск с kufar.by.'
          : 'Введите слово или фразу для поиска.'
      };
    }
    const key = `${clean.type}|${clean.type === 'keyword' ? clean.value.toLowerCase() : clean.value}`;
    const dup = preset.sources.some(s => `${s.type}|${s.type === 'keyword' ? s.value.toLowerCase() : s.value}` === key);
    if (dup) {
      return { ok: true, store: next, duplicate: true, full: false, source: clean, preset };
    }
    if (preset.sources.length >= MAX_SOURCES) {
      return { ok: true, store: next, duplicate: false, full: true, source: clean, preset };
    }
    preset.sources.push(clean);
    return { ok: true, store: next, duplicate: false, full: false, source: clean, preset };
  }

  function removeSourceFromPreset(store, presetId, sourceId) {
    const next = cloneStore(store);
    const preset = next.presets.find(p => p.id === presetId) || next.presets[0];
    if (preset) {
      preset.sources = preset.sources.filter(s => s.id !== sourceId);
    }
    return next;
  }

  function createPreset(store, rawName) {
    const next = cloneStore(store);
    if (next.presets.length >= MAX_PRESETS) {
      return { ok: false, store: next, error: `Можно создать не более ${MAX_PRESETS} подборок.` };
    }
    const name = cleanText(rawName, 50);
    if (!name) return { ok: false, store: next, error: 'Введите название подборки.' };
    const id = `preset_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const preset = { id, name, sources: [], filters: defaultFilters(), lastVisitSeenIds: [], lastVisitAt: 0 };
    next.presets.push(preset);
    next.activePresetId = id;
    return { ok: true, store: next, preset };
  }

  function renamePreset(store, presetId, rawName) {
    const next = cloneStore(store);
    const name = cleanText(rawName, 50);
    if (!name) return { ok: false, store: next, error: 'Введите название подборки.' };
    const preset = next.presets.find(p => p.id === presetId);
    if (!preset) return { ok: false, store: next, error: 'Подборка не найдена.' };
    preset.name = name;
    return { ok: true, store: next, preset };
  }

  function deletePreset(store, presetId) {
    const next = cloneStore(store);
    if (next.presets.length <= 1) {
      next.presets[0].sources = [];
      next.presets[0].filters = defaultFilters();
      next.presets[0].lastVisitSeenIds = [];
      next.presets[0].lastVisitAt = 0;
      return { ok: true, store: next, clearedLast: true };
    }
    next.presets = next.presets.filter(p => p.id !== presetId);
    if (!next.presets.some(p => p.id === next.activePresetId)) {
      next.activePresetId = next.presets[0].id;
    }
    return { ok: true, store: next, clearedLast: false };
  }

  function updatePresetSettings(store, presetId, filterPatch) {
    const next = cloneStore(store);
    const preset = next.presets.find(p => p.id === presetId) || next.presets.find(p => p.id === next.activePresetId);
    if (preset && filterPatch && typeof filterPatch === 'object') {
      preset.filters = normalizeFilters({ ...preset.filters, ...filterPatch });
    }
    return next;
  }

  function addMinusWordToPreset(store, presetId, rawInput) {
    const next = cloneStore(store);
    const preset = next.presets.find(p => p.id === presetId) || next.presets.find(p => p.id === next.activePresetId) || next.presets[0];
    const parts = String(rawInput ?? '').split(/[,;\n]+/);
    const candidates = [];
    const seenInput = new Set();
    for (let i = 0; i < parts.length; i++) {
      const cleaned = cleanText(parts[i], 60).toLocaleLowerCase('ru-RU').trim();
      if (!cleaned || seenInput.has(cleaned)) continue;
      seenInput.add(cleaned);
      candidates.push(cleaned);
    }
    if (!candidates.length) {
      return { ok: false, store: next, added: [], duplicate: false, full: false, preset, error: 'Введите минус-слово для исключения.' };
    }
    const existing = new Set(preset.filters.minusWords);
    const added = [];
    let full = false;
    for (let i = 0; i < candidates.length; i++) {
      const w = candidates[i];
      if (existing.has(w)) continue;
      if (preset.filters.minusWords.length >= MAX_MINUS_WORDS) {
        full = true;
        break;
      }
      preset.filters.minusWords.push(w);
      existing.add(w);
      added.push(w);
    }
    const duplicate = added.length === 0 && !full;
    return { ok: true, store: next, added, duplicate, full, preset };
  }

  function removeMinusWordFromPreset(store, presetId, word) {
    const next = cloneStore(store);
    const preset = next.presets.find(p => p.id === presetId) || next.presets.find(p => p.id === next.activePresetId) || next.presets[0];
    const target = cleanText(word, 60).toLocaleLowerCase('ru-RU').trim();
    if (preset && target) {
      preset.filters.minusWords = preset.filters.minusWords.filter(w => w !== target);
    }
    return next;
  }

  function updatePresetVisitSnapshot(store, presetId, adIds, nowMs = Date.now()) {
    const next = cloneStore(store);
    const preset = next.presets.find(p => p.id === presetId) || next.presets.find(p => p.id === next.activePresetId) || next.presets[0];
    if (preset) {
      const incoming = Array.isArray(adIds) ? adIds : [];
      preset.lastVisitSeenIds = normalizeVisitIds([...incoming, ...(preset.lastVisitSeenIds || [])]);
      const ts = Number(nowMs);
      preset.lastVisitAt = Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : Date.now();
    }
    return next;
  }

  function loadStore() {
    return new Promise(resolve => {
      const area = globalThis.chrome?.storage?.local;
      if (!area || typeof area.get !== 'function') {
        resolve(normalizeStore(null));
        return;
      }
      let settled = false;
      const done = res => {
        if (settled) return;
        settled = true;
        resolve(normalizeStore(res?.[STORAGE_KEY]));
      };
      try {
        const ret = area.get(STORAGE_KEY, res => {
          void globalThis.chrome?.runtime?.lastError;
          done(res);
        });
        if (ret && typeof ret.then === 'function') ret.then(done, () => done(null));
      } catch {
        done(null);
      }
    });
  }

  function saveStore(store) {
    const clean = normalizeStore(store);
    return new Promise(resolve => {
      const area = globalThis.chrome?.storage?.local;
      if (!area || typeof area.set !== 'function') {
        resolve(clean);
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(clean);
      };
      try {
        const ret = area.set({ [STORAGE_KEY]: clean }, () => {
          void globalThis.chrome?.runtime?.lastError;
          done();
        });
        if (ret && typeof ret.then === 'function') ret.then(done, done);
      } catch {
        done();
      }
    });
  }

  const api = Object.freeze({
    STORAGE_KEY,
    MAX_SOURCES,
    MAX_PRESETS,
    MAX_MINUS_WORDS,
    MAX_LAST_VISIT_IDS,
    isKufarHost,
    defaultFilters,
    normalizeFilters,
    extractSourceLabelFromUrl,
    normalizeStore,
    getActivePreset,
    addSourceToPreset,
    removeSourceFromPreset,
    createPreset,
    renamePreset,
    deletePreset,
    updatePresetSettings,
    addMinusWordToPreset,
    removeMinusWordFromPreset,
    updatePresetVisitSnapshot,
    loadStore,
    saveStore
  });

  globalThis.KufarPlusMultisearchStore = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
