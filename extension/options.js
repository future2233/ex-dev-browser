const IS_MV2 = Number(chrome.runtime?.getManifest?.().manifest_version || 3) === 2;

function sendRuntimeMessage(payload) {
  if (!IS_MV2) {
    return chrome.runtime.sendMessage(payload);
  }
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(payload, (res) => {
        const lastErr = chrome.runtime && chrome.runtime.lastError;
        if (lastErr) reject(new Error(lastErr.message || String(lastErr)));
        else resolve(res);
      });
    } catch (err) {
      reject(err);
    }
  });
}

const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const enabledToggle = document.getElementById('enabledToggle');
const hostInput = document.getElementById('hostInput');
const portInput = document.getElementById('portInput');
const tokenInput = document.getElementById('tokenInput');
const saveBtn = document.getElementById('saveBtn');
const reconnectBtn = document.getElementById('reconnectBtn');
const resetBtn = document.getElementById('resetBtn');
const clearLogsBtn = document.getElementById('clearLogsBtn');
const feedback = document.getElementById('feedback');
const logsList = document.getElementById('logsList');
const extIdText = document.getElementById('extIdText');
const extVersionText = document.getElementById('extVersionText');
const wsUrlText = document.getElementById('wsUrlText');

const manifest = chrome.runtime.getManifest();
extIdText.textContent = chrome.runtime.id;
extVersionText.textContent = manifest.version || '1.0.0';

function showFeedback(text) {
  feedback.textContent = text;
  setTimeout(() => {
    if (feedback.textContent === text) feedback.textContent = '';
  }, 2500);
}

function renderState(state) {
  if (!state) return;
  const { config, connectionState, lastError, logs } = state;

  enabledToggle.checked = config.enabled !== false;
  if (document.activeElement !== hostInput) hostInput.value = config.host || '127.0.0.1';
  if (document.activeElement !== portInput) portInput.value = String(config.port || 19366);
  if (document.activeElement !== tokenInput) tokenInput.value = config.token || '';
  wsUrlText.textContent = `ws://${config.host || '127.0.0.1'}:${config.port || 19366}/ws`;

  statusDot.className = 'dot ' + (connectionState || 'disconnected');
  if (!config.enabled) {
    statusText.textContent = '已暂停';
  } else if (connectionState === 'connected') {
    statusText.textContent = `已连接 (${config.host}:${config.port})`;
  } else if (connectionState === 'connecting') {
    statusText.textContent = `正在连接 (${config.host}:${config.port})...`;
  } else {
    statusText.textContent = lastError ? `未连接 (${lastError})` : `等待本地 MCP 启动 (${config.port})`;
  }

  logsList.textContent = '';
  if (!logs || logs.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '暂无调用记录';
    logsList.appendChild(li);
    return;
  }

  for (const item of logs.slice(0, 30)) {
    const li = document.createElement('li');
    if (!item.ok) li.className = 'err';
    const left = document.createElement('span');
    left.className = 'log-action';
    left.textContent = item.action + (item.tabId ? ` #${item.tabId}` : '');
    left.title = item.error || item.action;

    const right = document.createElement('span');
    right.className = 'log-meta';
    const time = new Date(item.ts).toTimeString().slice(0, 8);
    right.textContent = `${time} · ${item.durationMs}ms`;

    li.appendChild(left);
    li.appendChild(right);
    logsList.appendChild(li);
  }
}

async function refresh() {
  try {
    const state = await sendRuntimeMessage({ __exDevPopup: true, cmd: 'get_state' });
    renderState(state);
  } catch (err) {
    statusText.textContent = '后台未响应: ' + String(err.message || err);
  }
}

saveBtn.addEventListener('click', async () => {
  const host = (hostInput.value || '127.0.0.1').trim();
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    showFeedback('端口必须为 1024 ~ 65535 的整数');
    return;
  }
  await sendRuntimeMessage({
    __exDevPopup: true,
    cmd: 'update_config',
    config: { host, port, token: tokenInput.value || '', enabled: enabledToggle.checked }
  });
  showFeedback('已保存并触发重连');
  await refresh();
});

resetBtn.addEventListener('click', async () => {
  await sendRuntimeMessage({
    __exDevPopup: true,
    cmd: 'update_config',
    config: { host: '127.0.0.1', port: 19366, token: '', enabled: true }
  });
  showFeedback('已恢复默认配置');
  await refresh();
});

enabledToggle.addEventListener('change', async () => {
  await sendRuntimeMessage({
    __exDevPopup: true,
    cmd: 'update_config',
    config: { enabled: enabledToggle.checked }
  });
  await refresh();
});

reconnectBtn.addEventListener('click', async () => {
  await sendRuntimeMessage({ __exDevPopup: true, cmd: 'reconnect' });
  showFeedback('已触发重连');
  await refresh();
});

clearLogsBtn.addEventListener('click', async () => {
  await sendRuntimeMessage({ __exDevPopup: true, cmd: 'clear_logs' });
  await refresh();
});

refresh();
const timer = setInterval(refresh, 1500);
window.addEventListener('unload', () => clearInterval(timer));
