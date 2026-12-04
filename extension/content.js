// Browser Agent Connecter — Content Script
// Runs inside every web page. Exposes page reading + interaction to the
// background service worker (which forwards commands from the AI agent).

(() => {
  'use strict';

  const EXT_ID = 'browser-agent-connecter';
  let lastUrl = location.href;
  let lastTitle = document.title;
  let mutationTimer = null;

  // ---------- helpers ----------

  function cssPath(el) {
    if (!el || el === document.body) return 'body';
    if (el.id) return '#' + CSS.escape(el.id);
    let path = '';
    let node = el;
    while (node && node.nodeType === 1 && path.split('>').length < 6) {
      let part = node.tagName.toLowerCase();
      if (node.id) { part += '#' + CSS.escape(node.id); path = part + (path ? ' > ' + path : ''); break; }
      const parent = node.parentElement;
      if (parent) {
        const siblings = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      path = part + (path ? ' > ' + path : '');
      node = parent;
    }
    return path || el.tagName.toLowerCase();
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  }

  function findElement({ selector, text, role } = {}) {
    if (selector) {
      const el = document.querySelector(selector);
      if (el) return el;
      return null;
    }
    if (text) {
      const needle = String(text).toLowerCase();
      const candidates = document.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"]');
      for (const el of candidates) {
        const hay = (el.innerText || el.value || el.getAttribute('aria-label') || '').toLowerCase();
        if (hay.includes(needle)) return el;
      }
      // fallback: any element whose own text matches
      for (const el of document.querySelectorAll('div, span, p, h1, h2, h3, h4, li')) {
        if (el.children.length === 0 && (el.innerText || '').toLowerCase().includes(needle)) return el;
      }
    }
    return null;
  }

  function describeElement(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      selector: cssPath(el),
      text: (el.innerText || el.value || '').trim().slice(0, 200),
      id: el.id || undefined,
      name: el.getAttribute('name') || undefined,
      type: el.getAttribute('type') || undefined,
      href: el.getAttribute('href') || undefined,
      placeholder: el.getAttribute('placeholder') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      visible: isVisible(el),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    };
  }

  function cleanText(maxLength = 20000) {
    const clone = document.body ? document.body.cloneNode(true) : document.documentElement.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, svg, iframe').forEach((n) => n.remove());
    let text = (clone.innerText || clone.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > maxLength) text = text.slice(0, maxLength) + '\n…[truncated]';
    return text;
  }

  function getPageInfo() {
    return {
      url: location.href,
      title: document.title,
      origin: location.origin,
      hostname: location.hostname,
      readyState: document.readyState,
      language: document.documentElement.lang || navigator.language,
      meta: [...document.querySelectorAll('meta[name="description"], meta[property="og:description"]')]
        .map((m) => ({ name: m.getAttribute('name') || m.getAttribute('property'), content: m.getAttribute('content') }))
        .filter((m) => m.content),
      headings: [...document.querySelectorAll('h1, h2, h3')].slice(0, 20).map((h) => ({
        level: h.tagName.toLowerCase(), text: (h.innerText || '').trim().slice(0, 200),
      })),
    };
  }

  function getElements(limit = 100) {
    const sel = 'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]';
    return [...document.querySelectorAll(sel)]
      .filter(isVisible)
      .slice(0, limit)
      .map(describeElement)
      .filter(Boolean);
  }

  function getForms() {
    return [...document.querySelectorAll('form')].map((form) => ({
      selector: cssPath(form),
      action: form.action || undefined,
      method: (form.method || 'get').toUpperCase(),
      fields: [...form.querySelectorAll('input, textarea, select')].map((f) => ({
        tag: f.tagName.toLowerCase(),
        type: f.getAttribute('type') || undefined,
        name: f.getAttribute('name') || undefined,
        id: f.id || undefined,
        placeholder: f.getAttribute('placeholder') || undefined,
        value: f.value || undefined,
        required: !!f.required,
      })),
    }));
  }

  function getLinks(limit = 100) {
    return [...document.querySelectorAll('a[href]')]
      .filter(isVisible)
      .slice(0, limit)
      .map((a) => ({ text: (a.innerText || '').trim().slice(0, 120), href: a.href, selector: cssPath(a) }));
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
    if (proto) {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value); else el.value = value;
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ---------- actions ----------

  async function handleAction(type, payload = {}) {
    switch (type) {
      case 'ping':
        return { ok: true, data: { pong: true, url: location.href } };

      case 'get_page_info':
        return { ok: true, data: getPageInfo() };

      case 'get_page_text':
        return { ok: true, data: { text: cleanText(payload.maxLength || 20000) } };

      case 'get_page_html': {
        const max = payload.maxLength || 50000;
        let html = document.documentElement.outerHTML;
        if (html.length > max) html = html.slice(0, max) + '\n…[truncated]';
        return { ok: true, data: { html } };
      }

      case 'get_elements':
        return { ok: true, data: { elements: getElements(payload.limit || 100) } };

      case 'get_forms':
        return { ok: true, data: { forms: getForms() } };

      case 'get_links':
        return { ok: true, data: { links: getLinks(payload.limit || 100) } };

      case 'get_element': {
        const el = findElement(payload);
        if (!el) return { ok: false, error: 'Element not found' };
        return { ok: true, data: { element: describeElement(el), html: el.outerHTML.slice(0, 5000) } };
      }

      case 'click': {
        const el = findElement(payload);
        if (!el) return { ok: false, error: 'Element not found for click' };
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        await new Promise((r) => setTimeout(r, 150));
        el.click();
        return { ok: true, data: { clicked: describeElement(el) } };
      }

      case 'type': {
        const el = findElement(payload);
        if (!el) return { ok: false, error: 'Element not found for type' };
        el.focus();
        const incoming = String(payload.text ?? '');
        const existing = payload.clear === false ? String(el.value ?? el.textContent ?? '') : '';
        setNativeValue(el, existing + incoming);
        if (payload.submit) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
          const form = el.closest('form');
          if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
        }
        return { ok: true, data: { typed: describeElement(el) } };
      }

      case 'fill_form': {
        const fields = payload.fields || {};
        const results = {};
        for (const [sel, val] of Object.entries(fields)) {
          const el = document.querySelector(sel);
          if (!el) { results[sel] = 'not found'; continue; }
          if (el.tagName === 'SELECT') {
            el.value = val;
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            setNativeValue(el, String(val));
          }
          results[sel] = 'filled';
        }
        return { ok: true, data: { results } };
      }

      case 'select_option': {
        const el = findElement(payload);
        if (!el) return { ok: false, error: 'Select not found' };
        el.value = payload.value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, data: { selected: payload.value } };
      }

      case 'scroll': {
        const amount = payload.amount || 600;
        if (payload.selector) {
          const el = document.querySelector(payload.selector);
          if (!el) return { ok: false, error: 'Scroll target not found' };
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          const dir = payload.direction === 'up' ? -1 : 1;
          window.scrollBy({ top: dir * amount, behavior: 'smooth' });
        }
        await new Promise((r) => setTimeout(r, 300));
        return { ok: true, data: { scrollY: window.scrollY } };
      }

      case 'highlight': {
        const el = findElement(payload);
        if (!el) return { ok: false, error: 'Element not found for highlight' };
        el.scrollIntoView({ block: 'center' });
        const prev = el.style.outline;
        el.style.outline = '3px solid #f43f5e';
        el.style.outlineOffset = '2px';
        setTimeout(() => { el.style.outline = prev; }, payload.duration || 2000);
        return { ok: true, data: { highlighted: describeElement(el) } };
      }

      case 'wait_for': {
        const timeout = payload.timeout || 5000;
        const start = Date.now();
        while (Date.now() - start < timeout) {
          if (findElement(payload)) return { ok: true, data: { found: true, waitedMs: Date.now() - start } };
          await new Promise((r) => setTimeout(r, 200));
        }
        return { ok: false, error: 'Timed out waiting for element' };
      }

      case 'execute': {
        if (!payload.code) return { ok: false, error: 'No code provided' };
        try {
          // eslint-disable-next-line no-new-func
          const fn = new Function(payload.code);
          const result = fn();
          const value = result instanceof Promise ? await result : result;
          // Only JSON-serializable values can cross the bridge
          return { ok: true, data: { result: JSON.parse(JSON.stringify(value ?? null)) } };
        } catch (err) {
          return { ok: false, error: String(err && err.message ? err.message : err) };
        }
      }

      default:
        return { ok: false, error: `Unknown action: ${type}` };
    }
  }

  // ---------- page-change detection (SPA aware) ----------

  function notifyPageChanged(reason) {
    if (location.href === lastUrl && document.title === lastTitle && reason !== 'dom') return;
    lastUrl = location.href;
    lastTitle = document.title;
    chrome.runtime.sendMessage({ kind: 'page_changed', url: location.href, title: document.title, reason });
  }

  window.addEventListener('popstate', () => notifyPageChanged('navigation'));
  window.addEventListener('hashchange', () => notifyPageChanged('navigation'));

  const observer = new MutationObserver(() => {
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => notifyPageChanged('dom'), 800);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'title'] });

  // ---------- message bridge ----------

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.kind !== 'agent_command') return false;
    handleAction(msg.type, msg.payload || {})
      .then((res) => sendResponse({ kind: 'agent_result', id: msg.id, type: msg.type, ...res }))
      .catch((err) => sendResponse({ kind: 'agent_result', id: msg.id, type: msg.type, ok: false, error: String(err) }));
    return true; // async response
  });

  // Announce readiness
  chrome.runtime.sendMessage({ kind: 'content_ready', url: location.href, title: document.title });
})();
