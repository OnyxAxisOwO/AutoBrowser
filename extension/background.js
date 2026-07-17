// MCP Browser Bridge — background service worker.
// Connects to the local MCP server over WebSocket and exposes browser
// automation primitives (tabs, scripting, chrome.debugger / CDP).

const DEFAULT_PORT = 38765;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;
const HEARTBEAT_MS = 25000;
// Ring-buffer caps for captured CDP events (per tab). Generous — the service
// worker can hold plenty, and truncating debug data is worse than the memory.
const MAX_NETWORK = 3000;
const MAX_CONSOLE = 5000;

// ---------------------------------------------------------------------------
// Connection state
// ---------------------------------------------------------------------------
let ws = null;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer = null;
let connected = false;

// Per-tab debugger state.
//   debuggerTabs: Map<tabId, { network: Request[], console: ConsoleEntry[], wantNetwork: bool, wantConsole: bool }>
const debuggerTabs = new Map();
// Network requests indexed by CDP requestId for streaming updates.
const reqIndex = new Map();

// ---------------------------------------------------------------------------
// Access control (privacy gate)
// ---------------------------------------------------------------------------
// The AI cannot touch any page by default. The user has to grant access from
// the extension popup. Three modes, combined with OR:
//   - sessionTabs:      per-tab allow until the tab closes / SW restarts
//   - originAllowlist:  persistent allow for a specific origin (stored)
//   - globalAllow:      blanket "allow any page" toggle (off by default)
let globalAllow = false;
const originAllowlist = new Set();   // e.g. "https://example.com"
const sessionTabs = new Set();        // tabIds (number)
let accessLoaded = loadAccessState();

async function loadAccessState() {
  const { mcpbrowserAccess } = await chrome.storage.local.get('mcpbrowserAccess');
  if (mcpbrowserAccess) {
    globalAllow = !!mcpbrowserAccess.globalAllow;
    for (const o of mcpbrowserAccess.originAllowlist || []) originAllowlist.add(o);
  }
}
async function saveAccessState() {
  await chrome.storage.local.set({
    mcpbrowserAccess: {
      globalAllow,
      originAllowlist: Array.from(originAllowlist),
    },
  });
  broadcastAccess();
}
function broadcastAccess() {
  chrome.runtime.sendMessage({
    kind: 'access',
    globalAllow,
    originAllowlist: Array.from(originAllowlist),
    sessionTabs: Array.from(sessionTabs),
  }).catch(() => {});
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}
function isInternal(origin) {
  return !origin || origin === 'null' ||
         origin.startsWith('chrome:') || origin.startsWith('edge:') ||
         origin.startsWith('chrome-extension:') || origin.startsWith('about:') ||
         origin.startsWith('devtools:');
}
function isOriginAllowed(origin) {
  if (!origin) return false;
  return originAllowlist.has(origin);
}
async function isTabAllowed(tabId) {
  await accessLoaded;
  if (globalAllow) return true;
  if (sessionTabs.has(tabId)) return true;
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return false; }
  return isOriginAllowed(originOf(tab.url));
}
async function assertTabAccess(tabId) {
  if (await isTabAllowed(tabId)) return;
  let url = '';
  try { url = (await chrome.tabs.get(tabId)).url || ''; } catch {}
  const origin = originOf(url) || '(unknown origin)';
  throw new Error(
    `Access denied for tab ${tabId} (${origin}). ` +
    `Click the MCP Browser extension icon and grant access to this tab or its origin.`
  );
}
async function assertUrlAccess(url) {
  await accessLoaded;
  if (globalAllow) return;
  if (isOriginAllowed(originOf(url))) return;
  throw new Error(
    `Access denied for ${url}. ` +
    `Open the MCP Browser extension popup and allow this origin first.`
  );
}
function cookieMatchesAllowlist(cookie) {
  if (globalAllow) return true;
  const d = (cookie.domain || '').toLowerCase().replace(/^\./, '');
  for (const o of originAllowlist) {
    let h;
    try { h = new URL(o).hostname.toLowerCase(); } catch { continue; }
    if (h === d || h.endsWith('.' + d) || d.endsWith('.' + h)) return true;
  }
  return false;
}

async function getPort() {
  const { mcpbrowserPort } = await chrome.storage.local.get('mcpbrowserPort');
  return Number(mcpbrowserPort) || DEFAULT_PORT;
}

function broadcastStatus() {
  chrome.runtime.sendMessage({ kind: 'status', connected }).catch(() => {});
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const port = await getPort();
  const url = `ws://127.0.0.1:${port}`;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    connected = true;
    reconnectDelay = RECONNECT_MIN_MS;
    // Identify ourselves so the owning server knows this is the extension
    // (not another MCP-server sibling). Must be the first message we send.
    try { ws.send(JSON.stringify({ role: 'extension' })); } catch {}
    broadcastStatus();
    chrome.alarms.create('mcpbrowser-heartbeat', { periodInMinutes: HEARTBEAT_MS / 60000 });
  };
  ws.onclose = () => {
    connected = false;
    broadcastStatus();
    scheduleReconnect();
  };
  ws.onerror = () => { /* onclose will fire */ };
  ws.onmessage = (evt) => onMessage(evt.data);
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    connect();
  }, reconnectDelay);
}

async function onMessage(raw) {
  let msg;
  try { msg = JSON.parse(typeof raw === 'string' ? raw : await raw.text()); } catch { return; }
  if (msg.hello) return;
  const { id, method, params } = msg;
  if (id == null || !method) return;
  try {
    const result = await dispatch(method, params || {});
    safeSend({ id, result: result === undefined ? null : result });
  } catch (err) {
    safeSend({ id, error: err && err.message ? err.message : String(err) });
  }
}

function safeSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

// Keep the SW alive while the WS is connected.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'mcpbrowser-heartbeat') {
    if (!connected) {
      connect();
    } else if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ ping: Date.now() })); } catch {}
    }
  }
});

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
// Kick off immediately when the SW loads.
connect();

// Popup queries / mutations.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return;
  switch (msg.kind) {
    case 'get-status':
      sendResponse({ connected });
      return;
    case 'reconnect':
      try { ws && ws.close(); } catch {}
      connect();
      sendResponse({ ok: true });
      return;
    case 'set-port':
      chrome.storage.local.set({ mcpbrowserPort: Number(msg.port) || DEFAULT_PORT })
        .then(() => { try { ws && ws.close(); } catch {} connect(); sendResponse({ ok: true }); });
      return true;
    case 'get-access':
      (async () => {
        await accessLoaded;
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const origin = tab ? originOf(tab.url) : null;
        sendResponse({
          globalAllow,
          originAllowlist: Array.from(originAllowlist),
          sessionTabs: Array.from(sessionTabs),
          currentTab: tab ? {
            id: tab.id, url: tab.url, title: tab.title, origin,
            internal: isInternal(origin),
            allowedSession: sessionTabs.has(tab.id),
            allowedOrigin: origin ? originAllowlist.has(origin) : false,
          } : null,
        });
      })();
      return true;
    case 'set-global-allow':
      (async () => { globalAllow = !!msg.value; await saveAccessState(); sendResponse({ ok: true, globalAllow }); })();
      return true;
    case 'allow-origin':
      (async () => {
        if (msg.origin) originAllowlist.add(msg.origin);
        await saveAccessState();
        sendResponse({ ok: true, originAllowlist: Array.from(originAllowlist) });
      })();
      return true;
    case 'revoke-origin':
      (async () => {
        originAllowlist.delete(msg.origin);
        await saveAccessState();
        sendResponse({ ok: true, originAllowlist: Array.from(originAllowlist) });
      })();
      return true;
    case 'allow-tab':
      (async () => {
        if (typeof msg.tabId === 'number') sessionTabs.add(msg.tabId);
        broadcastAccess();
        sendResponse({ ok: true, sessionTabs: Array.from(sessionTabs) });
      })();
      return true;
    case 'revoke-tab':
      (async () => {
        sessionTabs.delete(msg.tabId);
        broadcastAccess();
        sendResponse({ ok: true, sessionTabs: Array.from(sessionTabs) });
      })();
      return true;
    case 'revoke-all':
      (async () => {
        globalAllow = false;
        originAllowlist.clear();
        sessionTabs.clear();
        await saveAccessState();
        sendResponse({ ok: true });
      })();
      return true;
  }
});

// Clean up debugger / session-grant state if a tab closes.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (debuggerTabs.has(tabId)) debuggerTabs.delete(tabId);
  if (sessionTabs.has(tabId)) { sessionTabs.delete(tabId); broadcastAccess(); }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null) debuggerTabs.delete(source.tabId);
});

chrome.debugger.onEvent.addListener((source, eventName, eventParams) => {
  const tabId = source.tabId;
  if (tabId == null) return;
  // Flat-mode auto-attach lifecycle (child iframe/worker sessions).
  if (eventName === 'Target.attachedToTarget') { onChildAttached(tabId, eventParams); return; }
  if (eventName === 'Target.detachedFromTarget') { onChildDetached(tabId, eventParams); return; }
  const state = debuggerTabs.get(tabId);
  if (!state) return;
  // source.sessionId is set for events coming from a child session (iframe/worker).
  handleCdpEvent(tabId, state, eventName, eventParams, source.sessionId);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function resolveTabId(maybeId, { requireAccess = true } = {}) {
  let id;
  if (typeof maybeId === 'number') {
    id = maybeId;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) throw new Error('No active tab found');
    id = tab.id;
  }
  if (requireAccess) await assertTabAccess(id);
  return id;
}

// `target` is either a tabId (number) or a flat-session Debuggee
// { tabId, sessionId } — the latter routes the command to an auto-attached
// child target (e.g. a cross-origin iframe) so we can drive its own CDP domains.
function cdpSend(target, method, params = {}) {
  const debuggee = typeof target === 'number' ? { tabId: target } : target;
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(debuggee, method, params, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(`${method}: ${err.message}`));
      else resolve(result);
    });
  });
}

async function ensureDebugger(tabId, { wantNetwork = false, wantConsole = false } = {}) {
  let state = debuggerTabs.get(tabId);
  if (!state) {
    await new Promise((resolve, reject) => {
      chrome.debugger.attach({ tabId }, '1.3', () => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(`attach: ${err.message}`));
        else resolve();
      });
    });
    // childSessions: sessionId -> { url, type } for auto-attached OOPIF/worker targets.
    state = { network: [], console: [], wantNetwork: false, wantConsole: false, autoAttach: false, childSessions: new Map() };
    debuggerTabs.set(tabId, state);
  }
  // Once we care about network or console, enable flat auto-attach so that
  // cross-origin iframes (OOPIFs, separate renderer processes) and workers —
  // whose network/console events never reach the top-level session — attach as
  // child sessions we can enable domains on. Best-effort: on older Chrome or if
  // blocked, fall back to top-frame-only capture.
  if ((wantNetwork || wantConsole) && !state.autoAttach) {
    try {
      await cdpSend(tabId, 'Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      });
      state.autoAttach = true;
    } catch { /* keep going with top-session-only capture */ }
  }
  if (wantNetwork && !state.wantNetwork) {
    await cdpSend(tabId, 'Network.enable', {});
    state.wantNetwork = true;
    // Catch up any children that attached before Network was wanted.
    for (const sessionId of state.childSessions.keys()) {
      cdpSend({ tabId, sessionId }, 'Network.enable', {}).catch(() => {});
    }
  }
  if (wantConsole && !state.wantConsole) {
    await cdpSend(tabId, 'Runtime.enable', {});
    await cdpSend(tabId, 'Log.enable', {}).catch(() => {});
    state.wantConsole = true;
    for (const sessionId of state.childSessions.keys()) {
      cdpSend({ tabId, sessionId }, 'Runtime.enable', {}).catch(() => {});
      cdpSend({ tabId, sessionId }, 'Log.enable', {}).catch(() => {});
    }
  }
  return state;
}

// A child target (iframe/worker) just auto-attached. Enable the same domains
// the tab is capturing on its session, and recurse so nested OOPIFs attach too.
async function onChildAttached(tabId, { sessionId, targetInfo }) {
  const state = debuggerTabs.get(tabId);
  if (!state || !sessionId) return;
  state.childSessions.set(sessionId, { url: targetInfo?.url, type: targetInfo?.type });
  const child = { tabId, sessionId };
  // Propagate auto-attach to this child so its own sub-frames attach as well.
  cdpSend(child, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  if (state.wantNetwork) cdpSend(child, 'Network.enable', {}).catch(() => {});
  if (state.wantConsole) {
    cdpSend(child, 'Runtime.enable', {}).catch(() => {});
    cdpSend(child, 'Log.enable', {}).catch(() => {});
  }
}

function onChildDetached(tabId, { sessionId }) {
  const state = debuggerTabs.get(tabId);
  if (state && sessionId) state.childSessions.delete(sessionId);
}

// requestIds are only unique within a CDP session, so key the index by
// (sessionId, requestId) to avoid collisions between the top page and iframes.
function reqKey(sessionId, requestId) { return `${sessionId || ''}#${requestId}`; }

function handleCdpEvent(tabId, state, name, p, sessionId) {
  // Network ----------------------------------------------------------------
  if (name === 'Network.requestWillBeSent') {
    const child = sessionId ? state.childSessions.get(sessionId) : null;
    const entry = {
      requestId: p.requestId,
      sessionId: sessionId || null,          // needed to fetch the body from the right session
      frameUrl: child ? child.url : null,    // the iframe/worker this request came from (null = top document)
      url: p.request.url,
      method: p.request.method,
      headers: p.request.headers,
      postData: p.request.postData,
      startedAt: p.timestamp,
      type: p.type,
      status: null,
      statusText: null,
      responseHeaders: null,
      mimeType: null,
      encodedDataLength: 0,
      finishedAt: null,
      failed: false,
    };
    state.network.push(entry);
    reqIndex.set(reqKey(sessionId, p.requestId), entry);
    if (state.network.length > MAX_NETWORK) {
      const removed = state.network.shift();
      reqIndex.delete(reqKey(removed.sessionId, removed.requestId));
    }
  } else if (name === 'Network.responseReceived') {
    const e = reqIndex.get(reqKey(sessionId, p.requestId));
    if (e) {
      e.status = p.response.status;
      e.statusText = p.response.statusText;
      e.responseHeaders = p.response.headers;
      e.mimeType = p.response.mimeType;
      e.remoteIp = p.response.remoteIPAddress;
    }
  } else if (name === 'Network.loadingFinished') {
    const e = reqIndex.get(reqKey(sessionId, p.requestId));
    if (e) { e.finishedAt = p.timestamp; e.encodedDataLength = p.encodedDataLength; }
  } else if (name === 'Network.loadingFailed') {
    const e = reqIndex.get(reqKey(sessionId, p.requestId));
    if (e) { e.failed = true; e.errorText = p.errorText; e.finishedAt = p.timestamp; }
  }
  // Console ----------------------------------------------------------------
  else if (name === 'Runtime.consoleAPICalled') {
    state.console.push({
      kind: 'console',
      level: p.type,
      args: p.args.map(remoteObjectToValue),
      stackTrace: p.stackTrace,
      frameUrl: childUrl(state, sessionId),
      ts: p.timestamp,
    });
    if (state.console.length > MAX_CONSOLE) state.console.shift();
  } else if (name === 'Runtime.exceptionThrown') {
    const ex = p.exceptionDetails;
    state.console.push({
      kind: 'exception',
      level: 'error',
      text: ex.text + (ex.exception ? `: ${ex.exception.description || ex.exception.value}` : ''),
      url: ex.url,
      line: ex.lineNumber,
      column: ex.columnNumber,
      stackTrace: ex.stackTrace,
      frameUrl: childUrl(state, sessionId),
      ts: p.timestamp,
    });
    if (state.console.length > MAX_CONSOLE) state.console.shift();
  } else if (name === 'Log.entryAdded') {
    const e = p.entry;
    state.console.push({
      kind: 'log',
      level: e.level,
      text: e.text,
      source: e.source,
      url: e.url,
      frameUrl: childUrl(state, sessionId),
      ts: e.timestamp,
    });
    if (state.console.length > MAX_CONSOLE) state.console.shift();
  }
}

// URL of the iframe/worker a child-session event came from (null = top document).
function childUrl(state, sessionId) {
  return sessionId ? (state.childSessions.get(sessionId)?.url || null) : null;
}

function remoteObjectToValue(obj) {
  if (!obj) return null;
  if ('value' in obj) return obj.value;
  if (obj.unserializableValue) return obj.unserializableValue;
  if (obj.description) return obj.description;
  return { type: obj.type, subtype: obj.subtype, className: obj.className };
}

// Run `func` in the page. By default chrome.scripting only injects into the
// TOP frame — which is why anything inside an <iframe> was previously
// untouchable. Pass a numeric `frameId` (from listFrames) to target a specific
// sub-frame, or `allFrames: true` to run in every frame and get all results.
async function execInTab(tabId, func, args = [], { world = 'ISOLATED', frameId, allFrames = false } = {}) {
  const target = { tabId };
  if (allFrames) target.allFrames = true;
  else if (frameId != null) target.frameIds = [frameId];
  const results = await chrome.scripting.executeScript({ target, world, func, args });
  if (!results || !results.length) throw new Error('executeScript returned no results');
  if (allFrames) {
    // One InjectionResult per frame: { frameId, result?, error? }.
    return results.map((r) => (r.error
      ? { frameId: r.frameId, error: r.error }
      : { frameId: r.frameId, result: r.result }));
  }
  const r = results[0];
  if (r.error) throw new Error(r.error);
  return r.result;
}

// ---------------------------------------------------------------------------
// RPC dispatch
// ---------------------------------------------------------------------------
async function dispatch(method, params) {
  switch (method) {
    case 'listTabs': return listTabs();
    case 'listFrames': return listFrames(params);
    case 'newTab': return newTab(params);
    case 'closeTab': return closeTab(params);
    case 'activateTab': return activateTab(params);
    case 'navigate': return navigate(params);
    case 'goBack': return goBack(params);
    case 'goForward': return goForward(params);
    case 'reload': return reload(params);
    case 'screenshot': return screenshot(params);
    case 'getDom': return getDom(params);
    case 'query': return query(params);
    case 'click': return click(params);
    case 'type': return typeText(params);
    case 'pressKey': return pressKey(params);
    case 'scroll': return scroll(params);
    case 'waitFor': return waitFor(params);
    case 'eval': return evalCode(params);
    case 'getConsole': return getConsole(params);
    case 'getNetwork': return getNetwork(params);
    case 'getCookies': return getCookies(params);
    case 'setCookie': return setCookie(params);
    case 'removeCookie': return removeCookie(params);
    case 'getStorage': return getStorage(params);
    case 'setStorage': return setStorage(params);
    case 'clearStorage': return clearStorage(params);
    case 'cdp': return cdp(params);
    case 'attachDebugger': return attachDebugger(params);
    case 'detachDebugger': return detachDebugger(params);
    case 'setViewport': return setViewport(params);
    case 'setUserAgent': return setUserAgent(params);
    default: throw new Error(`Unknown method: ${method}`);
  }
}

// ---- Tabs ---------------------------------------------------------------
async function listTabs() {
  await accessLoaded;
  const tabs = await chrome.tabs.query({});
  const out = await Promise.all(tabs.map(async (t) => {
    const allowed = await isTabAllowed(t.id);
    if (allowed) {
      return {
        id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId,
        status: t.status, audible: t.audible, pinned: t.pinned, incognito: t.incognito,
        allowed: true,
      };
    }
    return {
      id: t.id, active: t.active, windowId: t.windowId, incognito: t.incognito,
      origin: originOf(t.url), allowed: false, redacted: true,
    };
  }));
  return out;
}

// Enumerate every frame in a tab (top document + all iframes) so callers can
// discover a frameId to target with the DOM/eval tools.
async function listFrames({ tabId }) {
  const id = await resolveTabId(tabId);
  const frames = await chrome.webNavigation.getAllFrames({ tabId: id });
  if (!frames) return [];
  return frames.map((f) => ({
    frameId: f.frameId,
    parentFrameId: f.parentFrameId,
    url: f.url,
    frameType: f.frameType,           // 'outermost_frame' | 'sub_frame' | 'fenced_frame'
    documentId: f.documentId,
    errorOccurred: f.errorOccurred,
  }));
}

async function newTab({ url, active = true, windowId }) {
  // Opening a new tab is allowed; controlling it later still requires a grant.
  const tab = await chrome.tabs.create({ url, active, windowId });
  return { id: tab.id, url: tab.url, windowId: tab.windowId };
}

async function closeTab({ tabId }) {
  await assertTabAccess(tabId);
  await chrome.tabs.remove(tabId);
  return { closed: tabId };
}

async function activateTab({ tabId }) {
  await assertTabAccess(tabId);
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { id: tab.id };
}

async function navigate({ url, tabId, newTab: openNew }) {
  if (openNew) return newTab({ url });
  const id = await resolveTabId(tabId);
  const t = await chrome.tabs.update(id, { url });
  return { id: t.id, url };
}

async function goBack({ tabId }) { await chrome.tabs.goBack(await resolveTabId(tabId)); return { ok: true }; }
async function goForward({ tabId }) { await chrome.tabs.goForward(await resolveTabId(tabId)); return { ok: true }; }
async function reload({ tabId, bypassCache }) {
  await chrome.tabs.reload(await resolveTabId(tabId), { bypassCache: !!bypassCache });
  return { ok: true };
}

// ---- Screenshot ---------------------------------------------------------
async function screenshot({ tabId, format = 'png', quality, fullPage }) {
  const id = await resolveTabId(tabId);
  if (fullPage) {
    await ensureDebugger(id);
    const { data } = await cdpSend(id, 'Page.captureScreenshot', {
      format, quality, captureBeyondViewport: true, fromSurface: true,
    });
    return { dataUrl: `data:image/${format};base64,${data}` };
  }
  const tab = await chrome.tabs.get(id);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format, ...(quality != null ? { quality } : {}),
  });
  return { dataUrl };
}

// ---- DOM ----------------------------------------------------------------
async function getDom({ tabId, selector, maxLength = 200000, frameId }) {
  const id = await resolveTabId(tabId);
  const html = await execInTab(id, (sel) => {
    const el = sel ? document.querySelector(sel) : document.documentElement;
    return el ? el.outerHTML : null;
  }, [selector || null], { frameId });
  if (html == null) throw new Error(selector ? `Selector not found: ${selector}` : 'No documentElement');
  if (html.length > maxLength) {
    return { html: html.slice(0, maxLength), truncated: true, originalLength: html.length };
  }
  return { html, truncated: false };
}

async function query({ tabId, selector, all = false, limit = 50, frameId, allFrames = false }) {
  const id = await resolveTabId(tabId);
  const fn = (sel, all_, lim) => {
    const nodes = all_ ? Array.from(document.querySelectorAll(sel)).slice(0, lim)
                       : [document.querySelector(sel)].filter(Boolean);
    return nodes.map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) &&
                       cs.visibility !== 'hidden' && cs.display !== 'none' &&
                       parseFloat(cs.opacity || '1') > 0;
      const attrs = {};
      for (const a of el.attributes) attrs[a.name] = a.value;
      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || undefined,
        text: (el.textContent || '').trim().slice(0, 500),
        attrs,
        box: { x: r.x, y: r.y, w: r.width, h: r.height },  // box is frame-relative when frameId/allFrames is used
        visible,
      };
    });
  };
  if (allFrames) {
    const perFrame = await execInTab(id, fn, [selector, !!all, limit], { allFrames: true });
    const out = [];
    for (const f of perFrame) {
      if (f.error || !Array.isArray(f.result)) continue;
      for (const el of f.result) out.push({ ...el, frameId: f.frameId });
    }
    return out;
  }
  return execInTab(id, fn, [selector, !!all, limit], { frameId });
}

async function click({ tabId, selector, index = 0, useCdp, frameId }) {
  const id = await resolveTabId(tabId);
  // CDP dispatches mouse events at top-viewport coordinates, which can't target
  // an element inside an iframe. Fall back to the synthetic .click() path there.
  if (useCdp && frameId == null) {
    await ensureDebugger(id);
    const { result } = await cdpSend(id, 'Runtime.evaluate', {
      expression: `(() => { const els = document.querySelectorAll(${JSON.stringify(selector)}); const el = els[${index}]; if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return [r.left + r.width/2, r.top + r.height/2]; })()`,
      returnByValue: true,
    });
    if (!result.value) throw new Error(`Selector not found: ${selector}`);
    const [x, y] = result.value;
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdpSend(id, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
    return { ok: true, x, y };
  }
  return execInTab(id, (sel, i) => {
    const els = document.querySelectorAll(sel);
    const el = els[i];
    if (!el) throw new Error(`Selector not found: ${sel}`);
    el.scrollIntoView({ block: 'center' });
    el.focus?.();
    el.click();
    return { ok: true, matched: els.length };
  }, [selector, index], { frameId });
}

async function typeText({ tabId, selector, text, clear = true, submit = false, delayMs = 0, frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, async (sel, txt, clr, sub, delay) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Selector not found: ${sel}`);
    el.focus?.();
    const isInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    const setVal = (v) => {
      if (isInput) {
        const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = v;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: v }));
      } else {
        throw new Error('Element is not an input/textarea/contenteditable');
      }
    };
    const current = isInput ? el.value : (el.textContent || '');
    if (clr) setVal('');
    if (delay > 0) {
      let acc = clr ? '' : current;
      for (const ch of txt) {
        acc += ch;
        setVal(acc);
        await new Promise((r) => setTimeout(r, delay));
      }
    } else {
      setVal((clr ? '' : current) + txt);
    }
    if (sub) {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true });
      el.dispatchEvent(ev);
      if (el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
    }
    return { ok: true };
  }, [selector, text, !!clear, !!submit, delayMs], { frameId });
}

async function pressKey({ tabId, key, selector, modifiers = {}, frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, (sel, k, mods) => {
    const el = sel ? document.querySelector(sel) : document.activeElement || document.body;
    if (!el) throw new Error('No target element');
    el.focus?.();
    const init = { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, bubbles: true,
      ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return { ok: true };
  }, [selector || null, key, modifiers], { frameId });
}

async function scroll({ tabId, selector, x = 0, y = 0, behavior = 'auto', frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, (sel, x_, y_, beh) => {
    if (sel) {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`Selector not found: ${sel}`);
      el.scrollIntoView({ block: 'center', behavior: beh });
    } else {
      window.scrollTo({ left: x_, top: y_, behavior: beh });
    }
    return { ok: true, x: window.scrollX, y: window.scrollY };
  }, [selector || null, x, y, behavior], { frameId });
}

async function waitFor({ tabId, selector, timeoutMs = 10000, visible = false, frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, async (sel, t, vis) => {
    const start = Date.now();
    const isVisible = (el) => {
      if (!el) return false;
      if (!vis) return true;
      const cs = getComputedStyle(el);
      return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) &&
             cs.visibility !== 'hidden' && cs.display !== 'none' &&
             parseFloat(cs.opacity || '1') > 0;
    };
    while (Date.now() - start < t) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return { found: true, elapsedMs: Date.now() - start };
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timeout waiting for ${sel}`);
  }, [selector, timeoutMs, !!visible], { frameId });
}

// ---- JS evaluation ------------------------------------------------------
async function evalCode({ tabId, code, world = 'MAIN', awaitPromise = true, frameId, allFrames = false }) {
  const id = await resolveTabId(tabId);
  // Function injected via chrome.scripting (ISOLATED, or MAIN for a sub-frame).
  const runner = async (src) => {
    try {
      const fn = new Function(`return (async () => { return (${src}); })();`);
      const v = await fn();
      try { return { ok: true, value: JSON.parse(JSON.stringify(v ?? null)) }; }
      catch { return { ok: true, value: String(v) }; }
    } catch (e) {
      return { ok: false, error: e && e.stack ? e.stack : String(e) };
    }
  };
  // Route through chrome.scripting whenever a specific frame (or all frames) is
  // targeted, or for ISOLATED world. Only default top-frame MAIN uses CDP,
  // which additionally bypasses page CSP for eval and supports top-level await.
  const useScripting = allFrames || frameId != null || world === 'ISOLATED';
  if (useScripting) {
    const scriptWorld = world === 'MAIN' ? 'MAIN' : 'ISOLATED';
    if (allFrames) {
      const perFrame = await execInTab(id, runner, [code], { world: scriptWorld, allFrames: true });
      return perFrame.map((f) => (f.error
        ? { frameId: f.frameId, error: f.error }
        : { frameId: f.frameId, ...f.result }));
    }
    const r = await execInTab(id, runner, [code], { world: scriptWorld, frameId });
    if (!r) throw new Error('No result from executeScript');
    if (!r.ok) throw new Error(r.error);
    return { value: r.value };
  }
  // MAIN world via CDP for proper top-level await + page globals.
  await ensureDebugger(id);
  const wrapped = `(async () => { return (${code}); })()`;
  const res = await cdpSend(id, 'Runtime.evaluate', {
    expression: wrapped,
    awaitPromise: !!awaitPromise,
    returnByValue: true,
    userGesture: true,
    allowUnsafeEvalBlockedByCSP: true,
  });
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    const msg = d.exception?.description || d.text || 'Evaluation error';
    throw new Error(msg);
  }
  return { value: res.result.value, type: res.result.type };
}

// ---- Console / Network --------------------------------------------------
async function getConsole({ tabId, clear, limit, levels }) {
  const id = await resolveTabId(tabId);
  const state = await ensureDebugger(id, { wantConsole: true });
  let entries = state.console;
  if (levels && levels.length) entries = entries.filter((e) => levels.includes(e.level));
  if (limit && entries.length > limit) entries = entries.slice(-limit);
  const copy = entries.slice();
  if (clear) state.console = [];
  return { count: copy.length, entries: copy };
}

async function getNetwork({ tabId, clear, limit, urlFilter, includeBody, maxBodyLength = 100000 }) {
  const id = await resolveTabId(tabId);
  const state = await ensureDebugger(id, { wantNetwork: true });
  let entries = state.network;
  if (urlFilter) {
    const f = urlFilter.toLowerCase();
    entries = entries.filter((e) => (e.url || '').toLowerCase().includes(f));
  }
  if (limit && entries.length > limit) entries = entries.slice(-limit);
  let result = entries.map((e) => ({ ...e }));
  if (includeBody) {
    for (const e of result) {
      try {
        // Bodies for iframe requests must be fetched from that iframe's session.
        const tgt = e.sessionId ? { tabId: id, sessionId: e.sessionId } : id;
        const body = await cdpSend(tgt, 'Network.getResponseBody', { requestId: e.requestId });
        const raw = body.body || '';
        e.body = body.base64Encoded ? `[base64] ${raw.slice(0, maxBodyLength)}` : raw.slice(0, maxBodyLength);
        if (raw.length > maxBodyLength) e.bodyTruncated = raw.length;
      } catch (err) {
        e.bodyError = err.message;
      }
    }
  }
  if (clear) {
    for (const e of state.network) reqIndex.delete(reqKey(e.sessionId, e.requestId));
    state.network = [];
  }
  return { count: result.length, entries: result };
}

// ---- Cookies ------------------------------------------------------------
async function getCookies({ url, name }) {
  await accessLoaded;
  if (url) await assertUrlAccess(url);
  if (name && url) {
    const c = await chrome.cookies.get({ url, name });
    return c ? [c] : [];
  }
  const all = await chrome.cookies.getAll(url ? { url } : {});
  // Without a url filter, return only cookies whose domain matches an allowed origin.
  return url ? all : all.filter(cookieMatchesAllowlist);
}
async function setCookie(details) {
  await assertUrlAccess(details.url);
  return chrome.cookies.set(details);
}
async function removeCookie({ url, name }) {
  await assertUrlAccess(url);
  return chrome.cookies.remove({ url, name });
}

// ---- Storage ------------------------------------------------------------
async function getStorage({ tabId, type, key, frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, (t, k) => {
    const store = t === 'local' ? localStorage : sessionStorage;
    if (k != null) return { [k]: store.getItem(k) };
    const out = {};
    for (let i = 0; i < store.length; i++) {
      const kk = store.key(i);
      out[kk] = store.getItem(kk);
    }
    return out;
  }, [type, key || null], { frameId });
}
async function setStorage({ tabId, type, key, value, frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, (t, k, v) => {
    const store = t === 'local' ? localStorage : sessionStorage;
    store.setItem(k, v);
    return { ok: true };
  }, [type, key, value], { frameId });
}
async function clearStorage({ tabId, target = 'all', frameId }) {
  const id = await resolveTabId(tabId);
  return execInTab(id, (t) => {
    if (t === 'local' || t === 'all') localStorage.clear();
    if (t === 'session' || t === 'all') sessionStorage.clear();
    return { ok: true };
  }, [target], { frameId });
}

// ---- Debugger / CDP -----------------------------------------------------
async function attachDebugger({ tabId }) {
  const id = await resolveTabId(tabId);
  await ensureDebugger(id);
  return { ok: true, tabId: id };
}
async function detachDebugger({ tabId, all }) {
  if (all) {
    const ids = Array.from(debuggerTabs.keys());
    for (const id of ids) {
      try { await new Promise((r) => chrome.debugger.detach({ tabId: id }, r)); } catch {}
      debuggerTabs.delete(id);
    }
    return { detached: ids };
  }
  const id = await resolveTabId(tabId);
  await new Promise((r) => chrome.debugger.detach({ tabId: id }, r));
  debuggerTabs.delete(id);
  return { detached: id };
}
async function cdp({ tabId, method, params }) {
  const id = await resolveTabId(tabId);
  await ensureDebugger(id);
  return cdpSend(id, method, params || {});
}
async function setViewport({ tabId, width, height, deviceScaleFactor = 1, mobile = false }) {
  const id = await resolveTabId(tabId);
  await ensureDebugger(id);
  await cdpSend(id, 'Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor, mobile,
  });
  return { ok: true };
}
async function setUserAgent({ tabId, userAgent, acceptLanguage }) {
  const id = await resolveTabId(tabId);
  await ensureDebugger(id);
  await cdpSend(id, 'Network.setUserAgentOverride', { userAgent, acceptLanguage });
  return { ok: true };
}
