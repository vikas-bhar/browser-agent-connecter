// Browser Agent Connecter — Agent Server
// A WebSocket server that a browser extension connects to. Agents (LLMs,
// scripts, MCP clients) use the BrowserBridge class to drive the browser.

import { WebSocketServer } from 'ws';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION, makeAction } from './protocol.js';
import { createHttpServer } from './http.js';

const DEFAULT_PORT = 8787;
const REQUEST_TIMEOUT_MS = 30_000;

export class BrowserBridge extends EventEmitter {
  constructor(options = {}) {
    super();
    this.port = Number(options.port || process.env.AGENT_PORT || DEFAULT_PORT);
    this.host = options.host || '0.0.0.0';
    this.token = options.token ?? process.env.AGENT_TOKEN ?? '';
    this.requestTimeoutMs = options.requestTimeoutMs || REQUEST_TIMEOUT_MS;
    this.verbose = options.verbose ?? true;
    this.maxClients = options.maxClients || 8;
    this.serveHttp = options.serveHttp !== false; // dashboard + demo playground

    this.httpServer = null;
    this.wss = null;
    this.clients = new Map(); // ws -> { id, info, connectedAt }
    this.pending = new Map(); // requestId -> { resolve, reject, timer, action }
    this.defaultClient = null;
    this.stats = { connections: 0, requests: 0, errors: 0, events: 0, startedAt: null };
  }

  // ---------- lifecycle ----------

  listen() {
    if (this.wss) return this;
    return new Promise((resolve, reject) => {
      if (this.serveHttp) {
        this.httpServer = createHttpServer(this);
      }

      this.wss = this.httpServer
        ? new WebSocketServer({ server: this.httpServer, host: this.host })
        : new WebSocketServer({ host: this.host, port: this.port });

      this.wss.on('listening', () => {
        this.stats.startedAt = Date.now();
        this.log(`Agent server listening on ws://${this.host}:${this.port}`);
        if (this.httpServer) this.log(`Dashboard: http://localhost:${this.port}/  ·  demo site: /demo`);
        if (!this.token) this.log('No AGENT_TOKEN set — connections are unauthenticated.');
        this.emit('listening', { port: this.port });
        resolve(this);
      });

      this.wss.on('error', (err) => {
        this.log(`Server error: ${err.message}`, 'error');
        this.emit('server_error', err);
        reject(err);
      });

      this.httpServer?.on('error', (err) => {
        this.log(`HTTP error: ${err.message}`, 'error');
        this.emit('server_error', err);
        reject(err);
      });

      this.wss.on('connection', (ws, req) => this.onConnection(ws, req));

      if (this.httpServer) {
        this.httpServer.listen(this.port, this.host);
      }
    });
  }

  close() {
    for (const ws of this.clients.keys()) {
      try { ws.close(1001, 'server shutting down'); } catch {}
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Server closed'));
    }
    this.pending.clear();
    this.clients.clear();
    this.defaultClient = null;
    return new Promise((resolve) => {
      const done = () => { this.wss = null; this.httpServer = null; resolve(); };
      if (!this.wss) return resolve();
      this.wss.close(() => {
        if (this.httpServer) this.httpServer.close(done);
        else done();
      });
    });
  }

  // ---------- connections ----------

  onConnection(ws, req) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token') || req.headers['x-agent-token'] || '';

    if (this.token && token !== this.token) {
      this.log('Rejected connection: bad token', 'warn');
      ws.close(4001, 'Unauthorized');
      return;
    }

    if (this.clients.size >= this.maxClients) {
      this.log('Rejected connection: too many clients', 'warn');
      ws.close(4002, 'Too many clients');
      return;
    }

    const id = randomUUID();
    const entry = { id, info: null, connectedAt: Date.now(), capabilities: [] };
    this.clients.set(ws, entry);
    this.stats.connections++;
    this.defaultClient = ws;

    this.log(`Extension connected (${this.clients.size} total) from ${req.socket.remoteAddress}`);
    this.send(ws, { type: 'welcome', agent: 'browser-agent-connecter-server', serverVersion: PROTOCOL_VERSION });
    this.emit('client_connected', { id });

    ws.on('message', (raw) => this.onMessage(ws, raw));
    ws.on('close', () => {
      this.clients.delete(ws);
      if (this.defaultClient === ws) this.defaultClient = null;
      this.log(`Extension disconnected (${this.clients.size} remaining)`);
      this.emit('client_disconnected', { id });
    });
    ws.on('error', (err) => this.log(`Client error: ${err.message}`, 'error'));
  }

  onMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      this.log('Ignoring non-JSON message', 'warn');
      return;
    }

    switch (msg.type) {
      case 'hello': {
        const entry = this.clients.get(ws);
        if (entry) {
          entry.info = msg;
          entry.capabilities = msg.capabilities || [];
        }
        this.log(`Handshake: ${msg.client} v${msg.version} (${(msg.capabilities || []).length} capabilities)`);
        this.emit('ready', { id: entry?.id, info: msg });
        break;
      }

      case 'result': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        if (msg.ok === false) {
          this.stats.errors++;
          p.resolve({ ok: false, error: msg.error || 'Unknown browser error', action: p.action });
        } else {
          p.resolve({ ok: true, data: msg.data ?? msg.results ?? null, action: p.action });
        }
        break;
      }

      case 'event': {
        this.stats.events++;
        this.emit('browser_event', { event: msg.event, data: msg.data });
        break;
      }

      case 'pong':
        break;

      default:
        this.log(`Unknown message type from extension: ${msg.type}`, 'warn');
    }
  }

  send(ws, obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  // ---------- request/response ----------

  isConnected() {
    return !!this.defaultClient && this.defaultClient.readyState === 1 && this.clients.size > 0;
  }

  waitForClient(timeoutMs = 15_000) {
    if (this.isConnected()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.off('client_connected', onConn); resolve(false); }, timeoutMs);
      const onConn = () => { clearTimeout(timer); resolve(true); };
      this.once('client_connected', onConn);
    });
  }

  /**
   * Send one action to the browser and resolve with { ok, data }.
   */
  async action(action, payload = {}, options = {}) {
    if (!this.isConnected()) throw new Error('No browser connected. Open the extension and click Connect.');
    const id = randomUUID();
    const message = makeAction(id, action, payload, options.tabId);
    this.stats.requests++;

    const timeout = options.timeout || this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Action "${action}" timed out after ${timeout}ms`));
      }, timeout);

      this.pending.set(id, { resolve, reject, timer, action });
      this.send(this.defaultClient, message);
    });
  }

  /**
   * Run several actions in order, stopping on the first failure by default.
   */
  async batch(actions, options = {}) {
    if (!this.isConnected()) throw new Error('No browser connected.');
    const id = randomUUID();
    const prepared = actions.map((a) => ({
      id: randomUUID(),
      action: a.action,
      payload: a.payload || {},
      ...(a.tabId != null ? { tabId: a.tabId } : {}),
    }));

    const timeout = options.timeout || this.requestTimeoutMs * Math.max(1, prepared.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Batch timed out after ${timeout}ms`));
      }, timeout);

      this.pending.set(id, { resolve, reject, timer, action: 'batch' });
      this.send(this.defaultClient, {
        type: 'batch',
        id,
        actions: prepared,
        stopOnError: options.stopOnError !== false,
      });
    });
  }

  // Convenience wrappers — the agent-facing API
  pageInfo(opts) { return this.action('get_page_info', {}, opts); }
  pageText(maxLength = 20000, opts) { return this.action('get_page_text', { maxLength }, opts); }
  pageHtml(maxLength = 50000, opts) { return this.action('get_page_html', { maxLength }, opts); }
  elements(limit = 100, opts) { return this.action('get_elements', { limit }, opts); }
  forms(opts) { return this.action('get_forms', {}, opts); }
  links(limit = 100, opts) { return this.action('get_links', { limit }, opts); }
  click(target, opts) { return this.action('click', target, opts); }
  type(target, text, opts = {}) {
    const { tabId, ...rest } = opts;
    return this.action('type', { ...target, text, ...rest }, tabId != null ? { tabId } : {});
  }
  fillForm(fields, opts) { return this.action('fill_form', { fields }, opts); }
  scroll(payload = {}, opts) { return this.action('scroll', payload, opts); }
  highlight(target, opts) { return this.action('highlight', target, opts); }
  waitFor(target, timeout = 5000, opts) { return this.action('wait_for', { ...target, timeout }, opts); }
  navigate(url, opts) { return this.action('navigate', { url }, opts); }
  screenshot(payload = {}, opts) { return this.action('screenshot', payload, opts); }
  execute(code, opts) { return this.action('execute', { code }, opts); }
  listTabs(opts) { return this.action('list_tabs', {}, opts); }
  newTab(url, opts) { return this.action('new_tab', { url }, opts); }

  getStatus() {
    return {
      connected: this.isConnected(),
      clients: this.clients.size,
      port: this.port,
      stats: this.stats,
      clientsInfo: [...this.clients.values()].map((c) => ({
        id: c.id,
        client: c.info?.client || null,
        version: c.info?.version || null,
        connectedAt: c.connectedAt,
        capabilities: c.capabilities,
      })),
    };
  }

  log(message, level = 'info') {
    if (!this.verbose) return;
    const tag = level === 'error' ? '✖' : level === 'warn' ? '⚠' : '●';
    console.log(`${tag} [agent-server] ${message}`);
  }
}

export { PROTOCOL_VERSION };
