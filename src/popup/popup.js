/* Kufar+ v2.2 — settings popup with independent notes, display mode, hidden listings, browser sync status, and file backup. */
(() => {
  'use strict';
  const embedded = new URLSearchParams(location.search).has('embedded');
  if (embedded) document.documentElement.setAttribute('data-kp-embedded', '1');
  const K = globalThis.KufarPlus;
  const $ = id => document.getElementById(id);
  const systemDark = globalThis.matchMedia ? globalThis.matchMedia('(prefers-color-scheme: dark)') : null;
  let saving = Promise.resolve();
  let connecting = null;
  let helpOpen = false;
  let currentSettings = K.sanitize(K.defaults);
  const MAIN_TABS = ['lists', 'filters', 'notes', 'snapshots', 'backup'];
  const TAB_STORAGE_KEY = 'kpPopupActiveTab';
  let activeFilterCount = 0;
  let totalSnapshotsCount = 0;

  function loadInitialTab() {
    try {
      const saved = sessionStorage.getItem(TAB_STORAGE_KEY);
      if (saved && MAIN_TABS.includes(saved)) return saved;
    } catch { /* ignore */ }
    return 'lists';
  }
  let activeMainTab = loadInitialTab();

  function setTabBadge(id, count) {
    const el = $(id);
    if (!el) return;
    const n = Number(count) || 0;
    el.textContent = String(n);
    el.hidden = n <= 0;
  }

  function updateTabBadges() {
    setTabBadge('tabCountLists', cachedSellers.length);
    setTabBadge('tabCountFilters', activeFilterCount);
    setTabBadge('tabCountNotes', cachedSellerNotes.length + cachedAdNotes.length);
    setTabBadge('tabCountSnapshots', totalSnapshotsCount);
    if ($('tabBackupDot')) {
      const safeBanner = $('safeCheckBanner');
      $('tabBackupDot').hidden = !safeBanner || safeBanner.hidden;
    }
  }

  function activateTab(tabName, options = {}) {
    const target = MAIN_TABS.includes(tabName) ? tabName : 'lists';
    activeMainTab = target;
    if (options.save !== false) {
      try { sessionStorage.setItem(TAB_STORAGE_KEY, target); } catch { /* ignore */ }
    }
    const tabsNav = $('kpMainTabs');
    if (tabsNav) {
      for (const btn of tabsNav.querySelectorAll('[data-tab]')) {
        const active = btn.dataset.tab === target;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
        if (active && options.focusTab) btn.focus();
      }
    }
    if (!helpOpen) {
      for (const panel of document.querySelectorAll('[data-tab-panel]')) {
        panel.hidden = panel.dataset.tabPanel !== target;
      }
    }
    if (target === 'lists' && $('sellerDetails')) {
      $('sellerDetails').open = true;
      renderSellerList();
    } else if (target === 'filters') {
      if (!options.skipSnapshotRefresh) refreshFiltersMatchSummary('KP_PING');
    } else if (target === 'notes' && $('notesDetails')) {
      $('notesDetails').open = true;
      renderNotesList();
    } else if (target === 'snapshots' && $('snapshotsDetails')) {
      $('snapshotsDetails').open = true;
      renderSnapshotsList();
      if (!options.skipSnapshotRefresh) refreshSnapshots();
    }
  }

  function isKufarHostName(hostname) {
    if (typeof K.isKufarHost === 'function') return K.isKufarHost(hostname);
    const h = String(hostname || '').toLowerCase();
    return h === 'kufar.by' || h.endsWith('.kufar.by');
  }

  function applyPopupTheme(siteTheme) {
    const wantsDark = siteTheme === 'dark' || (siteTheme === 'system' && Boolean(systemDark?.matches));
    if (wantsDark) {
      document.documentElement.setAttribute('data-kp-theme', 'dark');
      document.documentElement.style.colorScheme = 'dark';
    } else {
      document.documentElement.removeAttribute('data-kp-theme');
      document.documentElement.style.colorScheme = 'light';
    }
  }

  function setHelp(open) {
    helpOpen = Boolean(open);
    document.querySelector('main').classList.toggle('kp-help-open', helpOpen);
    $('helpPage').hidden = !helpOpen;
    if ($('kpMainTabs')) $('kpMainTabs').hidden = helpOpen;
    if (helpOpen) {
      for (const panel of document.querySelectorAll('[data-tab-panel]')) panel.hidden = true;
      $('backFromHelp').focus();
    } else {
      activateTab(activeMainTab, {save: false});
      $('openHelp').focus();
    }
    window.scrollTo(0, 0);
  }

  // Lightweight accessible hints work for keyboard focus as well as hover.
  function initTooltips() {
    const tooltip = document.createElement('div');
    tooltip.className = 'kp-float-tooltip';
    tooltip.id = 'kp-ui-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.appendChild(tooltip);
    let owner = null;
    let pinnedByClick = false;
    const find = target => target?.closest?.('[data-kp-tip]');
    const hide = () => {
      if (owner) owner.removeAttribute('aria-describedby');
      owner = null;
      pinnedByClick = false;
      tooltip.hidden = true;
    };
    const reposition = () => {
      if (!owner || tooltip.hidden) return;
      const r = owner.getBoundingClientRect();
      const rect = tooltip.getBoundingClientRect();
      const margin = 10;
      const left = Math.max(margin, Math.min(innerWidth - rect.width - margin, r.left + r.width / 2 - rect.width / 2));
      let top = r.bottom + 9;
      if (top + rect.height > innerHeight - margin) top = Math.max(margin, r.top - rect.height - 9);
      tooltip.style.left = left + 'px';
      tooltip.style.top = top + 'px';
    };
    const show = (el, pin = false) => {
      if (!el) return hide();
      const message = el.dataset.kpTip;
      if (!message) return hide();
      if (owner && owner !== el) owner.removeAttribute('aria-describedby');
      owner = el;
      pinnedByClick = Boolean(pin);
      tooltip.textContent = message;
      tooltip.hidden = false;
      owner.setAttribute('aria-describedby', tooltip.id);
      reposition();
    };
    const onHoverIn = e => {
      const el = find(e.target);
      if (el) {
        if (pinnedByClick && owner === el) return;
        show(el, false);
      }
    };
    const onHoverOut = e => {
      if (!pinnedByClick && owner && !owner.contains(e.relatedTarget)) hide();
    };
    document.addEventListener('pointerover', onHoverIn);
    document.addEventListener('mouseover', onHoverIn);
    document.addEventListener('pointerout', onHoverOut);
    document.addEventListener('mouseout', onHoverOut);
    document.addEventListener('focusin', e => {
      const el = find(e.target);
      if (el) {
        if (pinnedByClick && owner === el) return;
        show(el, false);
      }
    });
    document.addEventListener('focusout', e => {
      if (!pinnedByClick && owner && !owner.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('click', e => {
      const el = find(e.target);
      if (el && el.classList?.contains('kp-hint')) {
        e.preventDefault();
        e.stopPropagation();
        if (owner === el && !tooltip.hidden && pinnedByClick) hide();
        else show(el, true);
        return;
      }
      if (pinnedByClick && owner && !owner.contains(e.target)) hide();
    }, true);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
  }
  initTooltips();

  let statusHideTimer = null;

  function status(text, error = false) {
    const el = $('status');
    if (!el) return;
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = null;
    }
    const msg = String(text || '').trim();
    if (!msg) {
      el.textContent = '';
      el.hidden = true;
      return;
    }
    el.textContent = msg;
    el.dataset.kind = error ? 'error' : 'ok';
    el.hidden = false;
    el.classList.remove('kp-status-pulse');
    void el.offsetWidth;
    el.classList.add('kp-status-pulse');
    if (!error) {
      statusHideTimer = setTimeout(() => {
        el.hidden = true;
        el.textContent = '';
        statusHideTimer = null;
      }, 2500);
    }
  }

  function setBackupStatus(text, error = false) {
    const el = $('backupStatus');
    if (!el) return;
    el.textContent = text || '';
    el.dataset.kind = error ? 'error' : 'ok';
  }

  let currentSyncMode = 'sync';

  function renderSyncBanner(syncStatus) {
    const banner = $('syncStatusBanner');
    currentSyncMode = syncStatus && syncStatus.mode === 'local_fallback' ? 'local_fallback' : 'sync';
    if (banner) {
      if (currentSyncMode === 'local_fallback') {
        banner.dataset.mode = 'local_fallback';
        banner.textContent = 'Список стал большим — хранится на этом устройстве. Сохраните копию ниже, чтобы не потерять его';
      } else {
        banner.dataset.mode = 'sync';
        banner.textContent = 'В этом же браузере на другом компьютере список появится сам';
      }
    }
    renderSafeCheckBanner();
  }

  const SAFE_CHECK_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
  let cachedSafeCheckMeta = {lastBackupAt: 0, snoozedUntil: 0};

  function normalizeSafeCheckMeta(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const lastBackupAt = Number(src.lastBackupAt);
    const snoozedUntil = Number(src.snoozedUntil);
    return {
      lastBackupAt: Number.isFinite(lastBackupAt) && lastBackupAt > 0 ? lastBackupAt : 0,
      snoozedUntil: Number.isFinite(snoozedUntil) && snoozedUntil > 0 ? snoozedUntil : 0
    };
  }

  async function loadSafeCheckMeta() {
    try {
      if (!chrome.storage?.local?.get) return cachedSafeCheckMeta;
      const stored = await chrome.storage.local.get('kpSafeCheckMeta');
      cachedSafeCheckMeta = normalizeSafeCheckMeta(stored?.kpSafeCheckMeta);
    } catch {
      cachedSafeCheckMeta = {lastBackupAt: 0, snoozedUntil: 0};
    }
    renderSafeCheckBanner();
    return cachedSafeCheckMeta;
  }

  async function saveSafeCheckMeta(patch) {
    const next = normalizeSafeCheckMeta({...cachedSafeCheckMeta, ...(patch || {})});
    cachedSafeCheckMeta = next;
    try {
      if (chrome.storage?.local?.set) {
        await chrome.storage.local.set({kpSafeCheckMeta: next});
      }
    } catch { /* ignore storage failure */ }
    renderSafeCheckBanner();
    return next;
  }

  async function markSafeCheckBackedUp() {
    await saveSafeCheckMeta({lastBackupAt: Date.now()});
  }

  function renderSafeCheckBanner(settings = currentSettings, syncMode = currentSyncMode, meta = cachedSafeCheckMeta) {
    const banner = $('safeCheckBanner');
    if (!banner) return;
    const now = Date.now();
    const lastBackupAt = Number(meta?.lastBackupAt) || 0;
    const snoozedUntil = Number(meta?.snoozedUntil) || 0;
    const blockedCount = Array.isArray(settings?.blockedSellers) ? settings.blockedSellers.length : 0;
    const notesCount = (Array.isArray(settings?.sellerNotes) ? settings.sellerNotes.length : 0)
      + (Array.isArray(settings?.adNotes) ? settings.adNotes.length : 0);
    const trustedCount = Array.isArray(settings?.trustedSellers) ? settings.trustedSellers.length : 0;
    const totalItems = blockedCount + notesCount + trustedCount;
    const needsBackup = syncMode === 'local_fallback' || totalItems >= 20;
    const dueByTime = !lastBackupAt || (now - lastBackupAt) >= SAFE_CHECK_PERIOD_MS;
    banner.hidden = !(now >= snoozedUntil && needsBackup && dueByTime);
    updateTabBadges();
  }

  async function refreshSyncBanner() {
    try {
      renderSyncBanner(await K.getSyncStatus());
    } catch {
      renderSyncBanner(null);
    }
  }

  function pluralSellers(count) {
    const n = Math.abs(Number(count) || 0);
    const mod100 = n % 100;
    const mod10 = mod100 % 10;
    if (mod100 >= 11 && mod100 <= 19) return `${n} продавцов`;
    if (mod10 === 1) return `${n} продавец`;
    if (mod10 >= 2 && mod10 <= 4) return `${n} продавца`;
    return `${n} продавцов`;
  }

  function formatBackupDate(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function readFileText(file) {
    if (typeof file.text === 'function') return file.text();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('Не удалось прочитать выбранный файл.'));
      reader.readAsText(file, 'utf-8');
    });
  }

  function trustedParentOrigin() {
    const candidates = [
      String(document.referrer || '').trim(),
      String(new URLSearchParams(location.search).get('parentOrigin') || '').trim()
    ];
    for (const raw of candidates) {
      if (!raw) continue;
      try {
        const u = new URL(raw);
        if (u.protocol === 'https:' && isKufarHostName(u.hostname)) return u.origin;
      } catch { /* try next candidate */ }
    }
    return '';
  }

  function postToParent(message) {
    const targetOrigin = trustedParentOrigin();
    if (!targetOrigin) return false;
    window.parent.postMessage(message, targetOrigin);
    return true;
  }

  const INLINE_EDITOR_SELECTOR = '.seller-note-editor, .seller-rename, .seller-rename-editor, .trusted-phone-editor, #currentPageNoteEditor:not([hidden])';
  let pendingWatchRender = false;
  let pendingWatchSettings = null;

  function isEditingInline() {
    return Boolean(document.activeElement?.closest?.(INLINE_EDITOR_SELECTOR));
  }

  function flushPendingWatchRender() {
    if (!pendingWatchRender || isEditingInline()) return;
    const next = pendingWatchSettings;
    pendingWatchRender = false;
    pendingWatchSettings = null;
    if (next) syncControls(next);
  }

  function closeInlineEditor(renderListFn) {
    if (typeof renderListFn === 'function') renderListFn();
    flushPendingWatchRender();
  }

  function confirmDeleteAction({title, descriptionText, warningText}) {
    return new Promise(resolve => {
      const dialog = $('confirmDeleteDialog');
      const titleEl = $('confirmDeleteTitle');
      const description = $('confirmDeleteDescription');
      const warningEl = dialog?.querySelector?.('.kp-confirm-warning');
      if (!dialog || !description || typeof dialog.showModal !== 'function') {
        status('Не удалось показать подтверждение удаления. Список не изменён.', true);
        resolve(false);
        return;
      }
      if (dialog.open) { resolve(false); return; }
      if (titleEl) titleEl.textContent = title || 'Подтвердить удаление?';
      description.textContent = descriptionText || '';
      if (warningEl) warningEl.textContent = warningText || '';
      dialog.returnValue = 'cancel';
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'delete'), {once: true});
      dialog.showModal();
    });
  }

  function confirmSellerRemoval(name) {
    return confirmDeleteAction({
      title: 'Удалить продавца?',
      descriptionText: `Убрать из чёрного списка продавца «${name || 'Без имени'}»?`,
      warningText: 'Его объявления снова будут видны. Если у продавца есть личная заметка, она сохранится в разделе «Заметки».'
    });
  }

  function confirmSnapshotRemoval(title) {
    const cleaned = cleanAdTitle(title);
    return confirmDeleteAction({
      title: 'Удалить слепок?',
      descriptionText: cleaned ? `Удалить сохранённый слепок «${cleaned}»?` : 'Удалить этот сохранённый слепок?',
      warningText: 'Сохранённое фото, описание и история цены будут удалены с этого устройства.'
    });
  }

  let cachedSellers = [];
  let cachedTrustedSellers = [];
  let cachedHiddenAds = [];
  let cachedSellerNotes = [];
  let cachedAdNotes = [];
  let visibleSellerLimit = 50;
  let visibleHiddenAdLimit = 50;
  let visibleNotesLimit = 50;
  let notesFilterKind = 'all';
  const FILTER_PROFILES = ['general', 'auto', 're'];
  const FILTER_PROFILE_LABELS = {general: 'Барахолка', auto: 'Авто', re: 'Недвижимость'};
  let activeFilterProfile = 'general';
  let activeTabFilterProfile = '';
  let filterProfileUserSelected = false;
  const nameRequests = new Set();

  function safeAdDigits(raw) {
    const digits = String(raw ?? '').trim();
    return /^\d{4,16}$/.test(digits) ? digits : '';
  }

  function cleanAdTitle(raw) {
    return String(raw ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  function cleanNoteText(raw) {
    return String(raw ?? '').replace(/[<>]/g, '').trim().slice(0, 1000);
  }

  function safeAdUrl(item) {
    const rawUrl = String(item?.url || '').trim();
    if (rawUrl) {
      try {
        const u = new URL(rawUrl);
        if (u.protocol === 'https:' && isKufarHostName(u.hostname)) return u.href;
      } catch { /* fallback below */ }
    }
    const digits = safeAdDigits(item?.adId);
    return digits ? `https://www.kufar.by/item/${digits}` : '';
  }

  function upsertSellerNote(settings, sellerId, name, noteText) {
    const cleanText = cleanNoteText(noteText);
    const list = Array.isArray(settings.sellerNotes) ? settings.sellerNotes : (settings.sellerNotes = []);
    const idx = list.findIndex(x => x.sellerId === sellerId);
    if (!cleanText) {
      if (idx >= 0) list.splice(idx, 1);
      return;
    }
    const cleanName = K.cleanSellerName(name, sellerId) || '';
    const entry = {
      sellerId,
      name: cleanName || (idx >= 0 ? list[idx].name : ''),
      note: cleanText,
      updatedAt: Date.now()
    };
    if (idx >= 0) list[idx] = entry;
    else list.unshift(entry);
  }

  function upsertAdNote(settings, adId, title, url, noteText, sellerId = '') {
    const cleanText = cleanNoteText(noteText);
    const list = Array.isArray(settings.adNotes) ? settings.adNotes : (settings.adNotes = []);
    const idx = list.findIndex(x => x.adId === adId);
    if (!cleanText) {
      if (idx >= 0) list.splice(idx, 1);
      return;
    }
    const existing = idx >= 0 ? list[idx] : null;
    const entry = {
      adId,
      title: cleanAdTitle(title) || existing?.title || '',
      sellerId: sellerId || existing?.sellerId || '',
      url: url || existing?.url || `https://www.kufar.by/item/${adId}`,
      note: cleanText,
      updatedAt: Date.now()
    };
    if (idx >= 0) list[idx] = entry;
    else list.unshift(entry);
  }

  function fetchMissingNames() {
    if (!$('sellerDetails').open) return;
    let started = 0;
    for (const seller of cachedSellers) {
      if (started >= 3) break;
      if (seller.nameSource === 'manual' || K.cleanSellerName(seller.name, seller.id) || nameRequests.has(seller.id)) continue;
      nameRequests.add(seller.id);
      resolveSellerName(seller);
      started++;
    }
  }

  function renderSellerList() {
    const list = $('sellers');
    list.replaceChildren();
    if (!$('sellerDetails').open) return;
    const query = K.normalize($('sellerSearch').value);
    const matches = cachedSellers.filter(s => K.normalize(`${s.name} ${s.note || ''} ${s.id}`).includes(query));
    if (!matches.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = query ? 'Ничего не найдено' : 'Список пока пуст';
      list.appendChild(empty);
    }
    for (const seller of matches.slice(0, visibleSellerLimit)) {
      const row = document.createElement('div');
      row.className = 'seller';
      const info = document.createElement('div');
      info.className = 'seller-info';
      const name = document.createElement('a');
      name.className = 'seller-link';
      const displayName = K.cleanSellerName(seller.name, seller.id);
      name.textContent = `${displayName || 'Имя пока неизвестно'} ↗`;
      name.href = K.sellerProfileUrl(seller.id, seller.profileUrl);
      name.target = '_blank';
      name.rel = 'noopener noreferrer';
      name.dataset.kpTip = 'Открыть профиль продавца на Куфаре';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'seller-edit-name';
      edit.textContent = displayName ? 'Изменить имя' : 'Указать имя вручную';
      edit.dataset.kpTip = 'Это имя видно только тебе';
      edit.addEventListener('click', () => {
        const editor = document.createElement('div');
        editor.className = 'seller-rename';
        const field = document.createElement('input');
        field.type = 'text';
        field.maxLength = 100;
        field.placeholder = 'Имя продавца';
        field.value = displayName || '';
        field.setAttribute('aria-label', 'Имя продавца');
        const actions = document.createElement('div');
        actions.className = 'seller-rename-actions';
        const save = document.createElement('button');
        save.type = 'button';
        save.textContent = 'Сохранить';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Отмена';
        save.addEventListener('click', () => {
          const newName = K.cleanSellerName(field.value, seller.id);
          if (!newName) {
            field.setCustomValidity('Укажи имя продавца, а не номер профиля');
            field.reportValidity();
            return;
          }
          mutate(s => {
            const found = s.blockedSellers.find(x => x.id === seller.id);
            if (found) { found.name = newName; found.nameSource = 'manual'; }
            const sn = (s.sellerNotes || []).find(x => x.sellerId === seller.id);
            if (sn) sn.name = newName;
          });
        });
        field.addEventListener('input', () => field.setCustomValidity(''));
        field.addEventListener('keydown', e => {
          if (e.key === 'Enter') save.click();
          if (e.key === 'Escape') closeInlineEditor(renderSellerList);
        });
        cancel.addEventListener('click', () => closeInlineEditor(renderSellerList));
        actions.append(save, cancel);
        editor.append(field, actions);
        info.replaceChildren(editor);
        field.focus();
        field.select();
      });
      info.append(name, edit);
      // Visible local note; plain text only, so seller-controlled content is never HTML.
      const noteWrap = document.createElement('div');
      noteWrap.className = 'seller-note-wrap';
      const sellerNoteObj = cachedSellerNotes.find(x => x.sellerId === seller.id);
      const noteValue = String(sellerNoteObj?.note || seller.note || '');
      if (noteValue) {
        const note = document.createElement('div');
        note.className = 'seller-note';
        note.textContent = `Заметка: ${noteValue}`;
        noteWrap.appendChild(note);
      }
      const editNote = document.createElement('button');
      editNote.type = 'button';
      editNote.className = 'seller-edit-note';
      editNote.textContent = noteValue ? 'Изменить заметку' : '+ Заметка';
      editNote.dataset.kpTip = 'Личная заметка о продавце';
      editNote.setAttribute('aria-label', `Заметка о продавце ${displayName || 'без имени'}`);
      editNote.addEventListener('click', () => {
        const editor = document.createElement('div');
        editor.className = 'seller-note-editor';
        const input = document.createElement('textarea');
        input.rows = 3;
        input.maxLength = 1000;
        input.value = noteValue;
        input.placeholder = 'Например: скам, не приезжает';
        input.setAttribute('aria-label', 'Заметка о продавце');
        const actions = document.createElement('div');
        actions.className = 'seller-note-actions';
        const save = document.createElement('button');
        save.type = 'button';
        save.textContent = 'Сохранить';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Отмена';
        save.addEventListener('click', () => mutate(settings => {
          const text = cleanNoteText(input.value);
          const found = settings.blockedSellers.find(x => x.id === seller.id);
          if (found) found.note = text;
          upsertSellerNote(settings, seller.id, found?.name || displayName, text);
        }));
        cancel.addEventListener('click', () => closeInlineEditor(renderSellerList));
        input.addEventListener('keydown', e => {
          if (e.key === 'Escape') closeInlineEditor(renderSellerList);
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') save.click();
        });
        actions.append(save, cancel);
        editor.append(input, actions);
        noteWrap.replaceChildren(editor);
        input.focus();
      });
      noteWrap.appendChild(editNote);
      info.appendChild(noteWrap);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'seller-remove';
      remove.dataset.kpTip = `Убрать из чёрного списка: ${displayName || 'продавец'}`;
      remove.textContent = 'Удалить';
      remove.addEventListener('click', async () => {
        const label = displayName || 'этого продавца';
        if (!await confirmSellerRemoval(label)) return;
        remove.disabled = true;
        row.classList.add('seller-removing');
        await mutate(s => {
          const removed = s.blockedSellers.find(x => x.id === seller.id);
          if (removed?.note) {
            upsertSellerNote(s, seller.id, removed.name, removed.note);
          }
          s.blockedSellers = s.blockedSellers.filter(x => x.id !== seller.id);
        });
        if (cachedSellers.some(x => x.id === seller.id)) {
          row.classList.remove('seller-removing');
          remove.disabled = false;
        }
      });
      row.append(info, remove);
      list.appendChild(row);
    }
    $('showMoreSellers').hidden = matches.length <= visibleSellerLimit;
    if (!$('showMoreSellers').hidden) $('showMoreSellers').textContent = `Показать ещё (${matches.length - visibleSellerLimit})`;
  }

  function renderNotesList() {
    const list = $('notesList');
    const showMore = $('showMoreNotes');
    if (!list) return;
    list.replaceChildren();
    if (!$('notesDetails')?.open) {
      if (showMore) showMore.hidden = true;
      return;
    }
    const sellerIndex = K.buildSellerIndex(cachedSellers);
    const combined = [];
    for (const sn of cachedSellerNotes) {
      if (!sn?.sellerId || !sn?.note) continue;
      combined.push({
        kind: 'seller',
        key: `s:${sn.sellerId}`,
        sellerId: sn.sellerId,
        name: K.cleanSellerName(sn.name, sn.sellerId) || K.cleanSellerName(sellerIndex.get(sn.sellerId)?.name, sn.sellerId) || '',
        note: sn.note,
        updatedAt: Number(sn.updatedAt) || 0,
        blocked: sellerIndex.has(sn.sellerId)
      });
    }
    for (const an of cachedAdNotes) {
      const adId = safeAdDigits(an?.adId);
      if (!adId || !an?.note) continue;
      const href = safeAdUrl(an);
      if (!href) continue;
      combined.push({
        kind: 'ad',
        key: `a:${adId}`,
        adId,
        title: cleanAdTitle(an.title),
        url: href,
        note: an.note,
        updatedAt: Number(an.updatedAt) || 0
      });
    }
    combined.sort((a, b) => b.updatedAt - a.updatedAt);

    const query = K.normalize($('notesSearch')?.value || '');
    const filtered = combined.filter(item => {
      if (notesFilterKind !== 'all' && item.kind !== notesFilterKind) return false;
      if (!query) return true;
      const haystack = item.kind === 'seller'
        ? `${item.name} ${item.sellerId} ${item.note}`
        : `${item.title} ${item.adId} ${item.note}`;
      return K.normalize(haystack).includes(query);
    });

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = query || notesFilterKind !== 'all' ? 'Подходящих заметок нет' : 'Заметок пока нет';
      list.appendChild(empty);
      if (showMore) showMore.hidden = true;
      return;
    }

    for (const item of filtered.slice(0, visibleNotesLimit)) {
      const row = document.createElement('div');
      row.className = 'note-card';
      const info = document.createElement('div');
      info.className = 'seller-info';

      const badges = document.createElement('div');
      badges.className = 'note-badges';
      const kindPill = document.createElement('span');
      kindPill.className = 'note-type-pill';
      kindPill.dataset.kind = item.kind;
      kindPill.textContent = item.kind === 'seller' ? 'Продавец' : 'Объявление';
      badges.appendChild(kindPill);
      if (item.kind === 'seller' && item.blocked) {
        const blockedPill = document.createElement('span');
        blockedPill.className = 'note-badge-blocked';
        blockedPill.textContent = 'В чёрном списке';
        badges.appendChild(blockedPill);
      }
      info.appendChild(badges);

      const link = document.createElement('a');
      link.className = 'seller-link';
      if (item.kind === 'seller') {
        link.textContent = `${item.name || `Профиль №${item.sellerId}`} ↗`;
        link.href = K.sellerProfileUrl(item.sellerId);
        link.dataset.kpTip = 'Открыть профиль продавца на Куфаре';
      } else {
        link.textContent = `${item.title || `Объявление №${item.adId}`} ↗`;
        link.href = item.url;
        link.dataset.kpTip = 'Открыть объявление на Куфаре';
      }
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      info.appendChild(link);

      const noteWrap = document.createElement('div');
      noteWrap.className = 'seller-note-wrap';
      const noteTextEl = document.createElement('div');
      noteTextEl.className = 'seller-note';
      noteTextEl.textContent = item.note;
      noteWrap.appendChild(noteTextEl);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'seller-edit-note';
      editBtn.textContent = 'Изменить заметку';
      editBtn.addEventListener('click', () => {
        const editor = document.createElement('div');
        editor.className = 'seller-note-editor';
        const input = document.createElement('textarea');
        input.rows = 3;
        input.maxLength = 1000;
        input.value = item.note;
        input.setAttribute('aria-label', 'Текст заметки');
        const actions = document.createElement('div');
        actions.className = 'note-actions';
        const save = document.createElement('button');
        save.type = 'button';
        save.textContent = 'Сохранить';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Отмена';
        save.addEventListener('click', () => mutate(s => {
          const text = cleanNoteText(input.value);
          if (item.kind === 'seller') {
            upsertSellerNote(s, item.sellerId, item.name, text);
            const blocked = (s.blockedSellers || []).find(x => x.id === item.sellerId);
            if (blocked) blocked.note = text;
          } else {
            upsertAdNote(s, item.adId, item.title, item.url, text);
          }
        }));
        cancel.addEventListener('click', () => closeInlineEditor(renderNotesList));
        input.addEventListener('keydown', e => {
          if (e.key === 'Escape') closeInlineEditor(renderNotesList);
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') save.click();
        });
        actions.append(save, cancel);
        editor.append(input, actions);
        noteWrap.replaceChildren(editor);
        input.focus();
      });
      noteWrap.appendChild(editBtn);
      info.appendChild(noteWrap);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'note-delete-btn';
      delBtn.textContent = 'Удалить';
      delBtn.dataset.kpTip = 'Удалить только заметку (чёрный список не изменится)';
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true;
        row.classList.add('seller-removing');
        await mutate(s => {
          if (item.kind === 'seller') {
            s.sellerNotes = (s.sellerNotes || []).filter(x => x.sellerId !== item.sellerId);
            const blocked = (s.blockedSellers || []).find(x => x.id === item.sellerId);
            if (blocked) blocked.note = '';
          } else {
            s.adNotes = (s.adNotes || []).filter(x => x.adId !== item.adId);
          }
        });
      });

      row.append(info, delBtn);
      list.appendChild(row);
    }

    if (showMore) {
      showMore.hidden = filtered.length <= visibleNotesLimit;
      if (!showMore.hidden) showMore.textContent = `Показать ещё (${filtered.length - visibleNotesLimit})`;
    }
  }

  function renderHiddenAdsList() {
    const list = $('hiddenAdsList');
    const restoreAll = $('restoreAllHiddenAds');
    const showMore = $('showMoreHiddenAds');
    if (!list || !restoreAll) return;
    list.replaceChildren();
    const validAds = cachedHiddenAds.filter(entry => Boolean(safeAdDigits(entry?.adId)));
    restoreAll.hidden = validAds.length === 0 || !$('hiddenAdsDetails').open;
    if (!$('hiddenAdsDetails').open) {
      if (showMore) showMore.hidden = true;
      return;
    }
    if (!validAds.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Скрытых отдельных объявлений пока нет';
      list.appendChild(empty);
      if (showMore) showMore.hidden = true;
      return;
    }
    for (const item of validAds.slice(0, visibleHiddenAdLimit)) {
      const adId = safeAdDigits(item.adId);
      if (!adId) continue;
      const row = document.createElement('div');
      row.className = 'seller hidden-ad-row';
      const info = document.createElement('div');
      info.className = 'seller-info';
      const link = document.createElement('a');
      link.className = 'seller-link';
      const titleText = cleanAdTitle(item.title);
      link.textContent = `${titleText || `Объявление №${adId}`} ↗`;
      link.href = safeAdUrl(item);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.dataset.kpTip = 'Открыть объявление на Куфаре';
      info.appendChild(link);
      if (Number.isFinite(Number(item.hiddenAt)) && Number(item.hiddenAt) > 0) {
        const meta = document.createElement('div');
        meta.className = 'hidden-ad-meta';
        meta.textContent = `Скрыто: ${new Date(Number(item.hiddenAt)).toLocaleDateString('ru-RU')}`;
        info.appendChild(meta);
      }
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'hidden-ad-restore';
      restore.textContent = 'Вернуть';
      restore.dataset.kpTip = 'Снова показывать это объявление в выдаче';
      restore.addEventListener('click', async () => {
        restore.disabled = true;
        row.classList.add('seller-removing');
        await mutate(s => {
          s.hiddenAds = (Array.isArray(s.hiddenAds) ? s.hiddenAds : []).filter(x => String(x?.adId) !== adId);
        });
      });
      row.append(info, restore);
      list.appendChild(row);
    }
    if (showMore) {
      showMore.hidden = validAds.length <= visibleHiddenAdLimit;
      if (!showMore.hidden) showMore.textContent = `Показать ещё (${validAds.length - visibleHiddenAdLimit})`;
    }
  }

  async function resolveSellerName(seller) {
    try {
      const discoveredName = await K.fetchSellerName(seller.id, seller.profileUrl);
      if (!discoveredName) return;
      await mutate(s => {
        const existing = s.blockedSellers.find(x => x.id === seller.id);
        if (existing && existing.nameSource !== 'manual') {
          existing.name = discoveredName;
          existing.nameSource = 'auto';
        }
        const sn = (s.sellerNotes || []).find(x => x.sellerId === seller.id);
        if (sn && !sn.name) sn.name = discoveredName;
        const ts = (s.trustedSellers || []).find(x => x.id === seller.id);
        if (ts && !ts.name) ts.name = discoveredName;
      });
    } finally { nameRequests.delete(seller.id); }
  }

  function cleanPhoneText(raw) {
    if (typeof K.cleanPhone === 'function') return K.cleanPhone(raw);
    return String(raw ?? '').replace(/<[^>]*>/g, '').replace(/[^\d+\s()-]/g, '').trim().slice(0, 32);
  }

  function renderTrustedList() {
    const list = $('trustedList');
    const details = $('trustedDetails');
    if (!list || !details) return;
    list.replaceChildren();
    if (!details.open) return;
    if (!cachedTrustedSellers.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'Надёжных продавцов пока нет — отметить можно на странице продавца или в блоке текущей страницы';
      list.appendChild(empty);
      return;
    }
    for (const seller of cachedTrustedSellers) {
      const sellerId = K.cleanId(seller?.id);
      if (!sellerId) continue;
      const displayName = K.cleanSellerName(seller.name, sellerId) || '';
      const phoneVal = cleanPhoneText(seller.phone || '');
      const sellerNoteObj = cachedSellerNotes.find(x => K.cleanId(x?.sellerId) === sellerId);
      const noteValue = String(sellerNoteObj?.note || '');

      const row = document.createElement('div');
      row.className = 'seller trusted-row';
      const info = document.createElement('div');
      info.className = 'seller-info';
      const nameWrap = document.createElement('div');
      nameWrap.className = 'seller-name-wrap';

      const link = document.createElement('a');
      link.className = 'seller-link';
      link.textContent = `${displayName || `Продавец ${sellerId}`} ↗`;
      link.href = K.sellerProfileUrl(sellerId, seller.profileUrl || '');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.dataset.kpTip = 'Открыть профиль продавца на Куфаре';

      const editName = document.createElement('button');
      editName.type = 'button';
      editName.className = 'seller-edit-name';
      editName.textContent = 'Изменить имя';
      editName.dataset.kpTip = 'Задать удобное имя для надёжного продавца';
      editName.addEventListener('click', () => {
        const editor = document.createElement('div');
        editor.className = 'seller-rename-editor';
        const field = document.createElement('input');
        field.type = 'text';
        field.maxLength = 60;
        field.value = displayName;
        field.placeholder = 'Имя продавца…';
        field.setAttribute('aria-label', 'Новое имя продавца');
        const actions = document.createElement('div');
        actions.className = 'seller-rename-actions';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Сохранить';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Отмена';
        saveBtn.addEventListener('click', () => {
          const newName = K.cleanSellerName(field.value, sellerId);
          if (!newName) {
            field.setCustomValidity('Укажи имя продавца');
            field.reportValidity();
            return;
          }
          mutate(s => {
            const found = (s.trustedSellers || []).find(x => K.cleanId(x?.id) === sellerId);
            if (found) found.name = newName;
            const sn = (s.sellerNotes || []).find(x => K.cleanId(x?.sellerId) === sellerId);
            if (sn) sn.name = newName;
          });
        });
        field.addEventListener('input', () => field.setCustomValidity(''));
        field.addEventListener('keydown', e => {
          if (e.key === 'Enter') saveBtn.click();
          if (e.key === 'Escape') closeInlineEditor(renderTrustedList);
        });
        cancelBtn.addEventListener('click', () => closeInlineEditor(renderTrustedList));
        actions.append(saveBtn, cancelBtn);
        editor.append(field, actions);
        nameWrap.replaceChildren(editor);
        field.focus();
        field.select();
      });
      nameWrap.append(link, editName);
      info.appendChild(nameWrap);

      if (Number.isFinite(Number(seller.addedAt)) && Number(seller.addedAt) > 0) {
        const meta = document.createElement('div');
        meta.className = 'trusted-meta';
        meta.textContent = `Добавлен: ${new Date(Number(seller.addedAt)).toLocaleDateString('ru-RU')}`;
        info.appendChild(meta);
      }

      const phoneWrap = document.createElement('div');
      phoneWrap.className = 'trusted-phone-wrap';
      if (phoneVal) {
        const phoneEl = document.createElement('div');
        phoneEl.className = 'trusted-phone';
        phoneEl.textContent = `📞 ${phoneVal}`;
        phoneWrap.appendChild(phoneEl);
      }
      const editPhone = document.createElement('button');
      editPhone.type = 'button';
      editPhone.className = 'seller-edit-phone';
      editPhone.textContent = phoneVal ? 'Изменить телефон' : '+ Телефон';
      editPhone.dataset.kpTip = 'Телефон для быстрого контакта';
      editPhone.addEventListener('click', () => {
        const editor = document.createElement('div');
        editor.className = 'seller-note-editor trusted-phone-editor';
        const input = document.createElement('input');
        input.type = 'tel';
        input.maxLength = 32;
        input.value = phoneVal;
        input.placeholder = '+375 29 123-45-67';
        input.setAttribute('aria-label', 'Телефон продавца');
        const actions = document.createElement('div');
        actions.className = 'seller-note-actions';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Сохранить';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Отмена';
        saveBtn.addEventListener('click', () => mutate(settings => {
          const clean = cleanPhoneText(input.value);
          const found = (settings.trustedSellers || []).find(x => K.cleanId(x?.id) === sellerId);
          if (found) found.phone = clean;
        }));
        input.addEventListener('keydown', e => {
          if (e.key === 'Enter') saveBtn.click();
          if (e.key === 'Escape') closeInlineEditor(renderTrustedList);
        });
        cancelBtn.addEventListener('click', () => closeInlineEditor(renderTrustedList));
        actions.append(saveBtn, cancelBtn);
        editor.append(input, actions);
        phoneWrap.replaceChildren(editor);
        input.focus();
        input.select();
      });
      phoneWrap.appendChild(editPhone);
      info.appendChild(phoneWrap);

      const noteWrap = document.createElement('div');
      noteWrap.className = 'seller-note-wrap';
      if (noteValue) {
        const note = document.createElement('div');
        note.className = 'seller-note';
        note.textContent = `Заметка: ${noteValue}`;
        noteWrap.appendChild(note);
      }
      const editNote = document.createElement('button');
      editNote.type = 'button';
      editNote.className = 'seller-edit-note';
      editNote.textContent = noteValue ? 'Изменить заметку' : '+ Заметка';
      editNote.dataset.kpTip = 'Личная заметка о продавце';
      editNote.setAttribute('aria-label', `Заметка о продавце ${displayName || 'без имени'}`);
      editNote.addEventListener('click', () => {
        const editor = document.createElement('div');
        editor.className = 'seller-note-editor';
        const input = document.createElement('textarea');
        input.rows = 3;
        input.maxLength = 1000;
        input.value = noteValue;
        input.placeholder = 'Например: быстрая отправка, оригиналы';
        input.setAttribute('aria-label', 'Заметка о продавце');
        const actions = document.createElement('div');
        actions.className = 'seller-note-actions';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = 'Сохранить';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Отмена';
        saveBtn.addEventListener('click', () => mutate(settings => {
          const text = cleanNoteText(input.value);
          upsertSellerNote(settings, sellerId, displayName, text);
          const blocked = (settings.blockedSellers || []).find(x => K.cleanId(x?.id) === sellerId);
          if (blocked) blocked.note = text;
        }));
        cancelBtn.addEventListener('click', () => closeInlineEditor(renderTrustedList));
        input.addEventListener('keydown', e => {
          if (e.key === 'Escape') closeInlineEditor(renderTrustedList);
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') saveBtn.click();
        });
        actions.append(saveBtn, cancelBtn);
        editor.append(input, actions);
        noteWrap.replaceChildren(editor);
        input.focus();
      });
      noteWrap.appendChild(editNote);
      info.appendChild(noteWrap);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'seller-remove';
      remove.textContent = 'Убрать';
      remove.dataset.kpTip = 'Убрать из списка надёжных продавцов (личная заметка сохранится)';
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        row.classList.add('seller-removing');
        await mutate(s => {
          s.trustedSellers = (Array.isArray(s.trustedSellers) ? s.trustedSellers : [])
            .filter(x => K.cleanId(x?.id) !== sellerId);
        });
      });

      row.append(info, remove);
      list.appendChild(row);
    }
  }

  function cleanFilterWordList(rawList) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const word = String(item ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 60);
      if (!word || seen.has(word)) continue;
      seen.add(word);
      out.push(word);
      if (out.length >= 100) break;
    }
    return out;
  }

  function normalizeFilters(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      minusWords: cleanFilterWordList(src.minusWords),
      plusWords: cleanFilterWordList(src.plusWords),
      hideZeroOneByn: src.hideZeroOneByn === true,
      hideNegotiable: src.hideNegotiable === true,
      hideCompanies: src.hideCompanies === true,
      hideShadowResellers: src.hideShadowResellers === true,
      hideAds: src.hideAds === true,
      hideVip: src.hideVip === true
    };
  }

  function resolveProfileForHost(hostname) {
    if (typeof K.profileForHost === 'function') return K.profileForHost(hostname);
    const h = String(hostname || '').trim().toLowerCase();
    if (h === 'auto.kufar.by' || h.startsWith('auto.')) return 'auto';
    if (h === 're.kufar.by' || h.startsWith('re.')) return 're';
    return 'general';
  }

  function getProfileFilters(settings, profile = activeFilterProfile) {
    const p = FILTER_PROFILES.includes(profile) ? profile : 'general';
    const profiles = settings?.filterProfiles && typeof settings.filterProfiles === 'object' ? settings.filterProfiles : {};
    if (profiles[p]) return normalizeFilters(profiles[p]);
    if (p === 'general') return normalizeFilters(settings?.filters);
    return normalizeFilters(null);
  }

  function writeProfileFilters(settings, nextFilters, profile = activeFilterProfile) {
    const p = FILTER_PROFILES.includes(profile) ? profile : 'general';
    const normalized = normalizeFilters(nextFilters);
    if (!settings.filterProfiles || typeof settings.filterProfiles !== 'object') {
      settings.filterProfiles = {
        general: normalizeFilters(settings.filters),
        auto: normalizeFilters(null),
        re: normalizeFilters(null)
      };
    }
    settings.filterProfiles[p] = normalized;
    if (p === 'general') settings.filters = normalizeFilters(normalized);
  }

  function renderFilterProfileTabs(settings = currentSettings) {
    const isUnified = Boolean(settings?.unifiedFilters);
    const tabs = $('filterProfileTabs');
    if (tabs) {
      tabs.hidden = isUnified;
      for (const btn of tabs.querySelectorAll('[data-profile]')) {
        const active = btn.dataset.profile === activeFilterProfile;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
      }
    }
    const hint = $('filterProfileHint');
    if (hint) {
      if (!isUnified && activeTabFilterProfile && activeTabFilterProfile !== activeFilterProfile) {
        const curLabel = FILTER_PROFILE_LABELS[activeTabFilterProfile] || activeTabFilterProfile;
        const selLabel = FILTER_PROFILE_LABELS[activeFilterProfile] || activeFilterProfile;
        hint.hidden = false;
        hint.textContent = `Сейчас открыта «${curLabel}» — эти правила сработают в разделе «${selLabel}»`;
      } else {
        hint.hidden = true;
        hint.textContent = '';
      }
    }
  }

  function renderWordChips(container, words, options) {
    if (!container) return;
    const {chipClass, textClass, removeClass, ariaPrefix, fieldKey, effectiveProfile} = options;
    container.replaceChildren();
    for (const word of words) {
      const chip = document.createElement('span');
      chip.className = chipClass;
      const label = document.createElement('span');
      label.className = textClass;
      label.textContent = word;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = removeClass;
      remove.textContent = '×';
      remove.setAttribute('aria-label', `${ariaPrefix} «${word}»`);
      remove.addEventListener('click', () => {
        const profileToEdit = effectiveProfile;
        mutate(s => {
          const targetProfile = s.unifiedFilters ? 'general' : profileToEdit;
          const fl = getProfileFilters(s, targetProfile);
          fl[fieldKey] = (fl[fieldKey] || []).filter(x => x !== word);
          writeProfileFilters(s, fl, targetProfile);
        });
      });
      chip.append(label, remove);
      container.appendChild(chip);
    }
  }

  function renderFilters(settings) {
    renderFilterProfileTabs(settings);
    const effectiveProfile = settings?.unifiedFilters ? 'general' : activeFilterProfile;
    const f = getProfileFilters(settings, effectiveProfile);
    if ($('filterHideZeroOneByn')) $('filterHideZeroOneByn').checked = f.hideZeroOneByn;
    if ($('filterHideNegotiable')) $('filterHideNegotiable').checked = f.hideNegotiable;
    if ($('filterHideCompanies')) $('filterHideCompanies').checked = f.hideCompanies;
    if ($('hideShadowResellers')) $('hideShadowResellers').checked = f.hideShadowResellers;
    if ($('filterHideAds')) $('filterHideAds').checked = f.hideAds;
    if ($('filterHideVip')) $('filterHideVip').checked = f.hideVip;

    const activeCount = (f.hideZeroOneByn ? 1 : 0)
      + (f.hideNegotiable ? 1 : 0)
      + (f.hideCompanies ? 1 : 0)
      + (f.hideShadowResellers ? 1 : 0)
      + (f.hideAds ? 1 : 0)
      + (f.hideVip ? 1 : 0)
      + f.minusWords.length
      + f.plusWords.length;
    activeFilterCount = activeCount;
    if ($('activeFiltersCount')) $('activeFiltersCount').textContent = String(activeCount);
    updateTabBadges();

    renderWordChips($('filterMinusChips'), f.minusWords, {
      chipClass: 'minus-chip',
      textClass: 'minus-chip-text',
      removeClass: 'minus-chip-remove',
      ariaPrefix: 'Убрать минус-слово',
      fieldKey: 'minusWords',
      effectiveProfile
    });
    renderWordChips($('filterPlusChips'), f.plusWords, {
      chipClass: 'plus-chip',
      textClass: 'plus-chip-text',
      removeClass: 'plus-chip-remove',
      ariaPrefix: 'Убрать плюс-слово',
      fieldKey: 'plusWords',
      effectiveProfile
    });
  }

  function syncControls(settings) {
    currentSettings = settings;
    $('enabled').checked = settings.enabled;
    $('siteTheme').value = settings.siteTheme;
    if ($('hiddenDisplayMode')) {
      $('hiddenDisplayMode').value = settings.hiddenDisplayMode === 'collapse' ? 'collapse' : 'remove';
    }
    if ($('unifiedFilters')) $('unifiedFilters').checked = settings.unifiedFilters === true;
    if (settings.unifiedFilters === true) activeFilterProfile = 'general';
    if ($('dimSeenAds')) $('dimSeenAds').checked = settings.dimSeenAds !== false;
    if ($('showMarketAnalytics')) {
      const dealOn = (settings.analytics?.showDealScore ?? settings.showDealScore) !== false;
      $('showMarketAnalytics').checked = settings.showPriceStatsBar !== false && dealOn;
    }
    if ($('showHistoryAndSeller')) {
      $('showHistoryAndSeller').checked = settings.showRepostBadge !== false
        || settings.showSellerSignal !== false;
    }
    applyPopupTheme(settings.siteTheme);
    renderFilters(settings);
    refreshBlocks(settings);
  }

  function refreshBlocks(settings) {
    cachedSellers = Array.isArray(settings.blockedSellers) ? settings.blockedSellers : [];
    cachedTrustedSellers = Array.isArray(settings.trustedSellers)
      ? settings.trustedSellers.filter(x => Boolean(K.cleanId(x?.id)))
      : [];
    cachedHiddenAds = (Array.isArray(settings.hiddenAds) ? settings.hiddenAds : [])
      .filter(entry => Boolean(safeAdDigits(entry?.adId)));
    cachedSellerNotes = Array.isArray(settings.sellerNotes) ? settings.sellerNotes.filter(x => x?.sellerId && x?.note) : [];
    cachedAdNotes = Array.isArray(settings.adNotes) ? settings.adNotes.filter(x => safeAdDigits(x?.adId) && x?.note) : [];
    $('sellerCount').textContent = cachedSellers.length;
    $('sellerListCount').textContent = cachedSellers.length;
    if ($('trustedCount')) $('trustedCount').textContent = cachedTrustedSellers.length;
    if ($('hiddenAdsCount')) $('hiddenAdsCount').textContent = cachedHiddenAds.length;
    if ($('notesCount')) $('notesCount').textContent = cachedSellerNotes.length + cachedAdNotes.length;
    renderSellerList();
    renderTrustedList();
    renderNotesList();
    renderHiddenAdsList();
    renderCurrentPageBar();
    renderSafeCheckBanner(settings);
    updateTabBadges();
  }

  let currentPageContext = null;

  function parseKufarPageContext(rawUrl, rawTitle = '') {
    const text = String(rawUrl || '').trim();
    if (!text) return null;
    try {
      const u = new URL(text);
      if (u.protocol !== 'https:' || !isKufarHostName(u.hostname)) return null;
      const adMatch = u.pathname.match(/^\/(?:item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:\/|$)/i);
      if (adMatch) {
        const cleanedTitle = cleanAdTitle(String(rawTitle || '').replace(/\s*[—–|-]\s*(?:куфар|kufar).*$/i, ''));
        return {
          kind: 'ad',
          adId: adMatch[1],
          url: `${u.origin}${u.pathname}`,
          title: cleanedTitle,
          sellerId: '',
          sellerName: '',
          profileUrl: ''
        };
      }
      const userMatch = u.pathname.match(/^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i);
      const sellerId = userMatch ? K.cleanId(userMatch[1]) : (/^\/l(?:\/|$)/i.test(u.pathname) ? K.cleanId(u.searchParams.get('atid')) : '');
      if (sellerId) {
        const titlePart = String(rawTitle || '').split(/\s*[—–|-]\s*/)[0] || '';
        const nameFromTitle = K.cleanSellerName(titlePart, sellerId) || '';
        return {
          kind: 'seller',
          sellerId,
          profileUrl: K.sellerProfileUrl(sellerId, u.href),
          name: nameFromTitle
        };
      }
    } catch { /* ignore */ }
    return null;
  }

  async function refreshCurrentPageContext() {
    let found = null;
    let tabUrl = '';
    let activeTabId = null;
    try {
      if (chrome.tabs?.query) {
        const tabs = await chrome.tabs.query({active: true, currentWindow: true});
        if (tabs?.[0]?.url) {
          activeTabId = tabs[0].id ?? null;
          tabUrl = tabs[0].url;
          found = parseKufarPageContext(tabUrl, tabs[0].title);
        }
      }
    } catch { /* fallback below */ }
    if (!tabUrl) {
      tabUrl = new URLSearchParams(location.search).get('pageUrl') || document.referrer || '';
    }
    if (!found && tabUrl) {
      found = parseKufarPageContext(tabUrl, '');
    }
    if (found?.kind === 'ad' && activeTabId && chrome.tabs?.sendMessage) {
      try {
        const ctx = await chrome.tabs.sendMessage(activeTabId, {type: 'KP_GET_PAGE_CONTEXT'});
        if (ctx?.ok) {
          const sid = K.cleanId(ctx.sellerId);
          if (sid) {
            found.sellerId = sid;
            found.sellerName = K.cleanSellerName(ctx.sellerName, sid) || '';
            found.profileUrl = ctx.profileUrl || K.sellerProfileUrl(sid, tabUrl || found.url);
          }
          if (!found.title && ctx.title) found.title = cleanAdTitle(ctx.title);
        }
      } catch { /* content script may not be ready */ }
    }
    activeTabFilterProfile = '';
    if (tabUrl) {
      try {
        const u = new URL(tabUrl);
        if (isKufarHostName(u.hostname)) {
          const detectedProfile = resolveProfileForHost(u.hostname);
          activeTabFilterProfile = detectedProfile;
          if (!filterProfileUserSelected) {
            activeFilterProfile = detectedProfile;
          }
        }
      } catch { /* ignore invalid URL */ }
    }
    renderFilterProfileTabs();
    if (!filterProfileUserSelected) renderFilters(currentSettings);
    if ($('currentPageNoteEditor')) $('currentPageNoteEditor').hidden = true;
    currentPageContext = found;
    renderCurrentPageBar();
  }

  function renderCurrentPageBar() {
    const bar = $('currentPageBar');
    if (!bar) return;
    if (!currentPageContext || embedded) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const tag = $('currentPageTag');
    const label = $('currentPageLabel');
    const preview = $('currentPageNotePreview');
    const adBtn = $('pageNoteAdBtn');
    const snapBtn = $('currentPageSnapshotBtn');
    const sellerNoteBtn = $('pageNoteSellerBtn');
    const trustBtn = $('currentPageTrustBtn');
    const sellerBlockBtn = $('pageBlockSellerBtn');

    if (currentPageContext.kind === 'ad') {
      const existingAdNote = cachedAdNotes.find(x => x.adId === currentPageContext.adId);
      const displayTitle = currentPageContext.title || cleanAdTitle(existingAdNote?.title) || `Объявление №${currentPageContext.adId}`;
      tag.textContent = 'Открыто объявление';
      label.textContent = displayTitle;
      if (existingAdNote?.note) {
        preview.hidden = false;
        preview.textContent = `Ваша заметка: ${existingAdNote.note}`;
      } else {
        preview.hidden = true;
        preview.textContent = '';
      }
      adBtn.hidden = false;
      if (snapBtn) {
        const hasSnap = cachedSnapshots.some(x => x.adId === currentPageContext.adId);
        snapBtn.hidden = false;
        snapBtn.textContent = hasSnap ? '★ Слепок сохранён' : '★ Сохранить слепок';
      }
      const sellerId = K.cleanId(currentPageContext.sellerId);
      if (sellerId) {
        const blockedEntry = cachedSellers.find(x => x.id === sellerId);
        const trustedEntry = cachedTrustedSellers.find(x => K.cleanId(x?.id) === sellerId);
        sellerNoteBtn.hidden = false;
        if (trustBtn) {
          trustBtn.hidden = false;
          trustBtn.classList.toggle('is-trusted', Boolean(trustedEntry));
          trustBtn.setAttribute('aria-pressed', String(Boolean(trustedEntry)));
          trustBtn.textContent = trustedEntry ? '✓ Надёжный (убрать)' : '✓ В надёжные';
        }
        sellerBlockBtn.hidden = false;
        sellerBlockBtn.disabled = Boolean(blockedEntry);
        sellerBlockBtn.textContent = blockedEntry ? 'Продавец уже скрыт ✓' : 'Скрыть этого продавца';
      } else {
        sellerNoteBtn.hidden = true;
        if (trustBtn) trustBtn.hidden = true;
        sellerBlockBtn.hidden = true;
      }
    } else {
      const blockedEntry = cachedSellers.find(x => x.id === currentPageContext.sellerId);
      const trustedEntry = cachedTrustedSellers.find(x => K.cleanId(x?.id) === currentPageContext.sellerId);
      const noteEntry = cachedSellerNotes.find(x => x.sellerId === currentPageContext.sellerId);
      const displayName = K.cleanSellerName(blockedEntry?.name || trustedEntry?.name || noteEntry?.name || currentPageContext.name, currentPageContext.sellerId) || 'Открытый профиль продавца';
      const noteVal = String(noteEntry?.note || blockedEntry?.note || '');
      tag.textContent = 'Открыт продавец';
      label.textContent = displayName;
      if (noteVal) {
        preview.hidden = false;
        preview.textContent = `Ваша заметка: ${noteVal}`;
      } else {
        preview.hidden = true;
        preview.textContent = '';
      }
      adBtn.hidden = true;
      if (snapBtn) snapBtn.hidden = true;
      sellerNoteBtn.hidden = false;
      if (trustBtn) {
        trustBtn.hidden = false;
        trustBtn.classList.toggle('is-trusted', Boolean(trustedEntry));
        trustBtn.setAttribute('aria-pressed', String(Boolean(trustedEntry)));
        trustBtn.textContent = trustedEntry ? '✓ Надёжный (убрать)' : '✓ В надёжные';
      }
      sellerBlockBtn.hidden = false;
      sellerBlockBtn.disabled = Boolean(blockedEntry);
      sellerBlockBtn.textContent = blockedEntry ? 'Продавец уже скрыт ✓' : 'Скрыть этого продавца';
    }
  }

  // ---------- Bookmarks (Snapshots) ----------
  const SAFE_THUMB_RE = /^data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/;
  let cachedSnapshots = [];
  let cachedSnapshotFolders = [];
  let cachedSnapshotTags = [];
  let activeSnapshotTag = '';
  let visibleSnapshotsLimit = 30;
  let activeViewerAdId = '';

  function safeThumbUrl(raw) {
    const val = String(raw || '').trim();
    return SAFE_THUMB_RE.test(val) ? val : '';
  }

  function safeSnapshotUrl(rawUrl, adId) {
    const text = String(rawUrl || '').trim();
    if (text) {
      try {
        const u = new URL(text);
        if (u.protocol === 'https:' && isKufarHostName(u.hostname)) return u.href;
      } catch { /* fallback below */ }
    }
    const digits = safeAdDigits(adId);
    return digits ? `https://www.kufar.by/item/${digits}` : '';
  }

  function formatByn(amount) {
    const num = Math.round(Number(amount) * 100) / 100;
    const raw = Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    const parts = raw.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return parts.join('.');
  }

  function formatSnapshotPrice(snap) {
    const byn = Number(snap?.priceByn);
    const usd = Number(snap?.priceUsd);
    const isUsdHost = typeof snap?.url === 'string' && /^https:\/\/(?:auto|re)\.kufar\.by\//i.test(snap.url);
    if (isUsdHost && Number.isFinite(usd) && usd > 0) {
      return `${formatByn(usd)} $`;
    }
    if (Number.isFinite(byn) && byn > 0) {
      return `${formatByn(byn)} BYN`;
    }
    if (Number.isFinite(usd) && usd > 0) {
      return `${formatByn(usd)} $`;
    }
    return String(snap?.priceText || '').trim() || 'Цена не указана';
  }

  function getSnapshotDeltaByn(snap) {
    const history = Array.isArray(snap?.priceHistory) ? snap.priceHistory : [];
    const firstPrice = Number(history[0]?.price);
    const lastHistPrice = history.length ? Number(history[history.length - 1]?.price) : NaN;
    const currentPrice = Number.isFinite(Number(snap?.priceByn)) && Number(snap.priceByn) > 0
      ? Number(snap.priceByn)
      : lastHistPrice;
    if (!Number.isFinite(firstPrice) || firstPrice <= 0 || !Number.isFinite(currentPrice) || currentPrice <= 0) {
      return null;
    }
    const delta = Math.round((currentPrice - firstPrice) * 100) / 100;
    return {firstPrice, currentPrice, delta};
  }

  function createSnapshotDeltaBadge(snap) {
    const info = getSnapshotDeltaByn(snap);
    if (!info || info.delta === 0) return null;
    const {firstPrice, currentPrice, delta: diff} = info;
    const down = diff < 0;
    const badge = document.createElement('span');
    badge.className = `snapshot-price-delta ${down ? 'is-down' : 'is-up'}`;
    badge.textContent = down
      ? `↓ -${formatByn(Math.abs(diff))} BYN`
      : `↑ +${formatByn(diff)} BYN`;
    badge.title = `Было ${formatByn(firstPrice)} BYN → стало ${formatByn(currentPrice)} BYN`;
    return badge;
  }

  function sendSnapshotMessage(payload) {
    return new Promise(resolve => {
      try {
        if (!chrome.runtime?.sendMessage) return resolve({ok: false, error: 'Не удалось выполнить действие.'});
        chrome.runtime.sendMessage(payload, response => {
          const err = chrome.runtime?.lastError;
          if (err) return resolve({ok: false, error: err.message || 'Нет связи с расширением.'});
          resolve(response || {ok: false, error: 'Нет ответа от расширения.'});
        });
      } catch (error) {
        resolve({ok: false, error: String(error?.message || error)});
      }
    });
  }

  function setViewerMessage(text, isError = false) {
    const el = $('snapshotViewerMsg');
    if (!el) return;
    el.textContent = text || '';
    el.dataset.kind = isError ? 'error' : 'ok';
  }

  function renderSnapshotFilters() {
    const folderSelect = $('snapshotFolderFilter');
    if (folderSelect) {
      const prev = folderSelect.value || 'all';
      folderSelect.replaceChildren();
      const optAll = document.createElement('option');
      optAll.value = 'all';
      optAll.textContent = 'Все папки';
      const optUnfiled = document.createElement('option');
      optUnfiled.value = '__unfiled__';
      optUnfiled.textContent = 'Без папки';
      folderSelect.append(optAll, optUnfiled);
      for (const f of cachedSnapshotFolders) {
        if (!f?.name) continue;
        const opt = document.createElement('option');
        opt.value = f.name;
        opt.textContent = `${f.name} (${f.count})`;
        folderSelect.appendChild(opt);
      }
      const hasPrev = [...folderSelect.options].some(o => o.value === prev);
      folderSelect.value = hasPrev ? prev : 'all';
    }

    const tagBox = $('snapshotTagFilter');
    if (tagBox) {
      tagBox.replaceChildren();
      if (activeSnapshotTag && !cachedSnapshotTags.some(t => t.name === activeSnapshotTag)) {
        activeSnapshotTag = '';
      }
      for (const t of cachedSnapshotTags) {
        if (!t?.name) continue;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'snapshot-tag-chip';
        const isActive = activeSnapshotTag === t.name;
        chip.classList.toggle('is-active', isActive);
        chip.setAttribute('aria-pressed', String(isActive));
        chip.textContent = `#${t.name} (${t.count})`;
        chip.addEventListener('click', () => {
          activeSnapshotTag = activeSnapshotTag === t.name ? '' : t.name;
          visibleSnapshotsLimit = 30;
          renderSnapshotFilters();
          renderSnapshotsList();
        });
        tagBox.appendChild(chip);
      }
    }
  }

  const BATCH_CHECK_DELAY_MS = 1500;
  const MAX_BATCH_SNAPSHOT_CHECKS = 25;
  let batchCheckRunning = false;
  let batchCheckAbort = false;
  let batchCheckTimer = null;
  let batchCheckWakeup = null;
  let batchCheckProgress = {done: 0, total: 0};
  let batchSuppressStorageRefresh = false;

  const SNAPSHOT_SORT_KEY = 'kpSnapshotSort';
  const SNAPSHOT_SORT_MODES = ['newest', 'price_drop', 'price_asc', 'price_desc'];

  function loadSnapshotSortMode() {
    try {
      const saved = sessionStorage.getItem(SNAPSHOT_SORT_KEY);
      if (saved && SNAPSHOT_SORT_MODES.includes(saved)) return saved;
    } catch { /* ignore */ }
    return 'newest';
  }
  let activeSnapshotSort = loadSnapshotSortMode();

  function sortSnapshots(list, mode = 'newest') {
    const arr = Array.isArray(list) ? [...list] : [];
    const sortMode = SNAPSHOT_SORT_MODES.includes(mode) ? mode : 'newest';
    const getTime = snap => Number(snap?.savedAt) || Number(snap?.updatedAt) || 0;
    const getPrice = snap => {
      const direct = Number(snap?.priceByn);
      if (Number.isFinite(direct) && direct > 0) return direct;
      const h = Array.isArray(snap?.priceHistory) ? snap.priceHistory : [];
      const last = h.length ? Number(h[h.length - 1]?.price) : NaN;
      return Number.isFinite(last) && last > 0 ? last : null;
    };
    if (sortMode === 'price_drop') {
      return arr.sort((a, b) => {
        const da = getSnapshotDeltaByn(a)?.delta;
        const db = getSnapshotDeltaByn(b)?.delta;
        const aDrop = typeof da === 'number' && da < 0;
        const bDrop = typeof db === 'number' && db < 0;
        if (aDrop !== bDrop) return aDrop ? -1 : 1;
        if (aDrop && bDrop && da !== db) return da - db;
        return getTime(b) - getTime(a);
      });
    }
    if (sortMode === 'price_asc') {
      return arr.sort((a, b) => {
        const pa = getPrice(a);
        const pb = getPrice(b);
        if ((pa !== null) !== (pb !== null)) return pa !== null ? -1 : 1;
        if (pa !== null && pb !== null && pa !== pb) return pa - pb;
        return getTime(b) - getTime(a);
      });
    }
    if (sortMode === 'price_desc') {
      return arr.sort((a, b) => {
        const pa = getPrice(a);
        const pb = getPrice(b);
        if ((pa !== null) !== (pb !== null)) return pa !== null ? -1 : 1;
        if (pa !== null && pb !== null && pa !== pb) return pb - pa;
        return getTime(b) - getTime(a);
      });
    }
    return arr.sort((a, b) => getTime(b) - getTime(a));
  }

  function getFilteredSnapshots() {
    const folderVal = $('snapshotFolderFilter')?.value || 'all';
    const query = K.normalize($('snapshotSearch')?.value || '');
    const isFolderOnly = folderVal !== 'all' && !activeSnapshotTag && !query;
    const isFiltered = folderVal !== 'all' || Boolean(activeSnapshotTag) || Boolean(query);
    const filtered = cachedSnapshots.filter(snap => {
      if (folderVal === '__unfiled__' && snap.folder) return false;
      if (folderVal !== 'all' && folderVal !== '__unfiled__' && snap.folder !== folderVal) return false;
      if (activeSnapshotTag && !(Array.isArray(snap.tags) && snap.tags.includes(activeSnapshotTag))) return false;
      if (query) {
        const hay = K.normalize([
          snap.adId, snap.title, snap.description, snap.note,
          snap.sellerName, snap.folder, snap.priceText,
          ...(Array.isArray(snap.tags) ? snap.tags : [])
        ].join(' '));
        if (!hay.includes(query)) return false;
      }
      return true;
    });
    return {filtered: sortSnapshots(filtered, activeSnapshotSort), isFiltered, isFolderOnly};
  }

  function setBatchStatus(text = '', kind = 'info') {
    const el = $('snapshotBatchStatus');
    if (!el) return;
    const clean = String(text || '').trim();
    el.textContent = clean;
    el.dataset.kind = kind;
    el.hidden = !clean;
  }

  function updateBatchCheckButton(info = getFilteredSnapshots()) {
    const btn = $('snapshotCheckAllBtn');
    if (!btn) return;
    if (batchCheckRunning) {
      btn.hidden = false;
      btn.classList.add('is-running');
      btn.textContent = `Остановить (${batchCheckProgress.done} / ${batchCheckProgress.total})`;
      return;
    }
    btn.classList.remove('is-running');
    const activeList = info.filtered.filter(snap => snap?.adId && snap.status !== 'removed');
    if (!activeList.length) {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    if (info.isFolderOnly) {
      btn.textContent = `Проверить папку (${activeList.length})`;
    } else if (info.isFiltered) {
      btn.textContent = `Проверить выбранные (${activeList.length})`;
    } else {
      btn.textContent = 'Проверить все слепки';
    }
  }

  function cancelBatchWait() {
    if (batchCheckTimer) {
      clearTimeout(batchCheckTimer);
      batchCheckTimer = null;
    }
    if (batchCheckWakeup) {
      const wake = batchCheckWakeup;
      batchCheckWakeup = null;
      wake();
    }
  }

  function waitBatchDelay(ms) {
    return new Promise(resolve => {
      batchCheckWakeup = resolve;
      batchCheckTimer = setTimeout(() => {
        batchCheckTimer = null;
        batchCheckWakeup = null;
        resolve();
      }, ms);
    });
  }

  function stopBatchSnapshotCheck() {
    if (!batchCheckRunning) return;
    batchCheckAbort = true;
    cancelBatchWait();
  }

  async function handleBatchSnapshotCheck() {
    if (batchCheckRunning) {
      stopBatchSnapshotCheck();
      updateBatchCheckButton();
      return;
    }
    const info = getFilteredSnapshots();
    const targets = info.filtered
      .filter(snap => snap?.adId && snap.status !== 'removed')
      .slice(0, MAX_BATCH_SNAPSHOT_CHECKS);
    if (!targets.length) {
      updateBatchCheckButton(info);
      return;
    }

    batchCheckRunning = true;
    batchCheckAbort = false;
    batchSuppressStorageRefresh = true;
    batchCheckProgress = {done: 0, total: targets.length};
    updateBatchCheckButton(info);

    let checked = 0;
    let priceDown = 0;
    let priceUp = 0;
    let removed = 0;
    let consecutiveErrors = 0;
    let pausedByErrors = false;

    try {
      for (let i = 0; i < targets.length; i++) {
        if (batchCheckAbort) break;
        const target = targets[i];
        batchCheckProgress = {done: i + 1, total: targets.length};
        updateBatchCheckButton(info);
        setBatchStatus(`Проверяем ${i + 1} из ${targets.length}…`, 'info');

        const res = await sendSnapshotMessage({type: 'KP_SNAPSHOT_CHECK_STATUS', adId: target.adId});
        if (!res?.ok) {
          consecutiveErrors++;
          if (consecutiveErrors >= 2) {
            pausedByErrors = true;
            break;
          }
        } else {
          consecutiveErrors = 0;
          checked++;
          const nextStatus = res.status || res.snapshot?.status;
          if (nextStatus === 'removed') {
            removed++;
          } else if (res.priceChanged) {
            const deltaVal = (typeof res.deltaUsd === 'number' && res.deltaUsd !== 0)
              ? res.deltaUsd
              : (typeof res.deltaByn === 'number' ? res.deltaByn : 0);
            if (deltaVal < 0) priceDown++;
            else if (deltaVal > 0) priceUp++;
          }
          if (res.snapshot) {
            const idx = cachedSnapshots.findIndex(x => x.adId === target.adId);
            if (idx >= 0) cachedSnapshots[idx] = res.snapshot;
            if (activeViewerAdId === target.adId && $('snapshotViewerDialog')?.open) {
              populateSnapshotViewer(res.snapshot);
            }
            renderSnapshotsList();
          }
        }

        if (!batchCheckAbort && i < targets.length - 1) {
          await waitBatchDelay(BATCH_CHECK_DELAY_MS);
        }
      }
    } finally {
      const wasAborted = batchCheckAbort;
      batchCheckRunning = false;
      batchCheckAbort = false;
      batchSuppressStorageRefresh = false;
      cancelBatchWait();

      if (pausedByErrors) {
        setBatchStatus(`Пауза из-за ошибок сети (проверено ${checked} из ${targets.length}). Попробуйте позже.`, 'error');
      } else if (wasAborted) {
        setBatchStatus(`Остановлено (проверено ${checked} из ${targets.length})`, 'info');
      } else {
        const summaryParts = [];
        if (priceDown > 0) summaryParts.push(`снизилась цена у ${priceDown}`);
        if (priceUp > 0) summaryParts.push(`цена выросла у ${priceUp}`);
        if (removed > 0) summaryParts.push(`снято ${removed}`);
        const doneText = summaryParts.length
          ? `Проверено ${checked}: ${summaryParts.join(', ')}`
          : `Проверено ${checked}: без изменений ✓`;
        setBatchStatus(doneText, 'ok');
      }
      await refreshSnapshots();
    }
  }

  function renderSnapshotsList() {
    const list = $('snapshotsList');
    const showMore = $('showMoreSnapshots');
    if (!list) return;
    list.replaceChildren();
    const info = getFilteredSnapshots();
    updateBatchCheckButton(info);
    if (!$('snapshotsDetails')?.open) {
      if (showMore) showMore.hidden = true;
      return;
    }

    const {filtered, isFiltered} = info;

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = isFiltered
        ? 'Подходящих слепков не найдено'
        : 'Сохранённых слепков пока нет. Нажмите «★» на любом объявлении.';
      list.appendChild(empty);
      if (showMore) showMore.hidden = true;
      return;
    }

    for (const snap of filtered.slice(0, visibleSnapshotsLimit)) {
      const card = document.createElement('div');
      card.className = 'snapshot-card';

      const thumbSrc = safeThumbUrl(snap.thumbnailDataUrl);
      if (thumbSrc) {
        const img = document.createElement('img');
        img.className = 'snapshot-thumb';
        img.src = thumbSrc;
        img.alt = cleanAdTitle(snap.title) || 'Превью объявления';
        card.appendChild(img);
      } else {
        const stub = document.createElement('div');
        stub.className = 'snapshot-thumb-placeholder';
        stub.textContent = 'Без фото';
        card.appendChild(stub);
      }

      const body = document.createElement('div');
      body.className = 'snapshot-body';

      const badges = document.createElement('div');
      badges.className = 'snapshot-badges';
      if (snap.status === 'removed') {
        const removed = document.createElement('span');
        removed.className = 'kp-snapshot-removed';
        removed.textContent = 'Снято с продажи';
        badges.appendChild(removed);
      }
      if (snap.folder) {
        const fp = document.createElement('span');
        fp.className = 'snapshot-folder-pill';
        fp.textContent = snap.folder;
        badges.appendChild(fp);
      }
      for (const tg of (Array.isArray(snap.tags) ? snap.tags : []).slice(0, 4)) {
        const tp = document.createElement('span');
        tp.className = 'snapshot-tag-pill';
        tp.textContent = `#${tg}`;
        badges.appendChild(tp);
      }
      if (badges.hasChildNodes()) body.appendChild(badges);

      const titleLink = document.createElement('a');
      titleLink.className = 'seller-link';
      titleLink.textContent = `${cleanAdTitle(snap.title) || `Объявление №${snap.adId}`} ↗`;
      titleLink.href = safeSnapshotUrl(snap.url, snap.adId);
      titleLink.target = '_blank';
      titleLink.rel = 'noopener noreferrer';
      body.appendChild(titleLink);

      const priceEl = document.createElement('div');
      priceEl.className = 'snapshot-price';
      const priceTextSpan = document.createElement('span');
      priceTextSpan.textContent = formatSnapshotPrice(snap);
      priceEl.appendChild(priceTextSpan);
      const deltaBadge = createSnapshotDeltaBadge(snap);
      if (deltaBadge) priceEl.appendChild(deltaBadge);
      body.appendChild(priceEl);

      if (snap.resurrectedUrl) {
        try {
          const ru = new URL(String(snap.resurrectedUrl).trim());
          if (ru.protocol === 'https:' && isKufarHostName(ru.hostname)) {
            const resLink = document.createElement('a');
            resLink.className = 'snapshot-resurrected-link';
            resLink.href = ru.href;
            resLink.target = '_blank';
            resLink.rel = 'noopener noreferrer';
            const resByn = Number(snap.resurrectedPriceByn);
            const resUsd = Number(snap.resurrectedPriceUsd);
            const priceLabel = Number.isFinite(resByn) && resByn > 0
              ? ` (${Math.round(resByn).toLocaleString('ru-RU')} р.)`
              : Number.isFinite(resUsd) && resUsd > 0
                ? ` (${Math.round(resUsd).toLocaleString('ru-RU')} $)`
                : '';
            resLink.textContent = `★ Выложен заново${priceLabel} → открыть`;
            body.appendChild(resLink);
          }
        } catch { /* ignore invalid resurrected url */ }
      }

      if (snap.note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'seller-note';
        noteEl.textContent = `Заметка: ${snap.note}`;
        body.appendChild(noteEl);
      }

      const actions = document.createElement('div');
      actions.className = 'snapshot-card-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'secondary';
      openBtn.textContent = 'Открыть слепок';
      openBtn.addEventListener('click', () => openSnapshotViewer(snap.adId));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'snapshot-delete-mini';
      delBtn.textContent = 'Удалить';
      delBtn.addEventListener('click', async () => {
        if (!await confirmSnapshotRemoval(snap.title)) return;
        delBtn.disabled = true;
        const res = await sendSnapshotMessage({type: 'KP_SNAPSHOT_DELETE', adId: snap.adId});
        if (res?.ok) {
          await refreshSnapshots();
          status('Слепок удалён ✓');
        } else {
          delBtn.disabled = false;
          status(res?.error || 'Не удалось удалить слепок', true);
        }
      });

      actions.append(openBtn, delBtn);
      body.appendChild(actions);
      card.appendChild(body);
      list.appendChild(card);
    }

    if (showMore) {
      showMore.hidden = filtered.length <= visibleSnapshotsLimit;
      if (!showMore.hidden) showMore.textContent = `Показать ещё (${filtered.length - visibleSnapshotsLimit})`;
    }
  }

  function populateSnapshotViewer(snap) {
    if (!snap) return;
    activeViewerAdId = snap.adId;
    if ($('snapshotViewerTitle')) {
      $('snapshotViewerTitle').textContent = cleanAdTitle(snap.title) || `Объявление №${snap.adId}`;
    }
    const statusBadge = $('snapshotViewerStatus');
    if (statusBadge) {
      const isRemoved = snap.status === 'removed';
      statusBadge.dataset.status = isRemoved ? 'removed' : 'active';
      statusBadge.textContent = isRemoved ? 'Снято с продажи' : 'Активно';
    }
    if ($('snapshotViewerDates')) {
      const savedDate = snap.savedAt ? new Date(Number(snap.savedAt)).toLocaleDateString('ru-RU') : '';
      const checkedDate = snap.statusCheckedAt ? ` · проверено ${new Date(Number(snap.statusCheckedAt)).toLocaleDateString('ru-RU')}` : '';
      $('snapshotViewerDates').textContent = savedDate ? `Сохранено ${savedDate}${checkedDate}` : '';
    }

    const img = $('snapshotViewerThumb');
    const noThumb = $('snapshotViewerNoThumb');
    const thumbSrc = safeThumbUrl(snap.thumbnailDataUrl);
    if (img && noThumb) {
      if (thumbSrc) {
        img.src = thumbSrc;
        img.hidden = false;
        noThumb.hidden = true;
      } else {
        img.removeAttribute('src');
        img.hidden = true;
        noThumb.hidden = false;
      }
    }

    const viewerPrice = $('snapshotViewerPrice');
    if (viewerPrice) {
      viewerPrice.replaceChildren();
      const viewerPriceSpan = document.createElement('span');
      viewerPriceSpan.textContent = formatSnapshotPrice(snap);
      viewerPrice.appendChild(viewerPriceSpan);
      const deltaBadge = createSnapshotDeltaBadge(snap);
      if (deltaBadge) viewerPrice.appendChild(deltaBadge);
    }
    if ($('snapshotViewerSeller')) {
      $('snapshotViewerSeller').textContent = snap.sellerName ? `Продавец: ${snap.sellerName}` : '';
    }

    const histWrap = $('snapshotHistoryWrap');
    const histList = $('snapshotViewerHistory');
    if (histWrap && histList) {
      histList.replaceChildren();
      const history = Array.isArray(snap.priceHistory) ? snap.priceHistory : [];
      if (history.length) {
        histWrap.hidden = false;
        for (const pt of history) {
          const li = document.createElement('li');
          const d = pt.at ? new Date(Number(pt.at)).toLocaleDateString('ru-RU') : '';
          li.textContent = d ? `${pt.price} BYN — ${d}` : `${pt.price} BYN`;
          histList.appendChild(li);
        }
      } else {
        histWrap.hidden = true;
      }
    }

    const descWrap = $('snapshotDescriptionWrap');
    const descEl = $('snapshotViewerDescription');
    if (descWrap && descEl) {
      const desc = String(snap.description || '').trim();
      descWrap.hidden = !desc;
      descEl.textContent = desc;
    }

    if ($('snapshotEditFolder')) $('snapshotEditFolder').value = String(snap.folder || '');
    if ($('snapshotEditTags')) {
      $('snapshotEditTags').value = (Array.isArray(snap.tags) ? snap.tags : []).join(', ');
    }
    if ($('snapshotEditNote')) $('snapshotEditNote').value = String(snap.note || '');
    if ($('snapshotOpenKufarLink')) {
      $('snapshotOpenKufarLink').href = safeSnapshotUrl(snap.url, snap.adId);
    }
    const lensLink = $('snapshotLensLink');
    if (lensLink) {
      let safeImage = '';
      const rawImg = String(snap.imageUrl || '').trim();
      if (rawImg) {
        try {
          const u = new URL(rawImg);
          if (u.protocol === 'https:' && isKufarHostName(u.hostname)) safeImage = u.href;
        } catch { safeImage = ''; }
      }
      if (safeImage) {
        lensLink.href = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(safeImage)}`;
        lensLink.hidden = false;
      } else {
        lensLink.removeAttribute('href');
        lensLink.hidden = true;
      }
    }
  }

  async function openSnapshotViewer(adId) {
    const dialog = $('snapshotViewerDialog');
    if (!dialog || typeof dialog.showModal !== 'function') return;
    let snap = cachedSnapshots.find(x => x.adId === adId) || null;
    const fresh = await sendSnapshotMessage({type: 'KP_SNAPSHOT_GET', adId});
    if (fresh?.ok && fresh.snapshot) snap = fresh.snapshot;
    if (!snap) return status('Слепок не найден', true);
    setViewerMessage('');
    populateSnapshotViewer(snap);
    if (!dialog.open) dialog.showModal();
  }

  async function refreshSnapshots() {
    const res = await sendSnapshotMessage({type: 'KP_SNAPSHOT_LIST'});
    if (!res?.ok) return;
    cachedSnapshots = Array.isArray(res.snapshots) ? res.snapshots : [];
    cachedSnapshotFolders = Array.isArray(res.folders) ? res.folders : [];
    cachedSnapshotTags = Array.isArray(res.tags) ? res.tags : [];
    totalSnapshotsCount = Number(res.total) || cachedSnapshots.length;
    if ($('snapshotsCount')) $('snapshotsCount').textContent = String(totalSnapshotsCount);
    updateTabBadges();
    renderSnapshotFilters();
    renderSnapshotsList();
    renderCurrentPageBar();
  }

  function isKufarTab(tab) {
    try {
      const url = new URL(tab?.url || '');
      return url.protocol === 'https:' && isKufarHostName(url.hostname);
    } catch { return false; }
  }

  async function activeKufarTab() {
    const tabs = await chrome.tabs.query({active: true, currentWindow: true});
    return isKufarTab(tabs[0]) ? tabs[0] : null;
  }

  async function ping(tabId) {
    try {
      const answer = await chrome.tabs.sendMessage(tabId, {type: 'KP_PING'});
      return answer?.ok ? answer : null;
    } catch { return null; }
  }

  async function connectToOpenTab() {
    if (connecting) return connecting;
    connecting = (async () => {
      const tab = await activeKufarTab();
      if (!tab?.id) return {error: 'Открой вкладку kufar.by', noTab: true};
      let response = await ping(tab.id);
      if (!response) {
        try {
          await chrome.scripting.insertCSS({target: {tabId: tab.id}, files: ['theme.css', 'content.css']});
          try {
            await chrome.scripting.executeScript({target: {tabId: tab.id}, world: 'MAIN', files: ['page_interceptor.js']});
          } catch { /* MAIN world may be unavailable in older browsers */ }
          await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['theme.js', 'storage.js', 'shared.js', 'price_tracker.js', 'repost_detector.js', 'shadow_reseller.js', 'missing_info.js', 'deal_scorer.js', 'market_eval_ui.js', 'content.js', 'panel.js']});
        } catch {
          return {error: 'Не удалось подключиться к вкладке Куфара. Перезагрузи страницу один раз.'};
        }
        for (let attempt = 0; attempt < 4 && !response; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100));
          response = await ping(tab.id);
        }
      }
      return response ? {tabId: tab.id, response} : {error: 'Нет связи со страницей. Перезагрузи вкладку один раз.'};
    })();
    try { return await connecting; }
    finally { connecting = null; }
  }

  function renderFiltersMatchSummary(payload) {
    const el = $('filtersMatchSummary');
    if (!el) return;
    if (!payload || !payload.isList) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    const total = Number(payload.totalOnPage ?? payload.total) || 0;
    if (total <= 0) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    const visible = Number.isFinite(Number(payload.visibleOnPage))
      ? Math.max(0, Number(payload.visibleOnPage))
      : Math.max(0, total - (Number(payload.hidden) || 0));
    const hiddenByFilter = Math.max(0, Number(payload.hiddenByFilter) || 0);
    el.hidden = false;
    el.textContent = hiddenByFilter > 0
      ? `Подходит на странице: ${visible} из ${total} · скрыто фильтрами: ${hiddenByFilter}`
      : `Подходит на странице: ${visible} из ${total}`;
  }

  async function refreshFiltersMatchSummary(command = 'KP_PING') {
    try {
      const tab = await activeKufarTab();
      if (!tab?.id || !chrome.tabs?.sendMessage) {
        renderFiltersMatchSummary(null);
        return;
      }
      const res = await chrome.tabs.sendMessage(tab.id, {type: command});
      renderFiltersMatchSummary(res?.ok ? res : null);
    } catch {
      renderFiltersMatchSummary(null);
    }
  }

  function showPageStatus(connection) {
    if (connection.error) {
      renderFiltersMatchSummary(null);
      return status(connection.error, true);
    }
    const {response} = connection;
    renderFiltersMatchSummary(response);
    if (response.isList) {
      if (response.indexError) return status(String(response.indexError).trim(), true);
      if (response.indexPending) return status('Проверяем объявления заблокированных продавцов…');
      if (!response.total) return status('Подключено · пока не найдены карточки');
      return status(`Чёрный список · скрыто ${response.hidden} из ${response.total}`);
    }
    if (response.isItem) return status('Подключено к объявлению ✓');
    return status('Подключено · открой выдачу объявлений');
  }

  async function applyToOpenTab(opts = {}) {
    const connection = await connectToOpenTab();
    if (connection.error) {
      if (opts?.silentNoTab && connection.noTab) {
        renderFiltersMatchSummary(null);
        return;
      }
      return showPageStatus(connection);
    }
    try {
      const response = await chrome.tabs.sendMessage(connection.tabId, {type: 'KP_APPLY_NOW'});
      showPageStatus({response: response?.ok ? response : connection.response});
    } catch {
      status('Не удалось обновить страницу — попробуй открыть дополнение снова', true);
    }
  }

  function runWithSettingsLock(fn) {
    if (typeof K.withSettingsLock === 'function') return K.withSettingsLock(fn);
    if (typeof globalThis.navigator?.locks?.request === 'function') {
      return globalThis.navigator.locks.request('kp-settings', fn);
    }
    return fn();
  }

  // Serialize writes so consecutive edits never overwrite newer changes with stale data.
  function mutate(change) {
    saving = saving.catch(() => {}).then(async () => {
      const savedResult = await runWithSettingsLock(async () => {
        const settings = await K.loadSettings();
        change(settings);
        return K.saveSettingsWithStatus(settings);
      });
      pendingWatchRender = false;
      pendingWatchSettings = null;
      syncControls(savedResult.settings);
      renderSyncBanner(savedResult.status || await K.getSyncStatus());
      status('Сохранено ✓');
      if (embedded) {
        await refreshFiltersMatchSummary('KP_APPLY_NOW');
      } else {
        try { await applyToOpenTab(); }
        catch (error) { console.warn('[Kufar+] Настройки сохранены; вкладку обновить не удалось:', error); }
      }
    }).catch(err => {
      console.error('[Kufar+] Не удалось сохранить:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else status('Не удалось сохранить изменения на устройстве. Попробуй ещё раз.', true);
    });
    return saving;
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch { /* fallback to hidden textarea inside iframe */ }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    let copied = false;
    try { copied = Boolean(document.execCommand && document.execCommand('copy')); } catch { copied = false; }
    ta.remove();
    return copied;
  }

  async function decodeAnyBackup(rawText) {
    if (typeof K.decodeTransferCode === 'function') return await K.decodeTransferCode(rawText);
    return K.parseBackup(rawText);
  }

  async function applyDecodedSettings(importedSettings) {
    let summaryText = '';
    await (saving = saving.catch(() => {}).then(async () => {
      const latest = await K.loadSettings();
      const merged = K.mergeBackup(latest, importedSettings);
      const savedResult = await K.saveSettingsWithStatus(merged.settings);
      syncControls(savedResult.settings);
      renderSyncBanner(savedResult.status || await K.getSyncStatus());
      summaryText = `Готово! Добавлено ${merged.stats.added}, обновлено ${merged.stats.updated}, всего ${merged.stats.total}. Ваши заметки сохранены.`;
      setBackupStatus(summaryText, false);
      status('Список успешно обновлён ✓');
      if ($('sellerDetails').open) fetchMissingNames();
      if (!embedded) {
        try { await applyToOpenTab(); }
        catch (error) { console.warn('[Kufar+] Список загружен; вкладку обновить не удалось:', error); }
      }
    }));
    return summaryText;
  }

  function setTransferButtonsDisabled(disabled) {
    for (const id of [
      'transferCopyBtn',
      'transferCopyNoNotesBtn',
      'transferPasteBtn',
      'transferPasteApply',
      'backupExportBtn',
      'backupImportBtn',
      'safeCheckCopyBtn',
      'safeCheckFileBtn',
      'safeCheckSnoozeBtn'
    ]) {
      if ($(id)) $(id).disabled = disabled;
    }
  }

  async function handleTransferCopy(options = {}) {
    const stripNotes = Boolean(options && options.stripNotes);
    setTransferButtonsDisabled(true);
    try {
      const latest = await K.loadSettings();
      currentSettings = latest;
      let code = '';
      if (typeof K.encodeTransferCode === 'function') {
        code = await K.encodeTransferCode(latest, stripNotes ? {stripNotes: true} : undefined);
      } else {
        const exportSource = stripNotes
          ? {
              ...latest,
              sellerNotes: [],
              adNotes: [],
              blockedSellers: (latest.blockedSellers || []).map(x => ({...x, note: ''}))
            }
          : latest;
        code = JSON.stringify(K.exportBackup(exportSource));
      }
      const copied = await copyTextToClipboard(code);
      if (copied) {
        if (!stripNotes) await markSafeCheckBackedUp();
        const msg = stripNotes
          ? 'Скопировано без личных заметок! Можно отправить друзьям или перенести в другой браузер через «Вставить список».'
          : 'Скопировано! Откройте Kufar+ в другом браузере (или отправьте себе в Viber/Telegram) и нажмите «Вставить список».';
        setBackupStatus(msg, false);
        status(stripNotes ? 'Список без заметок скопирован ✓' : 'Список скопирован ✓', false);
      } else {
        const box = $('transferPasteBox');
        const input = $('transferPasteInput');
        if (box && input) {
          box.hidden = false;
          input.value = code;
          input.focus();
          input.select();
        }
        setBackupStatus('Выделили ваш список в поле выше — нажмите Ctrl+C, чтобы скопировать.', false);
      }
    } catch (err) {
      console.error('[Kufar+] Не удалось скопировать список:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else {
        const msg = 'Не удалось подготовить список для копирования. Попробуйте ещё раз.';
        setBackupStatus(msg, true);
        status(msg, true);
      }
    } finally {
      setTransferButtonsDisabled(false);
    }
  }

  function openPasteBox() {
    const box = $('transferPasteBox');
    const input = $('transferPasteInput');
    if (!box || !input) return;
    box.hidden = false;
    input.focus();
  }

  function closePasteBox() {
    const box = $('transferPasteBox');
    const input = $('transferPasteInput');
    if (input) input.value = '';
    if (box) box.hidden = true;
  }

  async function handleTransferPasteButton() {
    let clipText = '';
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      try { clipText = String(await navigator.clipboard.readText() || '').trim(); }
      catch { clipText = ''; }
    }
    if (clipText) {
      setTransferButtonsDisabled(true);
      try {
        const decoded = await decodeAnyBackup(clipText);
        if (decoded?.ok) {
          closePasteBox();
          await applyDecodedSettings(decoded.settings);
          return;
        }
      } catch (err) {
        if (isContextInvalid(err)) { showContextRecovery(); return; }
      } finally {
        setTransferButtonsDisabled(false);
      }
    }
    openPasteBox();
  }

  async function handleTransferPasteApply() {
    const raw = String($('transferPasteInput')?.value || '').trim();
    if (!raw) {
      setBackupStatus('Сначала вставьте скопированный список в поле выше.', true);
      $('transferPasteInput')?.focus();
      return;
    }
    setTransferButtonsDisabled(true);
    try {
      const decoded = await decodeAnyBackup(raw);
      if (!decoded?.ok) {
        const msg = decoded?.error || 'Не удалось прочитать список. Убедитесь, что скопировали его полностью.';
        setBackupStatus(msg, true);
        status(msg, true);
        return;
      }
      closePasteBox();
      await applyDecodedSettings(decoded.settings);
    } catch (err) {
      console.error('[Kufar+] Не удалось вставить список:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else {
        const msg = 'Не удалось применить вставленный список.';
        setBackupStatus(msg, true);
        status(msg, true);
      }
    } finally {
      setTransferButtonsDisabled(false);
    }
  }

  async function handleBackupExport() {
    setTransferButtonsDisabled(true);
    try {
      const latest = await K.loadSettings();
      currentSettings = latest;
      const payload = K.exportBackup(latest);
      const content = JSON.stringify(payload, null, 2);
      const blob = new Blob([content], {type: 'text/plain;charset=utf-8'});
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `KufarPlus-spisok-${formatBackupDate()}.txt`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      const count = payload.settings.blockedSellers.length;
      await markSafeCheckBackedUp();
      const msg = `Список сохранён в файл (${pluralSellers(count)})`;
      setBackupStatus(msg, false);
      status(msg, false);
    } catch (err) {
      console.error('[Kufar+] Не удалось выгрузить копию:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else {
        const msg = 'Не удалось сохранить резервную копию в файл. Попробуйте ещё раз.';
        setBackupStatus(msg, true);
        status(msg, true);
      }
    } finally {
      setTransferButtonsDisabled(false);
    }
  }

  async function handleBackupImport(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      const msg = 'Файл слишком большой для резервной копии Kufar+.';
      setBackupStatus(msg, true);
      status(msg, true);
      return;
    }
    setTransferButtonsDisabled(true);
    try {
      const rawText = await readFileText(file);
      const parsed = await decodeAnyBackup(rawText);
      if (!parsed?.ok) {
        const msg = parsed?.error || 'Не удалось прочитать выбранный файл.';
        setBackupStatus(msg, true);
        status(msg, true);
        return;
      }
      await applyDecodedSettings(parsed.settings);
    } catch (err) {
      console.error('[Kufar+] Не удалось загрузить копию:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else {
        const msg = 'Не удалось загрузить список из выбранного файла.';
        setBackupStatus(msg, true);
        status(msg, true);
      }
    } finally {
      setTransferButtonsDisabled(false);
    }
  }

  async function init() {
    if (embedded) {
      if ($('openMultisearchBtn')) $('openMultisearchBtn').hidden = true;
      if ($('minimizePanel')) $('minimizePanel').hidden = true;
    }
    if (systemDark?.addEventListener) {
      systemDark.addEventListener('change', () => applyPopupTheme(currentSettings.siteTheme));
    } else if (systemDark?.addListener) {
      systemDark.addListener(() => applyPopupTheme(currentSettings.siteTheme));
    }

    try {
      let settings = await K.loadSettings();
      const oldTheme = await chrome.storage.local.get('kcTheme');
      if (['light', 'dark', 'system'].includes(oldTheme?.kcTheme)) {
        settings.siteTheme = oldTheme.kcTheme;
        const migrated = await K.saveSettingsWithStatus(settings);
        settings = migrated.settings;
        await chrome.storage.local.remove('kcTheme');
      }
      syncControls(settings);
      await loadSafeCheckMeta();
      await refreshSyncBanner();
    } catch (err) {
      console.error(err);
      if (isContextInvalid(err)) showContextRecovery();
      else status('Не удалось прочитать настройки', true);
    }

    $('kpMainTabs')?.addEventListener('click', event => {
      const btn = event.target?.closest?.('[data-tab]');
      if (!btn) return;
      activateTab(btn.dataset.tab);
    });
    $('kpMainTabs')?.addEventListener('keydown', event => {
      const btn = event.target?.closest?.('[data-tab]');
      if (!btn) return;
      const curIdx = MAIN_TABS.indexOf(btn.dataset.tab);
      if (curIdx < 0) return;
      let nextIdx = -1;
      if (event.key === 'ArrowRight') nextIdx = (curIdx + 1) % MAIN_TABS.length;
      else if (event.key === 'ArrowLeft') nextIdx = (curIdx - 1 + MAIN_TABS.length) % MAIN_TABS.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = MAIN_TABS.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        activateTab(MAIN_TABS[nextIdx], {focusTab: true});
      }
    });

    $('sellerDetails').addEventListener('toggle', () => { renderSellerList(); fetchMissingNames(); });
    $('trustedDetails')?.addEventListener('toggle', () => { renderTrustedList(); });
    $('sellerSearch').addEventListener('input', () => { visibleSellerLimit = 50; renderSellerList(); });
    $('showMoreSellers').addEventListener('click', () => { visibleSellerLimit += 50; renderSellerList(); });

    $('notesDetails')?.addEventListener('toggle', () => {
      renderNotesList();
    });
    $('notesSearch')?.addEventListener('input', () => { visibleNotesLimit = 50; renderNotesList(); });
    $('showMoreNotes')?.addEventListener('click', () => { visibleNotesLimit += 50; renderNotesList(); });
    $('notesFilter')?.addEventListener('click', event => {
      const btn = event.target?.closest?.('[data-filter]');
      if (!btn) return;
      notesFilterKind = btn.dataset.filter || 'all';
      visibleNotesLimit = 50;
      for (const el of $('notesFilter').querySelectorAll('[data-filter]')) {
        const active = el === btn;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-pressed', String(active));
      }
      renderNotesList();
    });

    let currentPageNoteTarget = 'ad';

    function openCurrentPageNoteEditor(targetKind) {
      if (!currentPageContext) return;
      const editor = $('currentPageNoteEditor');
      const input = $('currentPageNoteInput');
      if (!editor || !input) return;
      const resolvedKind = targetKind === 'seller' || currentPageContext.kind === 'seller' ? 'seller' : 'ad';
      currentPageNoteTarget = resolvedKind;
      if (resolvedKind === 'ad') {
        const existing = cachedAdNotes.find(x => x.adId === currentPageContext.adId);
        input.value = existing?.note || '';
      } else {
        const sid = K.cleanId(currentPageContext.sellerId);
        const noteEntry = cachedSellerNotes.find(x => x.sellerId === sid);
        const blockedEntry = cachedSellers.find(x => x.id === sid);
        input.value = noteEntry?.note || blockedEntry?.note || '';
      }
      editor.hidden = false;
      input.focus();
    }

    $('pageNoteAdBtn')?.addEventListener('click', () => openCurrentPageNoteEditor('ad'));
    $('pageNoteSellerBtn')?.addEventListener('click', () => openCurrentPageNoteEditor('seller'));
    $('currentPageSnapshotBtn')?.addEventListener('click', async () => {
      if (!currentPageContext || currentPageContext.kind !== 'ad') return;
      const btn = $('currentPageSnapshotBtn');
      btn.disabled = true;
      try {
        let saved = null;
        try {
          const tab = await activeKufarTab();
          if (tab?.id) {
            const captured = await chrome.tabs.sendMessage(tab.id, {type: 'KP_CAPTURE_CURRENT_SNAPSHOT'});
            if (captured?.ok && captured.snapshot) saved = captured.snapshot;
          }
        } catch { /* fallback below */ }
        if (!saved) {
          const existingNote = cachedAdNotes.find(x => x.adId === currentPageContext.adId)?.note || '';
          const res = await sendSnapshotMessage({
            type: 'KP_SNAPSHOT_SAVE',
            snapshot: {
              adId: currentPageContext.adId,
              title: currentPageContext.title || `Объявление №${currentPageContext.adId}`,
              url: currentPageContext.url,
              note: existingNote,
              status: 'active'
            }
          });
          if (!res?.ok) {
            status(res?.error || 'Не удалось сохранить слепок', true);
            return;
          }
        }
        await refreshSnapshots();
        status('Слепок объявления сохранён ✓');
      } finally {
        btn.disabled = false;
      }
    });

    $('snapshotsDetails')?.addEventListener('toggle', () => {
      if ($('snapshotsDetails').open) refreshSnapshots();
    });
    $('snapshotCheckAllBtn')?.addEventListener('click', handleBatchSnapshotCheck);
    window.addEventListener('pagehide', stopBatchSnapshotCheck);
    $('snapshotFolderFilter')?.addEventListener('change', () => {
      visibleSnapshotsLimit = 30;
      renderSnapshotsList();
    });
    if ($('snapshotSortSelect')) $('snapshotSortSelect').value = activeSnapshotSort;
    $('snapshotSortSelect')?.addEventListener('change', () => {
      const next = $('snapshotSortSelect').value;
      activeSnapshotSort = SNAPSHOT_SORT_MODES.includes(next) ? next : 'newest';
      try { sessionStorage.setItem(SNAPSHOT_SORT_KEY, activeSnapshotSort); } catch { /* ignore */ }
      visibleSnapshotsLimit = 30;
      renderSnapshotsList();
    });
    $('snapshotSearch')?.addEventListener('input', () => {
      visibleSnapshotsLimit = 30;
      renderSnapshotsList();
    });
    $('showMoreSnapshots')?.addEventListener('click', () => {
      visibleSnapshotsLimit += 30;
      renderSnapshotsList();
    });
    $('snapshotCloseBtn')?.addEventListener('click', () => $('snapshotViewerDialog')?.close());
    $('snapshotSaveMetaBtn')?.addEventListener('click', async () => {
      if (!activeViewerAdId) return;
      const btn = $('snapshotSaveMetaBtn');
      btn.disabled = true;
      try {
        const folder = String($('snapshotEditFolder')?.value || '').trim().slice(0, 40);
        const tags = String($('snapshotEditTags')?.value || '')
          .split(',')
          .map(t => t.replace(/<[^>]*>/g, '').trim().toLowerCase().slice(0, 30))
          .filter(Boolean)
          .slice(0, 8);
        const note = cleanNoteText($('snapshotEditNote')?.value || '');
        const res = await sendSnapshotMessage({
          type: 'KP_SNAPSHOT_UPDATE_META',
          adId: activeViewerAdId,
          patch: {folder, tags, note}
        });
        if (!res?.ok) {
          setViewerMessage(res?.error || 'Не удалось сохранить изменения.', true);
          return;
        }
        if (res.snapshot) populateSnapshotViewer(res.snapshot);
        await refreshSnapshots();
        if ($('snapshotsDetails')) $('snapshotsDetails').open = true;
        renderSnapshotsList();
        $('snapshotViewerDialog')?.close();
        status('Изменения сохранены ✓');
      } finally {
        btn.disabled = false;
      }
    });
    $('snapshotCheckStatusBtn')?.addEventListener('click', async () => {
      if (!activeViewerAdId) return;
      const btn = $('snapshotCheckStatusBtn');
      btn.disabled = true;
      setViewerMessage('Проверяем объявление на Куфаре…');
      try {
        const res = await sendSnapshotMessage({type: 'KP_SNAPSHOT_CHECK_STATUS', adId: activeViewerAdId});
        if (!res?.ok) {
          setViewerMessage(res?.error || 'Не удалось проверить доступность.', true);
          return;
        }
        if (res.snapshot) populateSnapshotViewer(res.snapshot);
        if (res.status === 'removed') {
          setViewerMessage('Объявление снято с продажи — все данные сохранены.');
        } else if (res.priceChanged && typeof res.deltaByn === 'number' && res.deltaByn !== 0) {
          const deltaText = res.deltaByn < 0
            ? `Объявление активно · цена снизилась на ${formatByn(Math.abs(res.deltaByn))} BYN!`
            : `Объявление активно · цена выросла на ${formatByn(res.deltaByn)} BYN`;
          setViewerMessage(deltaText);
        } else {
          setViewerMessage('Объявление всё ещё активно · цена не изменилась ✓');
        }
        await refreshSnapshots();
      } finally {
        btn.disabled = false;
      }
    });
    $('snapshotDeleteBtn')?.addEventListener('click', async () => {
      if (!activeViewerAdId) return;
      const btn = $('snapshotDeleteBtn');
      const titleText = $('snapshotViewerTitle')?.textContent || '';
      if (!await confirmSnapshotRemoval(titleText)) return;
      btn.disabled = true;
      try {
        const res = await sendSnapshotMessage({type: 'KP_SNAPSHOT_DELETE', adId: activeViewerAdId});
        if (!res?.ok) {
          setViewerMessage(res?.error || 'Не удалось удалить слепок.', true);
          return;
        }
        $('snapshotViewerDialog')?.close();
        activeViewerAdId = '';
        await refreshSnapshots();
        status('Слепок удалён ✓');
      } finally {
        btn.disabled = false;
      }
    });
    $('currentPageNoteCancel')?.addEventListener('click', () => {
      if ($('currentPageNoteEditor')) $('currentPageNoteEditor').hidden = true;
      flushPendingWatchRender();
    });
    $('currentPageNoteInput')?.addEventListener('keydown', e => {
      if (e.key === 'Escape' && $('currentPageNoteEditor')) {
        $('currentPageNoteEditor').hidden = true;
        flushPendingWatchRender();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') $('currentPageNoteSave')?.click();
    });
    $('currentPageNoteSave')?.addEventListener('click', async () => {
      if (!currentPageContext) return;
      const text = cleanNoteText($('currentPageNoteInput')?.value || '');
      const ctx = currentPageContext;
      const noteTarget = currentPageNoteTarget === 'seller' || ctx.kind === 'seller' ? 'seller' : 'ad';
      if ($('currentPageNoteEditor')) $('currentPageNoteEditor').hidden = true;
      await mutate(s => {
        if (noteTarget === 'ad') {
          upsertAdNote(s, ctx.adId, ctx.title, ctx.url, text);
        } else {
          const sid = K.cleanId(ctx.sellerId);
          const sName = ctx.sellerName || ctx.name || '';
          upsertSellerNote(s, sid, sName, text);
          const blocked = (s.blockedSellers || []).find(x => x.id === sid);
          if (blocked) blocked.note = text;
        }
      });
      status(text ? 'Заметка сохранена ✓' : 'Заметка удалена ✓');
    });
    $('currentPageTrustBtn')?.addEventListener('click', async () => {
      const ctx = currentPageContext;
      const sellerId = K.cleanId(ctx?.sellerId);
      if (!sellerId) return;
      const rawSellerName = ctx.sellerName || ctx.name || '';
      let becameTrusted = false;
      await mutate(s => {
        const list = Array.isArray(s.trustedSellers) ? s.trustedSellers : [];
        const exists = list.some(x => K.cleanId(x?.id) === sellerId);
        if (exists) {
          s.trustedSellers = list.filter(x => K.cleanId(x?.id) !== sellerId);
          becameTrusted = false;
        } else {
          const blocked = (s.blockedSellers || []).find(x => K.cleanId(x?.id) === sellerId);
          const noteEntry = (s.sellerNotes || []).find(x => K.cleanId(x?.sellerId) === sellerId);
          const cleanName = K.cleanSellerName(rawSellerName || blocked?.name || noteEntry?.name, sellerId) || '';
          if (blocked?.note && !noteEntry?.note) {
            upsertSellerNote(s, sellerId, cleanName, blocked.note);
          }
          s.trustedSellers = [...list, {id: sellerId, name: cleanName, addedAt: Date.now()}];
          s.blockedSellers = (s.blockedSellers || []).filter(x => K.cleanId(x?.id) !== sellerId);
          becameTrusted = true;
        }
      });
      status(becameTrusted ? 'Продавец добавлен в надёжные ✓' : 'Продавец убран из надёжных ✓');
    });
    $('pageBlockSellerBtn')?.addEventListener('click', async () => {
      const sellerId = K.cleanId(currentPageContext?.sellerId);
      if (!sellerId) return;
      const rawSellerName = currentPageContext.sellerName || currentPageContext.name || '';
      const seller = {
        id: sellerId,
        name: K.cleanSellerName(rawSellerName, sellerId) || `Продавец ${sellerId}`,
        profileUrl: currentPageContext.profileUrl || K.sellerProfileUrl(sellerId, currentPageContext.url || '')
      };
      await mutate(s => {
        if (!s.blockedSellers.some(x => x.id === seller.id)) {
          const existingNote = (s.sellerNotes || []).find(x => x.sellerId === seller.id)?.note || '';
          s.blockedSellers.push({...seller, note: existingNote});
        }
        s.trustedSellers = (Array.isArray(s.trustedSellers) ? s.trustedSellers : [])
          .filter(x => K.cleanId(x?.id) !== seller.id);
      });
      resolveSellerName(seller);
      status('Продавец добавлен в чёрный список ✓');
    });

    $('hiddenAdsDetails').addEventListener('toggle', () => { renderHiddenAdsList(); });
    $('showMoreHiddenAds').addEventListener('click', () => { visibleHiddenAdLimit += 50; renderHiddenAdsList(); });
    $('restoreAllHiddenAds').addEventListener('click', async () => {
      $('restoreAllHiddenAds').disabled = true;
      try {
        await mutate(s => { s.hiddenAds = []; });
        status('Все скрытые объявления возвращены ✓');
      } finally {
        $('restoreAllHiddenAds').disabled = false;
      }
    });

    $('enabled').addEventListener('change', () => {
      const checked = $('enabled').checked;
      mutate(s => { s.enabled = checked; });
    });
    $('hiddenDisplayMode').addEventListener('change', () => {
      const mode = $('hiddenDisplayMode').value === 'collapse' ? 'collapse' : 'remove';
      mutate(s => { s.hiddenDisplayMode = mode; });
    });
    $('siteTheme').addEventListener('change', () => {
      const theme = $('siteTheme').value;
      applyPopupTheme(theme);
      status('Применяем тему…');
      mutate(s => { s.siteTheme = theme; });
    });

    $('unifiedFilters')?.addEventListener('change', () => {
      const checked = $('unifiedFilters').checked;
      if (checked) activeFilterProfile = 'general';
      mutate(s => { s.unifiedFilters = checked; });
    });
    $('filterProfileTabs')?.addEventListener('click', event => {
      if (currentSettings?.unifiedFilters) return;
      const btn = event.target?.closest?.('[data-profile]');
      if (!btn) return;
      const next = btn.dataset.profile;
      if (!FILTER_PROFILES.includes(next)) return;
      activeFilterProfile = next;
      filterProfileUserSelected = true;
      renderFilters(currentSettings);
    });
    function bindFilterToggle(id, fieldKey) {
      $(id)?.addEventListener('change', () => {
        const checked = $(id).checked;
        const profile = currentSettings?.unifiedFilters ? 'general' : activeFilterProfile;
        mutate(s => {
          const targetProfile = s.unifiedFilters ? 'general' : profile;
          const fl = getProfileFilters(s, targetProfile);
          fl[fieldKey] = checked;
          writeProfileFilters(s, fl, targetProfile);
        });
      });
    }
    bindFilterToggle('filterHideZeroOneByn', 'hideZeroOneByn');
    bindFilterToggle('filterHideNegotiable', 'hideNegotiable');
    bindFilterToggle('filterHideCompanies', 'hideCompanies');
    bindFilterToggle('hideShadowResellers', 'hideShadowResellers');
    bindFilterToggle('filterHideAds', 'hideAds');
    bindFilterToggle('filterHideVip', 'hideVip');

    function addWordsFromInput(inputId, fieldKey) {
      const input = $(inputId);
      if (!input) return;
      const parts = String(input.value || '')
        .split(',')
        .map(w => w.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 60))
        .filter(Boolean);
      if (!parts.length) return;
      input.value = '';
      const profile = currentSettings?.unifiedFilters ? 'general' : activeFilterProfile;
      mutate(s => {
        const targetProfile = s.unifiedFilters ? 'general' : profile;
        const fl = getProfileFilters(s, targetProfile);
        const set = new Set(fl[fieldKey] || []);
        for (const p of parts) {
          if (set.size >= 100) break;
          set.add(p);
        }
        fl[fieldKey] = [...set];
        writeProfileFilters(s, fl, targetProfile);
      });
    }
    $('filterMinusAddBtn')?.addEventListener('click', () => addWordsFromInput('filterMinusInput', 'minusWords'));
    $('filterMinusInput')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addWordsFromInput('filterMinusInput', 'minusWords');
      }
    });
    $('filterPlusAddBtn')?.addEventListener('click', () => addWordsFromInput('filterPlusInput', 'plusWords'));
    $('filterPlusInput')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addWordsFromInput('filterPlusInput', 'plusWords');
      }
    });

    $('dimSeenAds')?.addEventListener('change', () => {
      const checked = $('dimSeenAds').checked;
      mutate(s => { s.dimSeenAds = checked; });
    });
    $('showMarketAnalytics')?.addEventListener('change', () => {
      const checked = $('showMarketAnalytics').checked;
      mutate(s => {
        s.showPriceStatsBar = checked;
        s.showDealScore = checked;
        if (s.analytics && typeof s.analytics === 'object') s.analytics.showDealScore = checked;
        s.showSubdomainMetrics = checked;
      });
    });
    $('showHistoryAndSeller')?.addEventListener('change', () => {
      const checked = $('showHistoryAndSeller').checked;
      mutate(s => {
        s.showRepostBadge = checked;
        s.showSellerSignal = checked;
      });
    });

    $('transferCopyBtn')?.addEventListener('click', () => handleTransferCopy());
    $('transferCopyNoNotesBtn')?.addEventListener('click', () => handleTransferCopy({stripNotes: true}));
    $('transferPasteBtn')?.addEventListener('click', handleTransferPasteButton);
    $('transferPasteApply')?.addEventListener('click', handleTransferPasteApply);
    $('transferPasteCancel')?.addEventListener('click', closePasteBox);

    $('safeCheckCopyBtn')?.addEventListener('click', () => handleTransferCopy());
    $('safeCheckFileBtn')?.addEventListener('click', () => handleBackupExport());
    $('safeCheckSnoozeBtn')?.addEventListener('click', async () => {
      await saveSafeCheckMeta({snoozedUntil: Date.now() + SAFE_CHECK_PERIOD_MS});
      status('Хорошо, напомним позже ✓');
    });

    $('backupExportBtn').addEventListener('click', handleBackupExport);
    $('backupImportBtn').addEventListener('click', () => $('backupFileInput').click());
    $('backupFileInput').addEventListener('change', event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) handleBackupImport(file);
    });

    $('openMultisearchBtn')?.addEventListener('click', async () => {
      try {
        const res = await chrome.runtime.sendMessage({type: 'KP_OPEN_MULTISEARCH'});
        if (res?.ok) return;
      } catch { /* fallback below */ }
      const url = chrome.runtime.getURL('multisearch/multisearch.html');
      if (chrome.tabs?.create) {
        await chrome.tabs.create({url}).catch(() => {});
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    });
    $('openHelp').addEventListener('click', () => setHelp(true));
    $('backFromHelp').addEventListener('click', () => setHelp(false));
    $('helpCloseBottom').addEventListener('click', () => setHelp(false));
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && helpOpen) setHelp(false);
    });
    $('reloadKufar').addEventListener('click', () => {
      if (!embedded || !postToParent({type: 'KP_PANEL_RELOAD_PAGE'})) {
        $('reloadKufar').disabled = true;
        $('reloadKufar').textContent = 'Обнови вкладку Куфара: Ctrl + Shift + R';
      }
    });

    K.watchSettings(async (nextSettings, meta) => {
      if (isEditingInline()) {
        pendingWatchRender = true;
        pendingWatchSettings = nextSettings;
        return;
      }
      pendingWatchRender = false;
      pendingWatchSettings = null;
      syncControls(nextSettings);
      await refreshSyncBanner();
      await refreshFiltersMatchSummary('KP_PING');
      if (meta?.source === 'sync') status('Список синхронизирован с другим устройством ✓');
    });

    if (chrome.storage?.onChanged?.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes?.kpSyncStatus) {
          renderSyncBanner(changes.kpSyncStatus.newValue || null);
        }
        if (area === 'local' && changes?.kpSafeCheckMeta) {
          cachedSafeCheckMeta = normalizeSafeCheckMeta(changes.kpSafeCheckMeta.newValue);
          renderSafeCheckBanner();
        }
        if (area === 'local' && changes?.kpSnapshotsUpdatedAt && !batchSuppressStorageRefresh) {
          refreshSnapshots();
        }
      });
    }

    await refreshCurrentPageContext();
    await refreshSnapshots();
    activateTab(activeMainTab, {save: false, skipSnapshotRefresh: true});
    if (chrome.tabs?.onUpdated?.addListener) {
      chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
        if (changeInfo.url || changeInfo.status === 'complete') {
          refreshCurrentPageContext();
          refreshFiltersMatchSummary('KP_PING');
        }
      });
    }
    if (chrome.tabs?.onActivated?.addListener) {
      chrome.tabs.onActivated.addListener(() => {
        refreshCurrentPageContext();
        refreshFiltersMatchSummary('KP_PING');
      });
    }

    if (embedded) {
      await refreshFiltersMatchSummary('KP_PING');
    } else {
      await applyToOpenTab({silentNoTab: true});
    }
  }

  function isContextInvalid(error) {
    return /extension context invalidated|extension context.*invalid|context.*invalidated|extension has been reloaded|message port closed before a response|receiving end does not exist|could not establish connection/i
      .test(String(error?.message || error || ''));
  }

  function showContextRecovery() {
    const recover = $('contextRecovery');
    if (recover) {
      recover.hidden = false;
      $('reloadKufar').textContent = embedded ? 'Обновить страницу Куфара' : 'Обновить страницу';
    }
    setBackupStatus('Требуется обновить страницу Куфара после перезагрузки расширения.', true);
  }

  init();
})();
