// HTTP side of the agent server: serves the control dashboard and a demo site.
// The WebSocket upgrade shares the same port, so the extension keeps using
// ws://127.0.0.1:8787 with no extra port to remember.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export function createHttpHandler(bridge) {
  return async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(body);
    };

    // --- API ---
    if (url.pathname === '/status') {
      return send(200, JSON.stringify(bridge.getStatus()));
    }

    if (url.pathname === '/api/action' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      try {
        const { action, payload } = JSON.parse(body || '{}');
        const result = await bridge.action(action, payload || {});
        return send(200, JSON.stringify(result));
      } catch (err) {
        return send(400, JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // --- static pages ---
    let path = url.pathname === '/' ? '/dashboard.html' : url.pathname;
    if (path === '/demo') path = '/demo.html';
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, '');
    const filePath = join(PUBLIC_DIR, safe);

    try {
      const data = await readFile(filePath);
      const ext = filePath.slice(filePath.lastIndexOf('.'));
      return send(200, data, MIME[ext] || 'application/octet-stream');
    } catch {
      return send(404, '<h1>404</h1><p>Not found</p>', MIME['.html']);
    }
  };
}

export function createHttpServer(bridge) {
  return createServer(createHttpHandler(bridge));
}

export { PUBLIC_DIR };
