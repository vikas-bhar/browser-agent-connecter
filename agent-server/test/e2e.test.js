// End-to-end test: starts the agent server, connects a fake extension over
// WebSocket, and exercises the protocol the same way the real one does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { BrowserBridge } from '../src/server.js';

const PORT = 8899;

function fakeExtension(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url + (token ? `?token=${token}` : ''));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'welcome') {
        ws.send(JSON.stringify({
          type: 'hello',
          client: 'fake-extension',
          version: '1.0.0',
          capabilities: ['get_page_info', 'click'],
        }));
      }
      if (msg.type === 'action') {
        const responses = {
          get_page_info: { url: 'https://example.com', title: 'Example', headings: [] },
          get_page_text: { text: 'Hello from the fake page' },
          click: { clicked: { tag: 'button', text: 'Go' } },
          fail_me: null,
        };
        if (msg.action === 'fail_me') {
          ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: false, error: 'boom' }));
          return;
        }
        if (msg.action === 'event_me') {
          ws.send(JSON.stringify({ type: 'event', event: 'page_changed', data: { url: 'https://x.test' } }));
        }
        ws.send(JSON.stringify({
          type: 'result',
          id: msg.id,
          ok: true,
          data: responses[msg.action] ?? { echoed: msg.action, payload: msg.payload },
        }));
      }
      if (msg.type === 'batch') {
        ws.send(JSON.stringify({
          type: 'result',
          id: msg.id,
          ok: true,
          results: msg.actions.map((a) => ({ id: a.id, action: a.action, ok: true, data: { echoed: a.action } })),
        }));
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
      }
    });
  });
}

test('agent server end-to-end', async (t) => {
  const bridge = new BrowserBridge({ port: PORT, verbose: false, serveHttp: true });
  await bridge.listen();
  t.after(async () => { await bridge.close(); });

  await t.test('reports disconnected before any extension connects', () => {
    assert.equal(bridge.isConnected(), false);
    const status = bridge.getStatus();
    assert.equal(status.connected, false);
    assert.equal(status.clients, 0);
  });

  await t.test('serves the dashboard and demo pages over HTTP', async () => {
    const dash = await fetch(`http://127.0.0.1:${PORT}/`);
    assert.equal(dash.status, 200);
    assert.match(await dash.text(), /Browser Agent Connecter/);

    const demo = await fetch(`http://127.0.0.1:${PORT}/demo.html`);
    assert.equal(demo.status, 200);
    assert.match(await demo.text(), /Demo Shop/);

    const status = await fetch(`http://127.0.0.1:${PORT}/status`);
    const json = await status.json();
    assert.equal(json.connected, false);
  });

  await t.test('rejects an action when no browser is connected', async () => {
    await assert.rejects(() => bridge.action('get_page_info'), /No browser connected/);
  });

  await t.test('accepts a connection and handshake', async () => {
    const ws = await fakeExtension(`ws://127.0.0.1:${PORT}`);
    t.after(() => ws.close());
    const ok = await bridge.waitForClient(2000);
    assert.equal(ok, true);
    // wait for hello
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(bridge.isConnected(), true);
    const status = bridge.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.clients, 1);
    assert.equal(status.clientsInfo[0].client, 'fake-extension');
  });

  await t.test('runs a single action and returns data', async () => {
    const res = await bridge.pageInfo();
    assert.equal(res.ok, true);
    assert.equal(res.data.title, 'Example');
  });

  await t.test('returns errors from the extension', async () => {
    const res = await bridge.action('fail_me');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'boom');
    assert.equal(bridge.stats.errors, 1);
  });

  await t.test('runs a batch in order', async () => {
    const res = await bridge.batch([
      { action: 'get_page_info' },
      { action: 'get_page_text' },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.data.length, 2);
    assert.equal(res.data[0].action, 'get_page_info');
    assert.equal(res.data[1].action, 'get_page_text');
  });

  await t.test('rejects connection with a bad token', async () => {
    const secured = new BrowserBridge({ port: PORT + 1, token: 'secret', verbose: false, serveHttp: false });
    await secured.listen();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT + 1}?token=wrong`);
      const closed = await new Promise((resolve) => {
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => resolve('error'));
      });
      assert.equal(closed, 4001);
    } finally {
      await secured.close();
    }
  });

  await t.test('forwards browser events', async () => {
    const seen = [];
    bridge.on('browser_event', (e) => seen.push(e));
    await bridge.action('event_me');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].event, 'page_changed');
  });

  await t.test('HTTP action endpoint proxies to the browser', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'get_page_text', payload: {} }),
    });
    const json = await r.json();
    assert.equal(json.ok, true);
    assert.equal(json.data.text, 'Hello from the fake page');
  });
});
