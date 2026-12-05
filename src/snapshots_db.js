/* Kufar+ local ad snapshots storage (IndexedDB in extension origin).
 * Works in Chrome MV3 service worker, Firefox MV3 background scripts, popup, and Node vm tests.
 * No external dependencies. Exposes globalThis.KufarSnapshotsDB. */
(() => {
  'use strict';
  if (globalThis.KufarSnapshotsDB) return;

  const DB_NAME = 'KufarPlusSnapshotsV1';
  const DB_VERSION = 1;
  const STORE_NAME = 'snapshots';
  const MAX_SNAPSHOTS = 1000;
  const MAX_THUMBNAIL_CHARS = 65000;
  const MAX_HISTORY_POINTS = 50;
  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  const FALLBACK_RAW_IMAGE_BYTES = 45000;
  const IMAGE_FETCH_TIMEOUT_MS = 6000;

  const AD_ID_RE = /^\d{4,16}$/;
  const SELLER_ID_RE = /^[a-z\d:_-]{1,120}$/i;
  const THUMB_DATA_URL_RE = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/;
  const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/webp', 'image/png']);
  const BASE64_ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  // ---------- Pure helpers & sanitization ----------
  function cleanAdId(value) {
    if (value === null || value === undefined) return '';
    const s = String(value).trim();
    return AD_ID_RE.test(s) ? s : '';
  }

  function cleanSellerId(value) {
    if (value === null || value === undefined) return '';
    const s = String(value).trim();
    return SELLER_ID_RE.test(s) ? s : '';
  }

  function stripTagsSingleLine(value, maxLen) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/[\u0000-\u001F\u007F]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function stripTagsMultiLine(value, maxLen) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article)>/gi, '\n')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, '')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxLen);
  }

  function cleanListingUrl(value, adId) {
    const fallback = `https://www.kufar.by/item/${adId}`;
    if (typeof value !== 'string' || !value.trim()) return fallback;
    try {
      const u = new URL(value.trim());
      if (u.protocol !== 'https:' || u.username || u.password) return fallback;
      const host = u.hostname.toLowerCase();
      if (host !== 'kufar.by' && !host.endsWith('.kufar.by')) return fallback;
      const m = u.pathname.match(/^\/(item|vi)\/(?:[^/?#]+\/)*(\d{4,16})\/?$/i);
      if (!m || m[2] !== adId) return fallback;
      return `https://${host}${u.pathname.replace(/\/$/, '')}`;
    } catch {
      return fallback;
    }
  }

  function cleanPriceByn(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n * 100) / 100;
  }

  function validTimestamp(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    return Math.floor(value);
  }

  function cleanThumbnailDataUrl(value) {
    if (typeof value !== 'string' || !value) return '';
    const trimmed = value.trim();
    if (trimmed.length > MAX_THUMBNAIL_CHARS) return '';
    return THUMB_DATA_URL_RE.test(trimmed) ? trimmed : '';
  }

  function cleanTags(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < list.length && out.length < 8; i++) {
      const tag = stripTagsSingleLine(list[i], 30).toLowerCase();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
    return out;
  }

  function mergePriceHistory(existingHistory, rawHistory, currentPrice, defaultAt) {
    const combined = [];
    const pushPoints = arr => {
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const pt = arr[i];
        if (!pt || typeof pt !== 'object') continue;
        const price = cleanPriceByn(pt.price);
        if (price === null || price <= 1) continue;
        const at = validTimestamp(pt.at ?? pt.ts) ?? defaultAt;
        combined.push({ price, at, seq: combined.length });
      }
    };

    pushPoints(existingHistory);
    pushPoints(rawHistory);
    if (currentPrice !== null && currentPrice > 1) {
      combined.push({ price: currentPrice, at: defaultAt, seq: combined.length });
    }

    combined.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));

    const deduped = [];
    for (let i = 0; i < combined.length; i++) {
      const item = combined[i];
      const prev = deduped[deduped.length - 1];
      if (prev && Math.abs(prev.price - item.price) < 0.005) continue;
      deduped.push({ price: item.price, at: item.at });
    }

    if (deduped.length > MAX_HISTORY_POINTS) {
      return deduped.slice(deduped.length - MAX_HISTORY_POINTS);
    }
    return deduped;
  }

  function cloneSnapshot(snap) {
    if (!snap) return null;
    return {
      ...snap,
      priceHistory: Array.isArray(snap.priceHistory)
        ? snap.priceHistory.map(p => {
            const t = validTimestamp(p.at ?? p.ts) ?? 0;
            return { price: p.price, at: t, ts: t };
          })
        : [],
      tags: Array.isArray(snap.tags) ? [...snap.tags] : []
    };
  }

  /**
   * sanitizeSnapshot(raw, existing?) -> sanitized snapshot object or null (when adId is invalid).
   * When `existing` is passed, performs a non-destructive soft update: preserves `savedAt`,
   * never overwrites non-empty text/thumbnail/tags/seller fields with empty values, and merges `priceHistory`.
   */
  function sanitizeSnapshot(raw, existing = null) {
    if (!raw || typeof raw !== 'object') return null;
    const prev = existing && typeof existing === 'object' ? existing : null;
    const adId = cleanAdId(raw.adId ?? prev?.adId);
    if (!adId) return null;

    const now = Date.now();
    const prevSavedAt = validTimestamp(prev?.savedAt);
    const rawSavedAt = validTimestamp(raw.savedAt);
    const savedAt = prevSavedAt ?? rawSavedAt ?? now;
    const rawUpdatedAt = validTimestamp(raw.updatedAt);
    const updatedAt = Math.max(savedAt, rawUpdatedAt ?? now);

    const rawTitle = stripTagsSingleLine(raw.title, 200);
    const prevTitle = prev ? stripTagsSingleLine(prev.title, 200) : '';
    const title = rawTitle || prevTitle;

    const hasValidRawUrl = typeof raw.url === 'string' && raw.url.trim() !== '';
    const candidateUrl = hasValidRawUrl ? cleanListingUrl(raw.url, adId) : '';
    const prevUrl = prev?.url ? cleanListingUrl(prev.url, adId) : '';
    const fallbackUrl = `https://www.kufar.by/item/${adId}`;
    const url = (candidateUrl && candidateUrl !== fallbackUrl)
      ? candidateUrl
      : (prevUrl || candidateUrl || fallbackUrl);

    const rawPrice = cleanPriceByn(raw.priceByn);
    const prevPrice = prev ? cleanPriceByn(prev.priceByn) : null;
    const priceByn = rawPrice !== null ? rawPrice : prevPrice;

    const rawPriceUsd = cleanPriceByn(raw.priceUsd);
    const prevPriceUsd = prev ? cleanPriceByn(prev.priceUsd) : null;
    const priceUsd = rawPriceUsd !== null ? rawPriceUsd : prevPriceUsd;

    const rawPriceText = stripTagsSingleLine(raw.priceText, 60);
    const prevPriceText = prev ? stripTagsSingleLine(prev.priceText, 60) : '';
    const priceText = rawPriceText || prevPriceText;

    const priceHistory = mergePriceHistory(prev?.priceHistory, raw.priceHistory, rawPrice ?? priceByn, updatedAt);

    const rawDesc = stripTagsMultiLine(raw.description, 4000);
    const prevDesc = prev ? stripTagsMultiLine(prev.description, 4000) : '';
    const description = rawDesc || prevDesc;

    const rawThumb = cleanThumbnailDataUrl(raw.thumbnailDataUrl);
    const prevThumb = prev ? cleanThumbnailDataUrl(prev.thumbnailDataUrl) : '';
    const thumbnailDataUrl = rawThumb || prevThumb;

    const rawImageUrl = isAllowedKufarImageUrl(raw.imageUrl) ? String(raw.imageUrl).trim() : '';
    const prevImageUrl = prev && isAllowedKufarImageUrl(prev.imageUrl) ? String(prev.imageUrl).trim() : '';
    const imageUrl = rawImageUrl || prevImageUrl;

    const rawSellerId = cleanSellerId(raw.sellerId);
    const prevSellerId = prev ? cleanSellerId(prev.sellerId) : '';
    const sellerId = rawSellerId || prevSellerId;

    const rawSellerName = stripTagsSingleLine(raw.sellerName, 120);
    const prevSellerName = prev ? stripTagsSingleLine(prev.sellerName, 120) : '';
    const sellerName = rawSellerName || prevSellerName;

    const rawNote = stripTagsMultiLine(raw.note, 1000);
    const prevNote = prev ? stripTagsMultiLine(prev.note, 1000) : '';
    const note = rawNote || prevNote;

    const rawFolder = stripTagsSingleLine(raw.folder, 40);
    const prevFolder = prev ? stripTagsSingleLine(prev.folder, 40) : '';
    const folder = rawFolder || prevFolder;

    const rawTags = cleanTags(raw.tags);
    const prevTags = prev ? cleanTags(prev.tags) : [];
    const tags = rawTags.length > 0 ? rawTags : prevTags;

    let status = 'active';
    if (raw.status === 'removed' || raw.status === 'active') {
      status = raw.status;
    } else if (prev?.status === 'removed') {
      status = 'removed';
    }

    let statusCheckedAt = null;
    if (raw.statusCheckedAt === null) {
      statusCheckedAt = null;
    } else {
      statusCheckedAt = validTimestamp(raw.statusCheckedAt) ?? (prev ? validTimestamp(prev.statusCheckedAt) : null);
    }

    const resurrectedAdId = cleanAdId(raw.resurrectedAdId ?? prev?.resurrectedAdId);
    const resurrectedUrlRaw = typeof raw.resurrectedUrl === 'string' && raw.resurrectedUrl.trim()
      ? raw.resurrectedUrl.trim()
      : (typeof prev?.resurrectedUrl === 'string' ? prev.resurrectedUrl.trim() : '');
    const resurrectedUrl = resurrectedAdId && resurrectedUrlRaw ? cleanListingUrl(resurrectedUrlRaw, resurrectedAdId) : '';
    const resurrectedPriceByn = cleanPriceByn(raw.resurrectedPriceByn ?? prev?.resurrectedPriceByn);
    const resurrectedPriceUsd = cleanPriceByn(raw.resurrectedPriceUsd ?? prev?.resurrectedPriceUsd);
    const resurrectedAt = validTimestamp(raw.resurrectedAt) ?? (prev ? validTimestamp(prev.resurrectedAt) : null);

    const out = {
      adId,
      title,
      url,
      priceByn,
      priceUsd,
      priceText,
      priceHistory,
      description,
      thumbnailDataUrl,
      imageUrl,
      sellerId,
      sellerName,
      note,
      folder,
      tags,
      status,
      statusCheckedAt,
      savedAt,
      updatedAt
    };
    if (resurrectedAdId && resurrectedUrl) {
      out.resurrectedAdId = resurrectedAdId;
      out.resurrectedUrl = resurrectedUrl;
      out.resurrectedPriceByn = resurrectedPriceByn;
      out.resurrectedPriceUsd = resurrectedPriceUsd;
      out.resurrectedAt = resurrectedAt;
    }
    return out;
  }

  // ---------- IndexedDB plumbing ----------
  let activeDb = null;
  let dbPromise = null;
  let writeQueue = Promise.resolve();

  function enqueueWrite(fn) {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.catch(() => {});
    return next;
  }

  function hasStore(db, name) {
    const names = db && db.objectStoreNames;
    if (!names) return false;
    if (typeof names.contains === 'function') return names.contains(name);
    if (typeof names.includes === 'function') return names.includes(name);
    if (typeof names.has === 'function') return names.has(name);
    return false;
  }

  function closeDb() {
    if (activeDb) {
      try { activeDb.close(); } catch { /* ignore */ }
      activeDb = null;
    }
    dbPromise = null;
  }

  function openDb() {
    if (activeDb) return Promise.resolve(activeDb);
    if (dbPromise) return dbPromise;

    const idb = globalThis.indexedDB;
    if (!idb || typeof idb.open !== 'function') {
      return Promise.reject(new Error('Хранилище слепков недоступно в этом окружении.'));
    }

    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = idb.open(DB_NAME, DB_VERSION);
      } catch (err) {
        dbPromise = null;
        reject(new Error(err?.message || 'Не удалось открыть хранилище слепков.'));
        return;
      }

      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!hasStore(db, STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'adId' });
            if (store && typeof store.createIndex === 'function') {
              try { store.createIndex('updatedAt', 'updatedAt', { unique: false }); } catch { /* optional */ }
            }
          }
        } catch (err) {
          reject(err);
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        activeDb = db;
        try {
          db.onversionchange = () => closeDb();
          db.onclose = () => {
            if (activeDb === db) {
              activeDb = null;
              dbPromise = null;
            }
          };
        } catch { /* ignore on minimal mocks */ }
        resolve(db);
      };

      req.onerror = () => {
        dbPromise = null;
        reject(new Error(req.error?.message || 'Не удалось открыть хранилище слепков.'));
      };

      req.onblocked = () => {
        dbPromise = null;
        reject(new Error('Хранилище слепков временно занято другой вкладкой.'));
      };
    });

    return dbPromise;
  }

  function reqToPromise(req, tx) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let resultVal;
      const waitTxCommit = Boolean(
        tx &&
        typeof globalThis.IDBTransaction === 'function' &&
        tx instanceof globalThis.IDBTransaction
      );

      const finishOk = val => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const finishErr = err => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err?.message || err || 'Ошибка работы с хранилищем слепков.')));
      };

      if (waitTxCommit) {
        tx.oncomplete = () => finishOk(resultVal);
        tx.onerror = () => finishErr(tx.error || req?.error || new Error('Не удалось сохранить данные слепка.'));
        tx.onabort = () => finishErr(tx.error || new Error('Операция с хранилищем слепков прервана.'));
      }

      if (!req) {
        if (!waitTxCommit) finishOk(undefined);
        return;
      }

      req.onsuccess = () => {
        resultVal = req.result;
        if (!waitTxCommit) finishOk(resultVal);
      };
      req.onerror = () => finishErr(req.error || new Error('Ошибка чтения или записи слепка.'));

      if (req.readyState === 'done' && !settled) {
        if (req.error) finishErr(req.error);
        else {
          resultVal = req.result;
          if (!waitTxCommit) finishOk(resultVal);
        }
      }
    });
  }

  async function readOneRaw(db, adId) {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const val = await reqToPromise(store.get(adId), tx);
    return val && typeof val === 'object' ? val : null;
  }

  async function countRaw(db) {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    if (typeof store.count === 'function') {
      const c = await reqToPromise(store.count(), tx);
      if (typeof c === 'number') return c;
    }
    if (typeof store.getAllKeys === 'function') {
      const keys = await reqToPromise(store.getAllKeys(), tx);
      if (Array.isArray(keys)) return keys.length;
    }
    const list = await reqToPromise(store.getAll(), tx);
    return Array.isArray(list) ? list.length : 0;
  }

  async function readAllRaw(db) {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const list = await reqToPromise(store.getAll(), tx);
    return Array.isArray(list) ? list : [];
  }

  async function putOneRaw(db, record) {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    await reqToPromise(store.put(record), tx);
  }

  async function deleteManyRaw(db, adIds) {
    if (!adIds.length) return;
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    let lastReq = null;
    for (let i = 0; i < adIds.length; i++) {
      lastReq = store.delete(adIds[i]);
    }
    await reqToPromise(lastReq, tx);
  }

  // ---------- Public CRUD operations ----------
  function saveSnapshot(raw) {
    return enqueueWrite(async () => {
      const adId = cleanAdId(raw?.adId);
      if (!adId) throw new Error('Не удалось определить номер объявления для сохранения.');

      const db = await openDb();
      const existing = await readOneRaw(db, adId);
      const clean = sanitizeSnapshot({ ...raw, adId }, existing);
      if (!clean) throw new Error('Не удалось подготовить слепок объявления.');

      await putOneRaw(db, clean);

      if (!existing && (await countRaw(db)) > MAX_SNAPSHOTS) {
        const all = await readAllRaw(db);
        if (all.length > MAX_SNAPSHOTS) {
          const candidates = all
            .filter(item => item && item.adId && item.adId !== adId)
            .sort((a, b) => ((a.updatedAt || 0) - (b.updatedAt || 0)) || ((a.savedAt || 0) - (b.savedAt || 0)));
          const excess = all.length - MAX_SNAPSHOTS;
          const toEvict = candidates.slice(0, excess).map(item => item.adId);
          if (toEvict.length > 0) {
            await deleteManyRaw(db, toEvict);
          }
        }
      }

      return cloneSnapshot(clean);
    });
  }

  async function getSnapshot(adId) {
    const id = cleanAdId(adId);
    if (!id) return null;
    const db = await openDb();
    const found = await readOneRaw(db, id);
    return found ? cloneSnapshot(found) : null;
  }

  function normalizeSearchText(value) {
    return String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  }

  function buildSnapshotsAndSummaryFromAll(all, filter = null) {
    const f = filter && typeof filter === 'object' ? filter : null;
    const statusFilter = f && (f.status === 'active' || f.status === 'removed') ? f.status : '';
    const unfiledOnly = Boolean(f && (f.unfiledOnly === true || f.folder === '__unfiled__'));
    const folderFilter = !unfiledOnly && f && typeof f.folder === 'string' && f.folder.trim()
      ? normalizeSearchText(f.folder)
      : '';
    const tagFilter = f && typeof f.tag === 'string' && f.tag.trim()
      ? stripTagsSingleLine(f.tag, 30).toLowerCase()
      : '';
    const queryFilter = f && typeof f.query === 'string' && f.query.trim()
      ? normalizeSearchText(f.query)
      : '';

    const items = [];
    const folderMap = new Map();
    const tagMap = new Map();
    let totalCount = 0;

    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      if (!item || !cleanAdId(item.adId)) continue;
      totalCount++;

      const folder = typeof item.folder === 'string' ? item.folder.trim() : '';
      if (folder) folderMap.set(folder, (folderMap.get(folder) || 0) + 1);
      if (Array.isArray(item.tags)) {
        for (let j = 0; j < item.tags.length; j++) {
          const t = item.tags[j];
          if (t) tagMap.set(t, (tagMap.get(t) || 0) + 1);
        }
      }

      if (statusFilter && item.status !== statusFilter) continue;
      if (unfiledOnly && item.folder) continue;
      if (folderFilter && normalizeSearchText(item.folder) !== folderFilter) continue;
      if (tagFilter && (!Array.isArray(item.tags) || !item.tags.includes(tagFilter))) continue;
      if (queryFilter) {
        const haystack = normalizeSearchText([
          item.adId,
          item.title,
          item.description,
          item.note,
          item.sellerName,
          item.sellerId,
          item.folder,
          item.priceText,
          Array.isArray(item.tags) ? item.tags.join(' ') : ''
        ].join(' '));
        if (!haystack.includes(queryFilter)) continue;
      }
      items.push(cloneSnapshot(item));
    }

    items.sort((a, b) =>
      ((b.updatedAt || 0) - (a.updatedAt || 0)) ||
      ((b.savedAt || 0) - (a.savedAt || 0)) ||
      String(b.adId).localeCompare(String(a.adId))
    );

    const folders = Array.from(folderMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'ru'));

    const tags = Array.from(tagMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'ru'));

    return { items, folders, tags, totalCount };
  }

  async function listSnapshotsAndSummary(filter = null) {
    const db = await openDb();
    const all = await readAllRaw(db);
    return buildSnapshotsAndSummaryFromAll(all, filter);
  }

  async function listSnapshots(filter = null) {
    const res = await listSnapshotsAndSummary(filter);
    return res.items;
  }

  async function listFoldersAndTags() {
    const res = await listSnapshotsAndSummary(null);
    return { folders: res.folders, tags: res.tags, total: res.totalCount };
  }

  function updateSnapshotMeta(adId, patch = {}) {
    return enqueueWrite(async () => {
      const id = cleanAdId(adId);
      if (!id || !patch || typeof patch !== 'object') return null;
      const db = await openDb();
      const existing = await readOneRaw(db, id);
      if (!existing) return null;

      const updated = cloneSnapshot(existing);
      let metaEdited = false;

      if ('note' in patch) {
        updated.note = stripTagsMultiLine(patch.note, 1000);
        metaEdited = true;
      }
      if ('folder' in patch) {
        updated.folder = stripTagsSingleLine(patch.folder, 40);
        metaEdited = true;
      }
      if ('tags' in patch) {
        updated.tags = cleanTags(patch.tags);
        metaEdited = true;
      }
      if ('status' in patch && (patch.status === 'active' || patch.status === 'removed')) {
        updated.status = patch.status;
      }
      if ('statusCheckedAt' in patch) {
        updated.statusCheckedAt = patch.statusCheckedAt === null
          ? null
          : (validTimestamp(patch.statusCheckedAt) ?? Date.now());
      }

      if ('updatedAt' in patch && validTimestamp(patch.updatedAt)) {
        updated.updatedAt = Math.max(updated.savedAt || 0, validTimestamp(patch.updatedAt));
      } else if (metaEdited) {
        updated.updatedAt = Math.max(updated.savedAt || 0, Date.now());
      }

      await putOneRaw(db, updated);
      return cloneSnapshot(updated);
    });
  }

  function formatPriceNumber(n) {
    const r = Math.round(n * 100) / 100;
    return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  }

  function markSnapshotStatus(adId, status, pricePatch = null, now = Date.now()) {
    return enqueueWrite(async () => {
      const id = cleanAdId(adId);
      if (!id) return null;
      const db = await openDb();
      const existing = await readOneRaw(db, id);
      if (!existing) return null;

      const checkedAt = validTimestamp(now) ?? Date.now();
      const updated = cloneSnapshot(existing);
      updated.status = status === 'removed' ? 'removed' : 'active';
      updated.statusCheckedAt = checkedAt;

      if (updated.status === 'active' && pricePatch && typeof pricePatch === 'object') {
        const nextPrice = cleanPriceByn(pricePatch.priceByn);
        if (nextPrice !== null && nextPrice > 0) {
          const prevPrice = cleanPriceByn(existing.priceByn);
          updated.priceByn = nextPrice;
          updated.priceText = stripTagsSingleLine(pricePatch.priceText, 60) || `${formatPriceNumber(nextPrice)} BYN`;

          const baseHistory = Array.isArray(existing.priceHistory) && existing.priceHistory.length
            ? existing.priceHistory
            : (prevPrice !== null && prevPrice > 1
              ? [{ price: prevPrice, at: validTimestamp(existing.savedAt) ?? checkedAt }]
              : []);
          updated.priceHistory = mergePriceHistory(baseHistory, [{ price: nextPrice, at: checkedAt }], null, checkedAt);
        }
      }

      await putOneRaw(db, updated);
      return cloneSnapshot(updated);
    });
  }

  function markSnapshotRemoved(adId, now = Date.now()) {
    const checkedAt = validTimestamp(now) ?? Date.now();
    return updateSnapshotMeta(adId, {
      status: 'removed',
      statusCheckedAt: checkedAt
    });
  }

  function deleteSnapshot(adId) {
    return enqueueWrite(async () => {
      const id = cleanAdId(adId);
      if (!id) return false;
      const db = await openDb();
      const existing = await readOneRaw(db, id);
      if (!existing) return false;
      await deleteManyRaw(db, [id]);
      return true;
    });
  }

  async function getSnapshotIds() {
    const db = await openDb();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    if (typeof store.getAllKeys === 'function') {
      const keys = await reqToPromise(store.getAllKeys(), tx);
      return (Array.isArray(keys) ? keys : []).map(cleanAdId).filter(Boolean);
    }
    const all = await reqToPromise(store.getAll(), tx);
    return (Array.isArray(all) ? all : []).map(x => cleanAdId(x?.adId)).filter(Boolean);
  }

  // ---------- Safe thumbnail fetch & compression ----------
  function isAllowedKufarImageUrl(imageUrl) {
    if (typeof imageUrl !== 'string' || !imageUrl.trim()) return false;
    try {
      const u = new URL(imageUrl.trim());
      if (u.protocol !== 'https:' || u.username || u.password) return false;
      const host = u.hostname.toLowerCase();
      return host === 'kufar.by' || host.endsWith('.kufar.by');
    } catch {
      return false;
    }
  }

  function normalizeImageMime(rawType) {
    if (typeof rawType !== 'string') return '';
    const base = rawType.split(';')[0].trim().toLowerCase();
    if (base === 'image/jpg') return 'image/jpeg';
    return ALLOWED_IMAGE_MIMES.has(base) ? base : '';
  }

  function bytesToBase64(bytes) {
    if (typeof globalThis.btoa === 'function') {
      const parts = [];
      const chunk = 8192;
      for (let i = 0; i < bytes.length; i += chunk) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
      }
      return globalThis.btoa(parts.join(''));
    }
    let out = '';
    const len = bytes.length;
    for (let i = 0; i < len; i += 3) {
      const b0 = bytes[i];
      const b1 = i + 1 < len ? bytes[i + 1] : 0;
      const b2 = i + 2 < len ? bytes[i + 2] : 0;
      out += BASE64_ABC[b0 >> 2];
      out += BASE64_ABC[((b0 & 3) << 4) | (b1 >> 4)];
      out += i + 1 < len ? BASE64_ABC[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      out += i + 2 < len ? BASE64_ABC[b2 & 63] : '=';
    }
    return out;
  }

  async function blobToDataUrl(blob, forcedMime) {
    const mime = normalizeImageMime(forcedMime || blob?.type);
    if (!mime || !blob || typeof blob.arrayBuffer !== 'function') return '';
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.length) return '';
    const url = `data:${mime};base64,${bytesToBase64(bytes)}`;
    return cleanThumbnailDataUrl(url);
  }

  async function renderCompressedBitmap(bitmap, maxW, maxH, quality) {
    const srcW = Number(bitmap.width) || 1;
    const srcH = Number(bitmap.height) || 1;
    const scale = Math.min(1, maxW / srcW, maxH / srcH);
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));
    const canvas = new globalThis.OffscreenCanvas(dstW, dstH);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx || typeof canvas.convertToBlob !== 'function') return '';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, dstW, dstH);
    ctx.drawImage(bitmap, 0, 0, dstW, dstH);
    const jpegBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return blobToDataUrl(jpegBlob, 'image/jpeg');
  }

  /**
   * fetchAndCompressThumbnail(imageUrl) -> Promise<string> (validated data URL or '' on any failure).
   * Invoked strictly on explicit user action ("Сохранить слепок"). Never throws.
   */
  async function fetchAndCompressThumbnail(imageUrl) {
    if (!isAllowedKufarImageUrl(imageUrl)) return '';
    if (typeof globalThis.fetch !== 'function') return '';

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, IMAGE_FETCH_TIMEOUT_MS) : null;

    try {
      const fetchOpts = {
        credentials: 'omit',
        redirect: 'follow'
      };
      if (controller) fetchOpts.signal = controller.signal;

      const res = await globalThis.fetch(String(imageUrl).trim(), fetchOpts);
      if (!res || !res.ok || res.status < 200 || res.status >= 300) return '';
      if (res.url && !isAllowedKufarImageUrl(res.url)) return '';

      const headerLen = Number(res.headers?.get?.('content-length') || 0);
      if (headerLen > MAX_IMAGE_BYTES) return '';

      const rawHeaderType = res.headers?.get?.('content-type') || '';
      const headerMime = normalizeImageMime(rawHeaderType);
      if (rawHeaderType && !headerMime) return '';

      const blob = await res.blob();
      if (!blob || !(blob.size > 0) || blob.size > MAX_IMAGE_BYTES) return '';

      const effectiveMime = normalizeImageMime(blob.type) || headerMime;
      if (!effectiveMime) return '';

      if (typeof globalThis.createImageBitmap === 'function' && typeof globalThis.OffscreenCanvas === 'function') {
        let bitmap = null;
        try {
          bitmap = await globalThis.createImageBitmap(blob);
          const attempts = [
            [320, 240, 0.72],
            [320, 240, 0.55],
            [240, 180, 0.50]
          ];
          for (let i = 0; i < attempts.length; i++) {
            const [w, h, q] = attempts[i];
            const dataUrl = await renderCompressedBitmap(bitmap, w, h, q);
            if (dataUrl) return dataUrl;
          }
          return '';
        } catch {
          // Fall through to small-blob direct encoding if bitmap/canvas decoding is unsupported in this runtime.
        } finally {
          try { bitmap?.close?.(); } catch { /* ignore */ }
        }
      }

      if (blob.size <= FALLBACK_RAW_IMAGE_BYTES) {
        return await blobToDataUrl(blob, effectiveMime);
      }
      return '';
    } catch {
      return '';
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function listRepostSeeds() {
    const db = await openDb();
    const all = await readAllRaw(db);
    const out = [];
    for (let i = 0; i < all.length; i++) {
      const s = all[i];
      if (!s || !cleanAdId(s.adId) || !cleanSellerId(s.sellerId)) continue;
      out.push({
        adId: s.adId,
        sellerId: s.sellerId,
        title: typeof s.title === 'string' ? s.title : '',
        imageUrl: typeof s.imageUrl === 'string' ? s.imageUrl : '',
        priceByn: cleanPriceByn(s.priceByn),
        priceUsd: cleanPriceByn(s.priceUsd),
        savedAt: validTimestamp(s.savedAt) ?? 0,
        status: s.status === 'removed' ? 'removed' : 'active'
      });
    }
    return out;
  }

  function linkResurrectedAd(snapshotAdId, payload = {}) {
    return enqueueWrite(async () => {
      const id = cleanAdId(snapshotAdId);
      const newAdId = cleanAdId(payload?.adId ?? payload?.resurrectedAdId);
      if (!id || !newAdId || id === newAdId) return null;
      const rawUrl = String(payload?.url ?? payload?.resurrectedUrl ?? '').trim();
      if (!rawUrl) return null;
      let validUrl = '';
      try {
        const u = new URL(rawUrl);
        const h = u.hostname.toLowerCase();
        if (u.protocol === 'https:' && !u.username && !u.password && (h === 'kufar.by' || h.endsWith('.kufar.by'))) {
          validUrl = cleanListingUrl(u.href, newAdId);
        }
      } catch { return null; }
      if (!validUrl) return null;

      const db = await openDb();
      const existing = await readOneRaw(db, id);
      if (!existing) return null;

      const updated = cloneSnapshot(existing);
      updated.resurrectedAdId = newAdId;
      updated.resurrectedUrl = validUrl;
      updated.resurrectedPriceByn = cleanPriceByn(payload?.priceByn ?? payload?.resurrectedPriceByn);
      updated.resurrectedPriceUsd = cleanPriceByn(payload?.priceUsd ?? payload?.resurrectedPriceUsd);
      updated.resurrectedAt = validTimestamp(payload?.at ?? payload?.resurrectedAt) ?? Date.now();
      await putOneRaw(db, updated);
      return cloneSnapshot(updated);
    });
  }

  globalThis.KufarSnapshotsDB = Object.freeze({
    DB_NAME,
    DB_VERSION,
    STORE_NAME,
    MAX_SNAPSHOTS,
    MAX_THUMBNAIL_CHARS,
    sanitizeSnapshot,
    saveSnapshot,
    getSnapshot,
    listSnapshots,
    listSnapshotsAndSummary,
    listFoldersAndTags,
    listRepostSeeds,
    linkResurrectedAd,
    updateSnapshotMeta,
    markSnapshotStatus,
    markSnapshotRemoved,
    deleteSnapshot,
    getSnapshotIds,
    closeDb,
    isAllowedKufarImageUrl,
    fetchAndCompressThumbnail
  });
})();
