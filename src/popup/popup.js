/* Kufar+ v2.2 — settings popup with display mode, hidden listings, browser sync status, and file backup. */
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

  function applyPopupTheme(siteTheme) {
    const wantsDark = siteTheme === 'dark' || (siteTheme === 'system' && Boolean(systemDark?.matches));
    if (wantsDark) document.documentElement.setAttribute('data-kp-theme', 'dark');
    else document.documentElement.removeAttribute('data-kp-theme');
  }

  function setHelp(open) {
    helpOpen = Boolean(open);
    document.querySelector('main').classList.toggle('kp-help-open', helpOpen);
    $('helpPage').hidden = !helpOpen;
    if (helpOpen) $('backFromHelp').focus();
    else $('openHelp').focus();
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
    const find = target => target?.closest?.('[data-kp-tip]');
    const hide = () => {
      if (owner) owner.removeAttribute('aria-describedby');
      owner = null;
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
    const show = el => {
      if (!el) return hide();
      const message = el.dataset.kpTip;
      if (!message) return hide();
      if (owner && owner !== el) owner.removeAttribute('aria-describedby');
      owner = el;
      tooltip.textContent = message;
      tooltip.hidden = false;
      owner.setAttribute('aria-describedby', tooltip.id);
      reposition();
    };
    document.addEventListener('pointerover', e => show(find(e.target)));
    document.addEventListener('pointerout', e => {
      if (owner && !owner.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('focusin', e => show(find(e.target)));
    document.addEventListener('focusout', e => {
      if (owner && !owner.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
  }
  initTooltips();

  function status(text, error = false) {
    const el = $('status');
    el.textContent = text;
    el.dataset.kind = error ? 'error' : 'ok';
    el.classList.remove('kp-status-pulse');
    void el.offsetWidth;
    el.classList.add('kp-status-pulse');
  }

  function setBackupStatus(text, error = false) {
    const el = $('backupStatus');
    if (!el) return;
    el.textContent = text || '';
    el.dataset.kind = error ? 'error' : 'ok';
  }

  function renderSyncBanner(syncStatus) {
    const banner = $('syncStatusBanner');
    if (!banner) return;
    if (syncStatus && syncStatus.mode === 'local_fallback') {
      banner.dataset.mode = 'local_fallback';
      if (syncStatus.reason === 'unavailable') {
        banner.textContent = 'Синхронизация через браузер отключена — список хранится только на этом устройстве. Рекомендуем сохранить копию в файл';
      } else if (syncStatus.reason === 'error') {
        banner.textContent = 'Синхронизация через браузер временно недоступна — список сохранён на этом устройстве. Рекомендуем сохранить копию в файл';
      } else {
        banner.textContent = 'Список слишком большой для синхронизации браузера — хранится только на этом устройстве. Рекомендуем сохранить копию в файл';
      }
      return;
    }
    banner.dataset.mode = 'sync';
    banner.textContent = 'Синхронизация через браузер включена';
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

  function confirmSellerRemoval(name) {
    return new Promise(resolve => {
      const dialog = $('confirmDeleteDialog');
      const description = $('confirmDeleteDescription');
      if (!dialog || !description || typeof dialog.showModal !== 'function') {
        status('Не удалось показать подтверждение удаления. Список не изменён.', true);
        resolve(false);
        return;
      }
      if (dialog.open) { resolve(false); return; }
      description.textContent = `Убрать из чёрного списка продавца «${name || 'Без имени'}»?`;
      dialog.returnValue = 'cancel';
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'delete'), {once: true});
      dialog.showModal();
    });
  }

  let cachedSellers = [];
  let cachedHiddenAds = [];
  let visibleSellerLimit = 50;
  let visibleHiddenAdLimit = 50;
  const nameRequests = new Set();

  function safeAdDigits(raw) {
    const digits = String(raw ?? '').trim();
    return /^\d{4,16}$/.test(digits) ? digits : '';
  }

  function cleanAdTitle(raw) {
    return String(raw ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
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
          });
        });
        field.addEventListener('input', () => field.setCustomValidity(''));
        field.addEventListener('keydown', e => {
          if (e.key === 'Enter') save.click();
          if (e.key === 'Escape') renderSellerList();
        });
        cancel.addEventListener('click', renderSellerList);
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
      const noteValue = String(seller.note || '');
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
          const found = settings.blockedSellers.find(x => x.id === seller.id);
          if (found) found.note = input.value.trim().slice(0, 1000);
        }));
        cancel.addEventListener('click', renderSellerList);
        input.addEventListener('keydown', e => {
          if (e.key === 'Escape') renderSellerList();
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
        await mutate(s => { s.blockedSellers = s.blockedSellers.filter(x => x.id !== seller.id); });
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
      // Strict digit-only URL prevents any script or external redirect injection.
      link.href = `https://www.kufar.by/item/${adId}`;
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
      });
    } finally { nameRequests.delete(seller.id); }
  }

  function syncControls(settings) {
    currentSettings = settings;
    $('enabled').checked = settings.enabled;
    $('siteTheme').value = settings.siteTheme;
    if ($('hiddenDisplayMode')) {
      $('hiddenDisplayMode').value = settings.hiddenDisplayMode === 'collapse' ? 'collapse' : 'remove';
    }
    applyPopupTheme(settings.siteTheme);
    refreshBlocks(settings);
  }

  function refreshBlocks(settings) {
    cachedSellers = Array.isArray(settings.blockedSellers) ? settings.blockedSellers : [];
    cachedHiddenAds = (Array.isArray(settings.hiddenAds) ? settings.hiddenAds : [])
      .filter(entry => Boolean(safeAdDigits(entry?.adId)));
    $('sellerCount').textContent = cachedSellers.length;
    $('sellerListCount').textContent = cachedSellers.length;
    if ($('hiddenAdsCount')) $('hiddenAdsCount').textContent = cachedHiddenAds.length;
    renderSellerList();
    renderHiddenAdsList();
  }

  function isKufarTab(tab) {
    try {
      const url = new URL(tab?.url || '');
      return url.protocol === 'https:' && ['kufar.by', 'www.kufar.by'].includes(url.hostname);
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
      if (!tab?.id) return {error: 'Открой вкладку kufar.by'};
      let response = await ping(tab.id);
      if (!response) {
        try {
          await chrome.scripting.insertCSS({target: {tabId: tab.id}, files: ['theme.css', 'content.css']});
          await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['theme.js', 'storage.js', 'shared.js', 'content.js']});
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

  function showPageStatus(connection) {
    if (connection.error) return status(connection.error, true);
    const {response} = connection;
    if (response.isList) {
      if (response.indexError) return status(String(response.indexError).trim(), true);
      if (response.indexPending) return status('Проверяем объявления заблокированных продавцов…');
      if (!response.total) return status('Подключено · пока не найдены карточки');
      return status(`Чёрный список · скрыто ${response.hidden} из ${response.total}`);
    }
    if (response.isItem) return status('Подключено к объявлению ✓');
    return status('Подключено · открой выдачу объявлений');
  }

  async function applyToOpenTab() {
    const connection = await connectToOpenTab();
    if (connection.error) return showPageStatus(connection);
    try {
      const response = await chrome.tabs.sendMessage(connection.tabId, {type: 'KP_APPLY_NOW'});
      showPageStatus({response: response?.ok ? response : connection.response});
    } catch {
      status('Не удалось обновить страницу — попробуй открыть дополнение снова', true);
    }
  }

  // Serialize writes so consecutive edits never overwrite newer changes with stale data.
  function mutate(change) {
    saving = saving.catch(() => {}).then(async () => {
      const settings = await K.loadSettings();
      change(settings);
      const savedResult = await K.saveSettingsWithStatus(settings);
      syncControls(savedResult.settings);
      renderSyncBanner(savedResult.status || await K.getSyncStatus());
      status('Сохранено ✓');
      if (!embedded) {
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

  async function handleBackupExport() {
    const exportBtn = $('backupExportBtn');
    const importBtn = $('backupImportBtn');
    exportBtn.disabled = true;
    importBtn.disabled = true;
    try {
      const latest = await K.loadSettings();
      currentSettings = latest;
      const payload = K.exportBackup(latest);
      const content = JSON.stringify(payload, null, 2);
      const blob = new Blob([content], {type: 'application/octet-stream'});
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `kufar-plus-backup-${formatBackupDate()}.kpbackup`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      const count = payload.settings.blockedSellers.length;
      const msg = `Список сохранён в файл (${pluralSellers(count)})`;
      setBackupStatus(msg, false);
      status(msg, false);
    } catch (err) {
      console.error('[Kufar+] Не удалось выгрузить копию:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else {
        const msg = 'Не удалось сохранить резервную копию в файл. Попробуй ещё раз.';
        setBackupStatus(msg, true);
        status(msg, true);
      }
    } finally {
      exportBtn.disabled = false;
      importBtn.disabled = false;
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
    const exportBtn = $('backupExportBtn');
    const importBtn = $('backupImportBtn');
    exportBtn.disabled = true;
    importBtn.disabled = true;
    try {
      const rawText = await readFileText(file);
      const parsed = K.parseBackup(rawText);
      if (!parsed.ok) {
        setBackupStatus(parsed.error, true);
        status(parsed.error, true);
        return;
      }
      await (saving = saving.catch(() => {}).then(async () => {
        const latest = await K.loadSettings();
        const merged = K.mergeBackup(latest, parsed.settings);
        const savedResult = await K.saveSettingsWithStatus(merged.settings);
        syncControls(savedResult.settings);
        renderSyncBanner(savedResult.status || await K.getSyncStatus());
        const summary = `Загружено: добавлено ${merged.stats.added}, обновлено ${merged.stats.updated}, всего ${merged.stats.total}. Ваши заметки сохранены.`;
        setBackupStatus(summary, false);
        status('Список обновлён из файла ✓');
        if ($('sellerDetails').open) fetchMissingNames();
        if (!embedded) {
          try { await applyToOpenTab(); }
          catch (error) { console.warn('[Kufar+] Список загружен; вкладку обновить не удалось:', error); }
        }
      }));
    } catch (err) {
      console.error('[Kufar+] Не удалось загрузить копию:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else {
        const msg = 'Не удалось загрузить список из выбранного файла.';
        setBackupStatus(msg, true);
        status(msg, true);
      }
    } finally {
      exportBtn.disabled = false;
      importBtn.disabled = false;
    }
  }

  async function init() {
    if (embedded) {
      const minimize = $('minimizePanel');
      minimize.hidden = false;
      minimize.addEventListener('click', () => {
        window.parent.postMessage({type: 'KP_PANEL_COLLAPSE'}, '*');
      });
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
      await refreshSyncBanner();
    } catch (err) {
      console.error(err);
      if (isContextInvalid(err)) showContextRecovery();
      else status('Не удалось прочитать настройки', true);
    }

    $('sellerDetails').addEventListener('toggle', () => { renderSellerList(); fetchMissingNames(); });
    $('sellerSearch').addEventListener('input', () => { visibleSellerLimit = 50; renderSellerList(); });
    $('showMoreSellers').addEventListener('click', () => { visibleSellerLimit += 50; renderSellerList(); });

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
    $('addSeller').addEventListener('submit', async event => {
      event.preventDefault();
      const seller = K.parseSellerInput($('sellerId').value);
      if (!seller) return status('Вставь ссылку на профиль продавца или на его объявление на Куфаре', true);
      const note = $('sellerNote').value.trim().slice(0, 1000);
      $('sellerId').value = '';
      $('sellerNote').value = '';
      mutate(s => {
        const existing = s.blockedSellers.find(x => x.id === seller.id);
        if (existing) {
          if (note) existing.note = note;
        } else {
          s.blockedSellers.push({...seller, note});
        }
      }).then(() => resolveSellerName(seller));
    });

    $('backupExportBtn').addEventListener('click', handleBackupExport);
    $('backupImportBtn').addEventListener('click', () => $('backupFileInput').click());
    $('backupFileInput').addEventListener('change', event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) handleBackupImport(file);
    });

    $('openHelp').addEventListener('click', () => setHelp(true));
    $('backFromHelp').addEventListener('click', () => setHelp(false));
    $('helpCloseBottom').addEventListener('click', () => setHelp(false));
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && helpOpen) setHelp(false);
    });
    $('reloadKufar').addEventListener('click', () => {
      if (embedded) {
        window.parent.postMessage({type: 'KP_PANEL_RELOAD_PAGE'}, '*');
      } else {
        $('reloadKufar').disabled = true;
        $('reloadKufar').textContent = 'Обнови вкладку Куфара: Ctrl + Shift + R';
      }
    });

    K.watchSettings(async (nextSettings, meta) => {
      syncControls(nextSettings);
      await refreshSyncBanner();
      if (meta?.source === 'sync') status('Список синхронизирован с другим устройством ✓');
    });

    if (chrome.storage?.onChanged?.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes?.kpSyncStatus) {
          renderSyncBanner(changes.kpSyncStatus.newValue || null);
        }
      });
    }

    if (embedded) status('Готово · изменения применяются автоматически');
    else await applyToOpenTab();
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
