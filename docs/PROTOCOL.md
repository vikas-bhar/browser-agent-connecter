# Wire protocol

The extension (WebSocket **client**) talks to the agent server (WebSocket **server**).
Every frame is a JSON object with a `type` field. Definition of record:
[`agent-server/src/protocol.js`](../agent-server/src/protocol.js).

```
Extension  ── ws://host:8787 ──►  Agent server  ── MCP / JS ──►  Agent (LLM)
```

## Message types

### Extension → server

| `type` | Fields | Meaning |
|---|---|---|
| `hello` | `client`, `version`, `capabilities[]`, `extensions` | Sent once after the socket opens |
| `result` | `id`, `ok`, `data?`, `error?` | Reply to an `action`/`batch` |
| `event` | `event`, `data` | Unsolicited browser event |
| `pong` | `ts` | Keep-alive reply |

### Server → extension

| `type` | Fields | Meaning |
|---|---|---|
| `welcome` | `agent`, `serverVersion` | Accepted; sent immediately on connect |
| `action` | `id`, `action`, `payload`, `tabId?` | Run one action |
| `batch` | `id`, `actions[]`, `stopOnError?` | Run actions in order |
| `ping` | `ts` | Keep-alive |

Every `action`/`batch` gets exactly one `result` with the same `id`.

## Actions

`payload` is action-specific; common shapes below.

| Action | Payload | Result data |
|---|---|---|
| `get_page_info` | `{}` | `{ url, title, origin, language, meta[], headings[] }` |
| `get_page_text` | `{ maxLength? }` | `{ text }` |
| `get_page_html` | `{ maxLength? }` | `{ html }` |
| `get_elements` | `{ limit? }` | `{ elements[] }` — `{tag, selector, text, rect, visible, …}` |
| `get_forms` | `{}` | `{ forms[] }` — fields with `name`, `type`, `required` |
| `get_links` | `{ limit? }` | `{ links[] }` — `{text, href, selector}` |
| `get_element` | `{ selector \| text }` | `{ element, html }` |
| `click` | `{ selector \| text }` | `{ clicked }` |
| `type` | `{ selector \| text, text, clear?, submit? }` | `{ typed }` |
| `fill_form` | `{ fields: { selector: value } }` | `{ results }` |
| `select_option` | `{ selector, value }` | `{ selected }` |
| `scroll` | `{ direction?, amount?, selector? }` | `{ scrollY }` |
| `highlight` | `{ selector \| text, duration? }` | `{ highlighted }` |
| `wait_for` | `{ selector \| text, timeout? }` | `{ found, waitedMs }` |
| `execute` | `{ code }` | `{ result }` — must be JSON-serializable |
| `navigate` | `{ url, timeout? }` | `{ url, title, tabId }` |
| `reload` | `{}` | `{ tabId }` |
| `back` / `forward` | `{}` | `{ tabId }` |
| `list_tabs` | `{}` | `{ tabs[] }` |
| `new_tab` | `{ url?, active? }` | `{ tabId, url }` |
| `screenshot` | `{ format?, quality? }` | `{ dataUrl, format }` |

Element targeting: pass `selector` (CSS) **or** `text` (case-insensitive visible text).
`selector` wins when both are present.

## Example session

```jsonc
// server → extension
{ "type": "welcome", "agent": "browser-agent-connecter-server", "serverVersion": 1 }

// extension → server
{ "type": "hello", "client": "browser-agent-connecter-extension", "version": "1.0.0",
  "capabilities": ["get_page_info", "click", "type"] }

// server → extension
{ "type": "action", "id": "6f1c…", "action": "click", "payload": { "selector": "#buy" } }

// extension → server
{ "type": "result", "id": "6f1c…", "ok": true, "data": { "clicked": { "tag": "button" } } }

// extension → server (unsolicited)
{ "type": "event", "event": "page_changed",
  "data": { "url": "https://shop.example/cart", "title": "Cart", "reason": "navigation" } }
```

## Events

| event | When | data |
|---|---|---|
| `page_changed` | SPA route change or significant DOM change | `{ url, title, reason }` |
| `content_ready` | Content script injected into a page | `{ url, tabId }` |
| `tab_navigated` | A tab finished loading | `{ tabId, url, title }` |

## Reliability

- **Timeouts** — server rejects a pending request after 30 s (`requestTimeoutMs`).
- **Reconnect** — the service worker reconnects with exponential backoff (1 s → 30 s) and a 30 s keep-alive alarm.
- **Injection fallback** — if the content script is missing (page loaded before install), the worker injects `content.js` via `chrome.scripting.executeScript` before retrying.
- **Restricted pages** — `chrome://`, `edge://`, the Web Store and PDF viewers reject injection; the agent receives an explicit error instead of a hang.

## Authentication

Optional shared token. The server compares `?token=` (or the `x-agent-token` header) to
`AGENT_TOKEN` and closes the socket with code `4001` on mismatch.
Other close codes: `4002` (too many clients), `1001` (server shutting down).
