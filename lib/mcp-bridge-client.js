// Chrome Extension E2E Mutual HMAC-SHA384 WebSocket Client for Local MCP Bridge
// Dual-environment UMD-style export (MV3 Service Worker, Browser, Node.js)

(function (root) {
  'use strict';

  const Protocol =
    (typeof root !== 'undefined' && root.McpProtocol) ||
    (typeof require === 'function' ? require('./mcp-protocol.js') : null);

  const MUTATING_METHODS = new Set([
    'create_notebook',
    'add_url_source',
    'add_text_source',
    'add_tab_pdf'
  ]);
  const DELETE_BATCH_SIZE = 20;
  const HANDSHAKE_TTL_MS = 60000;
  const MAX_PENDING_HANDSHAKES = 64;
  const MAX_SESSIONS = 64;

  class McpBridgeClient {
    constructor({
      url,
      port = Protocol ? Protocol.DEFAULT_PORT : 18423,
      token = '',
      allowDelete = false,
      isDeleteAllowed = null,
      allowTabPdf = false,
      isTabPdfAllowed = null,
      getAccountKey = null,
      createWebSocket = null,
      handlers = {},
      reconnectDelayMs = 1500,
      maxReconnectDelayMs = 15000,
      connectTimeoutMs = 5000,
      pingIntervalMs = 20000,
      idempotencyStore = null,
      idempotencyTtlMs = 5 * 60 * 1000
    } = {}) {
      this.port = Number(port) || (Protocol ? Protocol.DEFAULT_PORT : 18423);
      this.url = url || `ws://127.0.0.1:${this.port}/extension`;
      this.token = String(token || '');
      this.allowDelete = Boolean(allowDelete);
      this.isDeleteAllowed = typeof isDeleteAllowed === 'function' ? isDeleteAllowed : null;
      this.allowTabPdf = Boolean(allowTabPdf);
      this.isTabPdfAllowed = typeof isTabPdfAllowed === 'function' ? isTabPdfAllowed : null;
      this.getAccountKey = typeof getAccountKey === 'function' ? getAccountKey : null;
      this.createWebSocket =
        typeof createWebSocket === 'function' ? createWebSocket : targetUrl => new WebSocket(targetUrl);
      this.handlers = handlers || {};
      this.reconnectDelayMs = reconnectDelayMs;
      this.maxReconnectDelayMs = maxReconnectDelayMs;
      this.connectTimeoutMs = connectTimeoutMs;
      this.pingIntervalMs = pingIntervalMs;
      this.idempotencyStore = idempotencyStore;
      this.idempotencyTtlMs = idempotencyTtlMs;

      this.state = 'disconnected';
      this.connected = false;
      this.lastError = null;
      this.shouldReconnect = false;

      this._ws = null;
      this._generation = 0;
      this._connectPromise = null;
      this._finishConnect = null;
      this._connectTimer = null;
      this._reconnectTimer = null;
      this._reconnectAttempts = 0;
      this._pingTimer = null;
      this._pendingHubAuth = null;
      this._pendingHandshakes = new Map();
      this._verifyingHandshakes = new Map();
      this._sessions = new Map();
      this._idempotencyCache = new Map();
      this._inFlightIdempotency = new Map();
      this._idempotencyWriteCount = 0;
    }

    getStatus() {
      return {
        state: this.state,
        connected: this.connected,
        activeSessions: this._sessions.size,
        allowDelete: Boolean(this.allowDelete),
        allowTabPdf: Boolean(this.allowTabPdf),
        lastError: this.lastError
      };
    }

    _clearTimers() {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      if (this._connectTimer) {
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
      }
      this._stopPing();
    }

    _startPing() {
      this._stopPing();
      if (!this.pingIntervalMs || this.pingIntervalMs <= 0) return;
      this._pingTimer = setInterval(() => {
        if (this._ws && this._ws.readyState === 1) {
          this._sendJson(this._ws, { type: 'ping', ts: Date.now() });
        }
      }, this.pingIntervalMs);
      if (this._pingTimer && typeof this._pingTimer.unref === 'function') {
        this._pingTimer.unref();
      }
    }

    _stopPing() {
      if (this._pingTimer) {
        clearInterval(this._pingTimer);
        this._pingTimer = null;
      }
    }

    _sendJson(ws, obj) {
      if (!ws || ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch (e) {
        return false;
      }
    }

    _scheduleReconnect() {
      if (!this.shouldReconnect || this._reconnectTimer) return;
      const delay = Math.min(
        Math.round(this.reconnectDelayMs * Math.pow(1.5, this._reconnectAttempts)),
        this.maxReconnectDelayMs
      );
      this._reconnectAttempts += 1;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        if (this.shouldReconnect) {
          this.connect().catch(() => {});
        }
      }, delay);
      if (this._reconnectTimer && typeof this._reconnectTimer.unref === 'function') {
        this._reconnectTimer.unref();
      }
    }

    connect() {
      this.shouldReconnect = true;
      if (this._ws && this._ws.readyState === 1) {
        return Promise.resolve(true);
      }
      if (this._connectPromise) {
        return this._connectPromise;
      }

      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }

      this.state = 'connecting';

      let resolveConnect;
      const promise = new Promise(resolve => {
        resolveConnect = resolve;
      });
      this._connectPromise = promise;

      let settled = false;
      const finish = ok => {
        if (settled) return;
        settled = true;
        if (this._connectTimer) {
          clearTimeout(this._connectTimer);
          this._connectTimer = null;
        }
        if (this._finishConnect === finish) {
          this._finishConnect = null;
        }
        if (this._connectPromise === promise) {
          this._connectPromise = null;
        }
        resolveConnect(ok);
      };
      this._finishConnect = finish;

      let ws;
      try {
        ws = this.createWebSocket(this.url);
      } catch (err) {
        this.lastError = err?.message || 'WebSocket creation failed';
        this.connected = false;
        this.state = this.shouldReconnect ? 'waiting' : 'disconnected';
        this._scheduleReconnect();
        finish(false);
        return promise;
      }

      this._ws = ws;

      if (this.connectTimeoutMs && this.connectTimeoutMs > 0) {
        this._connectTimer = setTimeout(() => {
          this._connectTimer = null;
          if (ws !== this._ws || ws.readyState !== 0) return;
          this._generation += 1;
          this._ws = null;
          this.connected = false;
          this.lastError = 'Local MCP server connection timed out';
          this.state = this.shouldReconnect ? 'waiting' : 'disconnected';
          try {
            ws.close(1000, 'Connect timeout');
          } catch (e) {
            // ignore
          }
          if (this.shouldReconnect) {
            this._scheduleReconnect();
          }
          finish(false);
        }, this.connectTimeoutMs);
        if (typeof this._connectTimer.unref === 'function') {
          this._connectTimer.unref();
        }
      }

      ws.addEventListener('open', () => {
        if (ws !== this._ws) return;
        // Keep state = 'connecting' and connected = false until hub_ready (or legacy hub_hello) arrives
        this._pendingHubAuth = null;
        finish(true);
      });

      ws.addEventListener('message', event => {
        if (ws !== this._ws) return;
        this._handleRawMessage(ws, event.data);
      });

      ws.addEventListener('error', () => {
        if (ws !== this._ws) return;
        this.lastError = 'Local MCP server not reachable';
      });

      ws.addEventListener('close', event => {
        if (ws !== this._ws) return;
        this._generation += 1;
        this._ws = null;
        this.connected = false;
        this._stopPing();
        this._pendingHubAuth = null;
        this._pendingHandshakes.clear();
        this._abortVerifyingHandshakes();
        this._sessions.clear();
        if (event && event.code === 4001) {
          this.shouldReconnect = false;
          this.state = 'superseded';
          this.lastError = event.reason || 'Superseded by another Chrome profile';
          if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
          }
        } else {
          this.state = this.shouldReconnect ? 'waiting' : 'disconnected';
          if (this.shouldReconnect) {
            this._scheduleReconnect();
          }
        }
        finish(false);
      });

      return promise;
    }

    async _closeSocket(ws, reason = 'Client disconnect') {
      if (!ws || ws.readyState > 1) return;
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 300);
        if (typeof timer.unref === 'function') timer.unref();
        ws.addEventListener('close', finish, { once: true });
        try {
          ws.close(1000, reason);
        } catch (e) {
          finish();
        }
      });
    }

    _abortVerifyingHandshakes() {
      for (const rec of this._verifyingHandshakes.values()) {
        rec.aborted = true;
      }
      this._verifyingHandshakes.clear();
    }

    async disconnect() {
      this.shouldReconnect = false;
      this._generation += 1;
      this._clearTimers();
      this._pendingHubAuth = null;
      this._pendingHandshakes.clear();
      this._abortVerifyingHandshakes();
      this._sessions.clear();

      const ws = this._ws;
      this._ws = null;
      this.connected = false;
      this.state = 'disconnected';
      if (this._finishConnect) {
        this._finishConnect(false);
      }

      await this._closeSocket(ws, 'Client disconnect');
    }

    async rotateToken(newToken) {
      this.token = String(newToken || '');
      this._generation += 1;
      this._pendingHubAuth = null;
      this._pendingHandshakes.clear();
      this._abortVerifyingHandshakes();
      this._sessions.clear();

      const wasActive = this.shouldReconnect || Boolean(this._ws);
      this._clearTimers();

      const prevWs = this._ws;
      this._ws = null;
      this.connected = false;
      this.state = wasActive ? 'waiting' : 'disconnected';
      if (this._finishConnect) {
        this._finishConnect(false);
      }

      await this._closeSocket(prevWs, 'Token rotated');

      if (wasActive) {
        this._reconnectAttempts = 0;
        await this.connect();
      }
    }

    setAllowDelete(enabled) {
      this.allowDelete = Boolean(enabled);
    }

    setAllowTabPdf(enabled) {
      this.allowTabPdf = Boolean(enabled);
    }

    async setPort(port) {
      const nextPort = Number(port) || (Protocol ? Protocol.DEFAULT_PORT : 18423);
      if (nextPort === this.port && this.url === `ws://127.0.0.1:${nextPort}/extension`) {
        return;
      }
      this.port = nextPort;
      this.url = `ws://127.0.0.1:${nextPort}/extension`;
      if (this.shouldReconnect || this._ws) {
        const shouldResume = this.shouldReconnect;
        this._generation += 1;
        const prevWs = this._ws;
        this._ws = null;
        this._clearTimers();
        this._pendingHubAuth = null;
        this._pendingHandshakes.clear();
        this._abortVerifyingHandshakes();
        this._sessions.clear();
        this.connected = false;
        this.state = shouldResume ? 'waiting' : 'disconnected';
        if (this._finishConnect) {
          this._finishConnect(false);
        }
        await this._closeSocket(prevWs, 'Port changed');
        if (shouldResume) {
          this._reconnectAttempts = 0;
          await this.connect();
        }
      }
    }

    async _checkDeleteAllowed() {
      if (this.isDeleteAllowed) {
        return Boolean(await this.isDeleteAllowed());
      }
      return Boolean(this.allowDelete);
    }

    async _checkTabPdfAllowed() {
      if (this.isTabPdfAllowed) {
        return Boolean(await this.isTabPdfAllowed());
      }
      return Boolean(this.allowTabPdf);
    }

    _prunePendingHandshakes() {
      const now = Date.now();
      for (const [sid, hs] of this._pendingHandshakes.entries()) {
        if (now - hs.createdAt > HANDSHAKE_TTL_MS) {
          this._pendingHandshakes.delete(sid);
        }
      }
    }

    async _getIdempotentResult(key) {
      const now = Date.now();
      const mem = this._idempotencyCache.get(key);
      if (mem) {
        if (mem.expiresAt > now) {
          return { hit: true, result: mem.result, fingerprint: mem.fingerprint || null };
        }
        this._idempotencyCache.delete(key);
      }
      if (this.idempotencyStore && typeof this.idempotencyStore.get === 'function') {
        try {
          const stored = await this.idempotencyStore.get(key);
          if (stored && stored.expiresAt > now) {
            this._idempotencyCache.set(key, stored);
            return { hit: true, result: stored.result, fingerprint: stored.fingerprint || null };
          }
          if (stored && stored.expiresAt <= now && typeof this.idempotencyStore.remove === 'function') {
            await this.idempotencyStore.remove(key);
          }
        } catch (e) {
          // Ignore storage fallback error
        }
      }
      return { hit: false, result: null, fingerprint: null };
    }

    async _setIdempotentResult(key, result, fingerprint) {
      const now = Date.now();
      const entry = { result, fingerprint, expiresAt: now + this.idempotencyTtlMs };
      this._idempotencyCache.set(key, entry);
      this._idempotencyWriteCount += 1;
      if (this._idempotencyCache.size > 200) {
        for (const [k, v] of this._idempotencyCache.entries()) {
          if (v.expiresAt <= now) this._idempotencyCache.delete(k);
        }
      }
      if (this.idempotencyStore && typeof this.idempotencyStore.set === 'function') {
        try {
          await this.idempotencyStore.set(key, entry);
          if (
            this._idempotencyWriteCount % 20 === 0 &&
            typeof this.idempotencyStore.prune === 'function'
          ) {
            await this.idempotencyStore.prune(now);
          }
        } catch (e) {
          // Ignore storage fallback error
        }
      }
    }

    _sendSignedRpcResponse(gen, ws, sessionId, session, id, ok, payload) {
      if (
        !session ||
        gen !== this._generation ||
        ws !== this._ws ||
        this._sessions.get(sessionId) !== session
      ) {
        return Promise.resolve(false);
      }
      const task = session.sendChain.then(async () => {
        if (
          gen !== this._generation ||
          ws !== this._ws ||
          this._sessions.get(sessionId) !== session
        ) {
          return false;
        }
        const resSeq = ++session.resSeq;
        const normalizedPayload = payload ?? null;
        const mac = await Protocol.makeRpcResponseMac(
          session.sessionKey,
          sessionId,
          resSeq,
          id,
          Boolean(ok),
          normalizedPayload
        );
        if (
          gen !== this._generation ||
          ws !== this._ws ||
          this._sessions.get(sessionId) !== session
        ) {
          return false;
        }
        const msg = ok
          ? { type: 'rpc_response', sessionId, id, resSeq, ok: true, result: payload, mac }
          : { type: 'rpc_response', sessionId, id, resSeq, ok: false, error: payload, mac };
        return this._sendJson(ws, msg);
      });
      session.sendChain = task.catch(() => false);
      return task;
    }

    _handleRawMessage(ws, rawData) {
      let msg;
      try {
        msg = JSON.parse(String(rawData));
      } catch (e) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      const gen = this._generation;
      this._handleMessage(ws, msg, gen).catch(err => {
        if (gen !== this._generation || ws !== this._ws) return;
        if (msg.type === 'rpc_request' && typeof msg.id === 'string' && msg.id) {
          const session =
            typeof msg.sessionId === 'string' ? this._sessions.get(msg.sessionId) : null;
          const errorPayload = {
            code: err?.code || 'INTERNAL_ERROR',
            message: err?.message || String(err)
          };
          if (session) {
            this._sendSignedRpcResponse(
              gen,
              ws,
              msg.sessionId,
              session,
              msg.id,
              false,
              errorPayload
            );
          } else {
            this._sendJson(ws, {
              type: 'rpc_response',
              sessionId: msg.sessionId,
              id: msg.id,
              ok: false,
              error: errorPayload
            });
          }
        }
      });
    }

    async _handleMessage(ws, msg, gen = this._generation) {
      switch (msg.type) {
        case 'hub_hello': {
          if (gen !== this._generation || ws !== this._ws) return;
          if (typeof msg.hubNonce === 'string' && msg.hubNonce) {
            if (msg.protocolVersion !== Protocol.PROTOCOL_VERSION) {
              this._pendingHubAuth = null;
              this.lastError = `Unsupported hub protocol version: ${msg.protocolVersion}`;
              try {
                ws.close(1008, 'Protocol mismatch');
              } catch (e) {
                // ignore
              }
              return;
            }
            const tokenSnapshot = this.token;
            if (!tokenSnapshot) {
              this._pendingHubAuth = null;
              this.lastError = 'Extension bridge token is not configured';
              try {
                ws.close(1008, 'Token missing');
              } catch (e) {
                // ignore
              }
              return;
            }
            const extNonce = Protocol.generateNonceHex();
            const extProof = await Protocol.makeHubExtProof(
              tokenSnapshot,
              Protocol.PROTOCOL_VERSION,
              msg.hubNonce,
              extNonce
            );
            if (gen !== this._generation || ws !== this._ws) return;
            this._pendingHubAuth = {
              hubNonce: msg.hubNonce,
              extNonce,
              token: tokenSnapshot
            };
            this._sendJson(ws, {
              type: 'ext_auth',
              protocolVersion: Protocol.PROTOCOL_VERSION,
              extNonce,
              extProof
            });
            return;
          }
          // Backward-compatible legacy hub_hello without hubNonce
          this._pendingHubAuth = null;
          this.connected = true;
          this.state = 'connected';
          this.lastError = null;
          this._reconnectAttempts = 0;
          this._startPing();
          return;
        }

        case 'hub_ready': {
          if (gen !== this._generation || ws !== this._ws) return;
          const pendingAuth = this._pendingHubAuth;
          this._pendingHubAuth = null;
          if (
            !pendingAuth ||
            msg.protocolVersion !== Protocol.PROTOCOL_VERSION ||
            typeof msg.hubProof !== 'string' ||
            !msg.hubProof
          ) {
            this.lastError = 'Invalid hub_ready response from local MCP hub';
            try {
              ws.close(1008, 'Invalid hub proof');
            } catch (e) {
              // ignore
            }
            return;
          }
          const expectedHubProof = await Protocol.makeHubProof(
            pendingAuth.token,
            Protocol.PROTOCOL_VERSION,
            pendingAuth.hubNonce,
            pendingAuth.extNonce
          );
          if (gen !== this._generation || ws !== this._ws) return;
          if (!Protocol.timingSafeEqualHex(msg.hubProof, expectedHubProof)) {
            this.lastError = 'Hub proof verification failed (token mismatch)';
            try {
              ws.close(1008, 'Invalid hub proof');
            } catch (e) {
              // ignore
            }
            return;
          }
          this.connected = true;
          this.state = 'connected';
          this.lastError = null;
          this._reconnectAttempts = 0;
          this._startPing();
          return;
        }

        case 'hub_auth_error':
          if (gen !== this._generation || ws !== this._ws) return;
          this._pendingHubAuth = null;
          this.lastError = msg.message || msg.code || 'Extension authentication failed';
          return;

        case 'pong':
          return;

        case 'ping':
          if (gen !== this._generation || ws !== this._ws) return;
          this._sendJson(ws, { type: 'pong', ts: msg.ts });
          return;

        case 'session_closed': {
          if (gen !== this._generation || ws !== this._ws) return;
          if (typeof msg.sessionId === 'string' && msg.sessionId) {
            this._pendingHandshakes.delete(msg.sessionId);
            this._sessions.delete(msg.sessionId);
            const verifying = this._verifyingHandshakes.get(msg.sessionId);
            if (verifying) {
              verifying.aborted = true;
            }
          }
          return;
        }

        case 'e2e_hello': {
          if (this._pendingHubAuth) return;
          const { sessionId, protocolVersion, agentNonce } = msg;
          if (typeof sessionId !== 'string' || !sessionId || typeof agentNonce !== 'string' || !agentNonce) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Invalid e2e_hello payload'
            });
            return;
          }

          if (protocolVersion !== Protocol.PROTOCOL_VERSION) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'PROTOCOL_MISMATCH',
              message: `Unsupported protocol version: ${protocolVersion}`
            });
            return;
          }

          const tokenSnapshot = this.token;
          if (!tokenSnapshot) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Extension bridge token is not configured'
            });
            return;
          }

          this._prunePendingHandshakes();
          if (
            !this._pendingHandshakes.has(sessionId) &&
            this._pendingHandshakes.size >= MAX_PENDING_HANDSHAKES
          ) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'TOO_MANY_SESSIONS',
              message: 'Too many pending handshakes'
            });
            return;
          }

          const extNonce = Protocol.generateNonceHex();
          const extProof = await Protocol.makeExtProof(
            tokenSnapshot,
            Protocol.PROTOCOL_VERSION,
            sessionId,
            agentNonce,
            extNonce
          );

          if (gen !== this._generation || ws !== this._ws) return;

          this._pendingHandshakes.set(sessionId, {
            agentNonce,
            extNonce,
            createdAt: Date.now()
          });

          this._sendJson(ws, {
            type: 'e2e_challenge',
            sessionId,
            protocolVersion: Protocol.PROTOCOL_VERSION,
            extNonce,
            extProof
          });
          return;
        }

        case 'e2e_verify': {
          const { sessionId, agentProof } = msg;
          if (typeof sessionId !== 'string' || !sessionId || typeof agentProof !== 'string') {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Invalid e2e_verify payload'
            });
            return;
          }

          const pending = this._pendingHandshakes.get(sessionId);
          this._pendingHandshakes.delete(sessionId);

          const tokenSnapshot = this.token;
          if (!pending || !tokenSnapshot) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'No active handshake for session'
            });
            return;
          }

          if (Date.now() - pending.createdAt > HANDSHAKE_TTL_MS) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Handshake expired'
            });
            return;
          }

          if (!this._sessions.has(sessionId) && this._sessions.size >= MAX_SESSIONS) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'TOO_MANY_SESSIONS',
              message: 'Maximum active sessions reached'
            });
            return;
          }

          const verifyRecord = { aborted: false };
          this._verifyingHandshakes.set(sessionId, verifyRecord);
          try {
            const expectedAgentProof = await Protocol.makeAgentProof(
              tokenSnapshot,
              Protocol.PROTOCOL_VERSION,
              sessionId,
              pending.agentNonce,
              pending.extNonce
            );

            if (gen !== this._generation || ws !== this._ws || verifyRecord.aborted) return;

            if (!Protocol.timingSafeEqualHex(agentProof, expectedAgentProof)) {
              this._sendJson(ws, {
                type: 'e2e_error',
                sessionId,
                code: 'AUTH_FAILED',
                message: 'Invalid agent proof'
              });
              return;
            }

            const sessionKey = await Protocol.deriveSessionKey(
              tokenSnapshot,
              sessionId,
              pending.agentNonce,
              pending.extNonce
            );

            if (gen !== this._generation || ws !== this._ws || verifyRecord.aborted) return;

            const allowDelete = await this._checkDeleteAllowed();
            if (gen !== this._generation || ws !== this._ws || verifyRecord.aborted) return;

            const readyProof = await Protocol.makeReadyProof(
              sessionKey,
              sessionId,
              Protocol.PROTOCOL_VERSION,
              allowDelete
            );
            if (gen !== this._generation || ws !== this._ws || verifyRecord.aborted) return;

            this._sessions.set(sessionId, {
              sessionKey,
              lastSeq: 0,
              resSeq: 0,
              createdAt: Date.now(),
              verifyChain: Promise.resolve(),
              sendChain: Promise.resolve()
            });

            this._sendJson(ws, {
              type: 'e2e_ready',
              sessionId,
              protocolVersion: Protocol.PROTOCOL_VERSION,
              allowDelete,
              readyProof
            });
          } finally {
            if (this._verifyingHandshakes.get(sessionId) === verifyRecord) {
              this._verifyingHandshakes.delete(sessionId);
            }
          }
          return;
        }

        case 'rpc_request': {
          const { sessionId, id, seq, method, params, mac } = msg;
          if (
            typeof sessionId !== 'string' ||
            !sessionId ||
            typeof id !== 'string' ||
            !id ||
            typeof method !== 'string' ||
            !method
          ) {
            return;
          }

          const session = this._sessions.get(sessionId);
          if (!session) {
            this._sendJson(ws, {
              type: 'rpc_response',
              sessionId,
              id,
              ok: false,
              error: { code: 'AUTH_FAILED', message: 'Session not authenticated' }
            });
            return;
          }

          // Serialize seq + MAC verification per session so rapid pipelined frames validate in order
          const verifyTask = session.verifyChain.then(async () => {
            if (
              gen !== this._generation ||
              ws !== this._ws ||
              this._sessions.get(sessionId) !== session
            ) {
              return false;
            }

            if (!Number.isSafeInteger(seq) || seq <= 0 || seq <= session.lastSeq) {
              await this._sendSignedRpcResponse(gen, ws, sessionId, session, id, false, {
                code: 'REPLAY_REJECTED',
                message: 'Replay or out-of-order sequence number rejected'
              });
              return false;
            }

            const expectedMac = await Protocol.makeRpcMac(
              session.sessionKey,
              sessionId,
              seq,
              id,
              method,
              params ?? {}
            );

            if (
              gen !== this._generation ||
              ws !== this._ws ||
              this._sessions.get(sessionId) !== session
            ) {
              return false;
            }

            if (!Protocol.timingSafeEqualHex(mac, expectedMac)) {
              await this._sendSignedRpcResponse(gen, ws, sessionId, session, id, false, {
                code: 'AUTH_FAILED',
                message: 'Invalid RPC frame MAC'
              });
              return false;
            }

            session.lastSeq = seq;
            return true;
          });

          session.verifyChain = verifyTask.catch(() => false);
          const verified = await verifyTask;
          if (!verified) return;

          if (
            gen !== this._generation ||
            ws !== this._ws ||
            this._sessions.get(sessionId) !== session
          ) {
            return;
          }

          if (
            params !== undefined &&
            params !== null &&
            (typeof params !== 'object' || Array.isArray(params))
          ) {
            await this._sendSignedRpcResponse(gen, ws, sessionId, session, id, false, {
              code: 'INVALID_PARAMS',
              message: 'RPC params must be an object'
            });
            return;
          }

          await this._executeRpc(gen, ws, sessionId, session, id, method, params || {});
          return;
        }

        default:
          return;
      }
    }

    async _executeRpc(
      genOrWs,
      wsOrSessionId,
      sessionIdOrId,
      sessionOrMethod,
      idOrParams,
      methodOrOpts,
      maybeParams
    ) {
      let gen;
      let ws;
      let sessionId;
      let session;
      let id;
      let method;
      let params;
      if (typeof genOrWs === 'number') {
        gen = genOrWs;
        ws = wsOrSessionId;
        sessionId = sessionIdOrId;
        session = sessionOrMethod;
        id = idOrParams;
        method = methodOrOpts;
        params = maybeParams || {};
      } else {
        ws = genOrWs;
        sessionId = wsOrSessionId;
        id = sessionIdOrId;
        method = sessionOrMethod;
        params = idOrParams || {};
        const opts = methodOrOpts || {};
        gen = typeof opts.gen === 'number' ? opts.gen : this._generation;
        session = opts.session || this._sessions.get(sessionId);
      }

      const isCurrent = () =>
        gen === this._generation && ws === this._ws && this._sessions.get(sessionId) === session;

      const sendOk = result =>
        this._sendSignedRpcResponse(gen, ws, sessionId, session, id, true, result);
      const sendErr = (code, message) =>
        this._sendSignedRpcResponse(gen, ws, sessionId, session, id, false, { code, message });

      const hasHandler =
        this.handlers &&
        Object.prototype.hasOwnProperty.call(this.handlers, method) &&
        typeof this.handlers[method] === 'function';
      if (!hasHandler) {
        await sendErr('METHOD_NOT_FOUND', `Unsupported MCP tool: ${method}`);
        return;
      }
      const handler = this.handlers[method];

      const accountKey = this.getAccountKey ? await this.getAccountKey() : undefined;
      if (!isCurrent()) return;

      const ctx = {
        accountKey,
        isRevoked: () => !isCurrent()
      };

      // Special security boundary for delete_sources: live check BEFORE every batch of 20
      if (method === 'delete_sources') {
        const initiallyAllowed = await this._checkDeleteAllowed();
        if (!isCurrent()) return;
        if (!initiallyAllowed) {
          await sendErr('DELETE_DISABLED', 'Source deletion is disabled in extension settings');
          return;
        }

        const sourceIds = Array.isArray(params.sourceIds) ? params.sourceIds : [];
        if (sourceIds.length === 0) {
          await sendOk({ deletedCount: 0, remainingCount: 0 });
          return;
        }

        let deletedCount = 0;
        let failedCount = 0;
        const buildAbortedResult = () => {
          const res = {
            deletedCount,
            remainingCount: Math.max(0, sourceIds.length - deletedCount),
            abortedBecauseDeleteDisabled: true
          };
          if (failedCount > 0) {
            res.failedCount = failedCount;
          }
          return res;
        };

        try {
          for (let i = 0; i < sourceIds.length; i += DELETE_BATCH_SIZE) {
            const allowedNow = await this._checkDeleteAllowed();
            if (!isCurrent()) return;
            if (!allowedNow) {
              if (deletedCount === 0) {
                await sendErr('DELETE_DISABLED', 'Source deletion is disabled in extension settings');
              } else {
                await sendOk(buildAbortedResult());
              }
              return;
            }

            const batch = sourceIds.slice(i, i + DELETE_BATCH_SIZE);
            const batchResult = await handler({ ...params, sourceIds: batch }, ctx);
            if (batchResult && typeof batchResult.deletedCount === 'number') {
              deletedCount += batchResult.deletedCount;
            } else {
              deletedCount += batch.length;
            }
            if (batchResult && typeof batchResult.failedCount === 'number') {
              failedCount += batchResult.failedCount;
            }
            if (batchResult && batchResult.abortedBecauseDeleteDisabled) {
              if (!isCurrent()) return;
              if (deletedCount === 0) {
                await sendErr('DELETE_DISABLED', 'Source deletion is disabled in extension settings');
              } else {
                await sendOk(buildAbortedResult());
              }
              return;
            }
          }

          if (!isCurrent()) return;
          const finalResult = {
            deletedCount,
            remainingCount: Math.max(0, sourceIds.length - deletedCount)
          };
          if (failedCount > 0) {
            finalResult.failedCount = failedCount;
          }
          await sendOk(finalResult);
        } catch (err) {
          if (!isCurrent()) return;
          if (err?.code === 'DELETE_DISABLED' && deletedCount > 0) {
            await sendOk(buildAbortedResult());
            return;
          }
          await sendErr(err?.code || 'HANDLER_ERROR', err?.message || String(err));
        }
        return;
      }

      // Security boundary for add_tab_pdf: must be explicitly enabled in extension settings
      if (method === 'add_tab_pdf') {
        const tabPdfAllowed = await this._checkTabPdfAllowed();
        if (!isCurrent()) return;
        if (!tabPdfAllowed) {
          await sendErr('TAB_PDF_DISABLED', 'Active tab PDF capture is disabled in extension settings');
          return;
        }
      }

      // Idempotency cache + in-flight deduplication for mutating calls carrying requestId
      const requestId =
        MUTATING_METHODS.has(method) && typeof params.requestId === 'string' && params.requestId
          ? `mcp_idem_${method}_${params.requestId}`
          : null;

      if (requestId) {
        const paramsWithoutReqId = Object.create(null);
        for (const k of Object.keys(params)) {
          if (k !== 'requestId') {
            paramsWithoutReqId[k] = params[k];
          }
        }
        const normalizedAccountKey =
          accountKey !== undefined && accountKey !== null ? String(accountKey) : 'default';
        const fingerprint = await Protocol.sha256Hex(
          Protocol.canonicalJson({
            accountKey: normalizedAccountKey,
            method,
            params: paramsWithoutReqId
          })
        );
        if (!isCurrent()) return;

        const inFlight = this._inFlightIdempotency.get(requestId);
        if (inFlight) {
          if (inFlight.fingerprint !== fingerprint) {
            await sendErr(
              'IDEMPOTENCY_CONFLICT',
              'requestId was already used with different parameters or account'
            );
            return;
          }
          try {
            const sharedResult = await inFlight.promise;
            if (!isCurrent()) return;
            await sendOk(sharedResult);
          } catch (err) {
            if (!isCurrent()) return;
            await sendErr(err?.code || 'HANDLER_ERROR', err?.message || String(err));
          }
          return;
        }

        const execPromise = (async () => {
          const cached = await this._getIdempotentResult(requestId);
          if (cached.hit) {
            if (cached.fingerprint && cached.fingerprint !== fingerprint) {
              const conflictErr = new Error(
                'requestId was already used with different parameters or account'
              );
              conflictErr.code = 'IDEMPOTENCY_CONFLICT';
              throw conflictErr;
            }
            return cached.result;
          }
          if (ctx.isRevoked()) {
            const abortedErr = new Error('Bridge session was revoked before execution');
            abortedErr.code = 'SESSION_REVOKED';
            throw abortedErr;
          }
          const result = await handler(params, ctx);
          await this._setIdempotentResult(requestId, result, fingerprint);
          return result;
        })();

        this._inFlightIdempotency.set(requestId, { fingerprint, promise: execPromise });
        try {
          const result = await execPromise;
          if (!isCurrent()) return;
          await sendOk(result);
        } catch (err) {
          if (!isCurrent()) return;
          await sendErr(err?.code || 'HANDLER_ERROR', err?.message || String(err));
        } finally {
          if (this._inFlightIdempotency.get(requestId)?.promise === execPromise) {
            this._inFlightIdempotency.delete(requestId);
          }
        }
        return;
      }

      try {
        if (!isCurrent()) return;
        const result = await handler(params, ctx);
        if (!isCurrent()) return;
        await sendOk(result);
      } catch (err) {
        if (!isCurrent()) return;
        await sendErr(err?.code || 'HANDLER_ERROR', err?.message || String(err));
      }
    }
  }

  if (typeof root !== 'undefined') root.McpBridgeClient = McpBridgeClient;
  if (typeof module !== 'undefined' && module.exports) module.exports = McpBridgeClient;
})(typeof globalThis !== 'undefined' ? globalThis : self);
