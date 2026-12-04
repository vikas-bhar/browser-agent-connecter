# Browser Agent Connecter

Connect **any website** to an **AI agent**.

A Chrome/Edge (Manifest V3) extension that exposes whatever page you're on — text, links, forms, buttons, screenshots — to an AI agent over a local WebSocket, plus a Node agent server that gives your LLM typed **tools** (and an **MCP server** for Claude Desktop / Cursor).

```
┌──────────────┐   WebSocket    ┌───────────────┐    tools     ┌─────────────┐
│  Extension   │ ◄────────────► │ Agent server  │ ◄──────────► │  Your agent │
│  (any site)  │  ws://:8787    │ BrowserBridge │   MCP/JS     │   (LLM)     │
└──────────────┘                └───────────────┘              └─────────────┘
```

## What it can do

| Category | Actions |
|---|---|
| **Read** | page info, readable text, raw HTML, visible elements, forms, links, single element |
| **Interact** | click, type (+submit), fill a whole form, select option, scroll, highlight |
| **Navigate** | open URL, reload, back/forward, new tab, list tabs |
| **Observe** | screenshot (visible area), wait for element, page-change events (SPA aware) |
| **Escape hatch** | `execute` — run JavaScript in the page and get JSON back |

## Quick start

### 1. Install the extension

1. Open `chrome://extensions` (or `edge://extensions`)
2. Enable **Developer mode**
3. **Load unpacked** → select the `extension/` folder

### 2. Run the agent server

```bash
cd agent-server
npm install
npm start
```

You get a control panel at **http://localhost:8787/** and a test page at **/demo.html**.

### 3. Connect

Open the extension popup → server URL `ws://127.0.0.1:8787` → **Connect**.
The popup pill turns green, and the control panel switches to *Browser connected*.

### 4. Drive it

- **Control panel** — click *Page info*, *Elements*, *Screenshot*, or run JS on the connected tab
- **Demo script** — `npm run demo` (stop `npm start` first, or use `--port 8788`)
- **MCP** — point Claude Desktop / Cursor at `src/mcp-server.js` (see below)

## Use from an agent (MCP)

`agent-server/src/mcp-server.js` speaks the Model Context Protocol over stdio and exposes:

`browser_get_page` · `browser_get_elements` · `browser_click` · `browser_type` ·
`browser_scroll` · `browser_navigate` · `browser_extract_links` · `browser_screenshot`

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["/absolute/path/to/browser-agent-connecter/agent-server/src/mcp-server.js"],
      "env": { "AGENT_PORT": "8787" }
    }
  }
}
```

Then in a chat: *"Open the demo shop, list the products with prices, then fill the contact form with my name."*

## Use from code

```js
import { BrowserBridge } from './agent-server/src/server.js';

const bridge = new BrowserBridge({ port: 8787 });
await bridge.listen();
await bridge.waitForClient();

await bridge.navigate('http://localhost:8787/demo.html');
const info   = await bridge.pageInfo();
const text   = await bridge.pageText(8000);
const els    = await bridge.elements(50);
const links  = await bridge.links(30);

await bridge.type({ selector: '#search' }, 'headphones');
await bridge.click({ text: 'Add to cart' });
await bridge.fillForm({ '#name': 'Ada', '#email': 'ada@example.com' });
const shot = await bridge.screenshot();

// several steps in one round trip
await bridge.batch([
  { action: 'navigate', payload: { url: 'https://example.com' } },
  { action: 'get_page_text' },
]);
```

Every method returns `{ ok, data }` or `{ ok: false, error }`.

## HTTP API

The server also exposes the bridge over HTTP (no extension SDK needed):

```bash
curl -s localhost:8787/status
curl -s -X POST localhost:8787/api/action \
  -H 'content-type: application/json' \
  -d '{"action":"get_page_text","payload":{"maxLength":2000}}'
```

## Security model

This gives an agent control of a browser, so treat it like a remote shell:

- **Bind locally by default.** The server listens on `0.0.0.0` so the preview works; on a real machine run `npm start -- --host 127.0.0.1`.
- **Set a token** for anything non-local: `AGENT_TOKEN=secret npm start`, then paste the same token in the extension popup. Connections without it are closed with code `4001`.
- **`execute` runs arbitrary JS** in the active tab. Prefer the typed actions.
- **The extension asks for `<all_urls>`** because it must read whatever site you point it at. It only acts when *you* press Connect.
- **Don't leave it connected** to a tab that's logged into sensitive accounts while an untrusted agent is running.

## Repo layout

```
extension/          Manifest V3 extension (no build step)
  manifest.json
  background.js     service worker: WebSocket client, tab routing, reconnect
  content.js        page actions: read, click, type, scroll, execute
  popup.html/js     connect + quick tests
  options.html/js   server URL, token, auto-connect, action reference
  icons/
agent-server/
  src/server.js     BrowserBridge — WebSocket server + agent API
  src/protocol.js   shared wire protocol
  src/http.js       dashboard + demo site on the same port
  src/mcp-server.js MCP stdio server (8 tools)
  src/cli.js        npm start entry point
  public/           control panel + demo shop (agent playground)
  examples/         agent-demo.js walkthrough
  test/             e2e test with a fake extension
```

## How the pieces talk

1. The **service worker** opens a WebSocket to the agent server (auto-reconnect with backoff, keep-alive alarm).
2. On connect it sends `hello` with its capability list; the server replies `welcome`.
3. The agent calls `bridge.click(...)` → server sends `{type:'action', id, action, payload}`.
4. The worker forwards the action to the **content script** in the active tab, which performs it in the page.
5. The result travels back as `{type:'result', id, ok, data}` and resolves the promise.
6. The content script also pushes **events** (`page_changed`, `content_ready`) so agents can react to SPAs.

Full protocol: `agent-server/src/protocol.js`.

## Tests

No browser needed — the extension logic runs against a stubbed `chrome.*` API and a real DOM.

```bash
npm install       # jsdom for the extension tests
npm test          # 48 checks: content script (24), service worker (12), server (12)
```

| Suite | What it covers |
|---|---|
| `extension/test/content.test.js` | every page action against a jsdom page: text extraction, visibility filtering, typing, events, forms, `execute`, error paths |
| `extension/test/background.test.js` | WebSocket handshake, action routing, content-script injection fallback, restricted pages, batches, event forwarding, UI commands |
| `agent-server/test/e2e.test.js` | server lifecycle, HTTP dashboard, protocol, token auth, batches, events, HTTP action API |

## Docs

- [`docs/PROTOCOL.md`](docs/PROTOCOL.md) — full wire protocol, every action and event

## License

MIT
