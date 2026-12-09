'use strict';

const { StringDecoder } = require('node:string_decoder');
const ServerProtocol = require('./protocol.js');
const PKG_VERSION = require('../package.json').version;

const TOOL_NAMES = new Set(ServerProtocol.TOOL_DEFINITIONS.map(t => t.name));
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const MAX_LINE_BYTES = ServerProtocol.MAX_WS_PAYLOAD_BYTES;
const MAX_IN_FLIGHT = 64;

class McpStdioServer {
  constructor({
    input = process.stdin,
    output = process.stdout,
    bridge,
    serverInfo = { name: 'add-to-notebooklm-mcp', version: PKG_VERSION },
    maxLineBytes = MAX_LINE_BYTES,
    maxInFlight = MAX_IN_FLIGHT
  } = {}) {
    this.input = input;
    this.output = output;
    this.bridge = bridge;
    this.serverInfo = serverInfo;
    this.maxLineBytes = maxLineBytes;
    this.maxInFlight = maxInFlight;

    this._decoder = new StringDecoder('utf8');
    this._buffer = '';
    this._bufferBytes = 0;
    this._discardingOverflow = false;
    this._running = false;
    this._outputBackpressured = false;
    this._onOutputDrainBound = null;
    this._inFlight = new Set();
    this._drainWaiters = [];
    this._onDataBound = chunk => this._onData(chunk);
    this._onEndBound = () => this._onEnd();
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.input.on('data', this._onDataBound);
    this.input.on('end', this._onEndBound);
    if (typeof this.input.resume === 'function') {
      this.input.resume();
    }
  }

  async stop() {
    if (!this._running) return;
    this._running = false;
    this.input.removeListener('data', this._onDataBound);
    this.input.removeListener('end', this._onEndBound);
    if (this._onOutputDrainBound && this.output) {
      this.output.removeListener('drain', this._onOutputDrainBound);
      this.output.removeListener('close', this._onOutputDrainBound);
      this.output.removeListener('error', this._onOutputDrainBound);
      this._onOutputDrainBound = null;
    }
    this._outputBackpressured = false;
  }

  async drain(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    if (this._inFlight.size > 0) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        if (typeof timer.unref === 'function') timer.unref();
        this._drainWaiters.push(finish);
      });
    }
    if (
      this.output &&
      !this.output.destroyed &&
      !this.output.writableEnded &&
      this.output.writableNeedDrain
    ) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.output.removeListener('drain', finish);
          this.output.removeListener('close', finish);
          this.output.removeListener('error', finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
        if (typeof timer.unref === 'function') timer.unref();
        this.output.once('drain', finish);
        this.output.once('close', finish);
        this.output.once('error', finish);
      });
    }
  }

  _writeMessage(msg) {
    if (!this.output || this.output.writableEnded || this.output.destroyed) return false;
    try {
      const ok = this.output.write(`${JSON.stringify(msg)}\n`);
      if (!ok && !this._outputBackpressured && this._running) {
        this._outputBackpressured = true;
        if (typeof this.input?.pause === 'function') {
          this.input.pause();
        }
        const onDrain = () => {
          this._outputBackpressured = false;
          this._onOutputDrainBound = null;
          this.output.removeListener('drain', onDrain);
          this.output.removeListener('close', onDrain);
          this.output.removeListener('error', onDrain);
          if (this._running && typeof this.input?.resume === 'function') {
            this.input.resume();
          }
        };
        this._onOutputDrainBound = onDrain;
        this.output.once('drain', onDrain);
        this.output.once('close', onDrain);
        this.output.once('error', onDrain);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  _dispatchLine(line) {
    const p = this._handleLine(line)
      .catch(err => {
        process.stderr.write(`[add-to-notebooklm-mcp] Unhandled line error: ${err?.message || err}\n`);
      })
      .finally(() => {
        this._inFlight.delete(p);
        if (this._inFlight.size === 0 && this._drainWaiters.length > 0) {
          const waiters = this._drainWaiters.splice(0);
          for (const fn of waiters) fn();
        }
      });
    this._inFlight.add(p);
  }

  _onData(chunk) {
    const text =
      typeof chunk === 'string'
        ? chunk
        : this._decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    this._processText(text);
  }

  _onEnd() {
    const tail = this._decoder.end();
    if (tail) {
      this._processText(tail);
    }
    if (!this._discardingOverflow && this._buffer.trim()) {
      const finalLine = this._buffer.trim();
      this._buffer = '';
      this._bufferBytes = 0;
      this._dispatchLine(finalLine);
    }
  }

  _processText(text) {
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      if (this._discardingOverflow) {
        if (nl === -1) return;
        this._discardingOverflow = false;
        start = nl + 1;
        continue;
      }

      if (nl === -1) {
        const piece = text.slice(start);
        const pieceBytes = Buffer.byteLength(piece, 'utf8');
        if (this._bufferBytes + pieceBytes > this.maxLineBytes) {
          this._buffer = '';
          this._bufferBytes = 0;
          this._discardingOverflow = true;
          this._writeMessage({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: message exceeds maximum size' }
          });
          return;
        }
        this._buffer += piece;
        this._bufferBytes += pieceBytes;
        return;
      }

      const piece = text.slice(start, nl);
      start = nl + 1;
      const pieceBytes = Buffer.byteLength(piece, 'utf8');
      const totalBytes = this._bufferBytes + pieceBytes;
      const fullLine = this._buffer + piece;
      this._buffer = '';
      this._bufferBytes = 0;

      if (totalBytes > this.maxLineBytes) {
        this._writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: message exceeds maximum size' }
        });
        continue;
      }

      const trimmed = fullLine.trim();
      if (!trimmed) continue;
      this._dispatchLine(trimmed);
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

    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      this._writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      });
      return;
    }

    const hasValidId =
      req.id === undefined ||
      req.id === null ||
      typeof req.id === 'string' ||
      (typeof req.id === 'number' && Number.isFinite(req.id));
    const replyId = hasValidId && req.id !== undefined ? req.id : null;

    if (req.jsonrpc !== '2.0') {
      this._writeMessage({
        jsonrpc: '2.0',
        id: replyId,
        error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' }
      });
      return;
    }

    if (!hasValidId) {
      this._writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: invalid id' }
      });
      return;
    }

    const { id, method, params } = req;
    const isNotification = id === undefined;

    if (typeof method !== 'string' || !method) {
      this._writeMessage({
        jsonrpc: '2.0',
        id: id !== undefined ? id : null,
        error: { code: -32600, message: 'Invalid Request: missing method' }
      });
      return;
    }

    // Notifications require no response
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return;
    }

    if (method === 'initialize') {
      const requestedVersion =
        params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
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
      if (isNotification) {
        return;
      }

      if (this._inFlight.size > this.maxInFlight) {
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
                    code: 'TOO_MANY_PENDING',
                    message: `Too many concurrent requests (limit ${this.maxInFlight})`
                  }
                })
              }
            ]
          }
        });
        return;
      }

      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: expected object' }
        });
        return;
      }

      const toolName = params.name;
      const toolArgs = params.arguments ?? {};

      if (typeof toolName !== 'string' || !TOOL_NAMES.has(toolName)) {
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Unknown tool: ${String(toolName)}`
          }
        });
        return;
      }

      try {
        const result = await this.bridge.call(toolName, toolArgs);
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }]
          }
        });
      } catch (err) {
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
