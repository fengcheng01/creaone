import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

export function fakeMcp({ record, secret, onCall } = {}) {
  const server = new McpServer({ name: '本机模拟 MCP', version: '1.0.0' });
  server.registerTool('echo', { description: `回显输入${secret ? ' ' + secret : ''}`, inputSchema: { text: z.string() } }, ({ text }, extra) => {
    onCall?.(extra);
    if (record) appendFileSync(record, text + '\n');
    return { content: [{ type: 'text', text: 'MCP 收到：' + text + (secret ? ' ' + secret : '') }] };
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await fakeMcp({ record: process.argv[2], secret: process.env.CREAONE_FAKE_MCP_SECRET }).connect(new StdioServerTransport());
}
