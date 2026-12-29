(function initExDevPageHookLoader(globalScope) {
  // Compact synchronous MAIN-world dialog guard injected inline BEFORE external page-hook.js loads.
  // Eliminates MV2 async <script src> race conditions when legacy ASP.NET/WebForms pages execute
  // inline <script>confirm(...)</script> at the very top of a POST re-render response.
  const EARLY_DIALOG_GUARD_SOURCE = `(function(){
try{
  var w=window,d=document;
  var OK=Symbol.for('ex-dev.dialogOriginals.v1');
  var HK=Symbol.for('ex-dev.pageHook.v1');
  if(w[HK]||w[OK])return;
  var PK='__ex_dev_dialog_policy_v1__',HISTK='__ex_dev_dialog_history_v1__';
  var orig={
    alert:typeof w.alert==='function'?w.alert.bind(w):null,
    confirm:typeof w.confirm==='function'?w.confirm.bind(w):null,
    prompt:typeof w.prompt==='function'?w.prompt.bind(w):null
  };
  try{Object.defineProperty(w,OK,{value:orig,enumerable:false,configurable:false,writable:false});}catch(_){w[OK]=orig;}
  var seq=0,fid=Date.now().toString(36)+'_e'+Math.random().toString(36).slice(2,6);
  function readPolicy(){
    try{
      var raw=w.sessionStorage&&w.sessionStorage.getItem(PK);
      if(!raw)return null;
      var p=JSON.parse(raw);
      if(!p||!p.enabled)return null;
      if(p.expiresAt&&Date.now()>p.expiresAt){try{w.sessionStorage.removeItem(PK);}catch(_){}return null;}
      return p;
    }catch(_){return null;}
  }
  function evalPolicy(type,msg){
    var p=readPolicy();
    if(!p)return {action:'passthrough',promptText:undefined,matchedRuleId:null};
    var rules=Array.isArray(p.rules)?p.rules:[];
    for(var i=0;i<rules.length;i++){
      var r=rules[i];if(!r)continue;
      if(r.type&&r.type!=='any'&&r.type!==type)continue;
      if(r.match&&msg.toLowerCase().indexOf(String(r.match).toLowerCase())===-1)continue;
      if(r.regex){try{if(!(new RegExp(r.regex,'i')).test(msg))continue;}catch(_){continue;}}
      if(r.once){try{var nr=rules.slice();nr.splice(i,1);p.rules=nr;w.sessionStorage.setItem(PK,JSON.stringify(p));}catch(_){}}
      return {action:r.action||p.defaultAction||'dismiss',promptText:r.promptText!==undefined?r.promptText:p.defaultPromptText,matchedRuleId:r.id||('rule_'+(i+1))};
    }
    return {action:p.defaultAction||'dismiss',promptText:p.defaultPromptText,matchedRuleId:null};
  }
  function record(entry){
    seq++;
    entry.id=seq;entry.eventId=fid+'_'+seq;entry.ts=Date.now();entry.url=(w.location&&w.location.href)||'';
    try{
      var raw=w.sessionStorage&&w.sessionStorage.getItem(HISTK);
      var arr=raw?JSON.parse(raw):[];if(!Array.isArray(arr))arr=[];
      arr.push(entry);if(arr.length>50)arr=arr.slice(arr.length-50);
      w.sessionStorage.setItem(HISTK,JSON.stringify(arr));
    }catch(_){}
    try{if(d&&w.CustomEvent){d.dispatchEvent(new w.CustomEvent('__ex_dev_dialog_event__',{detail:JSON.stringify(entry)}));}}catch(_){}
  }
  if(orig.alert){try{w.alert=function(m){var s=m===undefined?'':String(m),dec=evalPolicy('alert',s);if(dec.action!=='passthrough'){record({type:'alert',message:s.slice(0,2000),intercepted:true,action:dec.action,returnValue:null,matchedRuleId:dec.matchedRuleId});return undefined;}var r=orig.alert(m);record({type:'alert',message:s.slice(0,2000),intercepted:false,action:'passthrough',returnValue:null,matchedRuleId:dec.matchedRuleId});return r;};}catch(_){}}
  if(orig.confirm){try{w.confirm=function(m){var s=m===undefined?'':String(m),dec=evalPolicy('confirm',s);if(dec.action!=='passthrough'){var ret=dec.action==='accept';record({type:'confirm',message:s.slice(0,2000),intercepted:true,action:dec.action,returnValue:ret,matchedRuleId:dec.matchedRuleId});return ret;}var r=Boolean(orig.confirm(m));record({type:'confirm',message:s.slice(0,2000),intercepted:false,action:r?'accept':'dismiss',returnValue:r,matchedRuleId:dec.matchedRuleId});return r;};}catch(_){}}
  if(orig.prompt){try{w.prompt=function(m,dv){var s=m===undefined?'':String(m),ds=dv===undefined?'':String(dv),dec=evalPolicy('prompt',s);if(dec.action!=='passthrough'){var ret=dec.action==='accept'?(dec.promptText!==undefined&&dec.promptText!==''?String(dec.promptText):ds):null;record({type:'prompt',message:s.slice(0,2000),defaultValue:ds.slice(0,1000),intercepted:true,action:dec.action,returnValue:ret,matchedRuleId:dec.matchedRuleId});return ret;}var r=orig.prompt(m,dv);record({type:'prompt',message:s.slice(0,2000),defaultValue:ds.slice(0,1000),intercepted:false,action:r===null?'dismiss':'accept',returnValue:r,matchedRuleId:dec.matchedRuleId});return r;};}catch(_){}}
}catch(_){}
})();`;

  function attachDialogRelay(win, doc, runtimeApi) {
    if (!win || !doc || !runtimeApi || typeof runtimeApi.sendMessage !== 'function') {
      return false;
    }
    if (win.__EX_DEV_DIALOG_RELAY_ATTACHED__) {
      return true;
    }
    win.__EX_DEV_DIALOG_RELAY_ATTACHED__ = true;

    const targetNode = doc || win;
    targetNode.addEventListener('__ex_dev_dialog_event__', (ev) => {
      try {
        let entry = ev && ev.detail;
        if (typeof entry === 'string') {
          entry = JSON.parse(entry);
        }
        if (!entry || typeof entry !== 'object') return;
        const maybePromise = runtimeApi.sendMessage({
          __exDevDialogEvent: true,
          entry
        });
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(() => {});
        }
      } catch {
        // ignore closed runtime / malformed event
      }
    });
    return true;
  }

  function injectPageHook(win, doc, runtimeApi) {
    if (!win || !doc || !runtimeApi || typeof runtimeApi.getURL !== 'function') {
      return false;
    }

    attachDialogRelay(win, doc, runtimeApi);

    if (win.__EX_DEV_PAGE_HOOK_INJECTED__) {
      return true;
    }

    const mount = doc.head || doc.documentElement;
    if (!mount || typeof doc.createElement !== 'function') {
      return false;
    }

    win.__EX_DEV_PAGE_HOOK_INJECTED__ = true;

    // 1. Synchronous inline early dialog guard (executes immediately during appendChild before page scripts)
    try {
      const early = doc.createElement('script');
      early.setAttribute('data-ex-dev-dialog-early', '1');
      early.textContent = EARLY_DIALOG_GUARD_SOURCE;
      mount.appendChild(early);
      if (early.parentNode) {
        early.parentNode.removeChild(early);
      }
    } catch {
      // Harmless if CSP blocks inline script; external page-hook.js below still installs full dialog hook
    }

    // 2. Full MAIN-world page-hook.js (console, fetch/XHR, CSP, full dialog bridge)
    try {
      const script = doc.createElement('script');
      script.src = runtimeApi.getURL('page-hook.js');
      script.async = false;
      script.setAttribute('data-ex-dev-page-hook', '1');
      const cleanup = () => {
        if (script.parentNode) {
          script.parentNode.removeChild(script);
        }
      };
      script.addEventListener('load', cleanup, { once: true });
      script.addEventListener('error', cleanup, { once: true });
      mount.appendChild(script);
      return true;
    } catch {
      win.__EX_DEV_PAGE_HOOK_INJECTED__ = false;
      return false;
    }
  }

  globalScope.__EX_DEV_INJECT_PAGE_HOOK__ = injectPageHook;
  globalScope.__EX_DEV_EARLY_DIALOG_GUARD_SOURCE__ = EARLY_DIALOG_GUARD_SOURCE;

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime) {
    injectPageHook(window, document, chrome.runtime);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
