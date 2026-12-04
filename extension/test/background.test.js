// Tests the background service worker against a stubbed chrome.* API and a
// fake extension client on the real agent server. This exercises the parts
// that break in practice: handshake, action routing, tab injection fallback,
// event forwarding and reconnection.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const BG_SRC = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

// ---------- chrome stub ----------

function makeChromeStub({ tabs = [], activeTabId = 1, preloadedContentScript = true } = {}) {
  const listeners = { onMessage: [], onActivated: [], onUpdated: [], onAlarm: [] };
  const storageData = {};
  const sentToTabs = [];
  const injected = [];
  const broadcasts = [];
  let contentLoaded = preloadedContentScript;

  const tabMessageHandlers = []; // content-script side responders

  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '1.0.0' }),
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      sendMessage: (msg, cb) => {
        broadcasts.push(msg);
        if (cb) cb({ ok: true });
        return Promise.resolve();
      },
      openOptionsPage: () => {},
    },
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === 'string') return { [keys]: storageData[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, storageData[k]]));
          return { ...storageData };
        },
        set: async (obj) => { Object.assign(storageData, obj); },
      },
    },
    tabs: {
      query: async () => {
        const active = tabs.find((t) => t.id === activeTabId) || tabs[0];
        return active ? [active] : [];
      },
      get: async (id) => {
        const t = tabs.find((x) => x.id === id);
        if (!t) throw new Error('No tab with id ' + id);
        return t;
      },
      update: async (id, props) => {
        const t = tabs.find((x) => x.id === id);
        if (!t) throw new Error('No tab');
        Object.assign(t, props);
        // simulate load completion
        setTimeout(() => {
          t.status = 'complete';
          for (const fn of listeners.onUpdated) fn(t.id, { status: 'complete' }, t);
        }, 10);
        return t;
      },
      reload: async () => {},
      goBack: async () => {},
      goForward: async () => {},
      onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
      onUpdated: {
        addListener: (fn) => listeners.onUpdated.push(fn),
        removeListener: (fn) => {
          const i = listeners.onUpdated.indexOf(fn);
          if (i !== -1) listeners.onUpdated.splice(i, 1);
        },
      },
      create: async (props) => {
        const t = { id: 99, url: props.url, title: 'New tab', active: true, windowId: 1 };
        tabs.push(t);
        return t;
      },
      captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA',
      sendMessage: (tabId, msg, cb) => {
        sentToTabs.push({ tabId, msg });
        if (!contentLoaded) {
          chrome.runtime.lastError = { message: 'Could not establish connection.' };
          const err = chrome.runtime.lastError;
          if (cb) { cb(undefined); chrome.runtime.lastError = null; }
          return Promise.reject(err);
        }
        // answer like the content script would
        const respond = tabMessageHandlers[0] || (() => ({ ok: true, data: { echoed: msg.type } }));
        const res = respond(msg);
        if (cb) { chrome.runtime.lastError = null; cb(res); }
        return Promise.resolve(res);
      },
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        if (target.tabId === 42) throw new Error('Cannot access a chrome:// URL');
        injected.push({ tabId: target.tabId, files });
        contentLoaded = true;
        return [{ result: null }];
      },
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) },
    },
  };

  return {
    chrome,
    listeners,
    storageData,
    sentToTabs,
    injected,
    broadcasts,
    tabMessageHandlers,
    setContentLoaded: (v) => { contentLoaded = v; },
  };
}

// ---------- harness ----------

async function bootWorker(t, { tabs, activeTabId, preloadedContentScript } = {}) {
  // A tiny WS server that plays the agent server
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const received = [];
  const sockets = [];

  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (raw) => received.push(JSON.parse(raw.toString())));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const stub = makeChromeStub({ tabs, activeTabId, preloadedContentScript });
  globalThis.chrome = stub.chrome; // Node's global navigator already exists

  // Evaluate background.js in this module's global scope
  const factory = new Function('chrome', 'navigator', 'WebSocket', 'crypto', 'setTimeout', 'clearTimeout',
    `${BG_SRC}\n;return { __test: { connect, disconnect, handleUiCommand, runAction, handleServerMessage, state } };`);

  const api = factory(stub.chrome, globalThis.navigator, WebSocket, crypto, setTimeout, clearTimeout);

  // point it at the test server
  await stub.chrome.storage.local.set({ serverUrl: `ws://127.0.0.1:${port}`, autoConnect: false });
  Object.assign(api.__test.state, { serverUrl: `ws://127.0.0.1:${port}` });

  t.after(async () => {
    try { api.__test.disconnect(); } catch {}
    for (const ws of sockets) { try { ws.terminate(); } catch {} }
    await new Promise((r) => wss.close(() => r()));
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });

  await new Promise((r) => setTimeout(r, 20));

  return { api, stub, received, sockets, port };
}

async function waitFor(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

// ---------- tests ----------

test('background service worker', async (t) => {
  await t.test('connects, sends hello and reports connected', async () => {
    const tabs = [{ id: 1, url: 'https://site.test/x', title: 'Site X', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, received } = await bootWorker(t, { tabs, activeTabId: 1 });

    api.__test.connect();

    const got = await waitFor(() => received.some((m) => m.type === 'hello'));
    assert.ok(got, 'hello frame sent');
    const hello = received.find((m) => m.type === 'hello');
    assert.equal(hello.client, 'browser-agent-connecter-extension');
    assert.ok(hello.capabilities.includes('click'));
    assert.ok(hello.capabilities.includes('get_page_text'));

    assert.equal(api.__test.state.status, 'connected');
    assert.equal(stub.storageData.runtimeState.status, 'connected');
  });

  await t.test('routes an action to the content script and replies', async () => {
    const tabs = [{ id: 1, url: 'https://site.test/x', title: 'Site X', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets } = await bootWorker(t, { tabs, activeTabId: 1 });

    stub.tabMessageHandlers.push((msg) => {
      if (msg.type === 'get_page_info') return { ok: true, id: msg.id, data: { title: 'Site X', url: 'https://site.test/x' } };
      return { ok: true, id: msg.id, data: {} };
    });

    api.__test.connect();
    await waitFor(() => sockets.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    const ws = sockets[0];
    const replies = [];
    ws.on('message', (raw) => replies.push(JSON.parse(raw.toString())));

    ws.send(JSON.stringify({ type: 'action', id: 'req-1', action: 'get_page_info', payload: {} }));

    const ok = await waitFor(() => replies.some((r) => r.type === 'result' && r.id === 'req-1'));
    assert.ok(ok, 'got a result frame');
    const res = replies.find((r) => r.id === 'req-1');
    assert.equal(res.ok, true);
    assert.equal(res.data.title, 'Site X');

    // the command reached the tab with the right shape
    const forwarded = stub.sentToTabs.find((s) => s.msg.type === 'get_page_info');
    assert.ok(forwarded);
    assert.equal(forwarded.msg.kind, 'agent_command');
    assert.equal(forwarded.tabId, 1);
  });

  await t.test('injects the content script when it is missing', async () => {
    const tabs = [{ id: 7, url: 'https://fresh.test/', title: 'Fresh', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets } = await bootWorker(t, {
      tabs, activeTabId: 7, preloadedContentScript: false,
    });

    api.__test.connect();
    await waitFor(() => sockets.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    const replies = [];
    sockets[0].on('message', (raw) => replies.push(JSON.parse(raw.toString())));
    sockets[0].send(JSON.stringify({ type: 'action', id: 'r2', action: 'get_page_text', payload: {} }));

    await waitFor(() => replies.some((r) => r.id === 'r2'));
    const res = replies.find((r) => r.id === 'r2');
    assert.equal(res.ok, true);
    assert.ok(stub.injected.some((i) => i.tabId === 7 && i.files.includes('content.js')), 'content.js injected');
  });

  await t.test('reports a friendly error for restricted pages', async () => {
    const tabs = [{ id: 42, url: 'chrome://settings', title: 'Settings', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets } = await bootWorker(t, { tabs, activeTabId: 42, preloadedContentScript: false });

    api.__test.connect();
    await waitFor(() => sockets.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    const replies = [];
    sockets[0].on('message', (raw) => replies.push(JSON.parse(raw.toString())));
    sockets[0].send(JSON.stringify({ type: 'action', id: 'r3', action: 'get_page_text', payload: {} }));

    await waitFor(() => replies.some((r) => r.id === 'r3'));
    const res = replies.find((r) => r.id === 'r3');
    assert.equal(res.ok, false);
    assert.match(res.error, /Cannot inject|Cannot access/i);
  });

  await t.test('handles navigate without touching the content script', async () => {
    const tabs = [{ id: 3, url: 'https://a.test/', title: 'A', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets } = await bootWorker(t, { tabs, activeTabId: 3 });

    api.__test.connect();
    await waitFor(() => sockets.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    const replies = [];
    sockets[0].on('message', (raw) => replies.push(JSON.parse(raw.toString())));
    sockets[0].send(JSON.stringify({ type: 'action', id: 'r4', action: 'navigate', payload: { url: 'https://b.test/' } }));

    await waitFor(() => replies.some((r) => r.id === 'r4'));
    const res = replies.find((r) => r.id === 'r4');
    assert.equal(res.ok, true);
    assert.equal(tabs[0].url, 'https://b.test/');
  });

  await t.test('runs a batch and returns ordered results', async () => {
    const tabs = [{ id: 4, url: 'https://a.test/', title: 'A', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets } = await bootWorker(t, { tabs, activeTabId: 4 });

    stub.tabMessageHandlers.push((msg) => ({ ok: true, id: msg.id, data: { action: msg.type } }));

    api.__test.connect();
    await waitFor(() => sockets.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    const replies = [];
    sockets[0].on('message', (raw) => replies.push(JSON.parse(raw.toString())));
    sockets[0].send(JSON.stringify({
      type: 'batch',
      id: 'b1',
      actions: [
        { id: 's1', action: 'get_page_info', payload: {} },
        { id: 's2', action: 'get_page_text', payload: {} },
      ],
    }));

    await waitFor(() => replies.some((r) => r.id === 'b1'));
    const res = replies.find((r) => r.id === 'b1');
    assert.equal(res.ok, true);
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].id, 's1');
    assert.equal(res.results[1].id, 's2');
  });

  await t.test('forwards page_changed events to the agent', async () => {
    const tabs = [{ id: 5, url: 'https://spa.test/', title: 'SPA', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets } = await bootWorker(t, { tabs, activeTabId: 5 });

    api.__test.connect();
    await waitFor(() => sockets.length === 1);
    await new Promise((r) => setTimeout(r, 30));

    const frames = [];
    sockets[0].on('message', (raw) => frames.push(JSON.parse(raw.toString())));

    const listener = stub.listeners.onMessage[0];
    listener({ kind: 'page_changed', url: 'https://spa.test/next', title: 'Next', reason: 'navigation' },
      { tab: { id: 5, active: true } }, () => {});

    const ok = await waitFor(() => frames.some((f) => f.type === 'event' && f.event === 'page_changed'));
    assert.ok(ok);
    const ev = frames.find((f) => f.event === 'page_changed');
    assert.equal(ev.data.url, 'https://spa.test/next');
  });

  await t.test('disconnect closes the socket and sets status', async () => {
    const tabs = [{ id: 1, url: 'https://x.test/', title: 'X', active: true, windowId: 1, status: 'complete' }];
    const { api, sockets } = await bootWorker(t, { tabs, activeTabId: 1 });

    api.__test.connect();
    await waitFor(() => sockets.length === 1);

    api.__test.disconnect();
    assert.equal(api.__test.state.status, 'disconnected');
  });

  await t.test('ui connect command stores settings and connects', async () => {
    const tabs = [{ id: 1, url: 'https://x.test/', title: 'X', active: true, windowId: 1, status: 'complete' }];
    const { api, stub, sockets, port } = await bootWorker(t, { tabs, activeTabId: 1 });

    const res = await new Promise((resolve) => {
      api.__test.handleUiCommand({ command: 'connect', serverUrl: `ws://127.0.0.1:${port}`, token: 'tok' }, resolve);
    });

    assert.equal(res.ok, true);
    await waitFor(() => sockets.length === 1);
    assert.equal(stub.storageData.serverUrl, `ws://127.0.0.1:${port}`);
    assert.equal(stub.storageData.token, 'tok');
  });

  await t.test('screenshot uses captureVisibleTab', async () => {
    const tabs = [{ id: 6, url: 'https://x.test/', title: 'X', active: true, windowId: 1, status: 'complete' }];
    const { api } = await bootWorker(t, { tabs, activeTabId: 6 });

    const res = await api.__test.runAction('screenshot', {});
    assert.equal(res.ok, true);
    assert.match(res.data.dataUrl, /^data:image\/jpeg/);
  });

  await t.test('unknown actions are rejected', async () => {
    const tabs = [{ id: 1, url: 'https://x.test/', title: 'X', active: true, windowId: 1, status: 'complete' }];
    const { api } = await bootWorker(t, { tabs, activeTabId: 1 });

    const res = await api.__test.runAction('self_destruct', {});
    assert.equal(res.ok, false);
    assert.match(res.error, /Unsupported action/);
  });
});
