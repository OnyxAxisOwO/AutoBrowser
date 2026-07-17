# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

mcpbrowser bridges an MCP client (Claude Code, Claude Desktop, Cursor) to a real Chrome/Edge browser tab. It's a two-piece system with no build step — plain Node ESM on one side, an unpacked MV3 extension on the other:

```
AI client --stdio MCP--> mcp-server (Node)  --WebSocket--> browser extension (chrome.* / CDP)
```

## Commands

```powershell
cd mcp-server
npm install          # only dependency install step in the repo; extension has none
npm start             # node src/index.js — runs the stdio MCP server + WS bridge on :38765
```

There is no build, lint, or test suite in this repo — it's plain Node ESM and a manifest-v3 extension loaded unpacked (`chrome://extensions` → "load unpacked" → `extension/`). Verify changes by exercising the actual tool call path end-to-end (see "How to test a change" below), not just by reading the code.

## Architecture

### Two runtimes, one RPC protocol

- **`mcp-server/src/index.js`** — entry point. Starts the WebSocket bridge, registers MCP tools, connects stdio transport.
- **`mcp-server/src/tools.js`** — defines every `browser_*` MCP tool via a `def(name, description, zodShape, handler)` helper. Each handler just calls `bridge.call(method, params)` and JSON-stringifies the result as the MCP tool response. `browser_screenshot` is the one exception, registered directly with `server.registerTool` because it returns an MCP `image` content block instead of text.
- **`mcp-server/src/bridge.js`** — the WebSocket server/client and the multi-instance owner/sibling protocol (see below). Exposes `call(method, params)`, `isConnected()`, `role`.
- **`extension/background.js`** — MV3 service worker. Connects out to the bridge as a WebSocket client, receives `{id, method, params}` RPC messages, `dispatch()`es them to a handler function, replies `{id, result}` or `{id, error}`. This file is the other half of the protocol surface: every tool in `tools.js` has a matching `case` in `dispatch()` here.
- **`extension/popup.js` / `popup.html`** — the access-control UI (grant/revoke buttons), talks to `background.js` via `chrome.runtime.sendMessage`.

**Adding a new tool requires touching both sides and keeping method names in sync**: a `def('browser_xxx', ...)` in `tools.js` calling `bridge.call('xxx', params)`, plus a `case 'xxx': return xxxHandler(params);` in `background.js`'s `dispatch()` plus the handler itself.

### Multi-instance owner/sibling bridge (`bridge.js`)

Every Claude Code session spawns its own `node src/index.js`, but only one process can bind the WebSocket port the extension connects to (default `38765`). This is handled with an owner/sibling election, not a singleton lock:

- First process to bind the port becomes **owner** — talks to the extension directly, and relays calls on behalf of siblings via a `route` map (`extReqId -> {sibling, sreq}`).
- Later processes fail to bind (`EADDRINUSE`) and become **siblings** — they connect to the owner as a WS client and forward their `bridge.call()`s over that connection instead of touching the extension.
- If the owner process dies, siblings detect the disconnect and race (with random jitter) to rebind the port; the winner becomes the new owner and the extension auto-reconnects to it.
- `browser_status` reports `role: 'owner' | 'sibling'` — useful for diagnosing "why didn't my call reach the browser."

When editing `bridge.js`, changes to the wire message shapes (`{id, method, params}` for extension traffic, `{sreq, method, params}` / `{sresp, result, error}` for sibling traffic) must stay consistent across `onOwnerConnection`, `onSiblingRequest`, `call()`, and the extension's `onMessage`/`safeSend` in `background.js` — they're independent implementations of the same protocol, not shared code.

### Privacy/access-control gate (`background.js`)

The AI has **zero access to any page** by default; every tab-touching RPC handler calls `assertTabAccess(tabId)` / `assertUrlAccess(url)` first and throws if not granted. Three additive grant modes, all persisted via `chrome.storage.local` except session grants:
- `sessionTabs` (Set of tabIds) — one tab, until it closes or the service worker restarts
- `originAllowlist` (Set of origin strings) — persistent, one origin
- `globalAllow` (bool) — persistent, every tab

`browser_list_tabs` redacts `url`/`title` for tabs that aren't allowed (`{id, active, windowId, origin, allowed: false, redacted: true}`). Cookie reads without an explicit `url` are filtered through `cookieMatchesAllowlist`. When adding a new tool that touches tab/page/cookie state, it must go through one of these gates — there is no bypass path, and that's intentional (see README's "隐私 / 授权模型").

### Frame / iframe targeting

`chrome.scripting.executeScript` injects into the **top frame only** by default, so anything inside an `<iframe>` is unreachable unless you pass `frameIds`. The `execInTab(tabId, func, args, { frameId, allFrames })` helper in `background.js` centralizes this: `frameId` (the numeric webNavigation frame id, discoverable via `browser_list_frames` → `chrome.webNavigation.getAllFrames`) targets one sub-frame; `allFrames: true` runs in every frame and returns one tagged result per frame. Every DOM/interaction/storage/eval handler threads `frameId` through to this helper. Two consequences to keep in mind when editing:
- CDP-based paths (`click useCdp`, MAIN-world `eval`, mouse coordinates) are top-frame-oriented and don't take a numeric `frameId`. So `click` forces the synthetic path when `frameId` is set, and frame-targeted `eval` routes through `chrome.scripting` (world MAIN or ISOLATED) instead of CDP — trading CDP's CSP-eval bypass for frame reach. The numeric webNavigation frameId and CDP's string frameId are different namespaces; don't try to pass one where the other is expected.
- Cross-origin (OOPIF) iframes work for DOM/eval because host_permissions is `<all_urls>` and `chrome.scripting` injects across origins.

### OOPIF network / console capture (flat auto-attach)

`Network.enable`/`Runtime.enable` on the top-level `chrome.debugger` session do **not** see cross-origin iframe (OOPIF, separate renderer) or worker traffic. To capture it, `ensureDebugger` enables **flat-mode** `Target.setAutoAttach({ autoAttach: true, flatten: true })` on the tab. Key facts, verified empirically against live Chrome:
- Flat auto-attach is *allowed* for `chrome.debugger`; only `flatten: false` (nested mode) and `Target.getTargets` are rejected (`Not allowed`) — so discovery is event-driven, never via getTargets.
- Each child target fires `Target.attachedToTarget` with a `sessionId`; `onChildAttached` records it (in `state.childSessions`), enables the same domains the tab wants on that session, and recursively sets auto-attach so nested OOPIFs attach too.
- Commands to a child go through `cdpSend({ tabId, sessionId }, ...)` — `cdpSend` accepts either a tabId (number) or a `{ tabId, sessionId }` Debuggee. Child-session events arrive with `source.sessionId` set.
- `reqIndex` is keyed by `(sessionId, requestId)` because requestIds are only unique per session. Each network/console entry carries `frameUrl` (null = top document), and `Network.getResponseBody` for an iframe request must be sent to that request's `sessionId`.
- It's best-effort: `setAutoAttach` is wrapped in try/catch so older/blocked Chrome silently falls back to top-session-only capture.

### CDP (chrome.debugger) usage

Console/network capture, full-page screenshots, `browser_cdp`, and MAIN-world `eval` all require `chrome.debugger` attached to the tab (`ensureDebugger()` in `background.js`, lazily attached on first use per tab, tracked in the `debuggerTabs` map). Attaching shows Chrome's "extension is debugging this browser" bar — this is a Chrome security signal that cannot be suppressed. Only one debugger can attach to a tab at a time (DevTools open will conflict with this).

### Read the README first for anything user-facing

`README.md` (Chinese) is the authoritative reference for: the full tool list and what each one does, the three-tier access-grant UX, orphaned-process cleanup after a hard kill, and troubleshooting steps. Don't duplicate that content here — read it when you need tool-level behavior details or are explaining the extension's UI to a user.

## How to test a change

There's no automated test suite; changes are verified by driving the real stdio-MCP-to-extension path:
1. `npm start` in `mcp-server/` (or let an MCP client spawn it) and confirm `[mcpbrowser] MCP server up.` on stderr.
2. Reload the unpacked extension in `chrome://extensions` if `background.js` changed (service workers don't hot-reload).
3. Call `browser_status` — `connected: true` confirms the WS round trip; check `role` if running multiple sessions.
4. Exercise the specific tool end-to-end (e.g. `browser_navigate` + `browser_get_console`) against a real tab you've granted access to via the popup.
