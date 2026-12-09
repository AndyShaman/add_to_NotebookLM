const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');

const McpStdioServer = require('../mcp-server/lib/mcp-stdio.js');

const EXPECTED_TOOLS = [
  'ping',
  'list_notebooks',
  'create_notebook',
  'get_sources',
  'get_source',
  'add_url_source',
  'add_text_source',
  'add_tab_pdf',
  'ask_notebook',
  'delete_sources'
];

function createHarness(bridge) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new McpStdioServer({ input, output, bridge });
  server.start();

  let buffer = '';
  const pendingById = new Map();

  output.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pendingById.has(msg.id)) {
        const resolve = pendingById.get(msg.id);
        pendingById.delete(msg.id);
        resolve(msg);
      }
    }
  });

  function sendRequest(method, params = {}, id = Math.floor(Math.random() * 1e6)) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingById.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response to ${method} (id=${id})`));
      }, 2000);

      pendingById.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });

      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async function close() {
    if (typeof server.stop === 'function') {
      await server.stop();
    }
    input.end();
    output.end();
  }

  return { sendRequest, close };
}

describe('v1.4 MCP stdio JSON-RPC server', () => {
  it('handles initialize with protocolVersion, tools capability, and serverInfo', async () => {
    const harness = createHarness({ call: async () => ({}) });
    try {
      const res = await harness.sendRequest(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        },
        1
      );

      assert.equal(res.jsonrpc, '2.0');
      assert.equal(res.id, 1);
      assert.ok(typeof res.result?.protocolVersion === 'string' && res.result.protocolVersion.length > 0);
      assert.deepEqual(res.result?.capabilities, { tools: {} });
      assert.deepEqual(res.result?.serverInfo, {
        name: 'add-to-notebooklm-mcp',
        version: '1.4.0'
      });
    } finally {
      await harness.close();
    }
  });

  it('tools/list returns all 10 Variant A tools with safe add_tab_pdf and delete_sources schemas', async () => {
    const harness = createHarness({ call: async () => ({}) });
    try {
      const res = await harness.sendRequest('tools/list', {}, 2);
      const tools = res.result?.tools;

      assert.ok(Array.isArray(tools));
      assert.deepEqual(
        tools.map(t => t.name).sort(),
        [...EXPECTED_TOOLS].sort()
      );
      assert.equal(tools.length, 10);

      const addTabPdf = tools.find(t => t.name === 'add_tab_pdf');
      assert.ok(addTabPdf);
      assert.equal(Object.hasOwn(addTabPdf.inputSchema?.properties || {}, 'tabId'), false);

      const deleteSources = tools.find(t => t.name === 'delete_sources');
      assert.ok(deleteSources);
      assert.match(deleteSources.description, /extension|settings|включ/i);
    } finally {
      await harness.close();
    }
  });

  it('tools/call ask_notebook forwards to bridge.call and returns citations JSON text content', async () => {
    const calls = [];
    const mockAnswer = {
      answer: 'Grounded summary [1]',
      conversationId: 'conv-1',
      citations: [{ index: 1, sourceId: 'src-1', excerpt: 'Exact source quote' }]
    };
    const harness = createHarness({
      call: async (method, params) => {
        calls.push({ method, params });
        return mockAnswer;
      }
    });

    try {
      const res = await harness.sendRequest(
        'tools/call',
        {
          name: 'ask_notebook',
          arguments: { notebookId: 'nb-1', question: 'Summarize?' }
        },
        3
      );

      assert.deepEqual(calls, [
        { method: 'ask_notebook', params: { notebookId: 'nb-1', question: 'Summarize?' } }
      ]);
      assert.equal(res.result?.isError, undefined);
      assert.equal(res.result?.content?.[0]?.type, 'text');
      const parsed = JSON.parse(res.result.content[0].text);
      assert.deepEqual(parsed, mockAnswer);
    } finally {
      await harness.close();
    }
  });

  it('tools/call returns isError: true with DELETE_DISABLED when bridge rejects, without crashing server', async () => {
    const harness = createHarness({
      call: async method => {
        if (method === 'delete_sources') {
          const err = new Error('Source deletion is disabled in extension settings');
          err.code = 'DELETE_DISABLED';
          throw err;
        }
        return { connected: true, protocolVersion: 1 };
      }
    });

    try {
      const errRes = await harness.sendRequest(
        'tools/call',
        {
          name: 'delete_sources',
          arguments: { notebookId: 'nb-1', sourceIds: ['src-1'] }
        },
        4
      );

      assert.equal(errRes.result?.isError, true);
      assert.equal(errRes.result?.content?.[0]?.type, 'text');
      assert.ok(errRes.result.content[0].text.includes('DELETE_DISABLED'));

      // Server remains alive and serves subsequent requests cleanly
      const pingRes = await harness.sendRequest(
        'tools/call',
        { name: 'ping', arguments: {} },
        5
      );
      assert.equal(pingRes.id, 5);
      assert.equal(pingRes.result?.isError, undefined);
      assert.ok(pingRes.result?.content?.[0]?.text.includes('"connected":true'));
    } finally {
      await harness.close();
    }
  });

  it('tools/call with unknown tool name returns JSON-RPC error or isError: true', async () => {
    const harness = createHarness({ call: async () => ({}) });
    try {
      const res = await harness.sendRequest(
        'tools/call',
        { name: 'nonexistent_tool', arguments: {} },
        6
      );

      const hasJsonRpcError = Boolean(res.error && typeof res.error.message === 'string');
      const hasMcpErrorResult = Boolean(res.result && res.result.isError === true);
      assert.ok(hasJsonRpcError || hasMcpErrorResult, 'Unknown tool must return JSON-RPC error or isError: true');
    } finally {
      await harness.close();
    }
  });
});
