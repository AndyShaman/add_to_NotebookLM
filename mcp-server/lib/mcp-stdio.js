'use strict';

const ServerProtocol = require('./protocol.js');

const TOOL_NAMES = new Set(ServerProtocol.TOOL_DEFINITIONS.map(t => t.name));

class McpStdioServer {
  constructor({
    input = process.stdin,
    output = process.stdout,
    bridge,
    serverInfo = { name: 'add-to-notebooklm-mcp', version: '1.4.0' }
  } = {}) {
    this.input = input;
    this.output = output;
    this.bridge = bridge;
    this.serverInfo = serverInfo;

    this._buffer = '';
    this._running = false;
    this._onDataBound = chunk => this._onData(chunk);
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.input.on('data', this._onDataBound);
    if (typeof this.input.resume === 'function') {
      this.input.resume();
    }
  }

  async stop() {
    if (!this._running) return;
    this._running = false;
    this.input.removeListener('data', this._onDataBound);
  }

  _writeMessage(msg) {
    if (!this.output || this.output.writableEnded || this.output.destroyed) return;
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  _onData(chunk) {
    this._buffer += chunk.toString('utf8');
    let newlineIdx;
    while ((newlineIdx = this._buffer.indexOf('\n')) !== -1) {
      const line = this._buffer.slice(0, newlineIdx).trim();
      this._buffer = this._buffer.slice(newlineIdx + 1);
      if (!line) continue;
      this._handleLine(line).catch(err => {
        process.stderr.write(`[add-to-notebooklm-mcp] Unhandled line error: ${err?.message || err}\n`);
      });
    }
  }

  async _handleLine(line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch (e) {
      this._writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      });
      return;
    }

    if (!req || typeof req !== 'object') {
      this._writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      });
      return;
    }

    const { id, method, params } = req;
    const isNotification = id === undefined;

    if (typeof method !== 'string') {
      if (!isNotification) {
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid Request: missing method' }
        });
      }
      return;
    }

    // Notifications require no response
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return;
    }

    if (method === 'initialize') {
      const protocolVersion =
        params && typeof params.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : '2025-03-26';
      if (!isNotification) {
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: this.serverInfo
          }
        });
      }
      return;
    }

    if (method === 'ping') {
      if (!isNotification) {
        this._writeMessage({ jsonrpc: '2.0', id, result: {} });
      }
      return;
    }

    if (method === 'tools/list') {
      if (!isNotification) {
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          result: { tools: ServerProtocol.TOOL_DEFINITIONS }
        });
      }
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};

      if (typeof toolName !== 'string' || !TOOL_NAMES.has(toolName)) {
        if (!isNotification) {
          this._writeMessage({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `Unknown tool: ${String(toolName)}`
            }
          });
        }
        return;
      }

      try {
        const result = await this.bridge.call(toolName, toolArgs);
        if (!isNotification) {
          this._writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result) }]
            }
          });
        }
      } catch (err) {
        if (!isNotification) {
          this._writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error: {
                      code: err?.code || 'BRIDGE_ERROR',
                      message: err?.message || String(err)
                    }
                  })
                }
              ]
            }
          });
        }
      }
      return;
    }

    if (!isNotification) {
      this._writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  }
}

module.exports = McpStdioServer;
