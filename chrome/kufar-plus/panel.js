/* Kufar+ v1.8: independently draggable panel and launcher, responsive sizing. */
(() => {
  'use strict';
  if (globalThis.__kpFloatingPanelLoaded) return;
  globalThis.__kpFloatingPanelLoaded = true;

  const SIZE_KEY='kpPanelSize';
  const LAUNCHER_KEY='kpLauncherPosition';
  const PANEL_POSITION_KEY='kpPanelPosition';
  const OPEN_KEY='kpPanelOpen';
  let host,shadow,shell,button,grip,iframe;
  let trustedPanelOrigin = ''; // Recorded while the extension context is alive.
  let isOpen=false;
  let launcherPos=null;
  let panelPos=null;
  let size={width:520,height:660};
  let edge='right';
  const clamp=(v,lo,hi)=>Math.min(Math.max(v,lo),Math.max(lo,hi));
  const maxW=()=>Math.max(150,window.innerWidth-16);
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
  function launcherDefault(){return {x:Math.max(8,window.innerWidth-64),y:Math.min(105,Math.max(8,window.innerHeight-60))};}
  function setLauncher(x,y,persist=false){
    launcherPos={x:Math.round(clamp(x,8,Math.max(8,window.innerWidth-56))),
                 y:Math.round(clamp(y,8,Math.max(8,window.innerHeight-56)))};
    if(button){button.style.left=`${launcherPos.x}px`;button.style.top=`${launcherPos.y}px`;}
    if(persist) save(LAUNCHER_KEY,launcherPos);
    repositionPanel();
  }
  // Panel position is deliberately independent from the K+ launcher position.
  // Initial position follows the launcher; after dragging the panel it stays where left.
  function defaultPanelPosition() {
    const launcher=launcherPos||launcherDefault();
    return {
      x: launcher.x < window.innerWidth/2 ? 8 : Math.max(8,window.innerWidth-size.width-8),
      y: clamp(launcher.y,8,Math.max(8,window.innerHeight-size.height-8))
    };
  }
  function setPanelPosition(x,y,persist=false) {
    panelPos={
      x:Math.round(clamp(x,8,Math.max(8,window.innerWidth-size.width-8))),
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
  function toggle(force){
    if (!runtimeIsAlive()) {
      // Restores fresh scripts on the page without losing extension storage.
      window.location.reload();
      return {ok:false,needsReload:true};
    }
    mount();
    isOpen=typeof force==='boolean'?force:!isOpen;
    shell.hidden=!isOpen;
    button.hidden=isOpen;
    button.setAttribute('aria-expanded',String(isOpen));
    try {sessionStorage.setItem(OPEN_KEY,isOpen?'1':'0');} catch {}
    if(isOpen){
      if(iframe) iframe.style.pointerEvents=''; // Unstick controls after an interrupted drag.
      setSize(size.width,size.height);
      if(!iframe.getAttribute('src')) iframe.src=chrome.runtime.getURL('popup/popup.html?embedded=1');
    }
    return {ok:true,open:isOpen};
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
        z-index:2147483647!important;pointer-events:none!important;color-scheme:light!important;}
      *{box-sizing:border-box;}
      button{cursor:pointer;}
      [hidden]{display:none!important;}
      .kp-launcher{pointer-events:auto;position:fixed;left:0;top:0;display:grid;place-items:center;
        width:48px;height:48px;background:linear-gradient(145deg,#19c781,#048b59);color:white;border:2px solid white;border-radius:14px;
        box-shadow:0 5px 20px #0006;font:800 15px system-ui,sans-serif;touch-action:none;user-select:none;
        -webkit-user-select:none;cursor:grab;transition:background .17s,box-shadow .17s,transform .17s;}
      .kp-launcher:hover{background:#07955f;box-shadow:0 7px 24px #058e5a80;transform:translateY(-2px);}
      .kp-launcher:active{cursor:grabbing;}
      .kp-window{pointer-events:auto;position:fixed;left:auto;right:8px;top:64px;width:520px;height:660px;
        border:1px solid #bddfcb;border-radius:14px;background:#fff;overflow:hidden;display:flex;flex-direction:column;
        box-shadow:0 16px 55px #0006;min-width:0;min-height:0;}
      .kp-topbar{height:38px;min-height:38px;display:flex;align-items:center;justify-content:space-between;
        padding:2px 7px 2px 12px;background:#eaf7ef;border-bottom:1px solid #d1e8d9;
        font:700 12px system-ui,sans-serif;color:#1d5a42;cursor:grab;touch-action:none;
        user-select:none;-webkit-user-select:none;}
      .kp-topbar:active{cursor:grabbing;}
      .kp-topbar:focus-visible{outline:3px solid #11ab71;outline-offset:-3px;}
      .kp-panel-title{display:flex;align-items:center;gap:7px;min-width:0;pointer-events:none;}
      .kp-drag-symbol{font:800 16px system-ui,sans-serif;color:#0ca66d;}
      .kp-collapse{width:28px;height:26px;padding:0;display:grid;place-items:center;background:white;color:#078759;
        border:1px solid #bfe7ce;border-radius:7px;font:700 18px system-ui,sans-serif;}
      iframe{border:0;width:100%;height:100%;display:block;flex:1;min-height:0;background:#f1f7f3;}
      .kp-resize{position:absolute;bottom:0;right:0;width:32px;height:32px;cursor:se-resize;touch-action:none;
        background:linear-gradient(45deg,transparent 52%,#89d6aa 53%,#89d6aa 60%,transparent 61%,transparent 68%,#048a58 69%,#048a58 76%,transparent 77%);
        border-radius:0 0 14px 0;opacity:.9;}
      .kp-resize:focus-visible,.kp-launcher:focus-visible,.kp-collapse:focus-visible{outline:3px solid #11ab71;outline-offset:2px;}
    `;
    shadow.appendChild(style);
    button=document.createElement('button');
    button.className='kp-launcher';button.type='button';button.textContent='K+';
    button.title='Нажми, чтобы открыть. Перетащи, чтобы переместить.';
    button.setAttribute('aria-label','Открыть настройки Kufar+; значок можно перетаскивать');
    let suppressClick=false;
    button.addEventListener('pointerdown',event=>{
      if(event.button!==0) return;
      event.preventDefault();
      const startX=event.clientX,startY=event.clientY;
      const initial={...(launcherPos||launcherDefault())};
      let moved=false;
      button.setPointerCapture(event.pointerId);
      function move(e){
        if(Math.abs(e.clientX-startX)+Math.abs(e.clientY-startY)>7) moved=true;
        if(moved) setLauncher(initial.x+e.clientX-startX,initial.y+e.clientY-startY);
      }
      function finish(){
        button.removeEventListener('pointermove',move);
        button.removeEventListener('pointerup',finish);
        button.removeEventListener('pointercancel',finish);
        if(moved) {suppressClick=true;save(LAUNCHER_KEY,launcherPos);setTimeout(()=>{suppressClick=false;},150);}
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
      const delta={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]}[event.key];
      if(delta){event.preventDefault();setLauncher(launcherPos.x+delta[0],launcherPos.y+delta[1],true);}
    });

    shell=document.createElement('section');shell.className='kp-window';shell.hidden=true;
    shell.setAttribute('role','region');shell.setAttribute('aria-label','Настройки Kufar+');
    const bar=document.createElement('div');bar.className='kp-topbar';
    bar.tabIndex=0;
    bar.title='Перетащи за эту шапку, чтобы переместить окно. Shift+стрелки — переместить с клавиатуры.';
    bar.setAttribute('aria-label','Переместить окно Kufar+: перетащите или используйте стрелки');
    const label=document.createElement('span');label.className='kp-panel-title';
    const dragSymbol=document.createElement('span');dragSymbol.className='kp-drag-symbol';dragSymbol.textContent='⠿';
    const titleText=document.createElement('span');titleText.textContent='Kufar+ · настройки';
    label.append(dragSymbol,titleText);
    const collapse=document.createElement('button');
    collapse.type='button';collapse.className='kp-collapse';collapse.textContent='−';
    collapse.title='Свернуть до K+';collapse.setAttribute('aria-label','Свернуть настройки');
    collapse.addEventListener('click',()=>toggle(false));
    bar.append(label,collapse);
    bar.addEventListener('pointerdown',event=>{
      if(event.button!==0 || event.target.closest('button')) return;
      event.preventDefault();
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
    iframe.src=chrome.runtime.getURL('popup/popup.html?embedded=1');
    trustedPanelOrigin = new URL(iframe.src).origin;
    grip=document.createElement('div');grip.className='kp-resize';grip.tabIndex=0;
    grip.setAttribute('role','separator');grip.setAttribute('aria-label','Изменить размер панели Kufar+');
    grip.title='Измени размер перетаскиванием уголка';
    grip.addEventListener('pointerdown',event=>{
      if(event.button!==0) return;
      event.preventDefault();grip.setPointerCapture(event.pointerId);
      iframe.style.pointerEvents='none';
      const startX=event.clientX,startY=event.clientY,initial={...size};
      const move=e=>setSize(initial.width+e.clientX-startX,initial.height+e.clientY-startY);
      const finish=()=>{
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
    setLauncher((launcherPos||launcherDefault()).x,(launcherPos||launcherDefault()).y);
    setSize(size.width,size.height);
  }
  window.addEventListener('message',event=>{
    if(event.source!==iframe?.contentWindow || event.origin!==trustedPanelOrigin) return;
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
  window.addEventListener('resize',()=>{
    setLauncher((launcherPos||launcherDefault()).x,(launcherPos||launcherDefault()).y);
    setSize(size.width,size.height);
  });
  // Reattach after SPA root swaps without losing the iframe's form state.
  const rootObserver=new MutationObserver(()=>{if(host && !host.isConnected && document.documentElement) mount();});
  rootObserver.observe(document,{childList:true});
  mount();
  chrome.storage.local.get([SIZE_KEY,LAUNCHER_KEY,PANEL_POSITION_KEY],result=>{
    if(chrome.runtime.lastError) return;
    const s=result?.[SIZE_KEY],pos=result?.[LAUNCHER_KEY];
    if(s && Number.isFinite(s.width) && Number.isFinite(s.height)) setSize(s.width,s.height);
    if(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) setLauncher(pos.x,pos.y);
    const panel=result?.[PANEL_POSITION_KEY];
    if(panel && Number.isFinite(panel.x) && Number.isFinite(panel.y)) setPanelPosition(panel.x,panel.y);
  });
  try{if(sessionStorage.getItem(OPEN_KEY)==='1') toggle(true);}catch{}
})();
