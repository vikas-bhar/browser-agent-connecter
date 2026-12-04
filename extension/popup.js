// Browser Agent Connecter — Popup UI

const els = {
  statusPill: document.getElementById('statusPill'),
  pageTitle: document.getElementById('pageTitle'),
  pageUrl: document.getElementById('pageUrl'),
  serverUrl: document.getElementById('serverUrl'),
  token: document.getElementById('token'),
  connectBtn: document.getElementById('connectBtn'),
  disconnectBtn: document.getElementById('disconnectBtn'),
  errorText: document.getElementById('errorText'),
  output: document.getElementById('output'),
  stats: document.getElementById('stats'),
  openOptions: document.getElementById('openOptions'),
};

let currentState = null;

async function init() {
  const stored = await chrome.storage.local.get(['serverUrl', 'token']);
  els.serverUrl.value = stored.serverUrl || 'ws://127.0.0.1:8787';
  els.token.value = stored.token || '';

  const res = await sendUi({ command: 'get_state' });
  if (res && res.state) render(res.state);

  els.connectBtn.addEventListener('click', onConnect);
  els.disconnectBtn.addEventListener('click', onDisconnect);
  els.openOptions.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => runTest(chip.dataset.action, chip));
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'state') render(msg.state);
  });
}

function sendUi(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ kind: 'ui', ...payload }, (res) => {
      if (chrome.runtime.lastError) resolve(null);
      else resolve(res);
    });
  });
}

function render(state) {
  currentState = state;
  const pill = els.statusPill;
  pill.className = 'pill';

  if (state.status === 'connected') {
    pill.classList.add('pill--on');
    pill.textContent = state.agentName ? `Connected · ${state.agentName}` : 'Connected';
    els.connectBtn.disabled = true;
    els.disconnectBtn.disabled = false;
  } else if (state.status === 'connecting') {
    pill.classList.add('pill--busy');
    pill.textContent = 'Connecting…';
    els.connectBtn.disabled = true;
    els.disconnectBtn.disabled = false;
  } else if (state.status === 'error') {
    pill.classList.add('pill--err');
    pill.textContent = 'Error';
    els.connectBtn.disabled = false;
    els.disconnectBtn.disabled = true;
  } else {
    pill.classList.add('pill--off');
    pill.textContent = 'Disconnected';
    els.connectBtn.disabled = false;
    els.disconnectBtn.disabled = true;
  }

  els.pageTitle.textContent = state.pageTitle || '—';
  els.pageUrl.textContent = state.pageUrl || '—';
  els.pageUrl.title = state.pageUrl || '';

  els.stats.textContent = `${state.messagesReceived || 0} in · ${state.messagesSent || 0} out`;

  if (state.lastError && state.status !== 'connected') {
    els.errorText.hidden = false;
    els.errorText.textContent = state.lastError;
  } else {
    els.errorText.hidden = true;
  }
}

async function onConnect() {
  const serverUrl = els.serverUrl.value.trim() || 'ws://127.0.0.1:8787';
  const token = els.token.value.trim();
  const res = await sendUi({ command: 'connect', serverUrl, token });
  if (res && res.state) render(res.state);
}

async function onDisconnect() {
  const res = await sendUi({ command: 'disconnect' });
  if (res && res.state) render(res.state);
}

async function runTest(action, chip) {
  const label = chip.textContent;
  chip.disabled = true;
  chip.textContent = '…';
  els.output.textContent = 'Running…';
  try {
    const res = await sendUi({ command: 'test_action', action, payload: { maxLength: 2000, limit: 20 } });
    if (!res) {
      els.output.textContent = 'Extension background is not responding.';
    } else if (!res.ok) {
      els.output.textContent = 'Error: ' + res.error;
    } else {
      const data = res.result && res.result.ok ? res.result.data : res.result;
      let text = JSON.stringify(data, null, 2);
      if (text && text.length > 4000) text = text.slice(0, 4000) + '\n…[truncated]';
      els.output.textContent = text;
      document.querySelector('.output-wrap').open = true;
    }
    if (res && res.state) render(res.state);
  } finally {
    chip.disabled = false;
    chip.textContent = label;
  }
}

init();
