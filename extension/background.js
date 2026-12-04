// Browser Agent Connecter — Background Service Worker
// Owns the WebSocket connection to the local agent server and routes commands
// to the content script running in the active tab.

const DEFAULT_SERVER = 'ws://127.0.0.1:8787';
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

let socket = null;
let reconnectAttempts = 0;
let reconnectTimer = null;
let manualDisconnect = false;
const pendingByTab = new Map(); // request id -> { tabId, resolve, timer }

const state = {
  status: 'disconnected', // disconnected | connecting | connected | error
  serverUrl: DEFAULT_SERVER,
  token: '',
  lastError: '',
  connectedAt: null,
  agentName: '',
  tabId: null,
  pageUrl: '',
  pageTitle: '',
  messagesReceived: 0,
  messagesSent: 0,
};

init();

async function init() {
  const stored = await chrome.storage.local.get(['serverUrl', 'token', 'autoConnect']);
  state.serverUrl = stored.serverUrl || DEFAULT_SERVER;
  state.token = stored.token || '';
  await persistState();
  if (stored.autoConnect !== false) connect();

  chrome.alarms.create('agent-keepalive', { periodInMinutes: 0.5 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'agent-keepalive') return;
  if (!socket || socket.readyState > 1) {
    chrome.storage.local.get(['autoConnect']).then((s) => {
      if (s.autoConnect !== false) connect();
    });
  } else if (socket.readyState === 1) {
    send({ type: 'ping', ts: Date.now() });
  }
});

// ---------- connection management ----------

function connect() {
  if (socket && socket.readyState <= 1) return;
  manualDisconnect = false;
  setState({ status: 'connecting', lastError: '' });

  const url = new URL(state.serverUrl);
  if (state.token) url.searchParams.set('token', state.token);

  try {
    socket = new WebSocket(url.toString());
  } catch (err) {
    setState({ status: 'error', lastError: String(err.message || err) });
    scheduleReconnect();
    return;
  }

  socket.addEventListener('open', () => {
    reconnectAttempts = 0;
    setState({ status: 'connected', connectedAt: Date.now(), lastError: '' });
    send({
      type: 'hello',
      client: 'browser-agent-connecter-extension',
      version: chrome.runtime.getManifest().version,
      extensions: { browser: navigator.userAgent },
      capabilities: [
        'get_page_info', 'get_page_text', 'get_page_html', 'get_elements', 'get_forms',
        'get_links', 'get_element', 'click', 'type', 'fill_form', 'select_option',
        'scroll', 'highlight', 'wait_for', 'execute', 'navigate', 'tabs', 'screenshot',
      ],
    });
    synActiveTab();
  });

  socket.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    state.messagesReceived++;
    handleServerMessage(msg).catch((err) => {
      if (msg.id) send({ type: 'result', id: msg.id, ok: false, error: String(err.message || err) });
    });
    persistState();
  });

  socket.addEventListener('close', () => {
    socket = null;
    if (manualDisconnect) {
      setState({ status: 'disconnected' });
    } else {
      setState({ status: 'error', lastError: 'Connection closed' });
      scheduleReconnect();
    }
  });

  socket.addEventListener('error', () => {
    setState({ status: 'error', lastError: 'WebSocket error (is the agent server running?)' });
  });
}

function disconnect() {
  manualDisconnect = true;
  clearTimeout(reconnectTimer);
  if (socket) { try { socket.close(1000, 'user disconnect'); } catch {} }
  socket = null;
  setState({ status: 'disconnected' });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
  reconnectAttempts++;
  reconnectTimer = setTimeout(connect, delay);
}

function send(obj) {
  if (!socket || socket.readyState !== 1) return false;
  socket.send(JSON.stringify(obj));
  state.messagesSent++;
  return true;
}

async function setState(patch) {
  Object.assign(state, patch);
  await persistState();
  broadcastToUi({ type: 'state', state });
}

async function persistState() {
  await chrome.storage.local.set({ runtimeState: state });
}

function broadcastToUi(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {}); // popup may be closed
}

// ---------- tab helpers ----------

async function getTargetTab(explicitTabId) {
  if (explicitTabId != null) return chrome.tabs.get(explicitTabId);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

async function synActiveTab() {
  const tab = await getTargetTab(null);
  if (!tab) return;
  state.tabId = tab.id;
  state.pageUrl = tab.url || '';
  state.pageTitle = tab.title || '';
  await persistState();
  broadcastToUi({ type: 'state', state });
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { kind: 'agent_command', id: 'ping', type: 'ping' });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      return true;
    } catch (err) {
      throw new Error(`Cannot inject into this page (${err.message}). Try a normal http(s) page.`);
    }
  }
}

// ---------- server command handlers ----------

const PAGE_ACTIONS = new Set([
  'ping', 'get_page_info', 'get_page_text', 'get_page_html', 'get_elements', 'get_forms',
  'get_links', 'get_element', 'click', 'type', 'fill_form', 'select_option', 'scroll',
  'highlight', 'wait_for', 'execute',
]);

async function handleServerMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      setState({ agentName: msg.agent || 'Agent', lastError: '' });
      return;

    case 'action': {
      const reply = (res) => send({ type: 'result', id: msg.id, ...res });
      try {
        const res = await runAction(msg.action, msg.payload || {}, msg.tabId);
        reply(res);
      } catch (err) {
        reply({ ok: false, error: String(err.message || err) });
      }
      return;
    }

    case 'batch': {
      const results = [];
      for (const step of msg.actions || []) {
        try {
          const res = await runAction(step.action, step.payload || {}, step.tabId ?? msg.tabId);
          results.push({ id: step.id, action: step.action, ...res });
          if (!res.ok && msg.stopOnError !== false) break;
        } catch (err) {
          results.push({ id: step.id, action: step.action, ok: false, error: String(err.message || err) });
          if (msg.stopOnError !== false) break;
        }
      }
      send({ type: 'result', id: msg.id, ok: true, results });
      return;
    }

    case 'ping':
      send({ type: 'pong', ts: msg.ts, clientTs: Date.now() });
      return;

    default:
      if (msg.id) send({ type: 'result', id: msg.id, ok: false, error: `Unknown message type: ${msg.type}` });
  }
}

async function runAction(action, payload, explicitTabId) {
  const tab = await getTargetTab(explicitTabId);
  if (!tab || tab.id == null) throw new Error('No active tab found');
  state.tabId = tab.id;
  state.pageUrl = tab.url || '';
  state.pageTitle = tab.title || '';

  switch (action) {
    case 'navigate': {
      if (!payload.url) return { ok: false, error: 'url is required' };
      await chrome.tabs.update(tab.id, { url: payload.url });
      await waitForLoad(tab.id, payload.timeout || 20000).catch(() => {});
      const updated = await chrome.tabs.get(tab.id);
      state.pageUrl = updated.url || '';
      state.pageTitle = updated.title || '';
      await persistState();
      broadcastToUi({ type: 'state', state });
      return { ok: true, data: { url: updated.url, title: updated.title, tabId: tab.id } };
    }

    case 'reload':
      await chrome.tabs.reload(tab.id);
      await waitForLoad(tab.id, payload.timeout || 20000).catch(() => {});
      return { ok: true, data: { tabId: tab.id } };

    case 'back':
      await chrome.tabs.goBack(tab.id).catch(() => {});
      return { ok: true, data: { tabId: tab.id } };

    case 'forward':
      await chrome.tabs.goForward(tab.id).catch(() => {});
      return { ok: true, data: { tabId: tab.id } };

    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return {
        ok: true,
        data: {
          tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId })),
        },
      };
    }

    case 'new_tab': {
      const created = await chrome.tabs.create({ url: payload.url || 'about:blank', active: payload.active !== false });
      return { ok: true, data: { tabId: created.id, url: created.url } };
    }

    case 'screenshot': {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: payload.format || 'jpeg',
        quality: payload.quality ?? 80,
      });
      return { ok: true, data: { dataUrl, format: payload.format || 'jpeg' } };
    }

    default:
      break;
  }

  if (!PAGE_ACTIONS.has(action)) return { ok: false, error: `Unsupported action: ${action}` };

  await ensureContentScript(tab.id);
  const id = crypto.randomUUID();

  // forward the command in the format the content script expects
  const res = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: 'Content script timeout' }), 30000);
    pendingByTab.set(id, { tabId: tab.id, resolve: (r) => { clearTimeout(timer); pendingByTab.delete(id); resolve(r); } });
    chrome.tabs.sendMessage(tab.id, { kind: 'agent_command', id, type: action, payload }, (r) => {
      if (chrome.runtime.lastError) {
        clearTimeout(timer);
        pendingByTab.delete(id);
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      const p = pendingByTab.get(id);
      if (p) p.resolve(r);
    });
  });

  const result = res ? { ok: res.ok, data: res.data, error: res.error } : { ok: false, error: 'No response from page' };
  await persistState();
  broadcastToUi({ type: 'state', state });
  return result;
}

function waitForLoad(tabId, timeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, timeout);
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Route content-script responses back to the originating request
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.kind === 'agent_result' && msg.id && pendingByTab.has(msg.id)) {
    pendingByTab.get(msg.id).resolve(msg);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.kind === 'page_changed' && socket && socket.readyState === 1) {
    send({ type: 'event', event: 'page_changed', data: { url: msg.url, title: msg.title, reason: msg.reason } });
    if (sender.tab && sender.tab.active) {
      state.pageUrl = msg.url;
      state.pageTitle = msg.title;
      persistState();
      broadcastToUi({ type: 'state', state });
    }
    return false;
  }

  if (msg.kind === 'content_ready' && sender.tab) {
    if (socket && socket.readyState === 1) {
      send({ type: 'event', event: 'content_ready', data: { url: msg.url, tabId: sender.tab.id } });
    }
    return false;
  }

  // UI (popup/options) commands
  if (msg.kind === 'ui') {
    handleUiCommand(msg, sendResponse);
    return true;
  }

  return false;
});

async function handleUiCommand(msg, sendResponse) {
  switch (msg.command) {
    case 'connect':
      if (msg.serverUrl) await chrome.storage.local.set({ serverUrl: msg.serverUrl });
      if (msg.token != null) await chrome.storage.local.set({ token: msg.token });
      state.serverUrl = msg.serverUrl || state.serverUrl;
      state.token = msg.token != null ? msg.token : state.token;
      manualDisconnect = false;
      if (socket) { try { socket.close(); } catch {} socket = null; }
      connect();
      sendResponse({ ok: true, state });
      break;
    case 'disconnect':
      disconnect();
      sendResponse({ ok: true, state });
      break;
    case 'get_state':
      sendResponse({ ok: true, state });
      break;
    case 'set_auto_connect':
      await chrome.storage.local.set({ autoConnect: !!msg.value });
      if (!msg.value) disconnect();
      sendResponse({ ok: true, state });
      break;
    case 'test_action': {
      try {
        const res = await runAction(msg.action, msg.payload || {});
        sendResponse({ ok: true, result: res, state });
      } catch (err) {
        sendResponse({ ok: false, error: String(err.message || err), state });
      }
      break;
    }
    default:
      sendResponse({ ok: false, error: 'Unknown UI command' });
  }
}

// Keep tab metadata fresh
chrome.tabs.onActivated.addListener(synActiveTab);
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && tab.active) {
    state.tabId = tab.id;
    state.pageUrl = tab.url || '';
    state.pageTitle = tab.title || '';
    persistState();
    broadcastToUi({ type: 'state', state });
    if (socket && socket.readyState === 1) {
      send({ type: 'event', event: 'tab_navigated', data: { tabId: tab.id, url: tab.url, title: tab.title } });
    }
  }
});
