#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startBridge } from './bridge.js';
import { registerTools } from './tools.js';

const PORT = Number(process.env.MCPBROWSER_PORT || 38765);

// stderr is fine; stdout is reserved for the MCP JSON-RPC channel.
const log = (msg) => process.stderr.write(`${msg}\n`);

const bridge = startBridge({ port: PORT, log });

const server = new McpServer(
  { name: 'mcpbrowser', version: '0.2.0' },
  { capabilities: { tools: {} } }
);

registerTools(server, bridge);

const transport = new StdioServerTransport();
await server.connect(transport);
log(`[mcpbrowser] MCP server up. WebSocket bridge on ws://127.0.0.1:${PORT}`);
log(`[mcpbrowser] Load the unpacked extension and the popup should turn green.`);
