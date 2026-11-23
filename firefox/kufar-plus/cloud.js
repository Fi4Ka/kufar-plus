/* Kufar+ Cloud Sync v2.0
   Google Drive appDataFolder. Local storage remains authoritative when offline.
   Version 2.0.9: per-installation Drive snapshots prevent cross-browser overwrites.
   Legacy shared files remain read-only and are included in record merges.
   Only blacklist + seller notes are synchronized; theme and UI positions stay per device.
   No password, OAuth client secret, or Kufar cookie is collected by this extension. */
(() => {
  'use strict';
  if (globalThis.__KP_CLOUD_LOADED) return;
  globalThis.__KP_CLOUD_LOADED = true;

  const IS_FIREFOX = !!chrome.runtime.getManifest().browser_specific_settings?.gecko;
  const FILE_NAME = 'kufarplus-private-blacklist-v1.json'; // Legacy read-only shared snapshots
  const DEVICE_PREFIX = 'kufarplus-device-v2-'; // One reusable file per installation
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const PROFILE_SCOPES = [SCOPE, 'openid', 'email', 'profile'];
  const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
  const API = 'https://www.googleapis.com/drive/v3/files';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  const SETTINGS_KEY = 'settings';
  const RECORDS_KEY = 'kpCloudRecords';
  const REMOTE_APPLY_KEY = 'kpCloudAppliedTransition';
  const STATUS_KEY = 'kpCloudState';
  const TOKEN_KEY = 'kpGoogleToken';
  // Desktop OAuth client secret, stored only locally. Google classifies installed apps as public clients.
  // This value is never written into appDataFolder or blacklist snapshots.
  const DESKTOP_SECRET_KEY = 'kpFirefoxDesktopClientSecret';
  const CLIENT_ID_FIREFOX = '736593558200-b5r7m1a9f4s90bf7mb1qcpi3gsbs3tvr.apps.googleusercontent.com';
  const MAX_SELLERS = 3000;
  const MAX_CLOUD_FILES = 100;
  // Never discard deletion IDs just because they are old: an offline browser
  // could otherwise resurrect a removed seller. Strip metadata immediately.
  // Existing v2.0.8 legacy files are never overwritten or deleted by a new installation.
  // This avoids concurrent writers to a single mutable Drive file.
  let cloudQueue = Promise.resolve();
  let suppressNextSellerList = null;
  let deviceId = '';
  // An active page receives a quick debounced sync. A persistent browser alarm
  // completes it if a Manifest V3 service worker is suspended or restarted.
  const AUTO_SYNC_ALARM = 'kpCloudChanged';
  const PERIODIC_SYNC_ALARM = 'kpCloudSync';
  const AUTO_SYNC_DELAY_MS = 4000;
  let autoSyncTimer = null;

  function storageGet(...keys) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(keys, result => {
        const error = chrome.runtime.lastError;
        error ? reject(new Error(error.message)) : resolve(result || {});
      });
    });
  }
  function storageSet(object) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set(object, () => {
        const error = chrome.runtime.lastError;
        error ? reject(new Error(error.message)) : resolve();
      });
    });
  }
  async function publicState(patch = {}) {
    const prior = (await storageGet(STATUS_KEY))[STATUS_KEY] || {};
    const next = {...prior, ...patch};
    await storageSet({[STATUS_KEY]:next});
    return next;
  }
  const sellerId = value => (/^[a-z0-9:_-]{1,120}$/i.test(String(value || '')) ? String(value) : '');
  function sanitizeSeller(value) {
    if (!value || typeof value !== 'object') return null;
    const id = sellerId(value.id);
    if (!id) return null;
    const name = String(value.name || '').replace(/\s+/g, ' ').trim().slice(0,100);
    const profileUrl = `https://www.kufar.by/user/${encodeURIComponent(id)}`;
    return {id, name, profileUrl, note: String(value.note || '').trim().slice(0,500),
      nameSource:value.nameSource === 'manual' ? 'manual' : (name ? 'auto':'unknown')};
  }
  function toRecord(seller, stamp=1, origin='legacy', deleted=false) {
    const safe = sanitizeSeller(seller);
    if (!safe) return null;
    // Tombstones carry only the ID, not private notes from removed sellers.
    if (deleted) {safe.name='';safe.note='';safe.nameSource='unknown';}
    return {id:safe.id, seller:safe, changedAt:stamp, origin, deleted:Boolean(deleted)};
  }
  function cleanRecord(rec) {
    if (!rec || typeof rec !== 'object' || !sellerId(rec.id)) return null;
    const safe = sanitizeSeller(rec.seller || {id:rec.id});
    if (!safe || safe.id !== rec.id) return null;
    const changedAt = Number.isSafeInteger(rec.changedAt) && rec.changedAt >= 0 ? rec.changedAt : 0;
    const origin = String(rec.origin || '').slice(0,80);
    return {id:safe.id, seller:safe, changedAt, origin, deleted: rec.deleted === true};
  }
  function cleanRecords(rows) {
    const m = new Map();
    for (const row of Array.isArray(rows) ? rows.slice(0,10000) : []) {
      const record = cleanRecord(row);
      if (!record) continue;
      const existing = m.get(record.id);
      if (!existing || compareRecords(record, existing) > 0) m.set(record.id, record);
    }
    return m;
  }
  function compareRecords(a,b) {
    if (a.changedAt !== b.changedAt) return a.changedAt - b.changedAt;
    if (a.deleted !== b.deleted) return Number(a.deleted)-Number(b.deleted);
    return a.origin.localeCompare(b.origin);
  }
  function usefulName(seller) {
    const name=String(seller?.name || '').trim();
    return name && !/^(?:продавец(?:\s+[a-z0-9:_-]+)?|имя пока неизвестно|seller\s+[a-z0-9:_-]+)$/i.test(name) ? name : '';
  }
  function mergeRecords(a,b) {
    const combined=new Map(a);
    for(const [id,record] of b){
      const old=combined.get(id);
      if(!old){combined.set(id,record);continue;}
      const newer=compareRecords(record,old)>0 ? record : old;
      const older=newer===record ? old : record;
      if(!newer.deleted && !usefulName(newer.seller) && usefulName(older.seller)) {
        combined.set(id,{...newer,seller:{...newer.seller,
          name:older.seller.name,nameSource:older.seller.nameSource}});
      }else combined.set(id,newer);
    }
    return combined;
  }
  function rows(map) {return [...map.values()].sort((a,b)=>a.id.localeCompare(b.id));}
  function compactRow(rec) {
    if (!rec.deleted) return rec;
    // Keep id/version/origin: indispensable for offline reconnection.
    // Remove unused seller object, profile URL, name and notes.
    return {id:rec.id,changedAt:rec.changedAt,origin:rec.origin,deleted:true};
  }
  function serializedRows(map) {return rows(map).map(item=>compactRow(item));}
  function normalizeRows(map) {return JSON.stringify(serializedRows(map));}
  async function ensureDeviceId() {
    if (deviceId) return deviceId;
    const result = await storageGet('kpCloudDeviceId');
    if (typeof result.kpCloudDeviceId === 'string' && result.kpCloudDeviceId) return (deviceId=result.kpCloudDeviceId);
    deviceId = crypto.randomUUID();
    await storageSet({kpCloudDeviceId:deviceId});
    return deviceId;
  }
  async function ensureLocalRecords() {
    const result = await storageGet(SETTINGS_KEY,RECORDS_KEY);
    const localList = Array.isArray(result[SETTINGS_KEY]?.blockedSellers) ? result[SETTINGS_KEY].blockedSellers : [];
    const recs = cleanRecords(result[RECORDS_KEY]?.entries);
    let changed=false;
    for (const seller of localList) {
      const id = sellerId(seller?.id);
      if (id && !recs.has(id)) {
        const row=toRecord(seller,1,'legacy');
        if(row){recs.set(id,row);changed=true;}
      } else if (id && recs.has(id)) {
        const old=recs.get(id);
        if (!old.deleted && !usefulName(old.seller) && usefulName(seller)) {
          const row=toRecord(seller,Math.max(Date.now(),old.changedAt+1),old.origin || 'local-name');
          if(row){recs.set(id,row);changed=true;}
        }
      }
    }
    if (changed) await storageSet({[RECORDS_KEY]:{entries:serializedRows(recs)}});
    return recs;
  }

  function getChromeToken(interactive, scopes=[SCOPE]) {
    return new Promise((resolve,reject) => {
      const id = chrome.runtime.getManifest().oauth2?.client_id || '';
      if (id.startsWith('REPLACE_')) return reject(new Error('Сначала настрой Google OAuth Client ID в manifest.json — инструкция в README.'));
      chrome.identity.getAuthToken({interactive, scopes}, result => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        const token = typeof result === 'string' ? result : result?.token;
        if (!token) return reject(new Error('Google не выдал токен доступа.'));
        resolve(token);
      });
    });
  }
  function makeVerifier() {
    const bytes=new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  }
  async function challenge(verifier) {
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier));
    return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  }
  function launchFirefoxOAuth(options) {
    return new Promise((resolve,reject) => {
      chrome.identity.launchWebAuthFlow(options, url => {
        const error = chrome.runtime.lastError;
        if (error) return reject(new Error(error.message));
        if (!url) return reject(new Error('Окно Google закрылось без подтверждения'));
        resolve(url);
      });
    });
  }
  async function firefoxDesktopClientSecret() {
    const stored = (await storageGet(DESKTOP_SECRET_KEY))[DESKTOP_SECRET_KEY];
    const secret = typeof stored === 'string' ? stored.trim() : '';
    if (!secret) throw new Error('Firefox: Google требует Client secret клиента Desktop app. Открой «Настройка Firefox OAuth» в разделе синхронизации, вставь Client secret из Google Cloud и сохрани его.');
    return secret;
  }
  async function firefoxSignIn() {
    if (CLIENT_ID_FIREFOX.startsWith('REPLACE_')) throw new Error('Сначала укажи Google OAuth Desktop Client ID в cloud.js — инструкция в README.');
    const clientSecret = await firefoxDesktopClientSecret();
    const defaultURL = chrome.identity.getRedirectURL();
    const subdomain = new URL(defaultURL).hostname.split('.')[0];
    const redirect = `http://127.0.0.1/mozoauth2/${subdomain}`;
    const state = makeVerifier();
    const verifier = makeVerifier();
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    const params = {client_id:CLIENT_ID_FIREFOX,redirect_uri:redirect,response_type:'code',
      scope:PROFILE_SCOPES.join(' '),code_challenge:await challenge(verifier),code_challenge_method:'S256',
      state,access_type:'offline',prompt:'consent'};
    for (const [name,value] of Object.entries(params)) url.searchParams.set(name,value);
    const returned = new URL(await launchFirefoxOAuth({url:url.href,interactive:true}));
    if (returned.searchParams.get('state') !== state) throw new Error('Неверное состояние авторизации. Попробуй снова.');
    if (returned.searchParams.get('error')) throw new Error(returned.searchParams.get('error_description') || returned.searchParams.get('error'));
    const code=returned.searchParams.get('code');
    if (!code) throw new Error('Не получен код авторизации Google.');
    const body=new URLSearchParams({client_id:CLIENT_ID_FIREFOX,client_secret:clientSecret,code,redirect_uri:redirect,
      grant_type:'authorization_code',code_verifier:verifier});
    const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body});
    const data=await response.json();
    if (!response.ok || !data.access_token) throw new Error(data.error_description || data.error || `OAuth HTTP ${response.status}`);
    await storageSet({[TOKEN_KEY]:{accessToken:data.access_token,refreshToken:data.refresh_token || '',
      expiresAt:Date.now()+Number(data.expires_in || 3600)*1000}});
    return data.access_token;
  }
  async function firefoxToken(interactive) {
    const current=(await storageGet(TOKEN_KEY))[TOKEN_KEY] || {};
    if (current.accessToken && current.expiresAt > Date.now()+60000) return current.accessToken;
    if (current.refreshToken) {
      const clientSecret = await firefoxDesktopClientSecret();
      const form=new URLSearchParams({client_id:CLIENT_ID_FIREFOX,client_secret:clientSecret,
        refresh_token:current.refreshToken,grant_type:'refresh_token'});
      const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:form});
      const data=await response.json();
      if(response.ok && data.access_token){
        await storageSet({[TOKEN_KEY]:{accessToken:data.access_token,
          refreshToken:data.refresh_token || current.refreshToken,
          expiresAt:Date.now()+Number(data.expires_in || 3600)*1000}});
        return data.access_token;
      }
      if (!interactive) throw new Error('Нужно заново подключить Google (токен устарел).');
    }
    if (!interactive) throw new Error('Нужно подключить Google Drive.');
    return firefoxSignIn();
  }
  async function authToken(interactive) {
    return IS_FIREFOX ? firefoxToken(interactive) : getChromeToken(interactive);
  }
  async function requestGoogleProfile(token) {
    const response=await googleRequest(token,USERINFO);
    const info=await response.json();
    const accountId=String(info.sub || '').trim();
    const accountEmail=String(info.email || '').trim().slice(0,254);
    const accountName=String(info.name || '').replace(/\s+/g,' ').trim().slice(0,100);
    if (!accountId || !accountEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(accountEmail)) {
      throw new Error('Google не вернул данные аккаунта.');
    }
    return {accountId,accountEmail,accountName};
  }
  async function identifyAccount(interactive=false) {
    // The Drive token alone does not authorize reading the email address.
    // The user can explicitly approve the additional OpenID scopes.
    const token=IS_FIREFOX
      ? (interactive ? await firefoxSignIn() : await firefoxToken(false))
      : await getChromeToken(interactive,PROFILE_SCOPES);
    const profile=await requestGoogleProfile(token);
    const old=(await storageGet(STATUS_KEY))[STATUS_KEY] || {};
    if (old.accountId && old.accountId!==profile.accountId && old.connected) {
      throw new Error('Подключён другой Google-аккаунт. Отключи старый аккаунт перед переключением, чтобы не смешать чёрные списки.');
    }
    await publicState({...profile, identityNotice:''});
    return profile;
  }
  async function googleRequest(token,url,options={}) {
    const controller = new AbortController();
    const timeout=setTimeout(()=>controller.abort(),12000);
    let response;
    try {
      response = await fetch(url,{...options,signal:controller.signal, headers:{
        Authorization:`Bearer ${token}`,...options.headers
      }});
    } catch(error) {
      if (error?.name==='AbortError') throw new Error('Google Drive не ответил за 12 секунд. Попробуй синхронизировать ещё раз.');
      throw error;
    } finally {clearTimeout(timeout);}
    if (!response.ok) {
      let reason='';
      try {const data=await response.json();reason=data?.error?.message || data?.error_description || '';} catch {}
      throw new Error(`Google Drive HTTP ${response.status}${reason ? ': '+reason : ''}`);
    }
    return response;
  }
  function installationFileName(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Некорректный идентификатор устройства.');
    return `${DEVICE_PREFIX}${id}.json`;
  }
  function managedFileName(name) {
    return name === FILE_NAME || /^kufarplus-device-v2-[a-f0-9-]{36}\.json$/i.test(name);
  }
  async function listRemoteFiles(token) {
    const files=[];
    let next='';
    do {
      const url=new URL(API);
      url.searchParams.set('spaces','appDataFolder');
      url.searchParams.set('q',`(name = '${FILE_NAME}' or name contains '${DEVICE_PREFIX}') and trashed = false`);
      url.searchParams.set('fields','nextPageToken,files(id,name,modifiedTime,version)');
      url.searchParams.set('pageSize','100');
      if(next) url.searchParams.set('pageToken',next);
      const response=await googleRequest(token,url.href);
      const result=await response.json();
      for(const file of result.files || []) {
        if (managedFileName(file.name) && typeof file.id==='string' && file.id) {
          files.push({id:file.id,name:file.name,modifiedTime:file.modifiedTime || '',version:String(file.version || '')});
        }
      }
      next=String(result.nextPageToken || '');
      if (files.length>MAX_CLOUD_FILES) throw new Error('Слишком много копий синхронизации. Данные в браузере сохранены; требуется ручная диагностика.');
    } while(next);
    return [...new Map(files.map(file=>[file.id,file])).values()].sort((a,b)=>a.id.localeCompare(b.id));
  }
  async function readRemote(token,id) {
    const response=await googleRequest(token,`${API}/${encodeURIComponent(id)}?alt=media`);
    const body=await response.text();
    if (body.length > 3000000) throw new Error('Облачный список слишком большой.');
    let data;
    try {data=JSON.parse(body);}catch{throw new Error('Облачный список повреждён. Данные в браузере сохранены.');}
    if (data?.format!=='kufar-plus-cloud-v1' || !Array.isArray(data.records)) throw new Error('Неизвестный формат файла в Google Drive.');
    if (data.records.length > 10000) throw new Error('Превышен размер облачного списка.');
    return {records:cleanRecords(data.records),needsCompaction:data.records.some(r=>r?.deleted && r.seller)};
  }
  function payload(records) {
    // Backwards compatible with Kufar+ 2.0.x; tombstones do not contain
    // seller names/notes/profile URLs, but keep their version for conflict resolution.
    return JSON.stringify({format:'kufar-plus-cloud-v1',version:1,records:serializedRows(records)});
  }
  async function newFileId(token) {
    const response=await googleRequest(token,`${API}/generateIds?count=1&space=appDataFolder`);
    const result=await response.json();
    if(!Array.isArray(result.ids) || !result.ids[0]) throw new Error('Google Drive не выдал ID для резервной копии.');
    return result.ids[0];
  }
  async function createRemote(token,records,name) {
    const id=await newFileId(token);
    const boundary='kp'+makeVerifier().slice(0,20);
    if (!managedFileName(name)) throw new Error('Некорректное имя файла синхронизации.');
    const meta=JSON.stringify({id,name,parents:['appDataFolder'],mimeType:'application/json'});
    const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${payload(records)}\r\n--${boundary}--`;
    try {
      const response=await googleRequest(token,`${UPLOAD}?uploadType=multipart&fields=id`,{
        method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
      const data=await response.json();
      if (!data.id) throw new Error('Google Drive не вернул идентификатор файла.');
      return data.id;
    } catch(error) {
      // A retry with the *same* generated ID is idempotent (Drive returns 409).
      // Do not retry with a new ID after an ambiguous network failure.
      const files=await listRemoteFiles(token).catch(()=>[]);
      if (files.some(x=>x.id===id && x.name===name)) return id;
      throw error;
    }
  }
  async function updateRemote(token,id,records) {
    await googleRequest(token,`${UPLOAD}/${encodeURIComponent(id)}?uploadType=media`,{
      method:'PATCH',headers:{'Content-Type':'application/json; charset=UTF-8'},body:payload(records)});
  }
  async function loadRemoteSet(token,files) {
    let combined=new Map();
    const snapshots=new Map();
    for (const file of files) {
      const data=await readRemote(token,file.id);
      snapshots.set(file.id,normalizeRows(data.records));
      combined=mergeRecords(combined,data.records);
    }
    return {records:combined,snapshots};
  }

  async function writeInstallationFile(token,ownFileName,allFiles,localRecords) {
    // Never patch the legacy shared file, nor a file belonging to another browser.
    const matching=allFiles.filter(file=>file.name===ownFileName);
    if (matching.length>1) {
      throw new Error('Обнаружены несколько копий файла текущего браузера. Синхронизация остановлена без перезаписи.');
    }
    const own=matching[0];
    if (!own) {
      await createRemote(token,localRecords,ownFileName);
      return;
    }
    // Re-read right before writing, so a previous sync from this installation
    // (or a restored browser backup) is not silently overwritten.
    const latest=await readRemote(token,own.id);
    const safe=mergeRecords(latest.records,localRecords);
    if (normalizeRows(safe)!==normalizeRows(latest.records) || latest.needsCompaction) {
      await updateRemote(token,own.id,safe);
    }
  }
  async function syncOnce(interactive=false) {
    const state=(await storageGet(STATUS_KEY))[STATUS_KEY] || {};
    if (!state.connected && !interactive) return {ok:false,error:'Google не подключён'};
    const token=await authToken(interactive);
    if(state.accountId) {
      const profileToken=IS_FIREFOX ? token : await getChromeToken(false,PROFILE_SCOPES);
      const liveAccount=await requestGoogleProfile(profileToken);
      if(liveAccount.accountId!==state.accountId) {
        throw new Error('Google-аккаунт изменился: синхронизация остановлена, чтобы не перенести чужой список. Отключи старый аккаунт и подключись заново.');
      }
    }
    await ensureDeviceId();
    const local=await ensureLocalRecords();
    const initialSettings=(await storageGet(SETTINGS_KEY))[SETTINGS_KEY] || {};
    const initialList=JSON.stringify(initialSettings.blockedSellers || []);
    const ownFileName=installationFileName(await ensureDeviceId());
    const remoteFiles=await listRemoteFiles(token);
    const remoteSet=await loadRemoteSet(token,remoteFiles);
    const merged=mergeRecords(local,remoteSet.records);
    const active=rows(merged).filter(x=>!x.deleted).map(x=>x.seller);
    if (active.length>MAX_SELLERS) throw new Error('Слишком много записей для синхронизации (3000).');
    const currentSettings=(await storageGet(SETTINGS_KEY))[SETTINGS_KEY] || {};
    if (JSON.stringify(currentSettings.blockedSellers || []) !== initialList) {
      return {ok:false,error:'Список изменился во время синхронизации; повтори синхронизацию.'};
    }
    const newSettings={...currentSettings,blockedSellers:active};
    const changes={[RECORDS_KEY]:{entries:serializedRows(merged)}};
    if (JSON.stringify(currentSettings.blockedSellers || []) !== JSON.stringify(active)) {
      suppressNextSellerList=JSON.stringify(active);
      // Persist the remote-update marker in the same storage transaction.
      // It survives a Chrome worker restart before onChanged is delivered.
      changes[REMOTE_APPLY_KEY]={
        from:JSON.stringify(currentSettings.blockedSellers || []),
        to:JSON.stringify(active), expiresAt:Date.now()+60000
      };
      changes[SETTINGS_KEY]=newSettings;
    }
    await storageSet(changes);
    // One Drive file per installation. Different browsers NEVER PATCH the same file.
    // All legacy v2.0.8 files are merged in memory but left untouched.
    await writeInstallationFile(token,ownFileName,remoteFiles,merged);
    // If a second browser wrote at the same time, merge its file during the
    // next sync. Since its file was never overwritten, the changes cannot vanish.
    const finalCloudFiles=(await listRemoteFiles(token)).length;
    // A new edit can arrive while Drive is responding. Do not mark that edit
    // as uploaded: its storage change listener will schedule another pass.
    const listAfterUpload = (await storageGet(SETTINGS_KEY))[SETTINGS_KEY]?.blockedSellers || [];
    const nextPending = JSON.stringify(listAfterUpload) !== JSON.stringify(active);
    await publicState({connected:true,lastSyncAt:Date.now(),pending:nextPending,error:'',cloudFileCount:finalCloudFiles});
    if (nextPending) scheduleAutomaticSync();
    else clearAutoSyncAlarm().catch(()=>{});
    return {ok:true,count:active.length};
  }
  function enqueueSync(interactive=false) {
    cloudQueue=cloudQueue.catch(()=>{}).then(()=>syncOnce(interactive)).catch(async error=>{
      const reason=String(error?.message || error).slice(0,240);
      await publicState({error:reason}).catch(()=>{});
      return {ok:false,error:reason};
    });
    return cloudQueue;
  }
  // Multiple quick clicks should generate ONE Drive request, not one per click.
  // setTimeout gives a prompt update while active; alarms survive worker sleep.
  function clearAutoSyncTimer() {
    if (autoSyncTimer !== null) { clearTimeout(autoSyncTimer); autoSyncTimer=null; }
  }
  function createAutoSyncAlarm(minutes=0.5) {
    try { chrome.alarms.create(AUTO_SYNC_ALARM,{delayInMinutes:minutes}); }
    catch(error) { console.warn('[Kufar+] Sync alarm unavailable',error); }
  }
  function clearAutoSyncAlarm() {
    return new Promise(resolve=>{
      try { chrome.alarms.clear(AUTO_SYNC_ALARM,()=>resolve()); }
      catch { resolve(); }
    });
  }
  function scheduleAutomaticSync() {
    clearAutoSyncTimer();
    createAutoSyncAlarm();
    autoSyncTimer=setTimeout(()=>{
      autoSyncTimer=null;
      enqueueSync(false).then(result=>{
        if (!result?.ok) createAutoSyncAlarm(2);
      });
    },AUTO_SYNC_DELAY_MS);
  }
  async function syncIfConnected() {
    const state=(await storageGet(STATUS_KEY))[STATUS_KEY] || {};
    if (!state.connected) return;
    return enqueueSync(false);
  }
  async function connect() {
    try {
      // In Chrome the UI has already completed the interactive OAuth step.
      // Do not keep a background message port open waiting for a Google dialog.
      await authToken(IS_FIREFOX);
      try { await identifyAccount(false); }
      catch(error) {
        const existing=(await storageGet(STATUS_KEY))[STATUS_KEY] || {};
        if (existing.accountId && /другой Google-аккаунт/.test(String(error?.message))) throw error;
        await publicState({accountEmail:'',accountName:'',accountId:'',identityNotice:'Нажми «Показать аккаунт», чтобы разрешить доступ к email.'});
      }
      await publicState({connected:true,error:''});
      return await enqueueSync(false);
    } catch (error) {
      const reason=String(error?.message || error).slice(0,240);
      await publicState({error:reason}).catch(()=>{});
      return {ok:false,error:reason};
    }
  }
  async function disconnect() {
    const token=(await storageGet(TOKEN_KEY))[TOKEN_KEY];
    await new Promise(resolve=>chrome.storage.local.remove(TOKEN_KEY,resolve));
    if (!IS_FIREFOX && token?.accessToken) {
      try {chrome.identity.removeCachedAuthToken({token:token.accessToken},()=>{});}catch{}
    }
    clearAutoSyncTimer();
    await clearAutoSyncAlarm();
    await publicState({connected:false,pending:false,error:'',lastSyncAt:null,accountId:'',accountEmail:'',accountName:'',identityNotice:''});
    return {ok:true};
  }
  async function localBlacklistChanged(before,after) {
    const oldList=Array.isArray(before?.blockedSellers) ? before.blockedSellers : [];
    const newList=Array.isArray(after?.blockedSellers) ? after.blockedSellers : [];
    if (JSON.stringify(oldList)===JSON.stringify(newList)) return false;
    const signature=JSON.stringify(newList);
    const oldSignature=JSON.stringify(oldList);
    const marker=(await storageGet(REMOTE_APPLY_KEY))[REMOTE_APPLY_KEY];
    const fromCloud=marker && marker.expiresAt>Date.now() &&
      marker.from===oldSignature && marker.to===signature;
    if (suppressNextSellerList===signature || fromCloud) {
      suppressNextSellerList=null;
      if (fromCloud) await storageSet({[REMOTE_APPLY_KEY]:null});
      return false;
    }
    const stored=await storageGet(RECORDS_KEY);
    const records=cleanRecords(stored[RECORDS_KEY]?.entries);
    const prev=new Map(oldList.filter(x=>sellerId(x.id)).map(x=>[x.id,x]));
    const next=new Map(newList.filter(x=>sellerId(x.id)).map(x=>[x.id,x]));
    const ids=new Set([...prev.keys(),...next.keys()]);
    const origin=await ensureDeviceId();
    let stamp=Date.now();
    for (const id of ids) {
      const a=prev.get(id), b=next.get(id);
      if (JSON.stringify(a || null)===JSON.stringify(b || null)) continue;
      const existing=records.get(id);
      stamp=Math.max(stamp,Number(existing?.changedAt || 0)+1);
      const record=toRecord(b || a,stamp++,origin,!b);
      if (record) records.set(id,record);
    }
    await storageSet({[RECORDS_KEY]:{entries:serializedRows(records)}});
    // The caller queues the next sync after this local change has been recorded.
    return true;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse)=>{
    if (!['KP_CLOUD_STATUS','KP_CLOUD_CONNECT','KP_CLOUD_SYNC','KP_CLOUD_DISCONNECT','KP_CLOUD_IDENTIFY'].includes(message?.type)) return false;
    // Restrict commands to our extension's own UI, not untrusted Kufar page content.
    const ownURL=sender?.url || sender?.origin || '';
    if (sender?.id !== chrome.runtime.id || (ownURL && !ownURL.startsWith(chrome.runtime.getURL('')))) {
      sendResponse({ok:false,error:'Неподдерживаемый источник запроса'});return false;
    }
    (async()=>{
      if (message.type==='KP_CLOUD_STATUS') return {ok:true,state:(await storageGet(STATUS_KEY))[STATUS_KEY] || {connected:false}};
      if (message.type==='KP_CLOUD_CONNECT') return connect();
      if (message.type==='KP_CLOUD_SYNC') return enqueueSync(false);
      if (message.type==='KP_CLOUD_IDENTIFY') return identifyAccount(IS_FIREFOX).then(profile=>({ok:true,profile}));
      return disconnect();
    })().then(sendResponse).catch(e=>sendResponse({ok:false,error:String(e?.message || e)}));
    return true;
  });
  chrome.storage.onChanged.addListener((changes,area)=>{
    if (area!=='local' || !changes[SETTINGS_KEY]) return;
    const before=changes[SETTINGS_KEY].oldValue;
    const after=changes[SETTINGS_KEY].newValue;
    // Serialize local record changes with remote merges to prevent the first
    // deletion click from being reverted by an older in-flight sync.
    cloudQueue=cloudQueue.catch(()=>{}).then(async()=>{
      if (!await localBlacklistChanged(before,after)) return;
      const state=(await storageGet(STATUS_KEY))[STATUS_KEY] || {};
      if (state.connected) {
        await publicState({pending:true,error:''});
        scheduleAutomaticSync();
      }
    }).catch(async error=>{
      console.warn('[Kufar+] Обновление облачного списка:',error);
      await publicState({pending:true,error:String(error?.message||error).slice(0,240)}).catch(()=>{});
      createAutoSyncAlarm(2);
    });
  });
  // Check other browsers periodically, even when this browser has no edits.
  // Recreate the periodic alarm on each start (alarms are not always persistent).
  try {
    chrome.alarms.create(PERIODIC_SYNC_ALARM,{periodInMinutes:5});
    chrome.alarms.onAlarm.addListener(alarm=>{
      if (alarm.name===PERIODIC_SYNC_ALARM || alarm.name===AUTO_SYNC_ALARM) {
        clearAutoSyncTimer();
        syncIfConnected().then(result=>{
          if (result && !result.ok) createAutoSyncAlarm(2);
        }).catch(()=>createAutoSyncAlarm(2));
      }
    });
    chrome.runtime.onStartup.addListener(()=>{
      syncIfConnected().then(result=>{
        if (result && !result.ok) createAutoSyncAlarm(2);
      }).catch(()=>createAutoSyncAlarm(2));
      chrome.alarms.create(PERIODIC_SYNC_ALARM,{periodInMinutes:5});
    });
    chrome.runtime.onInstalled.addListener(()=>{
      syncIfConnected().catch(()=>{});
      chrome.alarms.create(PERIODIC_SYNC_ALARM,{periodInMinutes:5});
    });
  } catch(error) { console.warn('[Kufar+] Could not schedule sync',error); }

})();
