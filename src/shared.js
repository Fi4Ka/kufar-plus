/* Shared local settings: only seller blacklist and theme. Keeps legacy blockedAds in storage, but does not apply them. */
(() => {
  "use strict";
  const KEY = 'settings';
  const FILTER_PROFILES = Object.freeze(['general', 'auto', 're']);
  const defaultFilters = Object.freeze({
    minusWords: [],
    plusWords: [],
    hideZeroOneByn: false,
    hideNegotiable: false,
    hideCompanies: false,
    hideShadowResellers: false,
    hideAds: false,
    hideVip: false
  });
  const defaultFilterProfiles = Object.freeze({
    general: defaultFilters,
    auto: defaultFilters,
    re: defaultFilters
  });
  const defaults = Object.freeze({
    enabled: true,
    siteTheme: 'light',
    showHiddenCards: false,
    hiddenDisplayMode: 'remove',
    dimSeenAds: true,
    trackPriceChanges: true,
    showPriceStatsBar: true,
    showDealScore: true,
    showRepostBadge: true,
    showSellerSignal: true,
    showSubdomainMetrics: true,
    unifiedFilters: false,
    filters: defaultFilters,
    filterProfiles: defaultFilterProfiles,
    blockedSellers: [],
    trustedSellers: [],
    hiddenAds: [],
    sellerNotes: [],
    adNotes: [],
    blockedAds: []
  });

  function isKufarHost(hostname) {
    const h = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '');
    return h === 'kufar.by' || (h.endsWith('.kufar.by') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.kufar\.by$/.test(h));
  }

  function profileForHost(hostname) {
    const h = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '');
    if (h === 'auto' || h === 'auto.kufar.by' || h.endsWith('.auto.kufar.by')) return 'auto';
    if (h === 're' || h === 're.kufar.by' || h.endsWith('.re.kufar.by')) return 're';
    return 'general';
  }

  function normalize(text) {
    return String(text ?? '').toLocaleLowerCase('ru-RU').replace(/ё/g, 'е')
      .replace(/\s+/g, ' ').trim();
  }

  const RU_ADJ_SUFFIX_RE = /(?:ими|ыми|ого|его|ому|ему|ами|ями|ою|ею|ую|юю|ая|яя|ое|ее|ые|ие|ый|ий|ой|ей|ых|их|ым|им)$/;
  const RU_SHORT_SUFFIX_RE = /(?:ов|ев|ам|ям|ах|ях|ом|ем|[аяуюеиыоь])$/;
  const WORD_TOKEN_RE = /[a-zа-я0-9]+/gi;
  const RU_LONG_WORD_RE = /^[а-я]{4,}$/;

  function russianStem(word) {
    const w = normalize(word);
    if (!RU_LONG_WORD_RE.test(w)) return w;
    const adjMatch = w.match(RU_ADJ_SUFFIX_RE);
    if (adjMatch && w.length - adjMatch[0].length >= 3) {
      return w.slice(0, w.length - adjMatch[0].length);
    }
    const shortMatch = w.match(RU_SHORT_SUFFIX_RE);
    if (shortMatch && w.length - shortMatch[0].length >= 4) {
      return w.slice(0, w.length - shortMatch[0].length);
    }
    return w;
  }

  function matchesMinusWord(text, phrase) {
    const normText = normalize(text);
    const normPhrase = normalize(phrase);
    if (!normText || !normPhrase) return false;
    if (normText.includes(normPhrase)) return true;

    const phraseTokens = normPhrase.match(WORD_TOKEN_RE);
    if (!phraseTokens || !phraseTokens.length) return false;
    if (!phraseTokens.some(t => RU_LONG_WORD_RE.test(t))) return false;

    const textTokensArr = normText.match(WORD_TOKEN_RE);
    if (!textTokensArr || !textTokensArr.length) return false;

    const textTokens = new Set();
    const textStems = new Set();
    for (let i = 0; i < textTokensArr.length; i++) {
      const tok = textTokensArr[i];
      textTokens.add(tok);
      if (RU_LONG_WORD_RE.test(tok)) textStems.add(russianStem(tok));
    }

    for (let i = 0; i < phraseTokens.length; i++) {
      const pw = phraseTokens[i];
      if (RU_LONG_WORD_RE.test(pw)) {
        if (!textStems.has(russianStem(pw))) return false;
      } else if (!textTokens.has(pw)) {
        return false;
      }
    }
    return true;
  }

  function adIdFromUrl(value) {
    if (!String(value ?? '').trim()) return '';
    try {
      const u = new URL(value, 'https://www.kufar.by/');
      if (u.protocol !== 'https:' || !isKufarHost(u.hostname)) return '';
      const m = u.pathname.match(/^\/(?:item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:[/?#]|$)/);
      return m ? m[1] : '';
    } catch { return ''; }
  }

  function sellerIdFromUrl(value) {
    try {
      const u = new URL(value);
      if (u.protocol !== 'https:' || !isKufarHost(u.hostname)) return '';
      for (const key of ['atid', 'seller_id', 'sellerId', 'user_id', 'userId', 'account_id', 'accountId']) {
        const id = cleanId(u.searchParams.get(key));
        if (id) return id;
      }
      const match = u.pathname.match(/^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i);
      return match ? cleanId(match[1]) : '';
    } catch { return ''; }
  }

  // Canonical, navigable profile links; strip tracking and nested previousUrl params.
  function sellerProfileUrl(id, suppliedUrl = '') {
    id = cleanId(id);
    if (!id) return '';
    if (suppliedUrl) {
      try {
        const u = new URL(suppliedUrl);
        if (u.protocol === 'https:' && isKufarHost(u.hostname)) {
          const path = u.pathname.match(/^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i);
          if (path && path[1] === id) return `https://${u.hostname.toLowerCase()}${u.pathname.replace(/\/$/, '')}`;
          if (u.searchParams.get('atid') === id) return `https://${u.hostname.toLowerCase()}/l?atid=${encodeURIComponent(id)}`;
        }
      } catch { /* Invalid link: use the ID as a fallback. */ }
    }
    // The /user/<token> form is confirmed; older atid-style account IDs may use the /l view.
    return `https://www.kufar.by/user/${encodeURIComponent(id)}`;
  }

  function parseSellerInput(value) {
    const entered = String(value ?? '').trim();
    if (/^https?:\/\//i.test(entered)) {
      const id = sellerIdFromUrl(entered);
      return id ? {id, name: `Продавец ${id}`, profileUrl: sellerProfileUrl(id, entered)} : null;
    }
    const id = cleanId(entered);
    return id ? {id, name: `Продавец ${id}`, profileUrl: sellerProfileUrl(id)} : null;
  }

  function cleanId(value) {
    const id = String(value ?? '').trim();
    return /^[a-z\d:_-]{1,120}$/i.test(id) ? id : '';
  }

  function cleanAdId(value) {
    const id = String(value ?? '').trim();
    return /^\d{4,16}$/.test(id) ? id : '';
  }

  function cleanAdTitle(value) {
    return String(value ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  }

  function cleanNoteText(value) {
    return String(value ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 1000);
  }

  function cleanPhone(value) {
    return String(value ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[^\d+\s()-]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 32);
  }

  function cleanAdUrl(value, adId = '') {
    const cleanIdVal = cleanAdId(adId);
    if (value) {
      try {
        const u = new URL(String(value).trim());
        if (u.protocol === 'https:' && isKufarHost(u.hostname)) {
          const m = u.pathname.match(/^\/(item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:\/|$)/);
          if (m) return `https://${u.hostname.toLowerCase()}${u.pathname.replace(/\/$/, '')}`;
        }
      } catch { /* fallback below */ }
    }
    return cleanIdVal ? `https://www.kufar.by/item/${cleanIdVal}` : '';
  }

  // Old v0.5 entries often stored a technical identifier as the visible name.
  function isPlaceholderName(name, id = '') {
    const value = String(name ?? '').trim();
    return !value || value === String(id) || value === `Продавец ${id}` ||
      /^(?:продавец|имя пока неизвестно|открыть профиль)(?:\s*↗)?$/i.test(value) ||
      /^(?:продавец|seller)\s+[a-z\d:_-]{2,120}$/i.test(value);
  }

  function cleanSellerName(value, id = '') {
    const name = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (name.length < 2 || isPlaceholderName(name, id) ||
      /^(?:куфар|kufar|объявления|все объявления|профиль|профиль пользователя|написать|подписаться|рейтинг|продавец|купить|главная|контакты|пользователь)$/i.test(name)) return '';
    if (/^https?:|\b(?:previousUrl|widgetPosition)\b|[<>]/i.test(name)) return '';
    return name;
  }

  // Extract a real account name only when it is associated with the matching profile,
  // not from an arbitrary advert title or a generic Kufar page heading.
  function findProfileName(doc, sellerId) {
    if (!doc || !cleanId(sellerId)) return '';
    const script = doc.getElementById?.('__NEXT_DATA__');
    if (script?.textContent) {
      try {
        const root = JSON.parse(script.textContent);
        const todo = [root];
        let examined = 0;
        while (todo.length && ++examined < 15000) {
          const obj = todo.pop();
          if (!obj || typeof obj !== 'object') continue;
          if (Array.isArray(obj)) {
            for (const v of obj) if (typeof v === 'object' && v) todo.push(v);
            continue;
          }
          const identifiers = ['id', 'account_id', 'accountId', 'user_id', 'userId',
            'seller_id', 'sellerId', 'account_uuid'];
          if (identifiers.some(k => String(obj[k] ?? '') === sellerId)) {
            for (const key of ['display_name', 'displayName', 'nickname', 'user_name',
              'userName', 'seller_name', 'sellerName', 'full_name', 'fullName', 'name']) {
              // An advertisement may have account_id and a `name` field for the
              // *product*. Do not mistake that for the seller's name.
              if (key === 'name' && (!['id', 'user_id', 'userId', 'seller_id', 'sellerId'].some(k => String(obj[k] ?? '') === sellerId) || ['ad_id', 'adId', 'subject', 'title', 'price'].some(k => k in obj))) continue;
              const value = cleanSellerName(obj[key], sellerId);
              if (value) return value;
            }
          }
          for (const [key, value] of Object.entries(obj)) {
            if (value && typeof value === 'object' && !['images', 'photos', 'image', 'parameters'].includes(key)) todo.push(value);
          }
        }
      } catch { /* Fall back to DOM attributes. */ }
    }
    for (const selector of [
      '[data-testid="profile-name"]', '[data-testid="user-name"]',
      '[data-testid*="seller-name" i]', '[data-testid*="username" i]',
      '[class*="profileName"]', '[class*="sellerName"]', '[class*="userName"]'
    ]) {
      for (const el of doc.querySelectorAll?.(selector) || []) {
        const name = cleanSellerName(el.textContent, sellerId);
        if (name) return name;
      }
    }
    // Real Kufar profile pages may have no <h1> or stable class. Their <title> is
    // e.g. "Тимофей — все объявления на Куфар". DOMParser preserves doc.title.
    // This function is called with a known /user/<id> document, not search results.
    const pageTitle = String(doc.title || '').trim();
    const titleMatch = pageTitle.match(/^(.{2,100}?)\s*[—–-]\s*(?:все\s+)?объявления\s+на\s+(?:куфар(?:е)?|kufar)(?:\s*[|—–-].*)?$/i)
      || pageTitle.match(/^(.{2,100}?)\s*[—–-]\s*(?:все\s+)?объявления\s+продавца(?:\s*[|—–-].*)?$/i);
    if (titleMatch) {
      const titleName = cleanSellerName(titleMatch[1], sellerId);
      if (titleName) return titleName;
    }
    for (const meta of doc.querySelectorAll?.('meta[property="og:title"],meta[name="twitter:title"]') || []) {
      const v = meta.getAttribute('content') || '';
      const match = v.match(/(?:профиль пользователя|продавец)\s*[:—–-]\s*(.+?)(?:\s*[|—–-]\s*(?:куфар|kufar))?$/i)
        || v.match(/^(.+?)\s*[|—–-]\s*объявления(?: продавца)?\s*(?:на куфаре|на kufar)?$/i);
      if (match) {
        const name = cleanSellerName(match[1], sellerId);
        if (name) return name;
      }
    }
    // H1 is safe only on an actual /user/<id> page, and only if it is a short name.
    const path = String(doc.location?.pathname || '');
    if (/^\/user\//i.test(path)) {
      for (const h of doc.querySelectorAll?.('h1') || []) {
        const name = cleanSellerName(h.textContent, sellerId);
        if (name && !/(?:объявлени|профил|товар|куфар|kufar)/i.test(name)) return name;
      }
    }
    return '';
  }

  // One name-resolution path for both the manual form and the button on an advert.
  // The ID identifies the seller; the visible name is obtained from that seller's
  // actual profile, never guessed from the product title.
  async function fetchSellerName(sellerId, suppliedUrl = '') {
    const id = cleanId(sellerId);
    if (!id) return '';
    const profileUrl = sellerProfileUrl(id, suppliedUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(profileUrl, {
        signal: controller.signal,
        credentials: 'omit',
        headers: {Accept: 'text/html'}
      });
      if (!response.ok) return '';
      if (response.url) {
        try {
          const finalUrl = new URL(response.url);
          if (finalUrl.protocol !== 'https:' || !isKufarHost(finalUrl.hostname)) return '';
        } catch { return ''; }
      }
      const html = await response.text();
      if (html.length > 2500000) return '';
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return cleanSellerName(findProfileName(doc, id), id);
    } catch (error) {
      console.debug('[Kufar+] Не удалось определить имя по профилю:', String(error?.message || error));
      return '';
    } finally { clearTimeout(timeout); }
  }

  function sanitizeWordList(rawList) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const cleaned = String(item ?? '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('ru-RU')
        .slice(0, 60)
        .trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= 100) break;
    }
    return out;
  }

  function sanitizeFilters(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      minusWords: sanitizeWordList(src.minusWords),
      plusWords: sanitizeWordList(src.plusWords),
      hideZeroOneByn: src.hideZeroOneByn === true,
      hideNegotiable: src.hideNegotiable === true,
      hideCompanies: src.hideCompanies === true,
      hideShadowResellers: src.hideShadowResellers === true,
      hideAds: src.hideAds === true,
      hideVip: src.hideVip === true
    };
  }

  function sanitizeFilterProfiles(rawProfiles, rawLegacyFilters) {
    const fp = rawProfiles && typeof rawProfiles === 'object' ? rawProfiles : null;
    const generalSrc = (fp && fp.general && typeof fp.general === 'object')
      ? fp.general
      : rawLegacyFilters;
    return {
      general: sanitizeFilters(generalSrc),
      auto: sanitizeFilters(fp?.auto),
      re: sanitizeFilters(fp?.re)
    };
  }

  function getActiveFilters(settingsObj, hostnameOrProfile = '') {
    const profile = settingsObj?.unifiedFilters === true
      ? 'general'
      : (FILTER_PROFILES.includes(hostnameOrProfile)
        ? hostnameOrProfile
        : profileForHost(hostnameOrProfile));
    const fp = settingsObj?.filterProfiles;
    if (fp && typeof fp === 'object' && fp[profile] && typeof fp[profile] === 'object') {
      return sanitizeFilters(fp[profile]);
    }
    if (profile === 'general' && settingsObj?.filters && typeof settingsObj.filters === 'object') {
      return sanitizeFilters(settingsObj.filters);
    }
    return sanitizeFilters(defaultFilters);
  }

  function sanitize(raw = {}) {
    const seenSellers = new Set();
    const blockedSellers = [];
    for (const x of Array.isArray(raw.blockedSellers) ? raw.blockedSellers : []) {
      const id = cleanId(x?.id);
      if (!id || seenSellers.has(id)) continue;
      seenSellers.add(id);
      const name = cleanSellerName(x?.name, id) || '';
      blockedSellers.push({
        id,
        name,
        profileUrl: sellerProfileUrl(id, x?.profileUrl),
        note: cleanNoteText(x?.note),
        nameSource: x?.nameSource === 'manual' ? 'manual' : (name ? 'auto' : 'unknown')
      });
      if (blockedSellers.length >= 3000) break;
    }

    const seenHiddenAds = new Set();
    const hiddenAds = [];
    for (const item of Array.isArray(raw.hiddenAds) ? raw.hiddenAds : []) {
      const rawObj = (typeof item === 'string' || typeof item === 'number') ? {adId: String(item)} : item;
      const adId = cleanAdId(rawObj?.adId ?? rawObj?.id);
      if (!adId || seenHiddenAds.has(adId)) continue;
      seenHiddenAds.add(adId);
      const ts = Number(rawObj?.hiddenAt);
      const entry = {
        adId,
        title: cleanAdTitle(rawObj?.title),
        sellerId: cleanId(rawObj?.sellerId),
        hiddenAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
      };
      if (typeof rawObj?.url === 'string' && rawObj.url.trim()) {
        const cleanedUrl = cleanAdUrl(rawObj.url, adId);
        if (cleanedUrl) entry.url = cleanedUrl;
      }
      hiddenAds.push(entry);
      if (hiddenAds.length >= 1500) break;
    }

    // Independent seller notes + automatic migration from legacy blockedSellers[].note
    const sellerNotesMap = new Map();
    for (const item of Array.isArray(raw.sellerNotes) ? raw.sellerNotes : []) {
      if (!item || typeof item !== 'object') continue;
      const sellerId = cleanId(item.sellerId ?? item.id);
      const note = cleanNoteText(item.note);
      if (!sellerId || !note || sellerNotesMap.has(sellerId)) continue;
      const ts = Number(item.updatedAt);
      sellerNotesMap.set(sellerId, {
        sellerId,
        name: cleanSellerName(item.name, sellerId) || '',
        note,
        updatedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
      });
      if (sellerNotesMap.size >= 1500) break;
    }
    for (const s of blockedSellers) {
      if (s.note && !sellerNotesMap.has(s.id) && sellerNotesMap.size < 1500) {
        sellerNotesMap.set(s.id, {
          sellerId: s.id,
          name: s.name || '',
          note: s.note,
          updatedAt: 0
        });
      } else if (sellerNotesMap.has(s.id)) {
        const entry = sellerNotesMap.get(s.id);
        if (!entry.name && s.name) entry.name = s.name;
        if (!s.note) s.note = entry.note;
      }
    }
    const sellerNotes = [...sellerNotesMap.values()];

    const seenAdNotes = new Set();
    const adNotes = [];
    for (const item of Array.isArray(raw.adNotes) ? raw.adNotes : []) {
      if (!item || typeof item !== 'object') continue;
      const adId = cleanAdId(item.adId ?? item.id);
      const note = cleanNoteText(item.note);
      if (!adId || !note || seenAdNotes.has(adId)) continue;
      seenAdNotes.add(adId);
      const ts = Number(item.updatedAt);
      adNotes.push({
        adId,
        title: cleanAdTitle(item.title),
        sellerId: cleanId(item.sellerId),
        url: cleanAdUrl(item.url, adId),
        note,
        updatedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
      });
      if (adNotes.length >= 1500) break;
    }

    const seenBlockedAds = new Set();
    const blockedAds = [];
    for (const item of Array.isArray(raw.blockedAds) ? raw.blockedAds : []) {
      const id = cleanId(item);
      if (!id || seenBlockedAds.has(id)) continue;
      seenBlockedAds.add(id);
      blockedAds.push(id);
      if (blockedAds.length >= 15000) break;
    }

    const seenTrusted = new Set();
    const trustedSellers = [];
    for (const item of Array.isArray(raw.trustedSellers) ? raw.trustedSellers : []) {
      const rawObj = (typeof item === 'string' || typeof item === 'number') ? {id: String(item)} : item;
      const id = cleanId(rawObj?.id ?? rawObj?.sellerId);
      if (!id || seenSellers.has(id) || seenTrusted.has(id)) continue;
      seenTrusted.add(id);
      const ts = Number(rawObj?.addedAt);
      trustedSellers.push({
        id,
        name: cleanSellerName(rawObj?.name, id) || '',
        profileUrl: sellerProfileUrl(id, rawObj?.profileUrl),
        phone: cleanPhone(rawObj?.phone),
        addedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
      });
      if (trustedSellers.length >= 500) break;
    }

    const filterProfiles = sanitizeFilterProfiles(raw.filterProfiles, raw.filters);
    const generalMirror = {
      ...filterProfiles.general,
      minusWords: [...filterProfiles.general.minusWords],
      plusWords: [...filterProfiles.general.plusWords]
    };

    return {
      enabled: raw.enabled !== false,
      siteTheme: ['light', 'dark', 'system'].includes(raw.siteTheme) ? raw.siteTheme : 'light',
      showHiddenCards: raw.showHiddenCards === true,
      hiddenDisplayMode: raw.hiddenDisplayMode === 'collapse' ? 'collapse' : 'remove',
      dimSeenAds: raw.dimSeenAds !== false,
      trackPriceChanges: raw.trackPriceChanges !== false,
      showPriceStatsBar: raw.showPriceStatsBar !== false,
      showDealScore: typeof raw.analytics?.showDealScore === 'boolean'
        ? raw.analytics.showDealScore
        : raw.showDealScore !== false,
      showRepostBadge: raw.showRepostBadge !== false,
      showSellerSignal: raw.showSellerSignal !== false,
      showSubdomainMetrics: raw.showSubdomainMetrics !== false,
      unifiedFilters: raw.unifiedFilters === true,
      filters: generalMirror,
      filterProfiles,
      blockedSellers,
      trustedSellers,
      hiddenAds,
      sellerNotes,
      adNotes,
      blockedAds
    };
  }

  // Storage goes through KufarStorage (browser sync + local mirror) when it is loaded;
  // otherwise falls back to plain chrome.storage.local so nothing breaks.
  function localLoad() {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(KEY, result => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        resolve(sanitize({...defaults, ...result[KEY]}));
      });
    });
  }
  function localSave(value) {
    const safe = sanitize(value);
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({[KEY]: safe}, () => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        resolve({settings: safe, status: null, rev: null});
      });
    });
  }
  const S = () => globalThis.KufarStorage || null;

  function loadSettings() {
    const s = S();
    return s ? s.load(sanitize).then(sanitize) : localLoad();
  }
  function saveSettingsWithStatus(next) {
    const s = S();
    return s ? s.save(sanitize(next), sanitize) : localSave(next);
  }
  function saveSettings(next) {
    return saveSettingsWithStatus(next).then(r => r.settings);
  }
  function getSyncStatus() {
    const s = S();
    return s ? s.getStatus() : Promise.resolve(null);
  }
  function watchSettings(callback) {
    const s = S();
    if (s) return s.watchChanges(sanitize, callback);
    const listener = (changes, area) => {
      if (area === 'local' && changes[KEY]) callback(sanitize(changes[KEY].newValue || {}), {source: 'local', rev: null});
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }
  function buildSellerIndex(list) {
    const s = S();
    if (s) return s.buildSellerIndex(list);
    const byId = new Map();
    for (const x of Array.isArray(list) ? list : []) if (x?.id && !byId.has(String(x.id))) byId.set(String(x.id), x);
    return {idSet: new Set(byId.keys()), byId, has: id => id !== undefined && id !== null && byId.has(String(id)), get: id => id === undefined || id === null ? undefined : byId.get(String(id)), size: byId.size};
  }
  function buildAdIndex(list) {
    const s = S();
    if (s && typeof s.buildAdIndex === 'function') return s.buildAdIndex(list);
    const byId = new Map();
    for (const x of Array.isArray(list) ? list : []) {
      if (x === undefined || x === null) continue;
      const rawId = typeof x === 'object' ? (x.adId ?? x.id) : x;
      const id = cleanAdId(rawId);
      if (id && !byId.has(id)) byId.set(id, typeof x === 'object' ? x : {adId: id, title: '', sellerId: '', hiddenAt: 0});
    }
    const idSet = new Set(byId.keys());
    return {idSet, byId, has: id => id !== undefined && id !== null && idSet.has(String(id)), get: id => id === undefined || id === null ? undefined : byId.get(String(id)), size: idSet.size};
  }
  function buildNoteIndexes(sellerNotes, adNotes) {
    const s = S();
    if (s && typeof s.buildNoteIndexes === 'function') return s.buildNoteIndexes(sellerNotes, adNotes);
    const sellerNoteById = new Map();
    for (const n of Array.isArray(sellerNotes) ? sellerNotes : []) {
      const id = cleanId(n?.sellerId ?? n?.id);
      if (id && n?.note && !sellerNoteById.has(id)) sellerNoteById.set(id, n);
    }
    const adNoteById = new Map();
    for (const n of Array.isArray(adNotes) ? adNotes : []) {
      const id = cleanAdId(n?.adId ?? n?.id);
      if (id && n?.note && !adNoteById.has(id)) adNoteById.set(id, n);
    }
    return {
      sellerNoteById,
      adNoteById,
      getSellerNote: id => (id === undefined || id === null ? undefined : sellerNoteById.get(String(id))),
      getAdNote: adId => (adId === undefined || adId === null ? undefined : adNoteById.get(String(adId)))
    };
  }
  function buildTrustedIndex(list) {
    const s = S();
    if (s && typeof s.buildTrustedIndex === 'function') return s.buildTrustedIndex(list);
    const byId = new Map();
    for (const x of Array.isArray(list) ? list : []) {
      const id = cleanId(x?.id ?? x);
      if (id && !byId.has(id)) byId.set(id, typeof x === 'object' ? x : {id, name: '', addedAt: 0});
    }
    const idSet = new Set(byId.keys());
    return {idSet, byId, has: id => id !== undefined && id !== null && idSet.has(String(id)), get: id => id === undefined || id === null ? undefined : byId.get(String(id)), size: idSet.size};
  }
  function withSettingsLock(fn) {
    if (typeof fn !== 'function') return Promise.resolve();
    try {
      const proto = globalThis.location?.protocol;
      const isExtensionOrigin = proto === 'chrome-extension:' || proto === 'moz-extension:';
      const req = isExtensionOrigin ? globalThis.navigator?.locks?.request : null;
      if (typeof req === 'function') {
        return req.call(globalThis.navigator.locks, 'kp-settings', () => fn());
      }
    } catch { /* fallback below */ }
    return Promise.resolve().then(() => fn());
  }

  const needStorage = () => { if (!S()) throw new Error('Модуль хранения не загружен'); return S(); };
  const exportBackup = settings => needStorage().exportBackup(settings, sanitize);
  const parseBackup = rawText => needStorage().parseBackup(rawText);
  const mergeBackup = (current, imported) => needStorage().mergeBackup(current, imported, sanitize);
  const encodeTransferCode = (settings, opts) => needStorage().encodeTransferCode(settings, sanitize, opts);
  const decodeTransferCode = rawText => needStorage().decodeTransferCode(rawText);
  globalThis.KufarPlus = {KEY, defaults, isKufarHost, profileForHost, getActiveFilters, normalize, russianStem, matchesMinusWord, cleanId, cleanAdId, cleanAdTitle, cleanNoteText, cleanPhone, cleanAdUrl, adIdFromUrl, sellerIdFromUrl, parseSellerInput, sellerProfileUrl, isPlaceholderName, cleanSellerName, findProfileName, fetchSellerName, sanitize, withSettingsLock, load: loadSettings, save: saveSettings,
    loadSettings, saveSettings, saveSettingsWithStatus, getSyncStatus, watchSettings, buildSellerIndex, buildTrustedIndex, buildAdIndex, buildNoteIndexes, exportBackup, parseBackup, mergeBackup, encodeTransferCode, decodeTransferCode};
})();
