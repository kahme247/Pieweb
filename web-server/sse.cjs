'use strict';
// SSE framing / multiplexing helpers. Every deck frame is one
// `data: <json>\n\n` frame carrying `pane` and `type`; summary streams omit
// `pane`. No event ids, heartbeat comments, or replay buffers.
function formatFrame(frame) { return `data: ${JSON.stringify(frame)}\n\n`; }
function connectedFrame(panes, summary) {
  if (summary) return { type: 'connected' };
  return {
    type: 'connected',
    panes: (panes || []).map((p) => {
      const out = { pane: p.pane, session: p.session || null };
      if (p.state !== undefined) out.state = p.state;
      if (p.error !== undefined) out.error = p.error;
      return out;
    }),
  };
}
function tagFrame(pane, frame) {
  if (!frame || typeof frame !== 'object') return { pane, type: 'unknown' };
  return { ...frame, pane };
}
// Parse a raw SSE byte stream into frames (used by the supervisor when it
// subscribes to a child stream, and by tests).
function parseFrames(text) {
  const out = [];
  for (const chunk of String(text).split('\n\n')) {
    const line = chunk.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    try { out.push(JSON.parse(line.slice(5).trim())); } catch {}
  }
  return out;
}

// A hub of deck clients: each client is { res, panes:Set<string> }.
// broadcast(pane, frame) delivers only to clients subscribed to that pane;
// broadcastAll delivers to every client (e.g. extension UI replay is
// per-pane, so it goes through broadcast, not broadcastAll).
class SseHub {
  constructor() { this.clients = new Set(); }
  add(res, panes) {
    const client = { res, panes: new Set(panes || []) };
    this.clients.add(client);
    return client;
  }
  remove(client) { this.clients.delete(client); }
  get size() { return this.clients.size; }
  subscribersFor(pane) { return [...this.clients].filter((c) => c.panes.has(pane)); }
  broadcast(pane, frame) {
    const data = formatFrame(tagFrame(pane, frame));
    for (const c of this.subscribersFor(pane)) { try { c.res.write(data); } catch { this.clients.delete(c); } }
  }
  broadcastAll(frame) {
    const data = formatFrame(frame);
    for (const c of [...this.clients]) { try { c.res.write(data); } catch { this.clients.delete(c); } }
  }
  send(client, frame) {
    try { client.res.write(formatFrame(frame)); } catch { this.clients.delete(client); }
  }
}

module.exports = { formatFrame, connectedFrame, tagFrame, parseFrames, SseHub };
