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
const optionsBtn = document.getElementById('optionsBtn');
const clearLogsBtn = document.getElementById('clearLogsBtn');
const feedback = document.getElementById('feedback');
const logsList = document.getElementById('logsList');
const extIdBadge = document.getElementById('extIdBadge');
const scriptsList = document.getElementById('scriptsList');
const scriptInputsBox = document.getElementById('scriptInputsBox');
const scriptFeedback = document.getElementById('scriptFeedback');
const recordBadge = document.getElementById('recordBadge');
const recordToggleBtn = document.getElementById('recordToggleBtn');
const refreshScriptsBtn = document.getElementById('refreshScriptsBtn');

let lastConnected = false;
let currentTraceRecording = false;
let cachedScripts = [];
let activeRunScriptId = null;

async function callBridgeApi(op, payload = {}, timeoutMs = 120000) {
  const res = await sendRuntimeMessage({ __exDevPopup: true, cmd: 'bridge_api', op, payload, timeoutMs });
  if (!res || !res.ok) {
    throw new Error(res?.error || `Bridge op "${op}" failed`);
  }
  return res.result;
}

function setScriptFeedback(text, isError = false) {
  if (!scriptFeedback) return;
  scriptFeedback.textContent = text || '';
  scriptFeedback.className = isError ? 'feedback err' : 'feedback';
}

function renderRecordStatus(trace) {
  currentTraceRecording = Boolean(trace && trace.recording);
  if (recordBadge) {
    recordBadge.classList.toggle('hidden', !currentTraceRecording);
    if (currentTraceRecording) {
      recordBadge.textContent = `录制中 (${trace.sessionEntryCount || 0})`;
    }
  }
  if (recordToggleBtn) {
    recordToggleBtn.textContent = currentTraceRecording ? '停止录制' : '开始录制';
  }
}

async function executeScriptFromPopup(scriptMeta, suppliedInputs = {}) {
  if (activeRunScriptId) return;
  activeRunScriptId = scriptMeta.id;
  setScriptFeedback(`正在执行「${scriptMeta.name}」...`);
  renderScriptsList();
  try {
    const res = await callBridgeApi('run_script', {
      scriptId: scriptMeta.id,
      inputs: suppliedInputs
    }, 180000);
    if (res && res.ok) {
      setScriptFeedback(`完成 ${res.completedCount}/${res.totalSteps} 步 · ${res.durationMs}ms`);
    } else if (res && res.status === 'confirmation_required') {
      setScriptFeedback(`第 ${(res.pausedAtStepIndex || 0) + 1} 步需二次确认，请在 Agent 中确认执行`, true);
    } else {
      setScriptFeedback(`第 ${(res?.failedStepIndex ?? 0) + 1} 步失败: ${res?.error || '未知错误'}`, true);
    }
  } catch (err) {
    setScriptFeedback(`执行出错: ${err.message || err}`, true);
  } finally {
    activeRunScriptId = null;
    if (scriptInputsBox) scriptInputsBox.classList.add('hidden');
    renderScriptsList();
  }
}

function openScriptInputPrompt(scriptMeta) {
  if (!scriptInputsBox) return;
  const inputDefs = scriptMeta.inputs || {};
  const keys = Object.keys(inputDefs);
  if (keys.length === 0) {
    executeScriptFromPopup(scriptMeta, {});
    return;
  }

  scriptInputsBox.textContent = '';
  scriptInputsBox.classList.remove('hidden');

  const title = document.createElement('div');
  title.className = 'script-inputs-title';
  title.textContent = `参数配置 · ${scriptMeta.name}`;
  scriptInputsBox.appendChild(title);

  const controls = {};
  for (const k of keys) {
    const def = inputDefs[k] || {};
    const row = document.createElement('div');
    row.className = 'field-row';

    const lbl = document.createElement('label');
    lbl.textContent = k;
    lbl.title = def.description || k;
    lbl.style.width = '72px';

    const inp = document.createElement('input');
    inp.type = def.sensitive ? 'password' : 'text';
    inp.placeholder = def.description || (def.required ? '必填' : '可选');
    if (def.default !== undefined && !def.sensitive) {
      inp.value = typeof def.default === 'object' ? JSON.stringify(def.default) : String(def.default);
    }
    controls[k] = { inp, def };

    row.appendChild(lbl);
    row.appendChild(inp);
    scriptInputsBox.appendChild(row);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const runBtn = document.createElement('button');
  runBtn.className = 'btn primary';
  runBtn.textContent = '开始运行';
  runBtn.addEventListener('click', () => {
    const values = {};
    for (const [k, { inp, def }] of Object.entries(controls)) {
      const raw = inp.value;
      if (!raw && !def.required) continue;
      if (def.type === 'number') values[k] = Number(raw);
      else if (def.type === 'boolean') values[k] = raw === 'true' || raw === '1';
      else if (def.type === 'array' || def.type === 'object') {
        try { values[k] = JSON.parse(raw); } catch { values[k] = raw; }
      } else {
        values[k] = raw;
      }
    }
    executeScriptFromPopup(scriptMeta, values);
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn';
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', () => {
    scriptInputsBox.classList.add('hidden');
  });

  actions.appendChild(runBtn);
  actions.appendChild(cancelBtn);
  scriptInputsBox.appendChild(actions);
}

function renderScriptsList() {
  if (!scriptsList) return;
  scriptsList.textContent = '';
  if (!lastConnected) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '连接本地 Bridge 后加载脚本';
    scriptsList.appendChild(li);
    return;
  }
  if (!cachedScripts || cachedScripts.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '暂无已保存脚本（可在 Agent 中保存）';
    scriptsList.appendChild(li);
    return;
  }
  for (const item of cachedScripts.slice(0, 12)) {
    const li = document.createElement('li');
    const meta = document.createElement('div');
    meta.className = 'script-meta';

    const nameEl = document.createElement('div');
    nameEl.className = 'script-name';
    nameEl.textContent = item.name || item.id;
    nameEl.title = item.description || item.id;

    const subEl = document.createElement('div');
    subEl.className = 'script-sub';
    const paramCount = Object.keys(item.inputs || {}).length;
    subEl.textContent = `${item.stepCount} 步${paramCount > 0 ? ` · ${paramCount} 个参数` : ''} · v${item.version || 1}`;

    meta.appendChild(nameEl);
    meta.appendChild(subEl);

    const runBtn = document.createElement('button');
    runBtn.className = 'btn-mini';
    runBtn.textContent = activeRunScriptId === item.id ? '运行中' : '运行';
    runBtn.disabled = Boolean(activeRunScriptId);
    runBtn.addEventListener('click', () => openScriptInputPrompt(item));

    li.appendChild(meta);
    li.appendChild(runBtn);
    scriptsList.appendChild(li);
  }
}

async function refreshScriptsPanel() {
  if (!lastConnected) {
    cachedScripts = [];
    renderRecordStatus(null);
    renderScriptsList();
    return;
  }
  try {
    const [listRes, traceRes] = await Promise.all([
      callBridgeApi('list_scripts', {}, 8000),
      callBridgeApi('trace_status', {}, 8000)
    ]);
    cachedScripts = Array.isArray(listRes?.scripts) ? listRes.scripts : [];
    renderRecordStatus(traceRes);
    renderScriptsList();
  } catch {
    // ignore transient poll failures
  }
}

if (extIdBadge && chrome.runtime?.id) {
  extIdBadge.textContent = chrome.runtime.id;
  extIdBadge.title = chrome.runtime.id;
}
if (optionsBtn) {
  optionsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
}

function renderState(state) {
  if (!state) return;
  const { config, connectionState, lastError, logs } = state;

  enabledToggle.checked = config.enabled !== false;
  if (document.activeElement !== hostInput) hostInput.value = config.host || '127.0.0.1';
  if (document.activeElement !== portInput) portInput.value = String(config.port || 19366);
  if (document.activeElement !== tokenInput) tokenInput.value = config.token || '';

  statusDot.className = 'dot ' + (connectionState || 'disconnected');
  const nowConnected = config.enabled !== false && connectionState === 'connected';
  const becameConnected = nowConnected && !lastConnected;
  lastConnected = nowConnected;
  if (becameConnected) {
    refreshScriptsPanel();
  } else if (!nowConnected) {
    cachedScripts = [];
    renderRecordStatus(null);
    renderScriptsList();
  }
  if (!config.enabled) {
    statusText.textContent = '已暂停';
  } else if (connectionState === 'connected') {
    statusText.textContent = `已连接 ws://${config.host}:${config.port}`;
  } else if (connectionState === 'connecting') {
    statusText.textContent = `正在连接 ws://${config.host}:${config.port}...`;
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

  for (const item of logs.slice(0, 20)) {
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
    feedback.textContent = '端口必须为 1024 ~ 65535 的整数';
    return;
  }
  const token = tokenInput.value || '';
  const enabled = enabledToggle.checked;
  await sendRuntimeMessage({
    __exDevPopup: true,
    cmd: 'update_config',
    config: { host, port, token, enabled }
  });
  feedback.textContent = '已保存并触发重连';
  setTimeout(() => { feedback.textContent = ''; }, 2500);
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
  feedback.textContent = '已触发重连';
  setTimeout(() => { feedback.textContent = ''; }, 2000);
  await refresh();
});

clearLogsBtn.addEventListener('click', async () => {
  await sendRuntimeMessage({ __exDevPopup: true, cmd: 'clear_logs' });
  await refresh();
});

if (refreshScriptsBtn) {
  refreshScriptsBtn.addEventListener('click', () => refreshScriptsPanel());
}

if (recordToggleBtn) {
  recordToggleBtn.addEventListener('click', async () => {
    if (!lastConnected) {
      setScriptFeedback('请先连接本地 Bridge', true);
      return;
    }
    try {
      const next = currentTraceRecording
        ? await callBridgeApi('trace_stop', {}, 5000)
        : await callBridgeApi('trace_start', {}, 5000);
      renderRecordStatus(next);
      setScriptFeedback(next.recording ? '已开始录制动作轨迹' : `已停止录制（共 ${next.sessionEntryCount || 0} 条）`);
    } catch (err) {
      setScriptFeedback(err.message || String(err), true);
    }
  });
}

refresh();
setTimeout(refreshScriptsPanel, 250);
const timer = setInterval(refresh, 1500);
window.addEventListener('unload', () => clearInterval(timer));
