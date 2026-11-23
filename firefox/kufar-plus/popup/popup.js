/* Kufar+ v2.0.1 — recover from extension context invalidation. */
(() => {
  'use strict';
  const embedded = new URLSearchParams(location.search).has('embedded');
  if (embedded) document.documentElement.setAttribute('data-kp-embedded','1');
  const K = globalThis.KufarPlus;
  const $ = id => document.getElementById(id);
  let saving = Promise.resolve();
  let connecting = null;
  let helpOpen=false;

  function setHelp(open) {
    helpOpen=Boolean(open);
    document.querySelector('main').classList.toggle('kp-help-open',helpOpen);
    $('helpPage').hidden=!helpOpen;
    if(helpOpen) $('backFromHelp').focus();
    else $('openHelp').focus();
    window.scrollTo(0,0);
  }

  // Lightweight accessible hints work for keyboard focus as well as hover.
  // Tooltips live above cards and are positioned within the iframe viewport.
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
      if(owner) owner.removeAttribute('aria-describedby');
      owner = null;
      tooltip.hidden = true;
    };
    const reposition = () => {
      if(!owner || tooltip.hidden) return;
      const r = owner.getBoundingClientRect();
      const rect = tooltip.getBoundingClientRect();
      const margin = 10;
      const left = Math.max(margin, Math.min(innerWidth-rect.width-margin, r.left+r.width/2-rect.width/2));
      let top = r.bottom+9;
      if(top+rect.height > innerHeight-margin) top = Math.max(margin, r.top-rect.height-9);
      tooltip.style.left = left+'px';
      tooltip.style.top = top+'px';
    };
    const show = el => {
      if(!el) return hide();
      const message = el.dataset.kpTip;
      if(!message) return hide();
      if(owner && owner !== el) owner.removeAttribute('aria-describedby');
      owner = el;
      tooltip.textContent = message;
      tooltip.hidden = false;
      owner.setAttribute('aria-describedby', tooltip.id);
      reposition();
    };
    document.addEventListener('pointerover', e => show(find(e.target)));
    document.addEventListener('pointerout', e => {
      if(owner && !owner.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('focusin', e => show(find(e.target)));
    document.addEventListener('focusout', e => {
      if(owner && !owner.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('keydown', e => { if(e.key === 'Escape') hide(); });
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
  }
  initTooltips();

  function status(text, error = false) {
    $('status').textContent = text;
    $('status').dataset.kind = error ? 'error' : 'ok';
    const el = $('status');
    el.classList.remove('kp-status-pulse');
    void el.offsetWidth;
    el.classList.add('kp-status-pulse');
  }

  function confirmSellerRemoval(name) {
    return new Promise(resolve => {
      const dialog=$('confirmDeleteDialog');
      const description=$('confirmDeleteDescription');
      if (!dialog || !description || typeof dialog.showModal !== 'function') {
        status('Не удалось показать подтверждение удаления. Список не изменён.',true);
        resolve(false);
        return;
      }
      if (dialog.open) {resolve(false);return;}
      description.textContent=`Убрать из чёрного списка продавца «${name || 'Без имени'}»?`;
      dialog.returnValue='cancel';
      dialog.addEventListener('close',() => resolve(dialog.returnValue==='delete'),{once:true});
      dialog.showModal();
    });
  }

  let cachedSellers = [];
  let visibleSellerLimit = 50;
  const nameRequests = new Set();

  function fetchMissingNames() {
    if (!$('sellerDetails').open) return;
    // Never send a large batch of profile requests just because a long blacklist opens.
    let started = 0;
    for (const seller of cachedSellers) {
      if (started >= 3) break;
      if (seller.nameSource === 'manual' || K.cleanSellerName(seller.name,seller.id) || nameRequests.has(seller.id)) continue;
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
    const matches = cachedSellers.filter(s => K.normalize(`${s.name} ${s.note || ""} ${s.id}`).includes(query));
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
            field.setCustomValidity('Укажи имя (не ID)');
            field.reportValidity();
            return;
          }
          mutate(s => {
            const found = s.blockedSellers.find(x => x.id === seller.id);
            if (found) {found.name = newName; found.nameSource = 'manual';}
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
        input.maxLength = 500;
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
          if (found) found.note = input.value.trim().slice(0, 500);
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
        // Prevent double-click and update the list immediately, not after a network call.
        remove.disabled=true;
        row.classList.add('seller-removing');
        await mutate(s => {s.blockedSellers=s.blockedSellers.filter(x=>x.id!==seller.id);});
        if(cachedSellers.some(x=>x.id===seller.id)) {row.classList.remove('seller-removing');remove.disabled=false;}
      });
      row.append(info, remove);
      list.appendChild(row);
    }
    $('showMoreSellers').hidden = matches.length <= visibleSellerLimit;
    if (!$('showMoreSellers').hidden) $('showMoreSellers').textContent = `Показать ещё (${matches.length - visibleSellerLimit})`;
  }

  // Use exactly the same parser as the quick action on an advert.
  // If Kufar temporarily rejects the profile request, the displayed name can still
  // be learned when the user opens that profile normally.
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
    } finally {nameRequests.delete(seller.id);}
  }

  function refreshBlocks(settings) {
    cachedSellers = settings.blockedSellers;
    $('sellerCount').textContent = cachedSellers.length;
    $('sellerListCount').textContent = cachedSellers.length;
    renderSellerList();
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

  // Previously opened tabs do not automatically receive newly installed content scripts.
  // Explicitly attach them when the user opens Kufar+ without refreshing the tab.
  async function connectToOpenTab() {
    if (connecting) return connecting;
    connecting = (async () => {
      const tab = await activeKufarTab();
      if (!tab?.id) return {error: 'Открой вкладку kufar.by'};
      let response = await ping(tab.id);
      if (!response) {
        try {
          await chrome.scripting.insertCSS({target: {tabId: tab.id}, files: ['theme.css', 'content.css']});
          await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['theme.js', 'shared.js', 'content.js']});
        } catch (err) {
          return {error: `Не удалось подключить расширение: ${err.message}`};
        }
        // Content scripts start asynchronously after injection, especially on Firefox.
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
      if (response.indexError) return status(response.indexError, true);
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
    } catch (err) {
      status('Не удалось обновить страницу — попробуй открыть дополнение снова', true);
    }
  }

  // Serialize writes: consecutive keystrokes cannot overwrite newer edits with stale data.
  function mutate(change) {
    saving = saving.catch(() => {}).then(async () => {
      const settings = await K.load();
      change(settings);
      const saved = await K.save(settings);
      refreshBlocks(saved);
      status('Сохранено ✓');
      // In the embedded extension iframe the tabs API may be unavailable.
      // Content scripts already observe storage changes, no active-tab access needed.
      if (!embedded) {
        try { await applyToOpenTab(); }
        catch (error) { console.warn('[Kufar+] Настройки сохранены; вкладку обновить не удалось:',error); }
      }
    }).catch(err => {
      console.error('[Kufar+] Не удалось сохранить:', err);
      if (isContextInvalid(err)) showContextRecovery();
      else status(`Ошибка сохранения: ${String(err?.message || err).slice(0,100)}`, true);
    });
    return saving;
  }

  async function init() {
    if (embedded) {
      const minimize = $('minimizePanel');
      minimize.hidden = false;
      minimize.addEventListener('click', () => {
        window.parent.postMessage({type:'KP_PANEL_COLLAPSE'}, '*');
      });
    }
    try {
      const settings = await K.load();
      // v1.2 (community) used a separate theme preference. Bring it back without
      // touching the earlier local blacklist or notes.
      const oldTheme = await chrome.storage.local.get('kcTheme');
      if (['light','dark','system'].includes(oldTheme?.kcTheme)) {
        settings.siteTheme = oldTheme.kcTheme;
        await K.save(settings);
        await chrome.storage.local.remove('kcTheme');
      }
      $('enabled').checked = settings.enabled;
      $('siteTheme').value = settings.siteTheme;
      refreshBlocks(settings);
    } catch (err) {
      console.error(err);
      if (isContextInvalid(err)) showContextRecovery();
      else status('Не удалось прочитать настройки', true);
    }

    $('sellerDetails').addEventListener('toggle', () => {renderSellerList(); fetchMissingNames();});
    $('sellerSearch').addEventListener('input', () => { visibleSellerLimit = 50; renderSellerList(); });
    $('showMoreSellers').addEventListener('click', () => { visibleSellerLimit += 50; renderSellerList(); });
    $('enabled').addEventListener('change', () => {
      const checked = $('enabled').checked;
      mutate(s => { s.enabled = checked; });
    });
    $('siteTheme').addEventListener('change', () => {
      const theme = $('siteTheme').value;
      status('Применяем тему…');
      mutate(s => { s.siteTheme = theme; });
    });
    $('addSeller').addEventListener('submit', async event => {
      event.preventDefault();
      const seller = K.parseSellerInput($('sellerId').value);
      if (!seller) return status('Нужна ссылка на профиль /user/… или ссылка с ?atid=…', true);
      const note = $('sellerNote').value.trim().slice(0, 500);
      $('sellerId').value = '';
      $('sellerNote').value = '';
      mutate(s => {
        const existing = s.blockedSellers.find(x => x.id === seller.id);
        if (existing) {
          // Re-adding a blocked seller with a new note updates their existing record.
          if (note) existing.note = note;
        } else {
          s.blockedSellers.push({...seller, note});
        }
      }).then(() => resolveSellerName(seller));
    });
    $('openHelp').addEventListener('click',()=>setHelp(true));
    $('backFromHelp').addEventListener('click',()=>setHelp(false));
    $('helpCloseBottom').addEventListener('click',()=>setHelp(false));
    document.addEventListener('keydown',event=>{
      if(event.key==='Escape' && helpOpen) setHelp(false);
    });
    $('reloadKufar').addEventListener('click', () => {
      // Old embedded extension documents may no longer have access to chrome.runtime.
      // A plain postMessage requires no extension API and is handled by panel.js.
      if (embedded) {
        window.parent.postMessage({type:'KP_PANEL_RELOAD_PAGE'}, '*');
      } else {
        // In a standalone extension page this button cannot reload Kufar with a
        // stale chrome.runtime. Give the user a keyboard fallback.
        $('reloadKufar').disabled = true;
        $('reloadKufar').textContent = 'Обнови вкладку Куфара: Ctrl + Shift + R';
      }
    });
    // Firefox Desktop OAuth client configuration is local to this installation.
    const firefoxOAuth = Boolean(chrome.runtime.getManifest()?.browser_specific_settings?.gecko);
    if (firefoxOAuth) {
      $('firefoxOAuthSettings').hidden = false;
      const secretKey = 'kpFirefoxDesktopClientSecret';
      chrome.storage.local.get(secretKey, result => {
        if (!chrome.runtime.lastError && result?.[secretKey]) {
          $('firefoxOAuthStatus').textContent = 'Client secret уже сохранён в этом Firefox. Для замены введи новое значение.';
        }
      });
      $('saveFirefoxOAuthSecret').addEventListener('click', async () => {
        const value = $('firefoxClientSecret').value.trim();
        if (!value || value.length > 512) {
          $('firefoxOAuthStatus').textContent = 'Вставь Client secret из JSON своего клиента Desktop app.';
          return;
        }
        try {
          await new Promise((resolve, reject) => chrome.storage.local.set({[secretKey]: value}, () => {
            const err=chrome.runtime.lastError;
            err ? reject(new Error(err.message)) : resolve();
          }));
          $('firefoxClientSecret').value='';
          $('firefoxOAuthStatus').textContent='Настройка сохранена на этом устройстве. Теперь нажми «Подключить Google Drive».';
          $('firefoxOAuthSettings').open=false;
          setCloudMessage('Настройка OAuth Firefox сохранена локально. Подключи Google Drive.');
        } catch(error) { $('firefoxOAuthStatus').textContent=error.message; }
      });
    }
    $('cloudConnect').addEventListener('click', async () => {
      setCloudMessage('Открываем вход Google…');
      await cloudAction('KP_CLOUD_CONNECT');
    });
    $('cloudIdentify').addEventListener('click', async () => {
      setCloudMessage('Определяем подключённый аккаунт Google…');
      await cloudAction('KP_CLOUD_IDENTIFY');
    });
    $('cloudSyncNow').addEventListener('click', async () => {
      setCloudMessage('Синхронизируем список…');
      await cloudAction('KP_CLOUD_SYNC');
    });
    $('cloudDisconnect').addEventListener('click', async () => {
      if (!confirm('Отключить Google Drive?\n\nЧёрный список и заметки останутся на этом устройстве и в Google Drive. Автоматическая синхронизация остановится. Повторное подключение возможно в любое время.')) return;
      await cloudAction('KP_CLOUD_DISCONNECT');
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if(area!=='local') return;
      if(changes[K.KEY]) {
        const newSettings=K.sanitize(changes[K.KEY].newValue);
        refreshBlocks(newSettings);
      }
      if(changes.kpCloudState) renderCloudState(changes.kpCloudState.newValue);
    });
    await refreshCloud();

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
    setCloudMessage('Требуется обновить страницу Куфара после перезагрузки расширения.', true);
  }

  function setCloudMessage(message, isError = false) {
    const el = $('cloudMessage');
    el.textContent = message;
    el.classList.toggle('cloud-error', isError);
  }

  function renderCloudState(value = {}) {
    const connected = value?.connected === true;
    $('cloudConnect').hidden = connected;
    $('cloudConnected').hidden = !connected;
    const hasAccount=connected && Boolean(value.accountEmail);
    $('cloudAccount').hidden=!hasAccount;
    $('cloudAccountMissing').hidden=!connected || hasAccount;
    $('cloudAccountName').textContent=value.accountName || 'Google-аккаунт';
    $('cloudAccountEmail').textContent=value.accountEmail || '';
    $('cloudBadge').textContent = connected ? 'Подключено' : 'Не подключено';
    $('cloudBadge').classList.toggle('cloud-badge-on', connected);
    $('cloudLastSync').textContent = value.lastSyncAt
      ? `Последняя синхронизация: ${new Date(value.lastSyncAt).toLocaleString('ru-RU')}`
      : 'Google подключён · ожидается первая синхронизация';
    if (value.error) setCloudMessage(`Ошибка синхронизации: ${value.error}`, true);
    else if (connected && value.pending) setCloudMessage('Изменения сохранены на устройстве · отправляем в Google Drive…');
    else if (connected) setCloudMessage('Список автоматически синхронизируется с Google Drive.');
    else setCloudMessage('Пока не подключено, список хранится в этом браузере.');
  }

  // Chrome OAuth can involve several seconds of user interaction. Do not hold
  // a Manifest V3 service-worker messaging port open for that entire login.
  // Request the Google token directly from our trusted extension iframe.
  function ensureChromeOAuth() {
    return new Promise((resolve, reject) => {
      const clientId = chrome.runtime.getManifest()?.oauth2?.client_id || '';
      if (!clientId || clientId.startsWith('REPLACE_')) {
        return reject(new Error('Google OAuth Client ID не настроен для этого браузера.'));
      }
      if (!chrome.identity?.getAuthToken) {
        return reject(new Error('Авторизация Chrome недоступна. Используй Google Chrome или Firefox.'));
      }
      chrome.identity.getAuthToken({interactive:true,scopes:['https://www.googleapis.com/auth/drive.appdata','openid','email','profile']}, token => {
        const err=chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        if (!(typeof token === 'string' ? token : token?.token)) {
          return reject(new Error('Google не выдал токен. Проверь OAuth Client ID и ID расширения.'));
        }
        resolve();
      });
    });
  }
  function sendCloudMessage(type) {
    return new Promise((resolve, reject) => {
      let finished=false;
      // An unexpected background failure should never leave the UI frozen.
      const timeout=setTimeout(() => {
        if (finished) return;
        finished=true;
        reject(new Error('Фоновый процесс не ответил за 40 секунд. Обнови страницу Куфара.'));
      },40000);
      try {
        chrome.runtime.sendMessage({type}, response => {
          if (finished) return;
          finished=true;clearTimeout(timeout);
          const error = chrome.runtime.lastError;
          if (error) return reject(new Error(error.message));
          resolve(response || {ok:false,error:'Фоновый процесс не ответил'});
        });
      } catch (error) {clearTimeout(timeout);finished=true;reject(error);}
    });
  }
  async function cloudAction(type) {
    $('cloudConnect').disabled = true;
    $('cloudSyncNow').disabled = true;
    try {
      // On Firefox, the existing PKCE flow stays in the background; on Chrome
      // the interactive step runs in the persistent panel to avoid port closure.
      const firefox=Boolean(chrome.runtime.getManifest()?.browser_specific_settings?.gecko);
      if((type==='KP_CLOUD_CONNECT' || type==='KP_CLOUD_IDENTIFY') && !firefox) {
        setCloudMessage('Открываем безопасный вход Google…');
        await ensureChromeOAuth();
      }
      const result = await sendCloudMessage(type);
      if (!result.ok) throw new Error(result.error || 'Не удалось подключиться');
      await refreshCloud();
      if(type==='KP_CLOUD_IDENTIFY') setCloudMessage('Google-аккаунт подтверждён ✓');
      else if(type==='KP_CLOUD_SYNC' || type==='KP_CLOUD_CONNECT') setCloudMessage('Список успешно синхронизирован ✓');
    } catch (error) {
      if (isContextInvalid(error)) showContextRecovery();
      else setCloudMessage(String(error?.message || error), true);
    } finally {
      $('cloudConnect').disabled = false;
      $('cloudSyncNow').disabled = false;
    }
  }
  async function refreshCloud() {
    try {
      const result = await sendCloudMessage('KP_CLOUD_STATUS');
      if (result.ok) renderCloudState(result.state);
      else setCloudMessage(result.error || 'Нет связи с процессом синхронизации', true);
    } catch (error) {
      if (isContextInvalid(error)) showContextRecovery();
      else setCloudMessage(error.message, true);
    }
  }

  init();
})();
