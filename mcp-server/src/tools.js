import { z } from 'zod';

const tabId = z.number().int().optional().describe('Target tab ID. Omit to use the currently active tab.');
const frameId = z.number().int().optional().describe('Target a specific sub-frame / iframe by its frameId (from browser_list_frames). Omit to target the top frame. Without this, iframe content is unreachable — chrome.scripting only injects into the top frame by default.');
const allFrames = z.boolean().optional().describe('Run in every frame (top document + all iframes) and aggregate results; each result is tagged with its frameId. Coordinates/boxes are frame-relative.');

export function registerTools(server, bridge) {
  const def = (name, description, shape, handler) => {
    server.registerTool(
      name,
      { description, inputSchema: shape },
      async (args = {}) => {
        try {
          const result = await handler(args);
          const text = result == null
            ? 'ok'
            : typeof result === 'string'
              ? result
              : JSON.stringify(result, null, 2);
          return { content: [{ type: 'text', text }] };
        } catch (err) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }],
          };
        }
      }
    );
  };

  // ---- meta ----
  def('browser_status', 'Check whether the browser extension is reachable from this MCP server instance. role=owner means this process talks to the extension directly; role=sibling means it relays through another mcpbrowser instance.', {}, async () => ({
    connected: bridge.isConnected(),
    role: bridge.role,
    port: bridge.port,
  }));

  // ---- tabs ----
  def('browser_list_tabs', 'List all open tabs across all browser windows. Returns id, url, title, active, windowId.', {}, () => bridge.call('listTabs'));

  def('browser_list_frames', 'List all frames in a tab (top document + every iframe) with their frameId, parentFrameId, url and frameType. Use a returned frameId as the `frameId` argument to DOM/eval tools to reach content inside an iframe.', {
    tabId,
  }, (a) => bridge.call('listFrames', a));

  def('browser_new_tab', 'Open a new browser tab.', {
    url: z.string().describe('URL to open.'),
    active: z.boolean().optional().describe('Whether the new tab should be focused (default true).'),
    windowId: z.number().int().optional(),
  }, (a) => bridge.call('newTab', a));

  def('browser_close_tab', 'Close a tab by id.', { tabId: z.number().int() }, (a) => bridge.call('closeTab', a));

  def('browser_activate_tab', 'Focus a tab (bring it to the front of its window).', { tabId: z.number().int() }, (a) => bridge.call('activateTab', a));

  def('browser_navigate', 'Navigate a tab to a URL.', {
    url: z.string(),
    tabId,
    newTab: z.boolean().optional().describe('If true, open in a new tab instead of replacing the current URL.'),
  }, (a) => bridge.call('navigate', a));

  def('browser_go_back', 'Navigate back in the tab history.', { tabId }, (a) => bridge.call('goBack', a));
  def('browser_go_forward', 'Navigate forward in the tab history.', { tabId }, (a) => bridge.call('goForward', a));
  def('browser_reload', 'Reload a tab.', { tabId, bypassCache: z.boolean().optional() }, (a) => bridge.call('reload', a));

  // ---- visual ----
  server.registerTool(
    'browser_screenshot',
    {
      description: 'Capture a screenshot of a tab. Returns an MCP image (default JPEG q=70 to fit token budgets; pass format=png for lossless).',
      inputSchema: {
        tabId,
        format: z.enum(['png', 'jpeg']).optional().describe('Default jpeg.'),
        quality: z.number().int().min(0).max(100).optional().describe('JPEG quality. Default 70.'),
        fullPage: z.boolean().optional().describe('Capture the full scrollable page (requires CDP, attaches the debugger).'),
      },
    },
    async (a = {}) => {
      try {
        const params = { ...a, format: a.format || 'jpeg', quality: a.quality ?? 70 };
        const { dataUrl } = await bridge.call('screenshot', params, { timeoutMs: 60000 });
        const m = /^data:(image\/[^;]+);base64,(.+)$/.exec(dataUrl || '');
        if (!m) throw new Error('Bad screenshot dataUrl from extension');
        return { content: [{ type: 'image', data: m[2], mimeType: m[1] }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }] };
      }
    }
  );

  // ---- DOM / interaction ----
  def('browser_get_dom', 'Get the outerHTML of a selector (or the whole document if no selector).', {
    tabId,
    selector: z.string().optional().describe('CSS selector. Default: documentElement.'),
    maxLength: z.number().int().optional().describe('Truncate HTML output to this many chars (default 200000).'),
    frameId,
  }, (a) => bridge.call('getDom', a));

  def('browser_query', 'Query elements by CSS selector and return a structured summary (tag, text, attrs, bounding box, visibility).', {
    tabId,
    selector: z.string(),
    all: z.boolean().optional().describe('If true, return every match; otherwise return only the first.'),
    limit: z.number().int().optional().describe('Max elements when all=true (default 50).'),
    frameId,
    allFrames,
  }, (a) => bridge.call('query', a));

  def('browser_click', 'Click an element matching a CSS selector.', {
    tabId,
    selector: z.string(),
    index: z.number().int().optional().describe('Which match to click when multiple match (default 0).'),
    useCdp: z.boolean().optional().describe('Use CDP Input.dispatchMouseEvent (more realistic; attaches the debugger). Ignored when frameId is set — iframes use the synthetic click path.'),
    frameId,
  }, (a) => bridge.call('click', a));

  def('browser_type', 'Type text into an input/textarea/contenteditable.', {
    tabId,
    selector: z.string(),
    text: z.string(),
    clear: z.boolean().optional().describe('Clear existing value first (default true).'),
    submit: z.boolean().optional().describe('Dispatch an Enter keydown after typing.'),
    delayMs: z.number().int().optional().describe('Per-character delay; default 0 (paste-style).'),
    frameId,
  }, (a) => bridge.call('type', a));

  def('browser_press_key', 'Dispatch a key press on the focused element (or a selector).', {
    tabId,
    key: z.string().describe('Key value, e.g. "Enter", "Tab", "Escape", "a".'),
    selector: z.string().optional(),
    modifiers: z.object({
      ctrl: z.boolean().optional(),
      shift: z.boolean().optional(),
      alt: z.boolean().optional(),
      meta: z.boolean().optional(),
    }).optional(),
    frameId,
  }, (a) => bridge.call('pressKey', a));

  def('browser_scroll', 'Scroll the page or a specific element.', {
    tabId,
    selector: z.string().optional().describe('Element to scroll into view; if omitted, scroll the window.'),
    x: z.number().optional(),
    y: z.number().optional(),
    behavior: z.enum(['auto', 'smooth']).optional(),
    frameId,
  }, (a) => bridge.call('scroll', a));

  def('browser_wait_for', 'Wait for a selector to appear (and optionally be visible).', {
    tabId,
    selector: z.string(),
    timeoutMs: z.number().int().optional().describe('Default 10000.'),
    visible: z.boolean().optional().describe('Require non-zero size + visibility (default false).'),
    frameId,
  }, (a) => bridge.call('waitFor', a, { timeoutMs: (a.timeoutMs ?? 10000) + 5000 }));

  // ---- JS execution ----
  def('browser_eval', 'Evaluate arbitrary JavaScript in the page. Supports top-level await. Return value is JSON-serialized. Top-frame MAIN world runs via CDP (bypasses page CSP for eval); when frameId/allFrames is set it runs via chrome.scripting instead, which is subject to the frame\'s CSP.', {
    tabId,
    code: z.string().describe('A JS expression or async block. The last expression is the result.'),
    world: z.enum(['MAIN', 'ISOLATED']).optional().describe('MAIN = page context (access window.* globals). ISOLATED = extension content world. Default MAIN.'),
    awaitPromise: z.boolean().optional().describe('Await the resulting promise (default true).'),
    frameId,
    allFrames,
  }, (a) => bridge.call('eval', a));

  // ---- console / network ----
  def('browser_get_console', 'Get buffered console.* messages and uncaught errors from a tab, including cross-origin iframe/worker output (each entry carries frameUrl; null = top document). Requires the debugger to be attached (call browser_attach_debugger first, or this call will auto-attach).', {
    tabId,
    clear: z.boolean().optional().describe('Clear the buffer after reading.'),
    limit: z.number().int().optional(),
    levels: z.array(z.enum(['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'])).optional(),
  }, (a) => bridge.call('getConsole', a));

  def('browser_get_network', 'Get buffered HTTP requests captured via CDP Network domain. Auto-attaches the debugger. Covers cross-origin iframe (OOPIF) and worker requests via flat auto-attach; each entry carries frameUrl (null = top document) so you can tell which frame issued it.', {
    tabId,
    clear: z.boolean().optional(),
    limit: z.number().int().optional(),
    urlFilter: z.string().optional().describe('Substring (case-insensitive) to filter URLs.'),
    includeBody: z.boolean().optional().describe('Include response bodies (slow; off by default).'),
    maxBodyLength: z.number().int().optional().describe('Per-body truncation length when includeBody=true (default 100000). Bodies longer than this get a bodyTruncated field with the original length.'),
  }, (a) => bridge.call('getNetwork', a, { timeoutMs: 60000 }));

  // ---- cookies / storage ----
  def('browser_get_cookies', 'Get cookies. Omit url to list all cookies the extension can see.', {
    url: z.string().optional(),
    name: z.string().optional(),
  }, (a) => bridge.call('getCookies', a));

  def('browser_set_cookie', 'Set a cookie.', {
    url: z.string(),
    name: z.string(),
    value: z.string(),
    domain: z.string().optional(),
    path: z.string().optional(),
    secure: z.boolean().optional(),
    httpOnly: z.boolean().optional(),
    sameSite: z.enum(['no_restriction', 'lax', 'strict']).optional(),
    expirationDate: z.number().optional(),
  }, (a) => bridge.call('setCookie', a));

  def('browser_remove_cookie', 'Remove a cookie.', {
    url: z.string(),
    name: z.string(),
  }, (a) => bridge.call('removeCookie', a));

  def('browser_get_storage', 'Read localStorage or sessionStorage of a tab.', {
    tabId,
    type: z.enum(['local', 'session']),
    key: z.string().optional().describe('If provided, return only this key; otherwise return all entries.'),
    frameId,
  }, (a) => bridge.call('getStorage', a));

  def('browser_set_storage', 'Set a localStorage or sessionStorage value.', {
    tabId,
    type: z.enum(['local', 'session']),
    key: z.string(),
    value: z.string(),
    frameId,
  }, (a) => bridge.call('setStorage', a));

  def('browser_clear_storage', 'Clear localStorage / sessionStorage / both for a tab.', {
    tabId,
    target: z.enum(['local', 'session', 'all']).optional(),
    frameId,
  }, (a) => bridge.call('clearStorage', a));

  // ---- raw CDP power-user passthrough ----
  def('browser_cdp', 'Raw Chrome DevTools Protocol passthrough. Attaches the debugger to the tab if not already attached. Powerful — gives full DevTools access (Page, DOM, Network, Runtime, Emulation, Performance, etc.).', {
    tabId,
    method: z.string().describe('CDP method, e.g. "Page.captureScreenshot", "Runtime.evaluate", "DOM.getDocument".'),
    params: z.record(z.any()).optional(),
  }, (a) => bridge.call('cdp', a, { timeoutMs: 60000 }));

  def('browser_attach_debugger', 'Explicitly attach the chrome.debugger to a tab. Shows the yellow "extension is debugging this browser" banner. Required for network/console/CDP tools, but they auto-attach on first use too.', {
    tabId,
  }, (a) => bridge.call('attachDebugger', a));

  def('browser_detach_debugger', 'Detach the chrome.debugger from a tab (or all tabs). Clears the yellow banner.', {
    tabId: z.number().int().optional(),
    all: z.boolean().optional(),
  }, (a) => bridge.call('detachDebugger', a));

  // ---- emulation ----
  def('browser_set_viewport', 'Override the viewport size and DPR for a tab (CDP Emulation). Useful for responsive testing.', {
    tabId,
    width: z.number().int(),
    height: z.number().int(),
    deviceScaleFactor: z.number().optional(),
    mobile: z.boolean().optional(),
  }, (a) => bridge.call('setViewport', a));

  def('browser_set_user_agent', 'Override the User-Agent for a tab.', {
    tabId,
    userAgent: z.string(),
    acceptLanguage: z.string().optional(),
  }, (a) => bridge.call('setUserAgent', a));
}
