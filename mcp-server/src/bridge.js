import { WebSocketServer, WebSocket } from 'ws';

const DEFAULT_PORT = 38765;
const EXT_ERR = 'Browser extension is not connected. Make sure Chrome/Edge is running with the MCP Browser Bridge extension loaded.';

// Multi-instance bridge.
//
// Several Claude Code sessions each spawn their own copy of this MCP server,
// but only one can own the WebSocket port the browser extension connects to.
// So:
//   - The first process to bind the port becomes the OWNER. It talks to the
//     extension directly and also relays requests on behalf of siblings.
//   - Any later process becomes a SIBLING: it connects to the owner as a
//     client and proxies its tool calls through it.
//   - If the owner dies, siblings race to re-bind the port; one wins and
//     becomes the new owner, the rest reconnect to it. The extension also
//     reconnects on its own.
// Net effect: every session can mount the server without crashing, and they
// transparently share the single browser connection.

export function startBridge({ port = DEFAULT_PORT, log = () => {} } = {}) {
  let role = 'init';            // 'init' | 'owner' | 'sibling'
  let wss = null;               // owner: the WebSocket server
  let extWs = null;             // owner: the extension socket
  const siblings = new Set();   // owner: connected sibling sockets
  let ownerWs = null;           // sibling: socket to the owner
  let reclaimTimer = null;

  // owner: extReqId -> { sibling, sreq } — routes extension replies back to a sibling
  const route = new Map();
  // owner: extReqId -> {resolve,reject,timer} for this process's own calls
  // sibling: sreq    -> {resolve,reject,timer}
  const pending = new Map();
  let nextId = 1;

  const strErr = (e) => (typeof e === 'string' ? e : JSON.stringify(e));

  function isConnected() {
    if (role === 'owner') return !!extWs && extWs.readyState === WebSocket.OPEN;
    if (role === 'sibling') return !!ownerWs && ownerWs.readyState === WebSocket.OPEN;
    return false;
  }

  // ----------------------------------------------------------------- OWNER
  function tryBecomeOwner() {
    const server = new WebSocketServer({ host: '127.0.0.1', port });
    server.on('listening', () => {
      role = 'owner';
      wss = server;
      log(`[bridge] OWNER — listening on ws://127.0.0.1:${port}`);
    });
    server.on('connection', (ws) => onOwnerConnection(ws));
    server.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        try { server.close(); } catch {}
        becomeSibling();
      } else {
        log(`[bridge] owner server error: ${err.message}`);
      }
    });
  }

  function onOwnerConnection(ws) {
    ws.on('error', () => {});
    // The first message identifies the peer: {role:'extension'|'sibling'}.
    ws.once('message', (firstRaw) => {
      let first;
      try { first = JSON.parse(firstRaw.toString()); } catch { first = {}; }
      const peer = first.role || 'extension'; // default keeps older extensions working

      if (peer === 'sibling') {
        siblings.add(ws);
        ws.on('message', (raw) => {
          let m; try { m = JSON.parse(raw.toString()); } catch { return; }
          onSiblingRequest(ws, m);
        });
        ws.on('close', () => {
          siblings.delete(ws);
          for (const [eid, rt] of route) if (rt.sibling === ws) route.delete(eid);
        });
        return;
      }

      // extension
      if (extWs && extWs !== ws) { try { extWs.close(4000, 'replaced'); } catch {} }
      extWs = ws;
      log('[bridge] extension connected');
      ws.on('message', (raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        onExtensionMessage(m);
      });
      ws.on('close', () => { if (extWs === ws) { extWs = null; log('[bridge] extension disconnected'); } });
      try { ws.send(JSON.stringify({ hello: true, server: 'mcpbrowser', version: '0.2.0' })); } catch {}
      // If a role-less first message was actually a reply, process it.
      if (first && first.role === undefined && first.id != null) onExtensionMessage(first);
    });
  }

  function onExtensionMessage(msg) {
    if (!msg || msg.hello || msg.ping) return;
    if (msg.id == null) return;
    const rt = route.get(msg.id);
    if (rt) {
      route.delete(msg.id);
      if (rt.sibling.readyState === WebSocket.OPEN) {
        rt.sibling.send(JSON.stringify({ sresp: rt.sreq, result: msg.result, error: msg.error }));
      }
      return;
    }
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(strErr(msg.error)));
      else p.resolve(msg.result);
    }
  }

  function onSiblingRequest(ws, msg) {
    if (!msg || msg.sreq == null || !msg.method) return;
    if (!extWs || extWs.readyState !== WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ sresp: msg.sreq, error: EXT_ERR })); } catch {}
      return;
    }
    const eid = nextId++;
    route.set(eid, { sibling: ws, sreq: msg.sreq });
    setTimeout(() => {
      if (route.has(eid)) {
        route.delete(eid);
        try { ws.send(JSON.stringify({ sresp: msg.sreq, error: `Timeout forwarding ${msg.method}` })); } catch {}
      }
    }, (msg.timeoutMs || 30000) + 5000);
    try { extWs.send(JSON.stringify({ id: eid, method: msg.method, params: msg.params || {} })); }
    catch (e) {
      route.delete(eid);
      try { ws.send(JSON.stringify({ sresp: msg.sreq, error: String(e) })); } catch {}
    }
  }

  // --------------------------------------------------------------- SIBLING
  function becomeSibling() {
    role = 'sibling';
    connectToOwner();
  }

  function connectToOwner() {
    let ws;
    try { ws = new WebSocket(`ws://127.0.0.1:${port}`); }
    catch { scheduleReclaim(); return; }
    ownerWs = ws;
    ws.on('open', () => {
      log('[bridge] SIBLING — connected to owner');
      try { ws.send(JSON.stringify({ role: 'sibling' })); } catch {}
    });
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.sresp == null) return;
      const p = pending.get(m.sresp);
      if (p) {
        pending.delete(m.sresp);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(strErr(m.error)));
        else p.resolve(m.result);
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (ownerWs === ws) ownerWs = null;
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('Owner connection lost; retrying.')); }
      pending.clear();
      scheduleReclaim(); // owner may have died — try to take over
    });
  }

  function scheduleReclaim() {
    clearTimeout(reclaimTimer);
    const jitter = 200 + Math.floor(Math.random() * 600); // avoid thundering herd
    reclaimTimer = setTimeout(() => { role = 'init'; tryBecomeOwner(); }, jitter);
  }

  // ------------------------------------------------------------- shared API
  function call(method, params = {}, { timeoutMs = 30000 } = {}) {
    return new Promise((resolve, reject) => {
      if (role === 'owner') {
        if (!extWs || extWs.readyState !== WebSocket.OPEN) return reject(new Error(EXT_ERR));
        const id = nextId++;
        const timer = setTimeout(() => {
          if (pending.has(id)) { pending.delete(id); reject(new Error(`Timeout after ${timeoutMs}ms while calling ${method}`)); }
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try { extWs.send(JSON.stringify({ id, method, params })); }
        catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
      } else if (role === 'sibling') {
        if (!ownerWs || ownerWs.readyState !== WebSocket.OPEN) {
          return reject(new Error('mcpbrowser owner not reachable yet; try again in a moment.'));
        }
        const sreq = nextId++;
        const timer = setTimeout(() => {
          if (pending.has(sreq)) { pending.delete(sreq); reject(new Error(`Timeout after ${timeoutMs}ms while calling ${method}`)); }
        }, timeoutMs);
        pending.set(sreq, { resolve, reject, timer });
        try { ownerWs.send(JSON.stringify({ sreq, method, params, timeoutMs })); }
        catch (e) { pending.delete(sreq); clearTimeout(timer); reject(e); }
      } else {
        reject(new Error('mcpbrowser bridge is starting up; try again in a moment.'));
      }
    });
  }

  function close() {
    clearTimeout(reclaimTimer);
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('bridge closing')); }
    pending.clear();
    route.clear();
    try { if (ownerWs) ownerWs.close(); } catch {}
    for (const s of siblings) { try { s.close(); } catch {} }
    siblings.clear();
    try { if (extWs) extWs.close(); } catch {}
    extWs = null;
    if (wss) { try { wss.close(); } catch {} wss = null; }
    role = 'init';
  }

  tryBecomeOwner();

  return {
    call,
    isConnected,
    close,
    port,
    get role() { return role; },
  };
}
