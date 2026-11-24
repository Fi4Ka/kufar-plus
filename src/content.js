/* Kufar+ v1.1: seller-only blacklist, no search filter or pagination modification. */
(() => {
  'use strict';
  if (globalThis.__kufarPlusLoaded) return;
  globalThis.__kufarPlusLoaded = true;

  const K = globalThis.KufarPlus;
  const listingPattern = /^\/item\/(\d+)(?:[/?#]|$)/;
  let settings = K.sanitize(K.defaults);
  let sellerIndex = K.buildSellerIndex(settings.blockedSellers);
  function applySettings(next) {settings = next; sellerIndex = K.buildSellerIndex(settings.blockedSellers);}
  let indexedAds = new Set();
  let currentIndexKey = '';
  let indexError = '';
  let indexPending = false;
  let indexEpoch = 0;
  let ownerByAd = new Map();
  let detailOwner = null;
  let lastSSR = null;
  let urlSeen = location.href;
  let total = 0;
  let hidden = 0;
  let renderTimer = null;
  let writeQueue = Promise.resolve();
  let showHidden = false;
  const pendingNames = new Set();

  function idFromLink(value) {
    if (!String(value || '').trim()) return '';
    try {
      const url = new URL(value, location.href);
      if (!['www.kufar.by','kufar.by'].includes(url.hostname)) return '';
      return url.pathname.match(listingPattern)?.[1] || '';
    } catch { return ''; }
  }
  function ownerFromData(data) {
    if (!data || typeof data !== 'object') return null;
    const ids = ['account_id','accountId','seller_account_id','sellerAccountId','user_id','userId','seller_id','sellerId','owner_id','ownerId','account_uuid'];
    const candidates = [data, data.seller, data.owner, data.account, data.user, data.sellerInfo, data.userInfo].filter(x => x && typeof x === 'object');
    for (const item of candidates) {
      let id = ids.map(k => K.cleanId(item[k])).find(Boolean);
      if (!id && item !== data) id = K.cleanId(item.id);
      if (!id) continue;
      const name = [item.display_name, item.displayName, item.nickname, item.full_name,
        (item !== data || !('ad_id' in item || 'adId' in item || 'subject' in item || 'price' in item) ? item.name : ''), data.seller_name, data.user_name].map(x => K.cleanSellerName(x, id)).find(Boolean) || '';
      return {id, name, profileUrl:K.sellerProfileUrl(id)};
    }
    return null;
  }
  function indexSSR() {
    const script = document.getElementById('__NEXT_DATA__');
    if (!script || script.textContent === lastSSR) return;
    lastSSR = script.textContent;
    ownerByAd = new Map();
    detailOwner = null;
    if (!script.textContent) return;
    let data;
    try { data = JSON.parse(script.textContent); } catch { return; }
    const adId = idFromLink(location.href);
    const stack = [data.props?.initialState || data.props?.pageProps || data];
    const seen = new WeakSet();
    for (let scanned = 0; stack.length && scanned < 35000; scanned++) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {for (const part of node) if (part && typeof part === 'object') stack.push(part); continue;}
      const adUrl=node.ad_link || node.adLink || '';
      const id=String(node.ad_id ?? node.adId ?? (adUrl ? idFromLink(adUrl) : '') ?? '');
      const owner = ownerFromData(node);
      if (id && /^\d{4,20}$/.test(id) && owner) ownerByAd.set(id, owner);
      if (id === adId && owner) detailOwner = owner;
      for (const [key, value] of Object.entries(node)) {
        if (value && typeof value === 'object' && !['images','photos','image','parameters'].includes(key)) stack.push(value);
      }
    }
    const view = data.props?.initialState?.adView?.data || data.props?.pageProps?.adView?.data;
    if (adId && !detailOwner && view) detailOwner = ownerFromData(view);
  }
  function ownerFromCard(card, adId) {
    if (ownerByAd.has(adId)) return ownerByAd.get(adId);
    const atid = new URLSearchParams(location.search).get('atid');
    if (/^\/l(?:\/|$)/.test(location.pathname) && K.cleanId(atid)) {
      return {id:atid, name:'', profileUrl:K.sellerProfileUrl(atid, location.href)};
    }
    for (const elem of [card, ...card.querySelectorAll('[data-seller-id],[data-user-id],[data-account-id]')]) {
      const id = K.cleanId(elem.dataset?.sellerId || elem.dataset?.userId || elem.dataset?.accountId);
      if (id) return {id, name:'', profileUrl:K.sellerProfileUrl(id)};
    }
    for (const a of card.querySelectorAll('a[href]')) {
      const id = K.sellerIdFromUrl(a.href);
      if (id) return {id, name:K.cleanSellerName(a.textContent,id), profileUrl:K.sellerProfileUrl(id,a.href)};
    }
    return null;
  }
  function findCard(link, adId) {
    let node = link;
    let selected = link;
    for (let depth = 0; node && depth < 13 && !['BODY','HTML','MAIN','SECTION','NAV','HEADER','FOOTER'].includes(node.tagName); depth++,node = node.parentElement) {
      const ids = new Set();
      for (const a of node.querySelectorAll('a[href*="/item/"]')) {
        const id = idFromLink(a.getAttribute('href'));
        if (id) ids.add(id);
        if (ids.size > 1) break;
      }
      if (ids.size > 1 || (node.textContent || '').length > 3500) break;
      if (!ids.has(adId)) continue;
      selected = node;
      if (node.matches('article,li')) return node;
      const parent = node.parentElement;
      if (parent) {
        let siblings = 0;
        for (const child of parent.children) {
          if (child.querySelector?.('a[href*="/item/"]') && ++siblings >= 2) break;
        }
        if (siblings >= 2) return node;
      }
    }
    return selected;
  }
  function isBlocked(id) {return !!id && sellerIndex.has(id);}
  function schedule() {if (!renderTimer) renderTimer = setTimeout(render, 125);}
  function updateSettings(fn) {
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      const s = await K.loadSettings(); fn(s); applySettings(await K.saveSettings(s)); schedule();
    }).catch(err => console.warn('[Kufar+] Не удалось сохранить чёрный список:', err));
    return writeQueue;
  }
  // When a seller is blocked from a card, the card often contains an account ID
  // but no display name. Resolve the same profile URL that the manual form uses.
  // Resolve asynchronously so hiding is immediate, and never overwrite a custom name.
  async function resolveBlockedSellerName(owner) {
    const id = K.cleanId(owner?.id);
    if (!id || pendingNames.has(id)) return;
    const existing = sellerIndex.get(id);
    if (!existing || existing.nameSource === 'manual') return;
    const fromCard = K.cleanSellerName(owner?.name, id);
    if (!fromCard && K.cleanSellerName(existing.name, id)) return;
    pendingNames.add(id);
    try {
      const name = await K.fetchSellerName(id, owner.profileUrl) || fromCard;
      if (!name) return;
      await updateSettings(s => {
        const record = s.blockedSellers.find(x => x.id === id);
        if (!record || record.nameSource === 'manual') return;
        if (record.name === name) return;
        record.name = name;
        record.nameSource = 'auto';
      });
    } finally {pendingNames.delete(id);}
  }

  function blockSeller(owner) {
    const id = K.cleanId(owner?.id);
    if (!id) return;
    updateSettings(s => {
      if (!s.blockedSellers.some(x => x.id === id))
        s.blockedSellers.push({id, name: K.cleanSellerName(owner.name, id),
          nameSource: 'auto', profileUrl: K.sellerProfileUrl(id, owner.profileUrl), note: ''});
    }).then(() => resolveBlockedSellerName(owner));
  }

  function actionButton(text, onclick, title='') {
    const el = document.createElement('button');
    el.type='button';el.className='kp-action';el.textContent=text;el.title=title||text;
    el.addEventListener('click', event=>{event.preventDefault();event.stopPropagation();onclick();},true);
    return el;
  }
  function actions(card, owner) {
    let bar = card.querySelector(':scope > [data-kp-ui="card-actions"]');
    if (!owner?.id || isBlocked(owner.id)) {bar?.remove();return;}
    if (!bar) {
      bar=document.createElement('div');bar.dataset.kpUi='card-actions';bar.className='kp-card-actions';
      card.classList.add('kp-card-wrapper');card.appendChild(bar);
    }
    if (!bar.hasChildNodes()) bar.appendChild(actionButton('Скрыть продавца', () => {
      blockSeller(owner);
    },'Добавить продавца в личный чёрный список'));
  }
  function renderCards() {
    const seen=new Set();let resultTotal=0,resultHidden=0;
    for (const link of document.querySelectorAll('a[href*="/item/"]')) {
      const id=idFromLink(link.getAttribute('href')||'');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const card=findCard(link,id);
      if (card === document.body || card === document.documentElement || !card) continue;
      resultTotal++;
      const owner=ownerFromCard(card,id);
      const blocked=settings.enabled && (indexedAds.has(id) || isBlocked(owner?.id));
      const revealed = blocked && showHidden;
      card.classList.toggle('kp-hidden-card',blocked && !showHidden);
      card.classList.toggle('kp-blocked-revealed',revealed);
      let marker = card.querySelector(':scope > [data-kp-ui="blocked-marker"]');
      if (revealed) {
        if (!marker) {
          marker=document.createElement('span');
          marker.dataset.kpUi='blocked-marker';
          marker.className='kp-blocked-marker';
          card.appendChild(marker);
        }
        const seller=sellerIndex.get(owner?.id);
        marker.textContent='⛔ Заблокированный продавец';
        marker.title=seller?.note ? `Личная заметка: ${seller.note}` : 'Объявление продавца из твоего чёрного списка';
      } else marker?.remove();
      if (blocked) resultHidden++;
      if (settings.enabled && owner?.id && !blocked) actions(card,owner);
      else card.querySelector(':scope > [data-kp-ui="card-actions"]')?.remove();
    }
    total=resultTotal;hidden=resultHidden;
  }
  async function refreshIndex(force=false) {
    const ids=settings.enabled?settings.blockedSellers.map(s=>s.id).sort():[];
    const key=ids.join('|');
    if (!force && key===currentIndexKey) return;
    currentIndexKey=key;
    indexedAds=new Set();indexError='';
    const epoch=++indexEpoch;
    if (!ids.length) {indexPending=false; schedule();return;}
    indexPending=true;
    schedule();
    try {
      const reply=await chrome.runtime.sendMessage({type:'KP_FETCH_BLOCKED_ADS',sellers:ids,force});
      if (epoch!==indexEpoch) return;
      if (reply?.ok && Array.isArray(reply.adIds)) {
        indexedAds=new Set(reply.adIds.map(String));
        if (reply.incomplete) indexError=`Не все объявления продавцов удалось проверить (${reply.incomplete}).`;
      } else indexError=reply?.error || 'Не удалось проверить объявления продавцов';
    } catch(error) {if (epoch===indexEpoch) indexError=String(error?.message||error);}
    finally {if (epoch===indexEpoch) {indexPending=false;schedule();}}
  }
  function renderBadge() {
    let badge=document.getElementById('kp-blacklist-status');
    if (!settings.enabled || !settings.blockedSellers.length || (!hidden && !indexError && !indexPending)) {
      badge?.remove();return;
    }
    if (!badge) {
      badge=document.createElement('div');badge.id='kp-blacklist-status';badge.dataset.kpUi='badge';
      document.body.appendChild(badge);
    }
    badge.replaceChildren();
    const label=document.createElement('span');
    label.textContent=indexPending?'Kufar+ · проверяем продавцов…':showHidden ? `Kufar+ · выделено ${hidden}` : `Kufar+ · скрыто ${hidden}`;
    badge.appendChild(label);
    if (indexError) {
      const warning=document.createElement('span');warning.textContent=' ⚠';warning.title=indexError;badge.appendChild(warning);
    }
    if (hidden) {
      const toggle=actionButton(showHidden?'Снова скрыть':'Показать скрытые',()=>{showHidden=!showHidden;schedule();});
      badge.appendChild(toggle);
    }
  }
  function detailOwnerFromDOM() {
    if (detailOwner?.id) return detailOwner;
    const id=idFromLink(location.href);
    if (id && ownerByAd.has(id)) return ownerByAd.get(id);
    // Prefer links in the seller region. Never use a link pointing to unrelated item pages.
    for (const a of document.querySelectorAll('a[href*="/user/"],a[href*="atid="]')) {
      const found=K.sellerIdFromUrl(a.href);
      if (found && (a.textContent||'').length < 160) {
        return {id:found,name:K.cleanSellerName(a.textContent,found),profileUrl:K.sellerProfileUrl(found,a.href)};
      }
    }
    return null;
  }
  function renderPageAction() {
    const profile=location.pathname.match(/^\/user\/([a-z\d:_-]{2,120})(?:\/|$)/i);
    const isItem=!!idFromLink(location.href);
    const owner=profile?{id:profile[1],name:K.findProfileName(document,profile[1]),profileUrl:K.sellerProfileUrl(profile[1],location.href)}:
      isItem?detailOwnerFromDOM():null;
    let panel=document.getElementById('kp-profile-action');
    if (!settings.enabled || !owner?.id) {panel?.remove();return;}
    const blocked=isBlocked(owner.id);
    if (!panel) {panel=document.createElement('div');panel.id='kp-profile-action';panel.dataset.kpUi='action';document.body.appendChild(panel);}
    panel.replaceChildren();
    panel.appendChild(actionButton(blocked?'Разблокировать продавца':'В чёрный список',()=>{
      if (blocked) {
        const name=K.cleanSellerName(owner.name,owner.id) || 'этого продавца';
        if (!window.confirm(`Удалить ${name} из чёрного списка?\n\nЕго объявления снова будут показываться.`)) return;
        updateSettings(s=>{s.blockedSellers=s.blockedSellers.filter(x=>x.id!==owner.id);});
      } else blockSeller(owner);
    }));
  }
  function captureName() {
    const profile=location.pathname.match(/^\/user\/([a-z\d:_-]{2,120})(?:\/|$)/i);
    const owner=profile?{id:profile[1],name:K.findProfileName(document,profile[1])}:detailOwnerFromDOM();
    const id=owner?.id;const name=K.cleanSellerName(owner?.name,id);
    if (!id || !name || pendingNames.has(id)) return;
    const current=sellerIndex.get(id);
    if (!current || current.name===name || current.nameSource==='manual') return;
    pendingNames.add(id);
    updateSettings(s=>{
      const entry=s.blockedSellers.find(x=>x.id===id);
      if (entry && entry.nameSource!=='manual') {entry.name=name;entry.nameSource='auto';}
    }).finally(()=>pendingNames.delete(id));
  }
  function render() {
    clearTimeout(renderTimer);renderTimer=null;
    if (!document.body) return;
    if (urlSeen!==location.href) {
      urlSeen=location.href;lastSSR=null;showHidden=false;
      document.getElementById('kp-profile-action')?.remove();
    }
    indexSSR();captureName();refreshIndex();renderCards();renderPageAction();renderBadge();
  }
  function isOwnMutation(record) {
    const target=record.target;
    if (target.nodeType===1 && target.closest?.('[data-kp-ui]')) return true;
    if (record.addedNodes.length && [...record.addedNodes].every(node=>node.nodeType===1 && node.matches?.('[data-kp-ui]'))) return true;
    if (record.removedNodes.length && [...record.removedNodes].every(node=>node.nodeType===1 && node.matches?.('[data-kp-ui]'))) return true;
    return false;
  }
  async function start() {
    try {applySettings(await K.loadSettings());}catch(error){console.warn('[Kufar+] Unable to load settings',error);}
    render();
    K.watchSettings(next=>{applySettings(next);schedule();});
    chrome.runtime.onMessage.addListener((msg,sender,send)=>{
      if (!['KP_PING','KP_APPLY_NOW'].includes(msg?.type)) return false;
      if (msg.type==='KP_APPLY_NOW') schedule();
      send({ok:true,isList:/^\/l(?:\/|$)/.test(location.pathname),isItem:!!idFromLink(location.href),total,hidden,indexPending,indexError});
      return false;
    });
    const observer=new MutationObserver(records=>{
      if (records.some(r=>!isOwnMutation(r))) schedule();
    });
    observer.observe(document.body,{childList:true,subtree:true});
    window.addEventListener('popstate',schedule);
    window.addEventListener('pageshow',schedule);
    // Next.js may navigate with pushState without a popstate event.
    setInterval(()=>{if (location.href!==urlSeen)schedule();},1200);
  }
  start();
})();
