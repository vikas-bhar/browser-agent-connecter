// Tests the content script's page actions against a real DOM (jsdom).
// The content script is an IIFE that registers a chrome.runtime.onMessage
// listener; we stub `chrome`, load the file in the jsdom window, then invoke
// the handler with agent_command messages exactly like the service worker does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const CONTENT_SRC = readFileSync(new URL('../content.js', import.meta.url), 'utf8');

// Objects created inside the jsdom realm have different prototypes, so
// deepStrictEqual on raw values fails. Compare plain JSON instead.
const plain = (v) => JSON.parse(JSON.stringify(v));

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <title>Test Page</title>
  <meta name="description" content="A page for testing" />
</head>
<body>
  <h1>Welcome to the test</h1>
  <h2>Section one</h2>
  <a href="https://example.com/a">First link</a>
  <a href="https://example.com/b">Second link</a>
  <button id="go">Go now</button>
  <button id="hidden" style="display:none">Hidden button</button>
  <form id="signup" action="/submit" method="post">
    <input id="username" name="username" placeholder="Username" />
    <input id="email" name="email" type="email" />
    <textarea id="bio" name="bio"></textarea>
    <select id="plan" name="plan">
      <option value="free">Free</option>
      <option value="pro">Pro</option>
    </select>
    <button type="submit">Sign up</button>
  </form>
  <script>window.__pageScript = 1;</script>
</body>
</html>`;

function boot() {
  const dom = new JSDOM(PAGE, { url: 'https://test.example/page', runScripts: 'outside-only' });
  const { window } = dom;

  window.CSS = window.CSS || {};
  if (!window.CSS.escape) window.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);

  // jsdom has no layout: give every element a non-zero box and visible styles
  // so the content script's isVisible() check behaves like in a real browser.
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const hidden = this.style && (this.style.display === 'none' || this.style.visibility === 'hidden');
    const w = hidden ? 0 : 120;
    const h = hidden ? 0 : 24;
    return { x: 0, y: 0, width: w, height: h, top: 0, left: 0, right: w, bottom: h, toJSON() {} };
  };
  const realGetComputedStyle = window.getComputedStyle.bind(window);
  window.getComputedStyle = (el) => {
    const style = realGetComputedStyle(el);
    if (el && el.style && el.style.display === 'none') return style;
    return style;
  };
  window.Element.prototype.scrollIntoView = function () {};
  window.scrollBy = function () {};
  window.scrollTo = function () {};

  const listeners = [];
  const sent = [];
  window.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: (msg) => { sent.push(msg); },
    },
  };

  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    get() { return this.textContent; },
    set(v) { this.textContent = v; },
    configurable: true,
  });

  window.eval(CONTENT_SRC);

  const handler = listeners.find((fn) => typeof fn === 'function');
  assert.ok(handler, 'content script registered a message listener');

  // Invoke the handler the way background.js does and resolve with the reply.
  async function send(type, payload = {}) {
    return new Promise((resolve) => {
      const keepAlive = handler({ kind: 'agent_command', id: 't1', type, payload }, {}, resolve);
      assert.equal(keepAlive, true, 'handler keeps the channel open for async replies');
    });
  }

  return { window, dom, send, sent };
}

test('content script', async (t) => {
  await t.test('ping replies', async () => {
    const { send } = boot();
    const res = await send('ping');
    assert.equal(res.ok, true);
    assert.equal(res.data.pong, true);
  });

  await t.test('get_page_info returns title, meta and headings', async () => {
    const { send } = boot();
    const res = await send('get_page_info');
    assert.equal(res.ok, true);
    assert.equal(res.data.title, 'Test Page');
    assert.equal(res.data.url, 'https://test.example/page');
    assert.equal(res.data.language, 'en');
    assert.equal(res.data.meta[0].content, 'A page for testing');
    assert.deepEqual(plain(res.data.headings[0]), { level: 'h1', text: 'Welcome to the test' });
    assert.equal(res.data.headings.length, 2);
  });

  await t.test('get_page_text strips script and style content', async () => {
    const { send } = boot();
    const res = await send('get_page_text', { maxLength: 5000 });
    assert.equal(res.ok, true);
    assert.match(res.data.text, /Welcome to the test/);
    assert.match(res.data.text, /First link/);
    assert.doesNotMatch(res.data.text, /__pageScript/);
  });

  await t.test('get_page_text respects maxLength', async () => {
    const { send } = boot();
    const res = await send('get_page_text', { maxLength: 20 });
    assert.ok(res.data.text.length <= 20 + '\n…[truncated]'.length);
    assert.match(res.data.text, /truncated/);
  });

  await t.test('get_elements lists visible interactive elements only', async () => {
    const { send } = boot();
    const res = await send('get_elements', { limit: 50 });
    assert.equal(res.ok, true);
    const ids = res.data.elements.map((e) => e.selector);
    assert.ok(ids.includes('#go'), 'visible button listed');
    assert.ok(!ids.some((s) => s.includes('hidden')), 'hidden button excluded');
    const username = res.data.elements.find((e) => e.selector === '#username');
    assert.equal(username.placeholder, 'Username');
    assert.equal(username.tag, 'input');
  });

  await t.test('get_forms returns fields with metadata', async () => {
    const { send } = boot();
    const res = await send('get_forms');
    assert.equal(res.data.forms.length, 1);
    const form = res.data.forms[0];
    assert.equal(form.method, 'POST');
    assert.match(form.action, /\/submit$/);
    const names = form.fields.map((f) => f.name);
    assert.deepEqual([...names], ['username', 'email', 'bio', 'plan']);
  });

  await t.test('get_links returns text and href', async () => {
    const { send } = boot();
    const res = await send('get_links');
    assert.equal(res.data.links.length, 2);
    assert.equal(res.data.links[0].text, 'First link');
    assert.equal(res.data.links[0].href, 'https://example.com/a');
  });

  await t.test('type fills an input and fires input/change events', async () => {
    const { window, send } = boot();
    const events = [];
    const input = window.document.getElementById('username');
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));

    const res = await send('type', { selector: '#username', text: 'ada' });
    assert.equal(res.ok, true);
    assert.equal(input.value, 'ada');
    // clear-then-type emits a pair of events per step; assert order, not count
    assert.deepEqual([...new Set(events)], ['input', 'change']);
  });

  await t.test('type with clear=false appends', async () => {
    const { window, send } = boot();
    const input = window.document.getElementById('email');
    input.value = 'a@';
    await send('type', { selector: '#email', text: 'b.com', clear: false });
    assert.equal(input.value, 'a@b.com');
  });

  await t.test('click fires click handlers on found button', async () => {
    const { window, send } = boot();
    let clicked = 0;
    window.document.getElementById('go').addEventListener('click', () => clicked++);
    const res = await send('click', { selector: '#go' });
    assert.equal(res.ok, true);
    assert.equal(clicked, 1);
    assert.equal(res.data.clicked.tag, 'button');
  });

  await t.test('click finds element by visible text', async () => {
    const { window, send } = boot();
    let clicked = 0;
    window.document.getElementById('go').addEventListener('click', () => clicked++);
    const res = await send('click', { text: 'go now' });
    assert.equal(res.ok, true);
    assert.equal(clicked, 1);
  });

  await t.test('fill_form fills many fields including selects', async () => {
    const { window, send } = boot();
    const res = await send('fill_form', {
      fields: { '#username': 'ada', '#email': 'ada@example.com', '#bio': 'hello', '#plan': 'pro' },
    });
    assert.equal(res.ok, true);
    assert.equal(window.document.getElementById('username').value, 'ada');
    assert.equal(window.document.getElementById('email').value, 'ada@example.com');
    assert.equal(window.document.getElementById('bio').value, 'hello');
    assert.equal(window.document.getElementById('plan').value, 'pro');
    assert.equal(res.data.results['#username'], 'filled');
  });

  await t.test('fill_form reports missing selectors', async () => {
    const { send } = boot();
    const res = await send('fill_form', { fields: { '#nope': 'x' } });
    assert.equal(res.data.results['#nope'], 'not found');
  });

  await t.test('select_option changes the select value', async () => {
    const { window, send } = boot();
    const res = await send('select_option', { selector: '#plan', value: 'pro' });
    assert.equal(res.ok, true);
    assert.equal(window.document.getElementById('plan').value, 'pro');
  });

  await t.test('execute runs JS and returns serializable results', async () => {
    const { send } = boot();
    const res = await send('execute', { code: 'return { title: document.title, count: document.querySelectorAll("a").length }' });
    assert.equal(res.ok, true);
    assert.deepEqual(plain(res.data.result), { count: 2, title: 'Test Page' });
  });

  await t.test('execute awaits promises', async () => {
    const { send } = boot();
    const res = await send('execute', { code: 'return Promise.resolve(42)' });
    assert.equal(res.data.result, 42);
  });

  await t.test('execute reports thrown errors', async () => {
    const { send } = boot();
    const res = await send('execute', { code: 'throw new Error("nope")' });
    assert.equal(res.ok, false);
    assert.match(res.error, /nope/);
  });

  await t.test('unknown actions fail cleanly', async () => {
    const { send } = boot();
    const res = await send('teleport', {});
    assert.equal(res.ok, false);
    assert.match(res.error, /Unknown action/);
  });

  await t.test('missing targets fail cleanly', async () => {
    const { send } = boot();
    for (const action of ['click', 'type', 'highlight', 'get_element']) {
      const res = await send(action, { selector: '#does-not-exist' });
      assert.equal(res.ok, false, `${action} should fail`);
      assert.match(res.error, /not found/i);
    }
  });

  await t.test('get_element returns html for a selector', async () => {
    const { send } = boot();
    const res = await send('get_element', { selector: '#go' });
    assert.equal(res.ok, true);
    assert.match(res.data.html, /Go now/);
  });

  await t.test('scroll down moves the window', async () => {
    const { send } = boot();
    const res = await send('scroll', { direction: 'down', amount: 400 });
    assert.equal(res.ok, true);
    assert.equal(typeof res.data.scrollY, 'number');
  });

  await t.test('wait_for succeeds for an existing element', async () => {
    const { send } = boot();
    const res = await send('wait_for', { selector: '#go', timeout: 1000 });
    assert.equal(res.ok, true);
    assert.equal(res.data.found, true);
  });

  await t.test('wait_for times out for a missing element', async () => {
    const { send } = boot();
    const res = await send('wait_for', { selector: '#ghost', timeout: 350 });
    assert.equal(res.ok, false);
    assert.match(res.error, /timed out/i);
  });

  await t.test('content script announces readiness', () => {
    const { sent } = boot();
    const ready = sent.find((m) => m.kind === 'content_ready');
    assert.ok(ready);
    assert.equal(ready.url, 'https://test.example/page');
  });
});
