// Browser Agent Connecter — Options page

const els = {
  serverUrl: document.getElementById('serverUrl'),
  token: document.getElementById('token'),
  autoConnect: document.getElementById('autoConnect'),
  saveBtn: document.getElementById('saveBtn'),
  saveNote: document.getElementById('saveNote'),
  statusLine: document.getElementById('statusLine'),
  reconnectBtn: document.getElementById('reconnectBtn'),
};

async function init() {
  const stored = await chrome.storage.local.get(['serverUrl', 'token', 'autoConnect']);
  els.serverUrl.value = stored.serverUrl || 'ws://127.0.0.1:8787';
  els.token.value = stored.token || '';
  els.autoConnect.checked = stored.autoConnect !== false;
  refreshStatus();

  els.saveBtn.addEventListener('click', async () => {
    await chrome.storage.local.set({
      serverUrl: els.serverUrl.value.trim() || 'ws://127.0.0.1:8787',
      token: els.token.value.trim(),
      autoConnect: els.autoConnect.checked,
    });
    els.saveNote.hidden = false;
    setTimeout(() => { els.saveNote.hidden = true; }, 2000);
    refreshStatus();
  });

  els.reconnectBtn.addEventListener('click', async () => {
    els.reconnectBtn.disabled = true;
    await sendUi({
      command: 'connect',
      serverUrl: els.serverUrl.value.trim() || 'ws://127.0.0.1:8787',
      token: els.token.value.trim(),
    });
    setTimeout(() => { els.reconnectBtn.disabled = false; refreshStatus(); }, 600);
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'state') showState(msg.state);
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

async function refreshStatus() {
  const res = await sendUi({ command: 'get_state' });
  if (res && res.state) showState(res.state);
}

function showState(state) {
  const bits = [
    `Status: ${state.status}`,
    state.agentName ? `Agent: ${state.agentName}` : null,
    state.pageTitle ? `Page: ${state.pageTitle}` : null,
    `Messages: ${state.messagesReceived} in / ${state.messagesSent} out`,
    state.lastError ? `Last error: ${state.lastError}` : null,
  ].filter(Boolean);
  els.statusLine.textContent = bits.join(' · ');
}

init();
