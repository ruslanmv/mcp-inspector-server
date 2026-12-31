// Test-only, stateless equivalent of hello. No production imports.
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { isDeepStrictEqual } from 'node:util';

export function hello(mode = 'normal') {
  const app = express();
  const stats = { connections: 0, calls: 0, leaked: false, active: 0 };
  app.use(express.json());
  app.post('/mcp', async (req, res) => {
    stats.connections++;
    stats.leaked ||= Boolean(req.get('authorization') || req.get('x-visitor') || req.get('cookie'));
    const server = new Server({ name: 'controlled-http-hello', version: '1.0.0' }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    stats.active++;
    res.on('close', () => {
      stats.active--;
      void transport.close();
      void server.close();
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: 'hello',
          inputSchema: { type: 'object' as const, properties: {}, required: mode === 'invalid' ? ['name'] : [] },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (params.name !== 'hello' || !isDeepStrictEqual(params.arguments, {}) || ++stats.calls !== 1)
        throw new Error('Rejected invocation');
      if (mode === 'timeout') await new Promise<void>((resolve) => res.once('close', resolve));
      return { content: [{ type: 'text', text: mode === 'wrong' ? 'Hello' : 'Hello, stdio World!' }] };
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return { app, stats };
}
