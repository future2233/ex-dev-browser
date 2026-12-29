(function initExDevDialogRelay(globalScope) {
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

  globalScope.__EX_DEV_ATTACH_DIALOG_RELAY__ = attachDialogRelay;

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime) {
    attachDialogRelay(window, document, chrome.runtime);
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
