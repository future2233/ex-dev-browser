(function initExDevPageHookLoader(globalScope) {
  function injectPageHook(win, doc, runtimeApi) {
    if (!win || !doc || !runtimeApi || typeof runtimeApi.getURL !== 'function') {
      return false;
    }
    if (win.__EX_DEV_PAGE_HOOK_INJECTED__) {
      return true;
    }

    const mount = doc.head || doc.documentElement;
    if (!mount || typeof doc.createElement !== 'function') {
      return false;
    }

    win.__EX_DEV_PAGE_HOOK_INJECTED__ = true;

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

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime) {
    injectPageHook(window, document, chrome.runtime);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
