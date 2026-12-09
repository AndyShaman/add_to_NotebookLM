'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODES = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa
};

function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(`${secWebSocketKey}${WS_GUID}`)
    .digest('base64');
}

function encodeFrame({ opcode, payload = Buffer.alloc(0), fin = true, masked = false }) {
  const data = Buffer.isBuffer(payload)
    ? payload
    : payload instanceof Uint8Array
      ? Buffer.from(payload)
      : Buffer.from(String(payload), 'utf8');

  const len = data.length;
  let lenBytes = 0;
  let lenCode = len;
  if (len >= 126 && len <= 65535) {
    lenBytes = 2;
    lenCode = 126;
  } else if (len > 65535) {
    lenBytes = 8;
    lenCode = 127;
  }

  const maskBytes = masked ? 4 : 0;
  const header = Buffer.allocUnsafe(2 + lenBytes + maskBytes);
  header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  header[1] = (masked ? 0x80 : 0x00) | lenCode;

  let offset = 2;
  if (lenBytes === 2) {
    header.writeUInt16BE(len, offset);
    offset += 2;
  } else if (lenBytes === 8) {
    header.writeBigUInt64BE(BigInt(len), offset);
    offset += 8;
  }

  if (masked) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(header, offset);
    const maskedData = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      maskedData[i] = data[i] ^ maskKey[i & 3];
    }
    return Buffer.concat([header, maskedData], header.length + len);
  }

  return Buffer.concat([header, data], header.length + len);
}

class WsFrameReader {
  constructor({ maxPayloadBytes = 4 * 1024 * 1024 } = {}) {
    this.maxPayloadBytes = maxPayloadBytes;
    this.buffer = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragSize = 0;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length > 0) {
      this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
    }

    const messages = [];

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = Boolean(b0 & 0x80);
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        const err = new Error('Non-zero RSV bits in WebSocket frame');
        err.closeCode = 1002;
        throw err;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) break;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) break;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        offset += 8;
        if (bigLen > BigInt(this.maxPayloadBytes) || bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          const err = new Error(`WebSocket payload exceeds limit (${this.maxPayloadBytes} bytes)`);
          err.closeCode = 1009;
          throw err;
        }
        payloadLen = Number(bigLen);
      }

      if (payloadLen > this.maxPayloadBytes) {
        const err = new Error(`WebSocket payload (${payloadLen}) exceeds limit (${this.maxPayloadBytes} bytes)`);
        err.closeCode = 1009;
        throw err;
      }

      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLen > 125)) {
        const err = new Error('Invalid WebSocket control frame');
        err.closeCode = 1002;
        throw err;
      }

      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) break;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this.buffer.length < offset + payloadLen) break;

      const rawPayload = this.buffer.subarray(offset, offset + payloadLen);
      let payload;
      if (masked) {
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawPayload[i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(rawPayload);
      }

      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (isControl) {
        messages.push({ opcode, payload, fin: true });
      } else if (opcode === OPCODES.CONTINUATION) {
        if (this.fragOpcode === null) {
          const err = new Error('Unexpected CONTINUATION frame');
          err.closeCode = 1002;
          throw err;
        }
        this.fragSize += payload.length;
        if (this.fragSize > this.maxPayloadBytes) {
          const err = new Error(`Fragmented WebSocket message exceeds limit (${this.maxPayloadBytes} bytes)`);
          err.closeCode = 1009;
          throw err;
        }
        this.fragChunks.push(payload);
        if (fin) {
          messages.push({
            opcode: this.fragOpcode,
            payload: Buffer.concat(this.fragChunks, this.fragSize),
            fin: true
          });
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragSize = 0;
        }
      } else if (opcode === OPCODES.TEXT || opcode === OPCODES.BINARY) {
        if (this.fragOpcode !== null) {
          const err = new Error('New data frame received before fragmented message completed');
          err.closeCode = 1002;
          throw err;
        }
        if (fin) {
          messages.push({ opcode, payload, fin: true });
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragSize = payload.length;
        }
      } else {
        const err = new Error(`Unsupported WebSocket opcode: ${opcode}`);
        err.closeCode = 1002;
        throw err;
      }
    }

    return messages;
  }
}

class WsConnection extends EventEmitter {
  constructor(socket, { isServer = true, maxPayloadBytes = 4 * 1024 * 1024, initialBuffer = null } = {}) {
    super();
    this.socket = socket;
    this.isServer = Boolean(isServer);
    this.reader = new WsFrameReader({ maxPayloadBytes });
    this.closed = false;
    this.closing = false;
    this.readyState = 1;
    this._bufferedMessages = [];
    this._flushScheduled = false;

    if (typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }

    this._onDataBound = chunk => this._onData(chunk);
    this._onCloseBound = () => this._finalizeClose(1006);
    this._onErrorBound = err => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._finalizeClose(1006);
    };

    this.on('newListener', event => {
      if (event === 'message' && this._bufferedMessages.length > 0 && !this._flushScheduled) {
        this._flushScheduled = true;
        queueMicrotask(() => {
          this._flushScheduled = false;
          if (this.closed || this.listenerCount('message') === 0) return;
          while (this._bufferedMessages.length > 0 && !this.closed) {
            const [payload, frame] = this._bufferedMessages.shift();
            this.emit('message', payload, frame);
          }
        });
      }
    });

    socket.on('data', this._onDataBound);
    socket.on('close', this._onCloseBound);
    socket.on('error', this._onErrorBound);

    if (initialBuffer && initialBuffer.length > 0) {
      this._onData(initialBuffer);
    }
  }

  _emitMessage(payload, frame) {
    if (this.listenerCount('message') > 0 && this._bufferedMessages.length === 0) {
      this.emit('message', payload, frame);
    } else {
      this._bufferedMessages.push([payload, frame]);
    }
  }

  _writeFrame(opcode, payload, fin = true) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      const frame = encodeFrame({
        opcode,
        payload,
        fin,
        masked: !this.isServer
      });
      return this.socket.write(frame);
    } catch (e) {
      return false;
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    let frames;
    try {
      frames = this.reader.push(chunk);
    } catch (err) {
      const code = err.closeCode || 1002;
      this.close(code, err.message);
      this.socket.destroy();
      return;
    }

    for (const frame of frames) {
      if (this.closed) break;
      if (frame.opcode === OPCODES.PING) {
        this._writeFrame(OPCODES.PONG, frame.payload);
      } else if (frame.opcode === OPCODES.PONG) {
        this.emit('pong', frame.payload);
      } else if (frame.opcode === OPCODES.CLOSE) {
        let code = 1000;
        if (frame.payload.length >= 2) {
          code = frame.payload.readUInt16BE(0);
        }
        if (!this.closing) {
          this.closing = true;
          this.readyState = 2;
          const reply = Buffer.allocUnsafe(2);
          reply.writeUInt16BE(code, 0);
          this._writeFrame(OPCODES.CLOSE, reply);
          this.socket.end();
        }
        this._finalizeClose(code);
        break;
      } else if (frame.opcode === OPCODES.TEXT) {
        this._emitMessage(frame.payload.toString('utf8'), frame);
      } else if (frame.opcode === OPCODES.BINARY) {
        this._emitMessage(frame.payload, frame);
      }
    }
  }

  sendText(text) {
    return this._writeFrame(OPCODES.TEXT, Buffer.from(String(text), 'utf8'));
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  ping(payload = '') {
    return this._writeFrame(OPCODES.PING, Buffer.from(String(payload), 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closing) {
      this.closing = true;
      this.readyState = 2;
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this._writeFrame(OPCODES.CLOSE, payload);
      try {
        this.socket.end();
      } catch (e) {
        // ignore
      }
      const destroyTimer = setTimeout(() => {
        if (!this.socket.destroyed) this.socket.destroy();
      }, 150);
      if (typeof destroyTimer.unref === 'function') destroyTimer.unref();
    }
    this._finalizeClose(code);
  }

  terminate() {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this._finalizeClose(1006);
  }

  _finalizeClose(code) {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.readyState = 3;
    this.socket.removeListener('data', this._onDataBound);
    this.socket.removeListener('close', this._onCloseBound);
    this.socket.removeListener('error', this._onErrorBound);
    this.emit('close', code);
  }
}

function createWsServer({
  host = '127.0.0.1',
  port,
  maxPayloadBytes = 4 * 1024 * 1024,
  verifyUpgrade,
  extraUpgradeHeaders = {},
  onConnection
}) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const connections = new Set();

    const server = http.createServer((req, res) => {
      if (req.headers.origin !== undefined) {
        res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end('Forbidden');
      } else {
        res.writeHead(426, {
          'Content-Type': 'text/plain',
          Upgrade: 'websocket',
          Connection: 'close'
        });
        res.end('Upgrade Required');
      }
    });

    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    server.on('upgrade', (req, socket, head) => {
      const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
      const wsKey = req.headers['sec-websocket-key'];
      const wsVersion = req.headers['sec-websocket-version'];

      let allowed = false;
      if (upgradeHeader === 'websocket' && wsKey && wsVersion === '13') {
        try {
          allowed = verifyUpgrade ? Boolean(verifyUpgrade(req)) : true;
        } catch (e) {
          allowed = false;
        }
      }

      if (!allowed) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nForbidden'
        );
        socket.destroy();
        return;
      }

      const accept = computeAcceptKey(wsKey);
      const responseLines = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`
      ];
      for (const [headerName, headerValue] of Object.entries(extraUpgradeHeaders || {})) {
        responseLines.push(`${headerName}: ${headerValue}`);
      }
      responseLines.push('', '');
      socket.write(responseLines.join('\r\n'));

      const ws = new WsConnection(socket, {
        isServer: true,
        maxPayloadBytes,
        initialBuffer: head
      });
      connections.add(ws);
      ws.on('close', () => connections.delete(ws));

      if (typeof onConnection === 'function') {
        onConnection(ws, req);
      }
    });

    const onError = err => {
      reject(err);
    };

    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const address = server.address();
      resolve({
        server,
        port: typeof address === 'object' && address ? address.port : port,
        async close() {
          for (const ws of Array.from(connections)) {
            ws.terminate();
          }
          for (const s of Array.from(sockets)) {
            s.destroy();
          }
          await new Promise(done => server.close(() => done()));
        }
      });
    });
  });
}

function connectWsClient({
  host = '127.0.0.1',
  port,
  path = '/peer',
  headers = {},
  expectedHeader = null,
  maxPayloadBytes = 4 * 1024 * 1024,
  timeoutMs = 5000
}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeAcceptKey(key);
    const socket = net.connect({ host, port });

    let settled = false;
    let connected = false;
    let rawHead = Buffer.alloc(0);

    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!socket.destroyed) socket.destroy();
      reject(err);
    };

    const failOccupied = detail => {
      const err = new Error(
        detail || `Port ${port} is occupied by another application (not Add to NotebookLM MCP hub)`
      );
      err.code = 'PORT_OCCUPIED_OTHER_APP';
      fail(err);
    };

    const onTimeout = () => {
      if (connected) {
        failOccupied(`Timed out waiting for MCP bridge handshake on 127.0.0.1:${port}`);
      } else {
        const err = new Error(`Timed out connecting to 127.0.0.1:${port}`);
        err.code = 'ETIMEDOUT';
        fail(err);
      }
    };

    const onError = err => {
      fail(err);
    };

    const onEnd = () => {
      if (!settled) {
        failOccupied('Server closed connection before completing WebSocket upgrade');
      }
    };

    const onData = chunk => {
      rawHead = rawHead.length === 0 ? Buffer.from(chunk) : Buffer.concat([rawHead, chunk]);
      const sepIdx = rawHead.indexOf('\r\n\r\n');
      if (sepIdx === -1) {
        if (rawHead.length > 16384) {
          failOccupied('HTTP response headers too large from non-bridge server');
        }
        return;
      }

      const headText = rawHead.subarray(0, sepIdx).toString('latin1');
      const remainder = rawHead.subarray(sepIdx + 4);
      const lines = headText.split('\r\n');
      const statusLine = lines[0] || '';
      const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

      if (statusCode !== 101) {
        failOccupied(`Expected HTTP 101 Switching Protocols, received HTTP ${statusCode || 'unknown'}`);
        return;
      }

      const resHeaders = {};
      for (let i = 1; i < lines.length; i++) {
        const colonIdx = lines[i].indexOf(':');
        if (colonIdx === -1) continue;
        const name = lines[i].slice(0, colonIdx).trim().toLowerCase();
        const val = lines[i].slice(colonIdx + 1).trim();
        resHeaders[name] = val;
      }

      if (resHeaders['sec-websocket-accept'] !== expectedAccept) {
        failOccupied('Invalid Sec-WebSocket-Accept header');
        return;
      }

      if (expectedHeader) {
        const [expName, expVal] = Array.isArray(expectedHeader)
          ? expectedHeader
          : [expectedHeader.name, expectedHeader.value];
        if (resHeaders[String(expName).toLowerCase()] !== String(expVal)) {
          failOccupied(`Missing expected hub header ${expName}`);
          return;
        }
      }

      settled = true;
      cleanup();
      socket.setTimeout(0);
      const ws = new WsConnection(socket, {
        isServer: false,
        maxPayloadBytes,
        initialBuffer: remainder
      });
      resolve(ws);
    };

    const onConnect = () => {
      connected = true;
      const reqLines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13'
      ];
      for (const [name, value] of Object.entries(headers || {})) {
        reqLines.push(`${name}: ${value}`);
      }
      reqLines.push('', '');
      socket.write(reqLines.join('\r\n'));
    };

    function cleanup() {
      socket.removeListener('connect', onConnect);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      socket.removeListener('timeout', onTimeout);
    }

    socket.setTimeout(timeoutMs);
    socket.once('connect', onConnect);
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    socket.once('timeout', onTimeout);
  });
}

module.exports = {
  WS_GUID,
  OPCODES,
  computeAcceptKey,
  encodeFrame,
  WsFrameReader,
  WsConnection,
  createWsServer,
  connectWsClient
};
