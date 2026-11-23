/* Kufar+ Cloud Sync v2.0
   Google Drive appDataFolder. Local storage remains authoritative when offline.
   Only blacklist + seller notes are synchronized; theme and UI positions stay per device.
   No password, OAuth client secret, or Kufar cookie is collected by this extension. */
(() => {
  'use strict';
  if (globalThis.__KP_CLOUD_LOADED) return;
  globalThis.__KP_CLOUD_LOADED = true;

  const IS_FIREFOX = !!chrome.runtime.getManifest().browser_specific_settings?.gecko;
  const FILE_NAME = 'kufarplus-private-blacklist-v1.json';
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const PROFILE_SCOPES = [SCOPE, 'openid', 'email', 'profile'];
  const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
  const API = 'https://www.googleapis.com/drive/v3/files';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  const SETTINGS_KEY = 'settings';
  const RECORDS_KEY = 'kpCloudRecords';
  const STATUS_KEY = 'kpCloudState';
  const TOKEN_KEY = 'kpGoogleToken';
  const CLIENT_ID_FIREFOX = '736593558200-b5r7m1a9f4s90bf7mb1qcpi3gsbs3tvr.apps.googleusercontent.com';
  const MAX_SELLERS = 3000;
  let cloudQueue = Promise.resolve();
  let suppressNextSellerList = null;
  let deviceId = '';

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
  function normalizeRows(map) {return JSON.stringify(rows(map));}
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
    if (changed) await storageSet({[RECORDS_KEY]:{entries:rows(recs)}});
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
  async function firefoxSignIn() {
    if (CLIENT_ID_FIREFOX.startsWith('REPLACE_')) throw new Error('Сначала укажи Google OAuth Desktop Client ID в cloud.js — инструкция в README.');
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
    const returned = new URL(await launchFirefoxOAuth({url:url.href,redirect_uri:redirect,interactive:true}));
    if (returned.searchParams.get('state') !== state) throw new Error('Неверное состояние авторизации. Попробуй снова.');
    if (returned.searchParams.get('error')) throw new Error(returned.searchParams.get('error_description') || returned.searchParams.get('error'));
    const code=returned.searchParams.get('code');
    if (!code) throw new Error('Не получен код авторизации Google.');
    const body=new URLSearchParams({client_id:CLIENT_ID_FIREFOX,code,redirect_uri:redirect,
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
      const form=new URLSearchParams({client_id:CLIENT_ID_FIREFOX,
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
  async function findRemote(token) {
    const url=new URL(API);
    url.searchParams.set('spaces','appDataFolder');
    url.searchParams.set('q',`name = '${FILE_NAME}' and trashed = false`);
    url.searchParams.set('fields','files(id,name),nextPageToken');
    url.searchParams.set('page_size','100');
    const response=await googleRequest(token,url.href);
    const result=await response.json();
    const files=(result.files || []).filter(x => x.name === FILE_NAME);
    return files.length ? files[0].id : null;
  }
  async function readRemote(token,id) {
    const response=await googleRequest(token,`${API}/${encodeURIComponent(id)}?alt=media`);
    const body=await response.text();
    if (body.length > 3000000) throw new Error('Облачный список слишком большой.');
    let data;
    try {data=JSON.parse(body);}catch{throw new Error('Облачный список повреждён. Данные в браузере сохранены.');}
    if (data?.format!=='kufar-plus-cloud-v1' || !Array.isArray(data.records)) throw new Error('Неизвестный формат файла в Google Drive.');
    if (data.records.length > 10000) throw new Error('Превышен размер облачного списка.');
    return cleanRecords(data.records);
  }
  function payload(records) {return JSON.stringify({format:'kufar-plus-cloud-v1',version:1,records:rows(records)});}
  async function createRemote(token,records) {
    const boundary='kp'+makeVerifier().slice(0,20);
    const meta=JSON.stringify({name:FILE_NAME,parents:['appDataFolder'],mimeType:'application/json'});
    const body=`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${payload(records)}\r\n--${boundary}--`;
    const response=await googleRequest(token,`${UPLOAD}?uploadType=multipart&fields=id`,{
      method:'POST',headers:{'Content-Type':`multipart/related; boundary=${boundary}`},body});
    const data=await response.json();
    if (!data.id) throw new Error('Google Drive не вернул идентификатор файла.');
    return data.id;
  }
  async function updateRemote(token,id,records) {
    await googleRequest(token,`${UPLOAD}/${encodeURIComponent(id)}?uploadType=media`,{
      method:'PATCH',headers:{'Content-Type':'application/json; charset=UTF-8'},body:payload(records)});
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
    let remoteId=await findRemote(token);
    let remote=new Map();
    if (remoteId) remote=await readRemote(token,remoteId);
    const merged=mergeRecords(local,remote);
    const active=rows(merged).filter(x=>!x.deleted).map(x=>x.seller);
    if (active.length>MAX_SELLERS) throw new Error('Слишком много записей для синхронизации (3000).');
    // Never overwrite a newer local click while a previous Drive request is in flight.
    const currentSettings=(await storageGet(SETTINGS_KEY))[SETTINGS_KEY] || {};
    if (JSON.stringify(currentSettings.blockedSellers || []) !== initialList) {
      return {ok:false,error:'Список изменился во время синхронизации; новые изменения будут отправлены следующим запросом.'};
    }
    // Before uploading any changes, apply the combined list locally.
    const newSettings={...currentSettings,blockedSellers:active};
    const changes={[RECORDS_KEY]:{entries:rows(merged)}};
    if (JSON.stringify(currentSettings.blockedSellers || []) !== JSON.stringify(active)) {
      suppressNextSellerList=JSON.stringify(active);
      changes[SETTINGS_KEY]=newSettings;
    }
    await storageSet(changes);
    if (!remoteId) remoteId=await createRemote(token,merged);
    else if (normalizeRows(merged)!==normalizeRows(remote)) await updateRemote(token,remoteId,merged);
    await publicState({connected:true,lastSyncAt:Date.now(),error:''});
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
    await publicState({connected:false,error:'',lastSyncAt:null,accountId:'',accountEmail:'',accountName:'',identityNotice:''});
    return {ok:true};
  }
  async function localBlacklistChanged(before,after) {
    const oldList=Array.isArray(before?.blockedSellers) ? before.blockedSellers : [];
    const newList=Array.isArray(after?.blockedSellers) ? after.blockedSellers : [];
    if (JSON.stringify(oldList)===JSON.stringify(newList)) return false;
    const signature=JSON.stringify(newList);
    if (suppressNextSellerList===signature) {suppressNextSellerList=null;return false;}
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
    await storageSet({[RECORDS_KEY]:{entries:rows(records)}});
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
      if(!await localBlacklistChanged(before,after)) return;
      const state=(await storageGet(STATUS_KEY))[STATUS_KEY] || {};
      if(state.connected) await syncOnce(false);
    }).catch(error=>console.warn('[Kufar+] Обновление облачного списка:',error));
  });
  try {
    chrome.alarms.create('kpCloudSync',{periodInMinutes:5});
    chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='kpCloudSync') enqueueSync(false);});
  } catch (error) {console.warn('[Kufar+] Could not schedule sync',error);}
})();
