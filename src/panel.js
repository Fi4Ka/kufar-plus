/* Kufar+ v2.5: magnetic edge tab, live hidden counter, draggable & resizable panel. */
(() => {
  'use strict';
  if (globalThis.__kpFloatingPanelLoaded) return;
  globalThis.__kpFloatingPanelLoaded = true;

  const SIZE_KEY='kpPanelSize';
  const LAUNCHER_KEY='kpLauncherPosition';
  const PANEL_POSITION_KEY='kpPanelPosition';
  const OPEN_KEY='kpPanelOpen';
  const SETTINGS_KEY='settings';
  const TAB_W=44, TAB_H=76;
  const systemDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  let host,shadow,shell,button,badge,grip,iframe,titleText,headerCounter;
  let trustedPanelOrigin = ''; // Recorded while the extension context is alive.
  let isOpen=false;
  let hydrated=false;
  let panelTheme='light';
  let tab={edge:'right',y:105};
  let panelPos=null;
  let size={width:520,height:660};
  let stats=globalThis.__kpLastStats||null;
  const clamp=(v,lo,hi)=>Math.min(Math.max(v,lo),Math.max(lo,hi));
  const vpW=()=>document.documentElement?.clientWidth||window.innerWidth;
  const maxW=()=>Math.max(150,vpW()-16);
  const maxH=()=>Math.max(160,window.innerHeight-16);

  function save(key,value) {
    try {chrome.storage.local.set({[key]:value},()=>{
      if(chrome.runtime.lastError) console.warn('[Kufar+] Could not save UI position:',chrome.runtime.lastError.message);
    });} catch(error) {console.warn('[Kufar+] Could not save UI position:',error);}
  }
  function setSize(w,h,persist=false) {
    size={width:Math.round(clamp(w,Math.min(300,maxW()),maxW())),
          height:Math.round(clamp(h,Math.min(280,maxH()),maxH()))};
    if(shell) {shell.style.width=`${size.width}px`;shell.style.height=`${size.height}px`;repositionPanel();}
    if(persist) save(SIZE_KEY,size);
  }
  // Edge tab: glued to the left or right screen edge, moves only vertically.
  function tabTop(y){return Math.round(clamp(y,8,window.innerHeight-TAB_H-8));}
  function layoutTab(dragX){
    tab.y=tabTop(tab.y);
    if(!button) return;
    const width=vpW();
    const left=typeof dragX==='number'?clamp(dragX,0,width-TAB_W):(tab.edge==='left'?0:width-TAB_W);
    button.style.left=`${left}px`;
    button.style.top=`${tab.y}px`;
    button.dataset.edge=tab.edge;
  }
  function setTab(edge,y,persist=false){
    tab={edge:edge==='left'?'left':'right',y:tabTop(y)};
    layoutTab();
    if(persist) save(LAUNCHER_KEY,tab);
    repositionPanel();
  }
  function defaultPanelPosition() {
    const width=vpW();
    return {
      x: tab.edge==='left' ? TAB_W+4 : Math.max(8,width-size.width-TAB_W-4),
      y: clamp(tab.y,8,Math.max(8,window.innerHeight-size.height-8))
    };
  }
  function setPanelPosition(x,y,persist=false) {
    const width=vpW();
    panelPos={
      x:Math.round(clamp(x,8,Math.max(8,width-size.width-8))),
      y:Math.round(clamp(y,8,Math.max(8,window.innerHeight-size.height-8)))
    };
    if(shell) {
      shell.style.left=`${panelPos.x}px`;
      shell.style.top=`${panelPos.y}px`;
      shell.style.right='auto';
    }
    if(persist) save(PANEL_POSITION_KEY,panelPos);
  }
  function repositionPanel(){
    if(!shell) return;
    const pos=panelPos||defaultPanelPosition();
    setPanelPosition(pos.x,pos.y);
  }
  function runtimeIsAlive() {
    try {
      // After Chrome reloads an unpacked extension, content scripts in an
      // already open Kufar tab may still exist but their runtime is invalid.
      return Boolean(chrome.runtime.id && chrome.runtime.getURL('manifest.json'));
    } catch { return false; }
  }
  function updateTabVisibility(){
    if(button) button.hidden=!hydrated||isOpen;
  }
  function toggle(force){
    if (!runtimeIsAlive()) {
      // Restores fresh scripts on the page without losing extension storage.
      window.location.reload();
      return {ok:false,needsReload:true};
    }
    mount();
    isOpen=typeof force==='boolean'?force:!isOpen;
    shell.hidden=!isOpen;
    updateTabVisibility();
    button.setAttribute('aria-expanded',String(isOpen));
    try {sessionStorage.setItem(OPEN_KEY,isOpen?'1':'0');} catch {}
    if(isOpen){
      if(iframe) iframe.style.pointerEvents=''; // Unstick controls after an interrupted drag.
      setSize(size.width,size.height);
      if(!iframe.getAttribute('src')) setIframeSrc();
    }
    return {ok:true,open:isOpen};
  }

  // ---- live counter ----
  function hiddenCount(){return Number(stats?.hiddenOnPage)||0;}
  function renderCounter(){
    const n=hiddenCount();
    if(badge){
      badge.textContent=n>99?'99+':String(n);
      badge.hidden=n<=0;
    }
    if(button) button.title=n>0
      ?`Скрыто на странице: ${n}. Нажми, чтобы открыть. Перетащи, чтобы переместить.`
      :'Нажми, чтобы открыть. Перетащи, чтобы переместить.';
    if(titleText) titleText.textContent='Kufar+ · настройки';
    if(headerCounter) headerCounter.textContent=`Скрыто: ${n}`;
  }
  function applyShellTheme(rawTheme){
    if(['light','dark','system'].includes(rawTheme)) panelTheme=rawTheme;
    const wantsDark = panelTheme==='dark' || (panelTheme==='system' && Boolean(systemDark?.matches));
    if(shell) shell.classList.toggle('kp-dark',wantsDark);
    if(button) button.classList.toggle('kp-dark',wantsDark);
    if(host?.style) host.style.colorScheme = wantsDark ? 'dark' : 'light';
  }
  function applyStats(detail){
    if(!detail||typeof detail!=='object') return;
    stats=detail;
    if(['light','dark','system'].includes(detail.settings?.siteTheme)) {
      applyShellTheme(detail.settings.siteTheme);
    }
    renderCounter();
  }

  function setIframeSrc() {
    if (!iframe) return;
    const url = chrome.runtime.getURL(`popup/popup.html?embedded=1&parentOrigin=${encodeURIComponent(location.origin)}`);
    iframe.src = url;
    try { trustedPanelOrigin = new URL(url).origin; } catch { trustedPanelOrigin = ''; }
  }

  function mount(){
    if(host){
      if(!host.isConnected && document.documentElement) document.documentElement.appendChild(host);
      return;
    }
    // When a user updates an extension without refreshing the Kufar tab,
    // the old floating UI can survive as a DOM node even though its scripts
    // cannot communicate with Chrome. A freshly injected panel must replace
    // that node, not stack a second invisible overlay on top of it.
    const previousHost = document.getElementById('kp-floating-panel-host');
    if (previousHost) previousHost.remove();
    host=document.createElement('div');
    host.id='kp-floating-panel-host';
    host.dataset.kpUi='panel';host.dataset.kpPreserveColors='';
    shadow=host.attachShadow({mode:'closed'});
    const style=document.createElement('style');
    style.textContent=`
      :host{all:initial;position:fixed!important;inset:0!important;width:0!important;height:0!important;
        z-index:2147483647!important;pointer-events:none!important;}
      *{box-sizing:border-box;}
      button{cursor:pointer;}
      [hidden]{display:none!important;}
      .kp-launcher{pointer-events:auto;position:fixed;left:0;top:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;
        width:${TAB_W}px;height:${TAB_H}px;padding:0;background:linear-gradient(160deg,#19c781,#048b59);color:white;border:0;
        border-radius:14px 0 0 14px;box-shadow:-2px 3px 14px #0005;font:800 15px system-ui,sans-serif;touch-action:none;user-select:none;
        -webkit-user-select:none;cursor:grab;transition:background .17s,box-shadow .17s,width .17s;}
      .kp-launcher[data-edge="left"]{border-radius:0 14px 14px 0;box-shadow:2px 3px 14px #0005;}
      .kp-launcher:hover{background:#07955f;}
      .kp-launcher:active{cursor:grabbing;}
      .kp-launcher-mark{line-height:1;}
      .kp-launcher-count{min-width:24px;padding:1px 6px;border-radius:99px;background:#fff;color:#067a4e;font:800 11px/1.3 system-ui,sans-serif;text-align:center;}
      .kp-window{pointer-events:auto;position:fixed;left:auto;right:8px;top:64px;width:520px;height:660px;
        border:1px solid #bddfcb;border-radius:14px;background:#fff;overflow:hidden;display:flex;flex-direction:column;
        box-shadow:0 16px 55px #0006;min-width:0;min-height:0;}
      .kp-topbar{height:38px;min-height:38px;display:flex;align-items:center;justify-content:space-between;gap:8px;
        padding:2px 7px 2px 12px;background:#eaf7ef;border-bottom:1px solid #d1e8d9;
        font:700 12px system-ui,sans-serif;color:#1d5a42;cursor:grab;touch-action:none;
        user-select:none;-webkit-user-select:none;}
      .kp-topbar:active{cursor:grabbing;}
      .kp-topbar:focus-visible{outline:3px solid #11ab71;outline-offset:-3px;}
      .kp-panel-title{display:flex;align-items:center;gap:7px;min-width:0;overflow:hidden;pointer-events:none;}
      .kp-panel-title-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .kp-drag-symbol{flex-shrink:0;font:800 16px system-ui,sans-serif;color:#0ca66d;}
      .kp-header-count{flex-shrink:0;padding:2px 8px;border-radius:99px;background:#fff;border:1px solid #bfe4cf;color:#08764d;font:700 11px/1.3 system-ui,sans-serif;white-space:nowrap;}
      .kp-topbar-actions{display:inline-flex;align-items:center;gap:6px;flex-shrink:0;}
      .kp-ms-launch{height:26px;padding:0 8px;display:inline-flex;align-items:center;gap:4px;background:white;color:#078759;
        border:1px solid #bfe7ce;border-radius:7px;font:700 11px/1 system-ui,sans-serif;white-space:nowrap;}
      .kp-ms-launch:hover{background:#dff6ea;border-color:#89d6aa;}
      .kp-collapse{width:28px;height:26px;padding:0;display:grid;place-items:center;background:white;color:#078759;
        border:1px solid #bfe7ce;border-radius:7px;font:700 18px system-ui,sans-serif;}
      iframe{border:0;width:100%;height:100%;display:block;flex:1;min-height:0;background:#f1f7f3;}
      .kp-window.kp-dark{border-color:#34434d;background:#1c2229;box-shadow:0 18px 58px #000a;}
      .kp-window.kp-dark .kp-topbar{background:#232b34;border-bottom-color:#34434d;color:#c7efe0;}
      .kp-window.kp-dark .kp-drag-symbol{color:#22cf8e;}
      .kp-window.kp-dark .kp-header-count{background:#1a2129;border-color:#355449;color:#8ee4bf;}
      .kp-window.kp-dark .kp-ms-launch,
      .kp-window.kp-dark .kp-collapse{background:#2d3b37;border-color:#3b574d;color:#8ee4bf;}
      .kp-window.kp-dark .kp-ms-launch:hover,
      .kp-window.kp-dark .kp-collapse:hover{background:#364a44;}
      .kp-window.kp-dark iframe{background:#1c2229;color-scheme:dark;}
      .kp-launcher.kp-dark .kp-launcher-count{background:#1c2229;color:#8ee4bf;}
      .kp-resize{position:absolute;bottom:0;right:0;width:32px;height:32px;cursor:se-resize;touch-action:none;
        background:linear-gradient(45deg,transparent 52%,#89d6aa 53%,#89d6aa 60%,transparent 61%,transparent 68%,#048a58 69%,#048a58 76%,transparent 77%);
        border-radius:0 0 14px 0;opacity:.9;}
      .kp-resize:focus-visible,.kp-launcher:focus-visible,.kp-ms-launch:focus-visible,.kp-collapse:focus-visible{outline:3px solid #11ab71;outline-offset:2px;}
    `;
    shadow.appendChild(style);
    button=document.createElement('button');
    button.className='kp-launcher';button.type='button';button.hidden=true;
    const mark=document.createElement('span');mark.className='kp-launcher-mark';mark.textContent='K+';
    badge=document.createElement('span');badge.className='kp-launcher-count';badge.hidden=true;
    button.append(mark,badge);
    button.title='Нажми, чтобы открыть. Перетащи, чтобы переместить.';
    button.setAttribute('aria-label','Открыть настройки Kufar+; язычок можно перетаскивать');
    let suppressClick=false;
    button.addEventListener('pointerdown',event=>{
      if(event.button!==0) return;
      event.preventDefault();
      const startX=event.clientX,startY=event.clientY;
      const initialY=tab.y;
      const initialLeft=button.getBoundingClientRect().left;
      let moved=false;
      button.setPointerCapture(event.pointerId);
      function move(e){
        if(Math.abs(e.clientX-startX)+Math.abs(e.clientY-startY)>7) moved=true;
        if(!moved) return;
        tab.y=initialY+e.clientY-startY;
        layoutTab(initialLeft+e.clientX-startX);
      }
      function finish(){
        button.removeEventListener('pointermove',move);
        button.removeEventListener('pointerup',finish);
        button.removeEventListener('pointercancel',finish);
        if(moved) {
          // Magnet: snap to the nearest screen edge.
          const centerX=button.getBoundingClientRect().left+TAB_W/2;
          setTab(centerX<vpW()/2?'left':'right',tab.y,true);
          suppressClick=true;setTimeout(()=>{suppressClick=false;},150);
        }
      }
      button.addEventListener('pointermove',move);
      button.addEventListener('pointerup',finish);
      button.addEventListener('pointercancel',finish);
    });
    button.addEventListener('click',()=>{
      if(suppressClick){suppressClick=false;return;}
      try{toggle(true);}catch(error){
        console.warn('[Kufar+] Panel stale after extension reload',error);
        if (/context invalid|extension context/i.test(String(error?.message||error))) location.reload();
      }
    });
    button.addEventListener('keydown',event=>{
      const step=event.shiftKey?40:15;
      if(event.key==='ArrowUp'){event.preventDefault();setTab(tab.edge,tab.y-step,true);}
      else if(event.key==='ArrowDown'){event.preventDefault();setTab(tab.edge,tab.y+step,true);}
      else if(event.key==='ArrowLeft'){event.preventDefault();setTab('left',tab.y,true);}
      else if(event.key==='ArrowRight'){event.preventDefault();setTab('right',tab.y,true);}
    });

    shell=document.createElement('section');shell.className='kp-window';shell.hidden=true;
    shell.setAttribute('role','region');shell.setAttribute('aria-label','Настройки Kufar+');
    const bar=document.createElement('div');bar.className='kp-topbar';
    bar.tabIndex=0;
    bar.title='Перетащи за эту шапку, чтобы переместить окно. Shift+стрелки — переместить с клавиатуры.';
    bar.setAttribute('aria-label','Переместить окно Kufar+: перетащите или используйте стрелки');
    const label=document.createElement('span');label.className='kp-panel-title';
    const dragSymbol=document.createElement('span');dragSymbol.className='kp-drag-symbol';dragSymbol.textContent='⠿';
    titleText=document.createElement('span');titleText.className='kp-panel-title-text';titleText.textContent='Kufar+ · настройки';
    headerCounter=document.createElement('span');headerCounter.className='kp-header-count';headerCounter.textContent='Скрыто: 0';
    label.append(dragSymbol,titleText,headerCounter);
    const topActions=document.createElement('div');topActions.className='kp-topbar-actions';
    const msBtn=document.createElement('button');
    msBtn.id='kp-panel-multisearch';msBtn.type='button';msBtn.className='kp-ms-launch';
    msBtn.textContent='⚡ Мультипоиск';
    msBtn.title='Открыть Мультипоиск Kufar+';msBtn.setAttribute('aria-label','Открыть Мультипоиск');
    msBtn.addEventListener('click',()=>{
      try{
        chrome.runtime.sendMessage({type:'KP_OPEN_MULTISEARCH'}).catch?.(()=>{});
      }catch(error){
        console.warn('[Kufar+] Could not open multisearch',error);
        if (/context invalid|extension context/i.test(String(error?.message||error))) location.reload();
      }
    });
    const collapse=document.createElement('button');
    collapse.type='button';collapse.className='kp-collapse';collapse.textContent='−';
    collapse.title='Свернуть до язычка';collapse.setAttribute('aria-label','Свернуть настройки');
    collapse.addEventListener('click',()=>toggle(false));
    topActions.append(msBtn,collapse);
    bar.append(label,topActions);
    bar.addEventListener('pointerdown',event=>{
      if(event.button!==0 || event.target.closest('button')) return;
      event.preventDefault();
      draggingOrResizing=true;
      const initial={...(panelPos||defaultPanelPosition())};
      const startX=event.clientX,startY=event.clientY;
      let moved=false;
      bar.setPointerCapture(event.pointerId);
      // Suppress iframe interaction while dragging: otherwise entering the iframe
      // can cause loss of drag events in some Gecko/Chromium versions.
      iframe.style.pointerEvents='none';
      const move=e=>{
        if(Math.abs(e.clientX-startX)+Math.abs(e.clientY-startY)>3) moved=true;
        if(moved) setPanelPosition(initial.x+e.clientX-startX,initial.y+e.clientY-startY);
      };
      const finish=()=>{
        draggingOrResizing=false;
        lastInteractionEndAt=Date.now();
        bar.removeEventListener('lostpointercapture',finish);
        window.removeEventListener('blur',finish);
        bar.removeEventListener('pointermove',move);
        bar.removeEventListener('pointerup',finish);
        bar.removeEventListener('pointercancel',finish);
        iframe.style.pointerEvents='';
        if(moved) save(PANEL_POSITION_KEY,panelPos);
      };
      bar.addEventListener('pointermove',move);
      bar.addEventListener('lostpointercapture',finish,{once:true});
      window.addEventListener('blur',finish,{once:true});
      bar.addEventListener('pointerup',finish);
      bar.addEventListener('pointercancel',finish);
    });
    bar.addEventListener('keydown',event=>{
      const step=event.shiftKey?40:15;
      const delta={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]}[event.key];
      if(delta && event.target===bar){
        event.preventDefault();
        const pos=panelPos||defaultPanelPosition();
        setPanelPosition(pos.x+delta[0],pos.y+delta[1],true);
      }
    });
    iframe=document.createElement('iframe');iframe.title='Kufar+ — чёрный список и тема';
    setIframeSrc();
    grip=document.createElement('div');grip.className='kp-resize';grip.tabIndex=0;
    grip.setAttribute('role','separator');grip.setAttribute('aria-label','Изменить размер панели Kufar+');
    grip.title='Измени размер перетаскиванием уголка';
    grip.addEventListener('pointerdown',event=>{
      if(event.button!==0) return;
      event.preventDefault();grip.setPointerCapture(event.pointerId);
      draggingOrResizing=true;
      iframe.style.pointerEvents='none';
      const startX=event.clientX,startY=event.clientY,initial={...size};
      const move=e=>setSize(initial.width+e.clientX-startX,initial.height+e.clientY-startY);
      const finish=()=>{
        draggingOrResizing=false;
        lastInteractionEndAt=Date.now();
        grip.removeEventListener('lostpointercapture',finish);
        window.removeEventListener('blur',finish);
        grip.removeEventListener('pointermove',move);grip.removeEventListener('pointerup',finish);
        grip.removeEventListener('pointercancel',finish);
        iframe.style.pointerEvents='';save(SIZE_KEY,size);
      };
      grip.addEventListener('pointermove',move);
      grip.addEventListener('lostpointercapture',finish,{once:true});
      window.addEventListener('blur',finish,{once:true});
      grip.addEventListener('pointerup',finish);
      grip.addEventListener('pointercancel',finish);
    });
    grip.addEventListener('keydown',event=>{
      const step=event.shiftKey?50:20;
      const delta={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]}[event.key];
      if(delta){event.preventDefault();setSize(size.width+delta[0],size.height+delta[1],true);}
    });
    shell.append(bar,iframe,grip);shadow.append(button,shell);
    if(document.documentElement) document.documentElement.appendChild(host);
    layoutTab();
    setSize(size.width,size.height);
    renderCounter();
    applyShellTheme(panelTheme);
    updateTabVisibility();
  }
  let draggingOrResizing = false;
  let lastInteractionEndAt = 0;
  const outsideClickEvent = typeof PointerEvent === 'function' ? 'pointerdown' : 'mousedown';
  document.addEventListener(outsideClickEvent, event => {
    if (!isOpen || !host || draggingOrResizing) return;
    if (Date.now() - lastInteractionEndAt < 150) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    if (path.includes(host) || event.target === host || host.contains?.(event.target)) return;
    toggle(false);
  }, true);

  window.addEventListener('message',event=>{
    let extId='';
    try { extId = chrome.runtime?.id || ''; } catch {}
    const validOrigin = event.origin===trustedPanelOrigin
      || Boolean(extId && (event.origin===`chrome-extension://${extId}` || event.origin===`moz-extension://${extId}`));
    if(event.source!==iframe?.contentWindow || !validOrigin) return;
    if(event.data?.type==='KP_PANEL_RELOAD_PAGE') {
      // This still works when chrome.runtime is invalid after a hot reload.
      window.location.reload();
      return;
    }
    if(event.data?.type==='KP_PANEL_COLLAPSE') toggle(false);
  });
  chrome.runtime.onMessage.addListener((message,sender,send)=>{
    if(message?.type!=='KP_PANEL_TOGGLE') return false;
    const result = toggle();
    send(result);
    return false;
  });
  window.addEventListener('kp:stats-updated',event=>applyStats(event.detail));
  if(systemDark?.addEventListener) systemDark.addEventListener('change',()=>applyShellTheme(panelTheme));
  else if(systemDark?.addListener) systemDark.addListener(()=>applyShellTheme(panelTheme));
  chrome.storage?.onChanged?.addListener?.((changes,area)=>{
    if(area==='local'&&changes?.[SETTINGS_KEY]?.newValue?.siteTheme) {
      applyShellTheme(changes[SETTINGS_KEY].newValue.siteTheme);
    }
  });
  window.addEventListener('resize',()=>{
    layoutTab();
    setSize(size.width,size.height);
  });
  // Reattach after SPA root swaps without losing the iframe's form state.
  const rootObserver=new MutationObserver(()=>{if(host && !host.isConnected && document.documentElement) mount();});
  rootObserver.observe(document,{childList:true});
  mount();
  if(stats) applyStats(stats);
  // Hydrate saved position BEFORE the tab becomes visible: no jump on load.
  try {
    chrome.storage.local.get([SIZE_KEY,LAUNCHER_KEY,PANEL_POSITION_KEY,SETTINGS_KEY],result=>{
      try{
        if(!chrome.runtime.lastError){
          const s=result?.[SIZE_KEY],pos=result?.[LAUNCHER_KEY];
          if(s && Number.isFinite(s.width) && Number.isFinite(s.height)) setSize(s.width,s.height);
          if(pos && Number.isFinite(pos.y)){
            const edge=pos.edge==='left'||pos.edge==='right'?pos.edge
              :(Number.isFinite(pos.x)&&pos.x<vpW()/2?'left':'right'); // legacy {x,y}
            setTab(edge,pos.y);
          }
          const panel=result?.[PANEL_POSITION_KEY];
          if(panel && Number.isFinite(panel.x) && Number.isFinite(panel.y)) setPanelPosition(panel.x,panel.y);
          if(['light','dark','system'].includes(result?.[SETTINGS_KEY]?.siteTheme)) {
            applyShellTheme(result[SETTINGS_KEY].siteTheme);
          }
        }
      } finally {
        hydrated=true;
        updateTabVisibility();
      }
    });
  } catch {
    hydrated=true;
    updateTabVisibility();
  }
  try{if(sessionStorage.getItem(OPEN_KEY)==='1') toggle(true);}catch{}
})();
