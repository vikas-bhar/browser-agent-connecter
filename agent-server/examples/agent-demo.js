// Demo: start an agent server and drive whichever browser connects to it.
//
//   1. browser:  load the extension (chrome://extensions → Load unpacked),
//                keep the server URL at ws://127.0.0.1:8787 and click Connect
//   2. terminal: npm run demo
//
// The demo opens its own server on the same port, so stop `npm start` first.

import { BrowserBridge } from '../src/server.js';

const portArg = process.argv.indexOf('--port');
const port = portArg !== -1 ? Number(process.argv[portArg + 1]) : Number(process.env.AGENT_PORT || 8787);

const bridge = new BrowserBridge({ port, verbose: false });

try {
  await bridge.listen();
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    console.log(`\nPort ${port} is already in use (is \`npm start\` running?).`);
    console.log(`Stop it, or run: npm run demo -- --port ${port + 1}`);
    console.log(`…and set the extension's server URL to ws://127.0.0.1:${port + 1}\n`);
    process.exit(1);
  }
  throw err;
}

console.log(`Agent server on ws://127.0.0.1:${port}`);
console.log('Waiting for the browser extension to connect…');

const connected = await bridge.waitForClient(120_000);
if (!connected) {
  console.error('No browser connected within 2 minutes. Is the extension installed and connected?');
  await bridge.close();
  process.exit(1);
}

// Give the handshake a moment to arrive
await new Promise((r) => setTimeout(r, 500));

try {
  console.log('\n— Page info —');
  const info = await bridge.pageInfo();
  console.log(JSON.stringify(info.data, null, 2).slice(0, 800));

  console.log('\n— Readable text (first 500 chars) —');
  const text = await bridge.pageText(500);
  console.log(text.data?.text);

  console.log('\n— Interactive elements (first 10) —');
  const els = await bridge.elements(10);
  for (const el of els.data?.elements || []) {
    console.log(`  <${el.tag}> ${el.selector}  "${(el.text || '').slice(0, 50)}"`);
  }

  console.log('\n— Links (first 10) —');
  const links = await bridge.links(10);
  for (const l of links.data?.links || []) {
    console.log(`  ${l.text.slice(0, 40)} → ${l.href}`);
  }

  console.log('\n— Highlight the first heading —');
  const hi = await bridge.highlight({ selector: 'h1' });
  console.log(hi.ok ? '  ✓ highlighted h1 on the page' : `  ✖ ${hi.error}`);

  console.log('\nDone. The browser is under agent control — build your flow here.\n');
} catch (err) {
  console.error('Demo failed:', err.message);
} finally {
  await bridge.close();
  process.exit(0);
}
