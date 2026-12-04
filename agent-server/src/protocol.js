// Shared wire protocol definitions between agent server and extension.
//
// Extension  ──►  Server
//   { type: 'hello', client, version, capabilities }
//   { type: 'result', id, ok, data?, error? }
//   { type: 'event', event, data }
//   { type: 'pong', ts }
//
// Server  ──►  Extension
//   { type: 'welcome', agent, serverVersion }
//   { type: 'action', id, action, payload, tabId? }
//   { type: 'batch', id, actions: [{ id, action, payload }], stopOnError? }
//   { type: 'ping', ts }

export const PROTOCOL_VERSION = 1;

export const ACTIONS = [
  'get_page_info',
  'get_page_text',
  'get_page_html',
  'get_elements',
  'get_forms',
  'get_links',
  'get_element',
  'click',
  'type',
  'fill_form',
  'select_option',
  'scroll',
  'highlight',
  'wait_for',
  'execute',
  'navigate',
  'reload',
  'back',
  'forward',
  'list_tabs',
  'new_tab',
  'screenshot',
];

export function makeAction(id, action, payload = {}, tabId) {
  return { type: 'action', id, action, payload, ...(tabId != null ? { tabId } : {}) };
}

export function makeBatch(id, actions, options = {}) {
  return { type: 'batch', id, actions, ...options };
}

export function makeWelcome(agent = 'browser-agent-connecter-server') {
  return { type: 'welcome', agent, serverVersion: PROTOCOL_VERSION };
}
