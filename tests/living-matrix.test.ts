import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import type { Express } from 'express';
import { isDeepStrictEqual, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { it, expect, vi } from 'vitest';
import { hello } from './hello-http.js';

const oracle = { properties: {}, required: [], type: 'object' };
const revision = 'c80b16a581ae8f4114bbc55850c64e7faef2600f';

async function listen(app: Express) {
  const instance = app.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  const addr = instance.address();
  if (!addr || typeof addr === 'string') throw Error('missing fixture address');
  return {
    url: 'http://127.0.0.1:' + addr.port + '/mcp',
    async close() {
      const closed = once(instance, 'close');
      instance.close();
      instance.closeAllConnections();
      await closed;
    },
  };
}

async function setup(
  mode: string,
  run: (inspector: string, target: string, stats: ReturnType<typeof hello>['stats']) => Promise<void>,
) {
  const { app, stats } = hello(mode);
  const target = await listen(app);
  try {
    vi.stubEnv('LOG_LEVEL', 'silent')
      .stubEnv('MCP_AUTH_TOKEN', 'fixture-only')
      .stubEnv('INSPECTOR_TIMEOUT_MS', mode === 'timeout' ? '300' : '2000')
      .stubEnv('INSPECTOR_ALLOWED_TARGETS', target.url);
    vi.resetModules();
    const { createHttpApp } = await import('../src/server.js');
    const inspector = await listen(createHttpApp());
    try {
      await run(inspector.url, target.url, stats);
    } finally {
      await inspector.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await target.close();
    await vi.waitFor(() => expect(stats.active).toBe(0));
    expect(stats.leaked).toBe(false);
  }
}

// Trusted setup supplies both addresses. The caller may only select a fixture ID and tool.
function profile(inspector: string, target: string, allowed: (id: string, tool: string) => boolean) {
  return async (id: string, tool: string) => {
    const permitted = () => id === 'hello-http' && tool === 'hello' && allowed(id, tool) === true;
    const start = performance.now();
    let schemaFingerprint: string | undefined;
    let serverRevision: string | undefined;
    const report = (outcome: string) => ({
      outcome,
      transport: 'streamable-http',
      serverRevision,
      stdioReference: revision,
      schemaFingerprint,
      latencyMs: performance.now() - start,
    });
    if (!permitted()) return report('denied');
    const client = new Client({ name: 'external-observer', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(inspector), {
      requestInit: {
        headers: { authorization: 'Bearer fixture-only', 'x-visitor': 'must-not-leak' },
      },
    });
    const signal = AbortSignal.timeout(4500);
    async function check(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool(
        { name: 'inspector.' + name, arguments: { targetUrl: target, ...args } },
        undefined,
        { signal },
      );
      const item = Array.isArray(result.content) && result.content[0];
      if (!Array.isArray(result.content) || !item || item.type !== 'text' || result.content.length !== 1)
        throw Error('missing result');
      if (result.isError) throw Error(/timed out/.test(item.text) ? 'timeout' : 'unavailable');
      return JSON.parse(item.text);
    }
    try {
      await client.connect(transport, { signal });
      const ping = await check('ping_server');
      if (
        ping.ok !== true ||
        !isDeepStrictEqual(ping.serverVersion, { name: 'controlled-http-hello', version: '1.0.0' })
      )
        return report('unexpected_server');
      serverRevision = ping.serverVersion.version;
      const { tools } = await check('list_capabilities');
      if (
        !Array.isArray(tools) ||
        tools.length !== 1 ||
        tools[0].name !== 'hello' ||
        !isDeepStrictEqual(tools[0].inputSchema, oracle)
      )
        return report('invalid_schema');
      schemaFingerprint = 'sha256:' + createHash('sha256').update(JSON.stringify(oracle)).digest('hex');
      if (!permitted()) return report('denied');
      const result = await check('invoke_tool_test', { toolName: tool, arguments: {} });
      const exact =
        (!('isError' in result) || result.isError === false) &&
        isDeepStrictEqual(result.content, [{ type: 'text', text: 'Hello, stdio World!' }]);
      return report(exact ? 'match' : 'wrong_text');
    } catch (error) {
      return report(
        signal.aborted || (error instanceof Error && error.message === 'timeout') ? 'timeout' : 'unavailable',
      );
    } finally {
      await client.close();
    }
  };
}

it('does no IO for unknown fixtures or tools', () =>
  setup('normal', async (inspector, target, stats) => {
    const inspect = profile(inspector, target, () => true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      expect((await inspect(target, 'hello')).outcome).toBe('denied');
      expect((await inspect('hello-http', 'write')).outcome).toBe('denied');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(stats.connections).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  }));

it('honours withdrawal after schema discovery', () =>
  setup('normal', async (inspector, target, stats) => {
    let grants = 1;
    const result = await profile(inspector, target, () => grants-- > 0)('hello-http', 'hello');
    expect(result.outcome).toBe('denied');
    expect(result.schemaFingerprint).toBeTruthy();
    expect(stats.calls).toBe(0);
  }));

it.each([
  ['normal', 'match', 1],
  ['wrong', 'wrong_text', 1],
  ['invalid', 'invalid_schema', 0],
  ['timeout', 'timeout', 1],
] as const)(
  'checks %s through the unchanged inspector',
  (mode, outcome, calls) =>
    setup(mode, async (inspector, target, stats) => {
      const result = await profile(inspector, target, () => true)('hello-http', 'hello');
      expect(result).toMatchObject({ outcome, serverRevision: '1.0.0', transport: 'streamable-http' });
      expect(result.latencyMs).toBeGreaterThan(0);
      if (calls) expect(result.schemaFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(stats.calls).toBe(calls);
    }),
  10000,
);

it.skipIf(!process.env.MATRIXLAB_PYTHON)(
  'also matches the pinned MatrixLab oracle from a separate process',
  () =>
    setup('normal', async (inspector, target, stats) => {
      const { stdout } = await promisify(execFile)(
        process.env.MATRIXLAB_PYTHON!,
        ['tests/inspect_from_matrixlab.py', inspector, target],
        { timeout: 10000 },
      );
      expect(JSON.parse(stdout)).toEqual({ revision, match: true });
      expect(stats.calls).toBe(1);
    }),
  15000,
);
