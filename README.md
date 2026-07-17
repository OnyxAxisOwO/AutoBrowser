# AutoBrowser — AI 实时浏览器调试桥

一个把 AI（Claude Code、Claude Desktop、Cursor、任何兼容 MCP 的客户端）和真实浏览器接起来的双件套：

```
┌──────────────┐  stdio MCP   ┌───────────────────┐  WebSocket  ┌────────────────────┐
│  AI 客户端    │ ───────────▶ │  mcp-server (Node)│ ──────────▶ │  Chrome/Edge 扩展  │
│              │ ◀─────────── │                   │ ◀────────── │ (chrome.*/CDP API) │
└──────────────┘              └───────────────────┘             └────────────────────┘
```

- **能开关浏览器、点 DOM、敲键盘、跑任意 JS**
- **能直接走 CDP**：完整的 DevTools 协议（Page / DOM / Network / Runtime / Emulation / Performance …）
- **能抓 console.log 和网络请求**（含响应体）
- **支持多 Tab、可指定 tabId 也可默认当前活动 Tab**
- **默认零授权**：AI 上来碰不到任何页面，必须用户在扩展弹窗里手动放行
- **多实例不崩**：多个 Claude Code 会话同时挂载也没事，自动 owner/sibling 协商 + 故障接管

> 主要面向 Chrome / Edge（MV3，依赖 `chrome.debugger`）。Firefox 也是 MV3 但不支持 `chrome.debugger`，本扩展可加载，但 console/network/CDP 相关功能不可用。

---

## 目录结构

```
AutoBrowser/
├── mcp-server/      # Node.js MCP 服务端（stdio）+ 本地 WebSocket 桥
│   ├── package.json
│   └── src/
│       ├── index.js
│       ├── bridge.js
│       └── tools.js
└── extension/       # Chrome/Edge MV3 扩展
    ├── manifest.json
    ├── background.js
    ├── popup.html
    ├── popup.css
    └── popup.js
```

---

## 安装

### 0. 拿到代码

```powershell
git clone https://github.com/OnyxAxisOwO/AutoBrowser.git
cd AutoBrowser
```

下面的路径都用 `<repo>` 代指你 clone 下来的这个目录（例如 `C:\Users\you\AutoBrowser`）。

### 1. 装 server 依赖

```powershell
cd <repo>\mcp-server
npm install
```

### 2. 把扩展加载进浏览器

1. 打开 `chrome://extensions/`（Edge: `edge://extensions/`）
2. 右上角开启 **"开发者模式"**
3. 点 **"加载已解压的扩展程序"**，选 `<repo>\extension`
4. 在地址栏旁边点扩展图标，弹窗的圆点暂时是红色（server 还没跑）

### 3. 在 MCP 客户端配置 server

#### Claude Desktop / Claude Code

编辑 MCP 配置（Claude Desktop 在 `%APPDATA%\Claude\claude_desktop_config.json`，Claude Code 用 `claude mcp add` 或编辑 settings）：

```json
{
  "mcpServers": {
    "mcpbrowser": {
      "command": "node",
      "args": ["<repo>\\mcp-server\\src\\index.js"]
    }
  }
}
```

Claude Code 一行命令版本：

```powershell
claude mcp add mcpbrowser -- node <repo>\mcp-server\src\index.js
```

#### Cursor

设置 → MCP → Add server，命令同上。

### 4. 验证

重启客户端，让它启动 server。打开浏览器扩展弹窗，圆点变绿即连通。在 AI 里说：

> 用 `browser_list_tabs` 列出当前所有 Tab

如果返回了 Tab 数组，链路就通了。

---

## 可用工具一览

| 工具 | 用途 |
|---|---|
| `browser_status` | 看扩展连没连上（不需要授权） |
| `browser_list_tabs` | 列 tab；**未授权的 tab 只看到 id + origin**，URL/标题被隐藏 |
| `browser_list_frames` | 列出 tab 里所有 frame（顶层 + 每个 iframe），返回 `frameId`/`parentFrameId`/`url`/`frameType`。拿到 `frameId` 就能操作 iframe 里的内容 |
| `browser_new_tab` | 开新 tab（不需要授权；操控这个新 tab 仍需授权） |
| `browser_close_tab` / `browser_activate_tab` | 关闭 / 激活 tab（需授权） |
| `browser_navigate` / `browser_go_back` / `browser_go_forward` / `browser_reload` | 导航 |
| `browser_screenshot` | 截图（`fullPage: true` 全页，走 CDP） |
| `browser_get_dom` | 拿 outerHTML（可指定选择器） |
| `browser_query` | 按选择器返回元素列表（含 box / visible / attrs） |
| `browser_click` | 点元素（`useCdp: true` 真实鼠标事件） |
| `browser_type` | 输入文本（input/textarea/contenteditable） |
| `browser_press_key` | 模拟按键 |
| `browser_scroll` / `browser_wait_for` | 滚动 / 等元素出现 |
| `browser_eval` | 在 MAIN（页面）或 ISOLATED 世界跑 JS，返 JSON |
| `browser_get_console` | 拿 console.log / 异常（CDP Runtime/Log） |
| `browser_get_network` | 拿网络请求（CDP Network，可含响应体） |
| `browser_get_cookies` / `browser_set_cookie` / `browser_remove_cookie` | Cookie |
| `browser_get_storage` / `browser_set_storage` / `browser_clear_storage` | localStorage / sessionStorage |
| `browser_set_viewport` / `browser_set_user_agent` | 模拟设备 / UA |
| `browser_attach_debugger` / `browser_detach_debugger` | 显式接 / 断 chrome.debugger |
| **`browser_cdp`** | **原始 CDP 通道**，逃生舱口：任意 method + params |

第一次使用 console/network/CDP 类工具会自动 attach 调试器，浏览器会出现黄色"扩展正在调试此浏览器"提示条 —— 这是 Chrome 安全机制，无法绕过；不用时可调 `browser_detach_debugger` 移除。

### 操作 iframe 里的内容

`chrome.scripting` 默认**只往顶层 frame 注入**，所以不带 frame 参数时 iframe 里的 DOM 是够不着的。要操作 iframe：

1. 先 `browser_list_frames` 列出所有 frame，找到目标 iframe 的 `frameId`（数字）。
2. 给下面这些工具传 `frameId`，就会在那个 frame 里执行：`browser_get_dom` / `browser_query` / `browser_click` / `browser_type` / `browser_press_key` / `browser_scroll` / `browser_wait_for` / `browser_eval` / `browser_get_storage` / `browser_set_storage` / `browser_clear_storage`。
3. 不确定元素在哪个 frame？`browser_query` / `browser_eval` 支持 `allFrames: true`，会在所有 frame 里跑一遍，每条结果都带上它所在的 `frameId`。

注意：
- `browser_click` 带 `frameId` 时会忽略 `useCdp`，走合成点击（CDP 鼠标事件是顶层视口坐标，进不了 iframe）。
- `browser_eval` 带 `frameId`/`allFrames` 时走 `chrome.scripting`（受该 frame 的 CSP 限制）；只有顶层 MAIN world 走 CDP，能绕过 CSP 的 eval 限制。
- 跨源（OOPIF）iframe 也能操作 —— 扩展有 `<all_urls>` host 权限，`chrome.scripting` 能注入进去；但操作前该 tab/origin 仍需在弹窗里放行。

### 抓 iframe 里的网络 / console

`browser_get_network` 和 `browser_get_console` 现在会**自动覆盖跨源 iframe（OOPIF）和 worker**。原理：一旦开始抓网络/console，扩展会在 tab 上开 flat 模式 `Target.setAutoAttach`，每个跨源子 frame 会 attach 成一个子 session，扩展在每个子 session 上单独 `Network.enable` / `Runtime.enable`，事件汇总回同一个 tab 的缓冲区。

- 每条记录多一个 `frameUrl` 字段：`null` = 顶层文档，否则就是发出该请求 / 打印该日志的 iframe/worker 的 URL。
- `includeBody` 抓响应体时会自动去对应的子 session 取，跨源 iframe 的响应体也能拿到。
- 这是**尽力而为**：老版本 Chrome 或该方法被拦时，会自动退回"只抓顶层 session"（即旧行为），不会报错。
- 不需要你做任何额外操作，照常调 `browser_get_network` / `browser_get_console` 即可。

---

## 用法示例（在 AI 对话里）

- **找 Bug**：「打开 https://example.com，等 `#login` 出现，截全页，把 console 里最近 50 条 error 拉给我」
- **批量调试**：「列所有 Tab，挨个 `browser_eval` 跑 `performance.now()` 拿首屏时间」
- **调插件**：「在 `chrome-extension://xxx/popup.html` 开新 Tab，点 `#submit`，把网络面板里以 `/api/` 开头的请求和响应体都给我」
- **CDP 高级**：「用 `browser_cdp` 调 `Emulation.setCPUThrottlingRate` + `Network.emulateNetworkConditions` 模拟 3G + 4× CPU，再 reload 测首屏」

---

## 隐私 / 授权模型（默认全黑）

AI 默认**碰不到任何页面**。在你不点放行之前：
- 所有 tab 操作（导航、点击、eval、截图、console/网络抓取、storage、CDP）都会被拒绝，返回 `Access denied. Open the MCP Browser extension popup and grant access.`
- `browser_list_tabs` 只能看到 tab 存在（id / 活动状态 / origin），看不到完整 URL 和标题
- cookie 操作必须指定 url，且只有该 url 的 origin 在 allowlist 里才返回

放行方式有三档，可叠加，全部在扩展弹窗里操作：

| 档位 | 范围 | 保留期 | 用法 |
|---|---|---|---|
| **Allow this tab** | 仅当前 tab | 关 tab 或重启浏览器后失效 | 一次性调试某个页面 |
| **Always allow origin** | 该 origin 下所有 tab | 持久（写入 `chrome.storage.local`） | 经常调试某个站 |
| **Allow ALL tabs** | 所有 tab | 持久，含警告确认 | 仅在临时大批量调试时用，用完关掉 |

底部还有 **Revoke everything** 一键全清。

> 「Allow this tab」只对**当前那个 tab 实例**生效；该 tab 导航到别的站点后授权依然有效（沿用 chrome 的 tabId 语义），如果不希望这样，请改用 origin 级授权。

## 多实例 / 多 Claude Code 会话

MCP server 默认会挂载到**每一个** Claude Code 会话，每个会话都 spawn 一个 `node src/index.js`。它们会自动协商，不会互相崩：

- 第一个起来的进程绑定端口 38765，成为 **owner**，直连浏览器扩展
- 后续进程发现端口被占，自动转为 **sibling**，把自己的工具调用通过 owner 转发到扩展
- owner 进程退出后，sibling 之间竞选（带随机抖动避免惊群），胜者接管端口，扩展自动重连过去
- 所有会话因此**共享同一个浏览器连接**，请求由 owner 多路复用 —— 不要求并发，但实际能并发

用 `browser_status` 能看当前实例是 `owner` 还是 `sibling`：

```json
{ "connected": true, "role": "sibling", "port": 38765 }
```

> sibling 模式下 `connected` 表示"连上了 owner"。如果 owner 那头没有扩展，具体调用会返回 `Browser extension is not connected`。

### 端口被孤儿进程占住怎么办

如果某次 Claude Code 是被强制结束（任务管理器 kill / 关机）的，它的子 `node` 可能变成孤儿继续占着端口。**新版代码下这通常无害** —— 新进程会作为 sibling 经孤儿转发，功能照常。但如果你想彻底清掉：

```powershell
# 找出占用 38765 的进程
Get-NetTCPConnection -LocalPort 38765 -State Listen | Select-Object OwningProcess
# 确认是 node 后 kill（把 <PID> 换成上面的值）
Stop-Process -Id <PID> -Force
```

> ⚠️ 从旧版（无 owner/sibling 逻辑）升级上来时，残留的旧孤儿进程**不认识** sibling 协议，会和新进程打架。升级后请务必先 kill 掉所有旧的 mcpbrowser `node` 进程，再重启 Claude Code。

## 其它安全说明

- 扩展只监听 **127.0.0.1**，外网连不上
- 默认端口 `38765`（高位端口，避开常见占用），可在弹窗里改或用环境变量 `MCPBROWSER_PORT` 覆盖
- 任何能跑 `node` 的本机进程都能连上扩展并发 RPC ——但隐私门照样生效，没授权也只能列出 tab id；不过别在不可信环境里挂着
- `browser_cdp` 和 `browser_eval` 给 AI 完整的页面级权限（含读 Cookie、改页面、发请求），且这些都要先放行才能调用

---

## 排错

- **扩展弹窗一直红色**：确认 server 真在跑（命令行能看到 `[mcpbrowser] MCP server up.`）；端口被占用就改端口。
- **`Cannot attach to this target`**：Chrome 不允许同时挂两个 debugger。关掉 DevTools 或其它 debugging 扩展再试。
- **service worker 闲置后掉线**：扩展通过 `chrome.alarms` 保活，正常情况下会自动重连；手动可点弹窗里的 "Reconnect"。
- **Windows 防火墙弹窗**：第一次启动 server 时允许"仅专用网络"即可。

---

## 改造与扩展

- 加新工具：在 `mcp-server/src/tools.js` 里 `def('browser_xxx', ...)`，在 `extension/background.js` 的 `dispatch` switch 里加一个 case，再写处理函数。两端 method 名要一致。
- 想发事件而不是轮询：在 `bridge.js` 里加一个 server → MCP resource subscription，在扩展端的 CDP event handler 里 `safeSend({ event: ..., data: ... })`。

---

## License

[MIT](LICENSE)
