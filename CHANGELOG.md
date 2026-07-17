# Changelog

本项目的版本变更记录，格式大致遵循 [Keep a Changelog](https://keepachangelog.com/)。

## [0.2.0] - 2026-07-17

### Changed
- **扩展弹窗 UI 全面重做**（`extension/popup.html` / `popup.css` / `popup.js`）：
  - 视觉上改用 Material You 3 风格（圆角卡片、分层 surface 配色、浅色/深色自动跟随系统），品牌色定为蓝色系以区分同类项目。
  - 信息架构从"从上到下堆一串区块"改成底部双视图导航：
    - **本标签页**：当前 tab 的来源/标题 + 一个三态分段控件（已阻止 / 本次会话 / 始终允许），直接切换访问级别，取代原来"两个各自 disable 的按钮"。内部页面 / 无活动标签页时显示专门的限制态卡片。
    - **管理权限**：已放行来源、已放行标签页、连接设置分别收进可折叠 accordion；"危险操作"（全局放行 + 撤销所有权限）合并成一张有独立标题、内部分隔线的整块卡片，不再是两个视觉上贴在一起的独立元素。
  - 隐藏了 `main` 内容区的滚动条（保留滚动功能，仅不显示滚动条本体）。
- 扩展显示名统一为 **AutoBrowser**（`manifest.json` 的 `name` / `action.default_title`，原为"MCP 浏览器桥接"）；MCP server 内部技术名 `mcpbrowser` 保持不变，避免影响已有的 MCP 客户端配置。
- README 安装说明里的示例路径改为占位符 `<repo>`，并补上 `git clone` 步骤（原先硬编码的本机路径已过期、且不适用于公开仓库）。

### Added
- `LICENSE`（MIT）
- `.gitignore`
- 本 CHANGELOG

### Fixed
- 无（本版本无功能性 bug 修复，聚焦弹窗 UI 与仓库整理）

## [0.1.0] - 初始版本

首个可用版本，建立了整套 mcp-server ↔ Chrome/Edge 扩展桥接：

- stdio MCP server（Node）+ 本地 WebSocket 桥（`mcp-server/`），通过 `browser_*` 系列工具暴露标签页、DOM、交互、JS 执行、console/网络抓取、cookie/storage、CDP 直通、视口/UA 模拟等能力。
- 多实例 owner/sibling 协商：多个 Claude Code 会话可同时挂载同一个 server 而不冲突，owner 挂掉后 sibling 自动接管端口。
- 扩展默认零授权：AI 上来碰不到任何页面，需在弹窗里按 tab / 按 origin / 全局三档手动放行。
- 支持跨源 iframe（OOPIF）与 worker 的 DOM 操作、网络 / console 抓取（flat auto-attach）。
- `browser_cdp` 原始 CDP 透传，作为高级用法的逃生舱口。
