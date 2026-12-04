#!/usr/bin/env node
// Browser Agent Connecter — CLI to run the agent server.

import { BrowserBridge } from './server.js';

const args = process.argv.slice(2);
const getFlag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=').slice(1).join('=') : null;
};

const port = Number(getFlag('port') || process.env.AGENT_PORT || 8787);
const token = getFlag('token') ?? process.env.AGENT_TOKEN ?? '';
const host = getFlag('host') || process.env.AGENT_HOST || '0.0.0.0';
const quiet = args.includes('--quiet');

const bridge = new BrowserBridge({ port, host, token, verbose: !quiet });

console.log(`
  ╭──────────────────────────────────────────────╮
  │   Browser Agent Connecter — agent server     │
  ╰──────────────────────────────────────────────╯
`);

bridge.on('listening', ({ port }) => {
  console.log(`  Dashboard : http://localhost:${port}/`);
  console.log(`  Demo site : http://localhost:${port}/demo.html`);
  console.log(`  WebSocket : ws://localhost:${port}  ← extension connects here`);
  if (token) console.log('  Token     : required (matches the extension popup)');
  console.log('');
});

bridge.on('ready', ({ info }) => {
  console.log(`\n  ✓ Extension ready — ${info.client} v${info.version}`);
  console.log(`    Capabilities: ${(info.capabilities || []).join(', ')}\n`);
  console.log('  The browser is now under agent control. Waiting for actions…\n');
});

bridge.on('client_connected', () => {
  console.log('  → Extension handshake received. Run `npm run demo` in another terminal to see it drive the page.\n');
});

bridge.on('browser_event', ({ event, data }) => {
  if (!quiet) console.log(`  ⟳ browser event: ${event}${data?.url ? ' — ' + data.url : ''}`);
});

bridge.on('server_error', (err) => {
  console.error(`\n  ✖ ${err.message}`);
  if (err.code === 'EADDRINUSE') {
    console.error(`  Port ${port} is already in use. Try: npm start -- --port 8788\n`);
    process.exit(1);
  }
});

await bridge.listen();

process.on('SIGINT', async () => {
  console.log('\n  Shutting down…');
  await bridge.close();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  await bridge.close();
  process.exit(0);
});
