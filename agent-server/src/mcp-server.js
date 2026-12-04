// Browser Agent Connecter — MCP server
// Exposes the browser as Model Context Protocol tools so MCP clients
// (Claude Desktop, Cursor, etc.) can read and control web pages.
//
// Usage:
//   node src/mcp-server.js            # stdio transport (for Claude Desktop)
//
// It connects to a running agent server (or starts its own in-process one).

import { BrowserBridge } from './server.js';
import { createInterface } from 'node:readline';

const bridge = new BrowserBridge({
  port: Number(process.env.AGENT_PORT || 8787),
  token: process.env.AGENT_TOKEN || '',
  verbose: false,
});

// ---------- MCP tool definitions ----------

const TOOLS = [
  {
    name: 'browser_get_page',
    description: 'Get information about the currently open page: URL, title, meta, headings and readable text.',
    inputSchema: {
      type: 'object',
      properties: {
        includeText: { type: 'boolean', description: 'Include the readable page text (default true)' },
        maxLength: { type: 'number', description: 'Max characters of text (default 10000)' },
      },
    },
  },
  {
    name: 'browser_get_elements',
    description: 'List visible interactive elements on the page with stable CSS selectors, so you can click or type into them.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Max elements (default 60)' } },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element identified by a CSS selector or by its visible text.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element' },
        text: { type: 'string', description: 'Visible text to find if no selector is given' },
      },
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input, textarea or contenteditable element. Optionally press Enter/submit.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        text: { type: 'string' },
        submit: { type: 'boolean', description: 'Submit the field after typing' },
        clear: { type: 'boolean', description: 'Clear existing value first (default true)' },
      },
      required: ['selector', 'text'],
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page up or down, or scroll a specific element into view.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number', description: 'Pixels to scroll (default 600)' },
        selector: { type: 'string', description: 'Scroll this element into view instead' },
      },
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the active tab to a URL and wait for the page to load.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
  {
    name: 'browser_extract_links',
    description: 'List links on the page with their text and href.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number' } },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a screenshot of the visible area of the page (returns a base64 data URL).',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ---------- tool dispatch ----------

async function callTool(name, args = {}) {
  switch (name) {
    case 'browser_get_page': {
      const info = await bridge.pageInfo();
      const out = { ok: true, page: info.data };
      if (args.includeText !== false) {
        const text = await bridge.pageText(args.maxLength || 10000);
        out.text = text.data?.text || '';
      }
      return out;
    }
    case 'browser_get_elements':
      return (await bridge.elements(args.limit || 60)).data;
    case 'browser_click':
      return (await bridge.click({ selector: args.selector, text: args.text })).data;
    case 'browser_type':
      return (await bridge.type({ selector: args.selector }, args.text, {
        submit: !!args.submit,
        clear: args.clear !== false,
      })).data;
    case 'browser_scroll':
      return (await bridge.scroll(args)).data;
    case 'browser_navigate':
      return (await bridge.navigate(args.url)).data;
    case 'browser_extract_links':
      return (await bridge.links(args.limit || 100)).data;
    case 'browser_screenshot':
      return (await bridge.screenshot({})).data;
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------- minimal MCP stdio implementation ----------

const rl = createInterface({ input: process.stdin });

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

await bridge.listen();

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  const { id, method, params } = msg;

  try {
    switch (method) {
      case 'initialize':
        respond(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'browser-agent-connecter', version: '1.0.0' },
        });
        break;

      case 'tools/list':
        respond(id, { tools: TOOLS });
        break;

      case 'tools/call': {
        const { name, arguments: args } = params || {};
        try {
          const result = await callTool(name, args || {});
          respond(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          });
        } catch (err) {
          respond(id, {
            content: [{ type: 'text', text: `Error: ${err.message}` }],
            isError: true,
          });
        }
        break;
      }

      case 'notifications/initialized':
      case 'ping':
        if (id != null) respond(id, {});
        break;

      default:
        if (id != null) respondError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (id != null) respondError(id, -32603, err.message);
  }
});

process.on('SIGINT', async () => { await bridge.close(); process.exit(0); });
