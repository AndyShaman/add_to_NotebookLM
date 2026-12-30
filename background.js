// Background Service Worker for Add to NotebookLM
// Handles API calls and message passing between content scripts and popup

importScripts(
  'lib/youtube-comments-api.js',
  'lib/comments-to-md.js',
  'lib/youtube-transcript.js',
  'lib/notebooklm-rpc.js',
  'lib/notebooklm-export.js',
  'lib/mcp-protocol.js',
  'lib/mcp-bridge-client.js',
  'lib/review-prompt.js'
);

// ============================================
// Utilities
// ============================================

async function fetchWithTimeout(url, options = {}, timeout = 30000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return response;
  } finally {
    clearTimeout(id);
  }
}

async function fetchTextWithTimeout(url, options = {}, timeout = 30000, onResponse = null) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (typeof onResponse === 'function') {
      onResponse(response);
    }
    return await response.text();
  } finally {
    clearTimeout(id);
  }
}

// ============================================
// NotebookLM API Client (inline)
// ============================================

const NotebookLMAPI = {
  BASE_URL: 'https://notebook.google.com',
  TOKEN_CACHE_TTL_MS: 10 * 60 * 1000,
  tokens: null,
  tokenCache: new Map(),
  inFlightTokenFetches: new Map(),
  _managedTokenRefs: new WeakSet(),
  // Bumped on invalidation so an older in-flight fetch never writes its tokens back
  _tokenEpochs: new Map(),
  _globalTokenEpoch: 0,

  normalizeAuthuser(authuser = 0) {
    const parsed = Number(authuser);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  },

  getCachedTokenEntry(authuser = 0) {
    const key = this.normalizeAuthuser(authuser);
    const entry = this.tokenCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.tokenCache.delete(key);
      if (this.tokens && this.normalizeAuthuser(this.tokens.authuser) === key) {
        this.tokens = null;
      }
      return null;
    }
    return entry;
  },

  isCachedToken(tokens) {
    return Boolean(tokens && typeof tokens === 'object' && this._managedTokenRefs.has(tokens));
  },

  invalidateTokens(authuser = null) {
    if (authuser === null || authuser === undefined) {
      this._globalTokenEpoch += 1;
      this.inFlightTokenFetches.clear();
      this.tokenCache.clear();
      this.tokens = null;
      return;
    }
    const key = this.normalizeAuthuser(authuser);
    this._tokenEpochs.set(key, (this._tokenEpochs.get(key) || 0) + 1);
    this.inFlightTokenFetches.delete(key);
    this.tokenCache.delete(key);
    if (this.tokens && this.normalizeAuthuser(this.tokens.authuser) === key) {
      this.tokens = null;
    }
  },

  async resolveTokens(tokens = null) {
    if (tokens) {
      if (this.isCachedToken(tokens)) {
        return await this.getTokens(tokens.authuser);
      }
      return tokens;
    }
    if (this.tokens) {
      if (this.isCachedToken(this.tokens)) {
        return await this.getTokens(this.tokens.authuser);
      }
      return this.tokens;
    }
    return await this.getTokens(0);
  },

  // Get authentication tokens from NotebookLM page (cached in memory per authuser)
  async getTokens(authuser = 0, options = {}) {
    const normalizedAuthuser = this.normalizeAuthuser(authuser);
    const forceRefresh = options?.forceRefresh === true;

    if (!forceRefresh) {
      const cached = this.getCachedTokenEntry(normalizedAuthuser);
      if (cached) {
        this.tokens = cached.tokens;
        return cached.tokens;
      }
      const inFlight = this.inFlightTokenFetches.get(normalizedAuthuser);
      if (inFlight) {
        return await inFlight.promise;
      }
    } else {
      const inFlight = this.inFlightTokenFetches.get(normalizedAuthuser);
      if (inFlight && inFlight.isForceRefresh) {
        return await inFlight.promise;
      }
      this.invalidateTokens(normalizedAuthuser);
    }

    const myGlobalEpoch = this._globalTokenEpoch;
    const myAuthEpoch = this._tokenEpochs.get(normalizedAuthuser) || 0;

    const fetchPromise = (async () => {
      try {
        const url = normalizedAuthuser > 0
          ? `${this.BASE_URL}/?authuser=${normalizedAuthuser}&pageId=none`
          : this.BASE_URL;

        // Follow redirects: notebook.google.com answers with a passive SSO bounce
        // (login?continue=... and back) when the session cookie needs refreshing.
        // With redirect:'manual' the chain breaks into an opaque empty response.
        const html = await fetchTextWithTimeout(
          url,
          {
            credentials: 'include',
            redirect: 'follow'
          },
          30000,
          response => {
            if (!response.ok) {
              throw new Error('Failed to fetch NotebookLM page');
            }
            // Landing on the sign-in flow means the user really is not logged in
            if (
              typeof response.url === 'string' &&
              (response.url.includes('accounts.google.com') || response.url.includes('/login'))
            ) {
              throw new Error('Not authorized. Please login to NotebookLM first.');
            }
          }
        );

        // Extract tokens from HTML
        const bl = this.extractToken('cfb2h', html);
        const at = this.extractToken('SNlM0e', html);

        if (!bl || !at) {
          throw new Error('Not authorized. Please login to NotebookLM first.');
        }

        const tokens = { bl, at, authuser: normalizedAuthuser };
        const isCurrent =
          this._globalTokenEpoch === myGlobalEpoch &&
          (this._tokenEpochs.get(normalizedAuthuser) || 0) === myAuthEpoch &&
          this.inFlightTokenFetches.get(normalizedAuthuser) === inFlightEntry;
        if (!isCurrent) {
          const newerCached = this.getCachedTokenEntry(normalizedAuthuser);
          if (newerCached) {
            return newerCached.tokens;
          }
          this._managedTokenRefs.add(tokens);
          return tokens;
        }
        this._managedTokenRefs.add(tokens);
        this.tokenCache.set(normalizedAuthuser, {
          tokens,
          expiresAt: Date.now() + this.TOKEN_CACHE_TTL_MS
        });
        this.tokens = tokens;
        return tokens;
      } catch (error) {
        console.error('getTokens error:', error);
        throw new Error('Please login to NotebookLM first');
      }
    })();

    const inFlightEntry = { promise: fetchPromise, isForceRefresh: forceRefresh };
    this.inFlightTokenFetches.set(normalizedAuthuser, inFlightEntry);

    try {
      return await fetchPromise;
    } finally {
      if (this.inFlightTokenFetches.get(normalizedAuthuser) === inFlightEntry) {
        this.inFlightTokenFetches.delete(normalizedAuthuser);
      }
    }
  },

  // Extract token from HTML using regex
  extractToken(key, html) {
    const regex = new RegExp(`"${key}":"([^"]+)"`);
    const match = regex.exec(html);
    return match ? match[1] : null;
  },

  // List all notebooks
  async listNotebooks(tokens = null) {
    const response = await this.rpc('wXbhsf', [null, 1, null, [2]], '/', tokens);
    return this.parseNotebookList(response);
  },

  // Parse notebook list from RPC response
  parseNotebookList(responseText) {
    try {
      // Response format: )]}'\n\nXX[[["wrb.fr","wXbhsf","[...]",...
      const lines = responseText.split('\n');
      const dataLine = lines.find(line => line.includes('wrb.fr'));
      if (!dataLine) return [];

      // Parse the nested JSON
      const parsed = JSON.parse(dataLine);
      const innerData = JSON.parse(parsed[0][2]);

      if (!innerData || !innerData[0]) return [];

      return innerData[0]
        .filter(item => item && item.length >= 3)
        .filter(item => {
          // Filter out shared notebooks (type 3)
          const metadata = item[5];
          return !(Array.isArray(metadata) && metadata.length > 0 && metadata[0] === 3);
        })
        .map(item => ({
          id: item[2],
          name: item[0]?.trim() || 'Untitled notebook',
          sources: item[1]?.length || 0,
          emoji: item[3] || '📔'
        }));
    } catch (error) {
      console.error('parseNotebookList error:', error);
      return [];
    }
  },

  // Create a new notebook
  async createNotebook(title, emoji = '📔', tokens = null) {
    const response = await this.rpc('CCqFvf', [title], '/', tokens);

    // Extract notebook ID from response
    const uuidMatch = response.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    if (!uuidMatch) {
      throw new Error('Failed to create notebook');
    }

    return { id: uuidMatch[0], name: title, emoji };
  },

  // Add a single source to notebook
  async addSource(notebookId, url, tokens = null) {
    return this.addSources(notebookId, [url], tokens);
  },

  // Add multiple sources to notebook
  async addSources(notebookId, urls, tokens = null) {
    const sources = urls.map(url => {
      // YouTube URLs need special format
      if (url.includes('youtube.com') || url.includes('youtu.be')) {
        return [null, null, null, null, null, null, null, [url]];
      }
      // Regular URLs
      return [null, null, [url]];
    });

    const response = await this.rpc('izAoDd', [sources, notebookId], `/notebook/${notebookId}`, tokens);
    return response;
  },

  // Add text content as source
  async addTextSource(notebookId, text, title = 'Imported content', tokens = null) {
    const source = [[null, [title, text], null, null, null, null, null, null]];
    const response = await this.rpc('izAoDd', [source, notebookId, [2], null, null], `/notebook/${notebookId}`, tokens);
    return response;
  },

  // Add a Google Drive source natively via izAoDd
  async addDriveSource(notebookId, driveDocId, mimeType, title, tokens = null) {
    const params = NotebookLMRPC.buildDriveAddRpcParams(notebookId, driveDocId, mimeType, title);
    return await this.rpc('izAoDd', params, `/notebook/${notebookId}`, tokens);
  },

  // Read extracted text content of an existing source via hizoJc
  async getSourceContent(notebookId, sourceId, tokens = null) {
    const response = await this.rpc('hizoJc', [[sourceId], [2], [2]], `/notebook/${notebookId}`, tokens);
    return NotebookLMRPC.extractSourceTextFromHizoJc(response);
  },

  // Register a PDF source in the notebook (step 1 of PDF upload)
  async registerPdfSource(notebookId, filename, tokens = null) {
    const response = await this.rpc('o4cbdc', [[[filename]], notebookId, [2], [1,null,null,null,null,null,null,null,null,null,[1]]], `/notebook/${notebookId}`, tokens);
    const uuidMatch = response.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    if (!uuidMatch) {
      throw new Error('Failed to register PDF source');
    }
    return uuidMatch[0];
  },

  // Get a resumable upload URL from SCOTTY (step 2 of PDF upload)
  async getUploadUrl(notebookId, filename, sourceId, byteLength, tokens = null) {
    const activeTokens = tokens || this.tokens || { authuser: 0 };
    const authuser = activeTokens.authuser || 0;
    const url = `https://notebook.google.com/upload/_/?authuser=${authuser}`;
    const body = JSON.stringify({
      PROJECT_ID: notebookId,
      SOURCE_NAME: filename,
      SOURCE_ID: sourceId
    });

    const response = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': byteLength.toString(),
        'x-goog-upload-protocol': 'resumable'
      },
      credentials: 'include',
      body
    });

    if (!response.ok) {
      throw new Error(`Failed to get upload URL: ${response.status}`);
    }

    const uploadUrl = response.headers.get('x-goog-upload-url');
    if (!uploadUrl) {
      throw new Error('No upload URL in response');
    }
    return uploadUrl;
  },

  // Upload PDF bytes to SCOTTY (step 3 of PDF upload)
  async uploadPdfBytes(uploadUrl, pdfBytes) {
    const response = await fetchWithTimeout(uploadUrl, {
      method: 'POST',
      headers: {
        'x-goog-upload-command': 'upload, finalize',
        'x-goog-upload-offset': '0',
        'Content-Type': 'application/pdf'
      },
      credentials: 'include',
      body: pdfBytes
    }, 60000);

    if (!response.ok) {
      throw new Error(`PDF upload failed: ${response.status}`);
    }
    return response;
  },

  // Full PDF upload orchestrator: register → get URL → upload bytes
  async addPdfSource(notebookId, pdfBase64, filename, tokens = null) {
    const activeTokens = await this.resolveTokens(tokens);
    const binaryStr = atob(pdfBase64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }

    const sourceId = await this.registerPdfSource(notebookId, filename, activeTokens);
    const uploadUrl = await this.getUploadUrl(notebookId, filename, sourceId, bytes.byteLength, activeTokens);
    await this.uploadPdfBytes(uploadUrl, bytes);
    return { sourceId };
  },

  // Check notebook status (sources loading)
  async getNotebookStatus(notebookId, tokens = null, timeoutMs = 30000) {
    let response;
    try {
      response = await this.rpc('rLM1Ne', [notebookId, null, [2]], `/notebook/${notebookId}`, tokens, timeoutMs);
    } catch (e) {
      // Polling only: a failed status call means "not ready yet", not a failed add
      return false;
    }
    // Check if notebook ID appears in response (means sources are loaded)
    return !response.includes(`null,\\"${notebookId}`);
  },

  // Wait for sources to be added (strict wall-clock deadline)
  async waitForSources(notebookId, maxWaitSeconds = 30, tokens = null) {
    const maxWaitMs = Math.max(0, Number(maxWaitSeconds) || 0) * 1000;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const remainingBefore = deadline - Date.now();
      if (remainingBefore <= 0) break;
      const ready = await this.getNotebookStatus(
        notebookId,
        tokens,
        Math.min(10000, remainingBefore)
      );
      if (ready) return true;
      const remainingAfter = deadline - Date.now();
      if (remainingAfter <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, remainingAfter)));
    }
    return false;
  },

  isAuthRpcErrorFrame(errorFrame) {
    if (!errorFrame || typeof errorFrame !== 'string') return false;
    if (/unauthenticated|permission_denied|xsrf|snlm0e|cfb2h|invalid_token|expired|not authorized|please login/i.test(errorFrame)) {
      return true;
    }
    try {
      const frames = JSON.parse(errorFrame);
      const first = Array.isArray(frames) ? frames[0] : null;
      if (Array.isArray(first)) {
        const code = Number(first[5]);
        if (code === 400 || code === 401 || code === 403 || code === 16) {
          return true;
        }
      }
    } catch (e) {
      // ignore parse errors
    }
    return false;
  },

  isAuthOrStaleTokenError(error) {
    if (!error) return false;
    if (error.isAuthError === true) return true;
    if (error.status === 400 || error.status === 401 || error.status === 403) return true;
    const msg = typeof error.message === 'string' ? error.message : '';
    if (/(?:RPC call|Ask request) failed:\s*(400|401|403)\b/.test(msg)) return true;
    if (/unauthenticated|permission_denied|xsrf|snlm0e|cfb2h|not authorized|please login/i.test(msg)) {
      return true;
    }
    return false;
  },

  async _sendRpc(rpcId, params, sourcePath, activeTokens, timeoutMs) {
    const url = new URL(`${this.BASE_URL}/_/LabsTailwindUi/data/batchexecute`);
    const reqId = Math.floor(Math.random() * 900000 + 100000).toString();

    url.searchParams.set('rpcids', rpcId);
    url.searchParams.set('source-path', sourcePath);
    url.searchParams.set('bl', activeTokens.bl);
    url.searchParams.set('_reqid', reqId);
    url.searchParams.set('rt', 'c');

    if (activeTokens.authuser > 0) {
      url.searchParams.set('authuser', activeTokens.authuser);
    }

    const body = new URLSearchParams({
      'f.req': JSON.stringify([[[rpcId, JSON.stringify(params), null, 'generic']]]),
      'at': activeTokens.at
    });

    const text = await fetchTextWithTimeout(
      url.toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        credentials: 'include',
        body: body.toString()
      },
      Math.max(1000, Number(timeoutMs) || 30000),
      response => {
        if (!response.ok) {
          const err = new Error(`RPC call failed: ${response.status}`);
          err.status = response.status;
          throw err;
        }
        if (
          typeof response.url === 'string' &&
          (response.url.includes('accounts.google.com') || response.url.includes('/login'))
        ) {
          const err = new Error('Not authorized. Please login to NotebookLM first.');
          err.isAuthError = true;
          throw err;
        }
      }
    );

    // batchexecute answers HTTP 200 even when the RPC itself failed
    const rpcError = this.findRpcError(rpcId, text);
    if (rpcError) {
      const err = new Error(rpcError);
      const errorFrameMatch = rpcError.match(/error frame \((.*)\)$/);
      if (
        (errorFrameMatch && this.isAuthRpcErrorFrame(errorFrameMatch[1])) ||
        (rpcError.includes('no response frame') &&
          /accounts\.google\.com|ServiceLogin/i.test(text))
      ) {
        err.isAuthError = true;
      }
      throw err;
    }

    return text;
  },

  // Execute RPC call to NotebookLM
  async rpc(rpcId, params, sourcePath = '/', tokens = null, timeoutMs = 30000) {
    const activeTokens = await this.resolveTokens(tokens);
    const usedCachedToken = this.isCachedToken(activeTokens);

    try {
      return await this._sendRpc(rpcId, params, sourcePath, activeTokens, timeoutMs);
    } catch (error) {
      if (!usedCachedToken || !this.isAuthOrStaleTokenError(error)) {
        throw error;
      }
      const authuser = this.normalizeAuthuser(activeTokens.authuser);
      const freshTokens = await this.getTokens(authuser, { forceRefresh: true });
      return await this._sendRpc(rpcId, params, sourcePath, freshTokens, timeoutMs);
    }
  },

  // Inspect a batchexecute response for application-level errors.
  // Returns an error message, or null when the response looks valid.
  // Never throws: an unexpected shape degrades to "no error" rather than a false alarm.
  // The ask stream answers HTTP 200 even when auth failed: look for an auth "er" frame or a login page
  findStreamAuthError(text) {
    if (typeof text !== 'string') return null;
    let hasResponseFrame = false;
    for (const line of text.split('\n')) {
      if (!line.startsWith('[[')) continue;
      let frames;
      try {
        frames = JSON.parse(line);
      } catch (e) {
        continue;
      }
      const first = frames[0];
      if (!Array.isArray(first)) continue;
      if (first[0] === 'er' && this.isAuthRpcErrorFrame(line.trim())) {
        return `Ask request failed: error frame (${line.trim()})`;
      }
      if (frames.some(f => Array.isArray(f) && f[0] === 'wrb.fr')) {
        hasResponseFrame = true;
      }
    }
    if (!hasResponseFrame && /accounts\.google\.com|ServiceLogin/i.test(text)) {
      return 'Not authorized. Please login to NotebookLM first.';
    }
    return null;
  },

  findRpcError(rpcId, text) {
    try {
      let errorFrame = null;
      let responseFrame = null;

      for (const line of text.split('\n')) {
        if (!line.startsWith('[[')) continue;

        let frames;
        try {
          frames = JSON.parse(line);
        } catch (e) {
          continue;
        }

        const first = frames[0];
        if (!Array.isArray(first)) continue;

        // "er" frames are the batchexecute error marker
        if (typeof first[0] === 'string' && first[0].startsWith('er')) {
          errorFrame = line.trim();
        }

        const match = frames.find(f => Array.isArray(f) && f[0] === 'wrb.fr' && f[1] === rpcId);
        if (match) responseFrame = match;
      }

      // An "er" frame means the call failed, whatever else came back
      if (errorFrame) {
        return `RPC ${rpcId} failed: error frame (${errorFrame})`;
      }

      if (!responseFrame) {
        return `RPC ${rpcId} failed: no response frame`;
      }

      const payload = responseFrame[2];
      if (payload === null || payload === undefined) {
        return `RPC ${rpcId} failed: empty payload`;
      }

      return null;
    } catch (e) {
      return null;
    }
  },

  // Get list of Google accounts (filter out YouTube channels/profiles)
  async listAccounts() {
    try {
      const text = await fetchTextWithTimeout(
        'https://accounts.google.com/ListAccounts?json=standard&source=ogb&md=1&cc=1&mn=1&mo=1&gpsia=1&fwput=860&listPages=1&origin=https%3A%2F%2Fwww.google.com',
        { credentials: 'include' }
      );

      // Extract JSON from postMessage call
      const match = text.match(/postMessage\('([^']*)'\s*,\s*'https:/);
      if (!match) return [];

      // Decode escaped characters
      const decoded = match[1]
        .replace(/\\x5b/g, '[')
        .replace(/\\x5d/g, ']')
        .replace(/\\x22/g, '"');

      const parsed = JSON.parse(decoded);
      const accounts = parsed[1] || [];

      // Filter: only keep entries with valid email addresses (real Google accounts)
      // YouTube channels/profiles don't have email in acc[3]
      // authuser numbering follows the original ListAccounts order, so the index
      // must be captured BEFORE filtering — otherwise emails map to a foreign authuser
      return accounts
        .map((acc, originalIndex) => ({ acc, originalIndex }))
        .filter(({ acc }) => acc[3] && acc[3].includes('@'))
        .map(({ acc, originalIndex }) => ({
          name: acc[2] || null,
          email: acc[3] || null,
          avatar: acc[4] || null,
          isActive: acc[5] || false,
          isDefault: acc[6] || false,
          index: originalIndex
        }));
    } catch (error) {
      console.error('listAccounts error:', error);
      return [];
    }
  },

  // Get notebook URL
  getNotebookUrl(notebookId, authuser = 0) {
    const base = `${this.BASE_URL}/notebook/${notebookId}`;
    return authuser > 0 ? `${base}?authuser=${authuser}` : base;
  },

  // Get notebook details with sources list
  async getNotebook(notebookId, tokens = null) {
    const response = await this.rpc('rLM1Ne', [notebookId, null, [2], null, 0], `/notebook/${notebookId}`, tokens);
    return this.parseNotebookDetails(response);
  },

  // Parse notebook details from RPC response
  parseNotebookDetails(responseText) {
    return NotebookLMRPC.parseNotebookDetails(responseText);
  },

  // Check if a Drive source is fresh (up-to-date with Google Drive)
  // Returns: true = fresh, false = stale, null = not a Drive source
  // Rethrows network/RPC errors so callers can count failures accurately
  async checkSourceFreshness(sourceId, notebookId, tokens = null) {
    const response = await this.rpc('yR9Yof', [null, [sourceId], [2]], `/notebook/${notebookId}`, tokens);
    const lines = response.split('\n');
    const dataLine = lines.find(line => line.includes('wrb.fr'));
    if (!dataLine) return null;
    try {
      const parsed = JSON.parse(dataLine);
      const innerData = JSON.parse(parsed[0][2]);
      if (
        innerData &&
        Array.isArray(innerData[0]) &&
        innerData[0].length >= 2 &&
        typeof innerData[0][1] === 'boolean'
      ) {
        return innerData[0][1]; // true = fresh, false = stale
      }
      return null;
    } catch (e) {
      return null;
    }
  },

  // Sync a Drive source with latest content from Google Drive
  async syncDriveSource(sourceId, notebookId, tokens = null) {
    const response = await this.rpc('FLmJqe', [null, [sourceId], [2]], `/notebook/${notebookId}`, tokens);
    return response;
  },

  // Delete a single source from notebook
  async deleteSource(notebookId, sourceId, tokens = null) {
    // Note: notebook_id is passed via source_path, NOT in params!
    // Payload structure: [[[source_id]]] (triple-nested)
    const response = await this.rpc('tGMBJ', [[[sourceId]]], `/notebook/${notebookId}`, tokens);
    return response;
  },

  // Delete multiple sources from notebook (batch operation)
  // API supports max ~20 sources per request, so we chunk into batches
  async deleteSources(notebookId, sourceIds, tokens = null) {
    if (sourceIds.length === 0) {
      return { success: true, deletedCount: 0, failedCount: 0 };
    }

    const activeTokens = await this.resolveTokens(tokens);
    const BATCH_SIZE = 20;
    let deletedCount = 0;
    let failedCount = 0;

    // Split into chunks of BATCH_SIZE
    // A failing batch must not abort the rest — report a partial result instead
    for (let i = 0; i < sourceIds.length; i += BATCH_SIZE) {
      const batch = sourceIds.slice(i, i + BATCH_SIZE);

      // Batch delete: payload format is [[[id1], [id2], [id3]...]]
      const batchPayload = [batch.map(id => [id])];
      try {
        await this.rpc('tGMBJ', batchPayload, `/notebook/${notebookId}`, activeTokens);
        deletedCount += batch.length;
      } catch (e) {
        console.error('deleteSources batch failed:', e);
        failedCount += batch.length;
      }
    }

    return { success: failedCount === 0, deletedCount, failedCount };
  },

  // Copy selected sources from one notebook to another
  async copySources(sourceNotebookId, targetNotebookId, sourceIds, tokens = null) {
    const activeTokens = await this.resolveTokens(tokens);
    const notebook = await this.getNotebook(sourceNotebookId, activeTokens);
    const requestedIds = Array.isArray(sourceIds) ? [...new Set(sourceIds)] : [];
    const sourcesById = new Map((notebook.sources || []).map(s => [s.id, s]));
    const selected = [];
    const skipped = [];
    for (const id of requestedIds) {
      const found = sourcesById.get(id);
      if (found) {
        selected.push(found);
      } else {
        skipped.push({ id, title: id, reason: 'not_found' });
      }
    }
    const plan = NotebookLMRPC.buildCopySourcePlan(selected);

    let copied = 0;
    let copiedAsText = 0;
    const errors = [];

    // 1. Batch copy URL & YouTube sources
    const urlItems = plan.items.filter(item => item.strategy === 'url' || item.strategy === 'youtube');
    const URL_BATCH_SIZE = 20;
    for (let i = 0; i < urlItems.length; i += URL_BATCH_SIZE) {
      const batch = urlItems.slice(i, i + URL_BATCH_SIZE);
      const urls = batch.map(item => item.source.url);
      try {
        await this.addSources(targetNotebookId, urls, activeTokens);
        copied += batch.length;
      } catch (e) {
        for (const b of batch) {
          errors.push({ id: b.source.id, title: b.source.title, message: e.message });
        }
      }
    }

    // 2. Native Drive copies
    for (const item of plan.items.filter(i => i.strategy === 'drive')) {
      const src = item.source;
      try {
        await this.addDriveSource(
          targetNotebookId,
          src.driveDocId,
          src.driveMimeType || 'application/vnd.google-apps.document',
          src.title,
          activeTokens
        );
        copied++;
      } catch (e) {
        errors.push({ id: src.id, title: src.title, message: e.message });
      }
    }

    // 3. Text & PDF/uploaded_file text-fallback copies
    for (const item of plan.items.filter(i => i.strategy === 'text' || i.strategy === 'text_fallback')) {
      const src = item.source;
      try {
        const content = await this.getSourceContent(sourceNotebookId, src.id, activeTokens);
        if (content && content.text && content.text.trim()) {
          await this.addTextSource(
            targetNotebookId,
            content.text,
            src.title || content.title || 'Copied source',
            activeTokens
          );
          copied++;
          if (item.strategy === 'text_fallback') {
            copiedAsText++;
          }
        } else {
          skipped.push({ id: src.id, title: src.title, reason: 'empty_content' });
        }
      } catch (e) {
        errors.push({ id: src.id, title: src.title, message: e.message });
      }
    }

    // 4. Unsupported sources
    for (const item of plan.items.filter(i => i.strategy === 'unsupported')) {
      skipped.push({
        id: item.source.id,
        title: item.source.title,
        type: item.source.type,
        reason: 'unsupported'
      });
    }

    return {
      success: errors.length === 0,
      copied,
      copiedAsText,
      skipped,
      errors
    };
  },

  // List chat conversations in a notebook (hPTbtc)
  async listConversations(notebookId, tokens = null) {
    const response = await this.rpc('hPTbtc', [[], null, notebookId, 50], `/notebook/${notebookId}`, tokens);
    return NotebookLMRPC.parseConversationList(response);
  },

  // Fetch full chat history with sources & resolved citations
  async getChatHistory(notebookId, tokens = null) {
    const activeTokens = await this.resolveTokens(tokens);
    const notebook = await this.getNotebook(notebookId, activeTokens);
    const sources = notebook.sources || [];
    const sourcesById = Object.fromEntries(sources.map(s => [s.id, s]));

    const conversations = await this.listConversations(notebookId, activeTokens);
    if (!conversations || conversations.length === 0) {
      return {
        title: notebook.title || '',
        notebookId,
        sources,
        conversationId: null,
        turns: [],
        truncated: false
      };
    }

    const sorted = [...conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const latestConvId = sorted[0].id;
    const histResponse = await this.rpc(
      'khqZz',
      [[], null, null, latestConvId, 500],
      `/notebook/${notebookId}`,
      activeTokens
    );
    const turns = NotebookLMRPC.parseConversationHistory(histResponse, sourcesById);

    return {
      title: notebook.title || '',
      notebookId,
      sources,
      conversationId: latestConvId,
      turns,
      truncated: turns.length >= 500
    };
  },

  async _sendAskRequest(params, activeTokens) {
    const url = new URL(
      `${this.BASE_URL}/_/LabsTailwindUi/data/google.internal.labs.tailwind.orchestration.v1.LabsTailwindOrchestrationService/GenerateFreeFormStreamed`
    );
    const reqId = Math.floor(Math.random() * 900000 + 100000).toString();
    url.searchParams.set('bl', activeTokens.bl);
    url.searchParams.set('_reqid', reqId);
    url.searchParams.set('rt', 'c');
    if (activeTokens.authuser > 0) {
      url.searchParams.set('authuser', activeTokens.authuser);
    }

    const body = new URLSearchParams({
      'f.req': JSON.stringify([null, JSON.stringify(params)]),
      'at': activeTokens.at
    });

    const text = await fetchTextWithTimeout(
      url.toString(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        credentials: 'include',
        body: body.toString()
      },
      60000,
      response => {
        if (!response.ok) {
          const err = new Error(`Ask request failed: ${response.status}`);
          err.status = response.status;
          throw err;
        }
        if (
          typeof response.url === 'string' &&
          (response.url.includes('accounts.google.com') || response.url.includes('/login'))
        ) {
          const err = new Error('Not authorized. Please login to NotebookLM first.');
          err.isAuthError = true;
          throw err;
        }
      }
    );

    const authError = this.findStreamAuthError(text);
    if (authError) {
      const err = new Error(authError);
      err.isAuthError = true;
      throw err;
    }

    return text;
  },

  // Ask a question to the notebook via GenerateFreeFormStreamed
  async askNotebook(notebookId, question, { sourceIds = null, conversationId = null, history = null, tokens = null } = {}) {
    const initialTokens = await this.resolveTokens(tokens);
    const usedCachedToken = this.isCachedToken(initialTokens);
    const authuser = this.normalizeAuthuser(initialTokens.authuser);

    const notebook = await this.getNotebook(notebookId, initialTokens);
    const cachedAfterGet = usedCachedToken ? this.getCachedTokenEntry(authuser) : null;
    const activeTokens = cachedAfterGet ? cachedAfterGet.tokens : initialTokens;

    const sources = notebook.sources || [];
    const sourcesById = Object.fromEntries(sources.map(s => [s.id, s]));
    if (Array.isArray(sourceIds) && sourceIds.length === 0) {
      throw makeMcpError('INVALID_PARAMS', 'sourceIds must be a non-empty array when provided');
    }
    const idsToUse = Array.isArray(sourceIds) && sourceIds.length > 0
      ? sourceIds
      : sources.map(s => s.id);

    const params = NotebookLMRPC.buildAskRequest(
      notebookId,
      idsToUse,
      question,
      conversationId,
      history
    );

    let text;
    try {
      text = await this._sendAskRequest(params, activeTokens);
    } catch (error) {
      if (!usedCachedToken || !this.isAuthOrStaleTokenError(error)) {
        throw error;
      }
      const freshTokens = await this.getTokens(authuser, { forceRefresh: true });
      text = await this._sendAskRequest(params, freshTokens);
    }

    return NotebookLMRPC.parseAskStreamResponse(text, sourcesById);
  }
};

// Generate PDF from a tab using Chrome Debugger API
async function generatePdf(tabId, { beforePrintCheck = null } = {}) {
  let attached = false;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attached = true;
    if (typeof beforePrintCheck === 'function') {
      await beforePrintCheck();
    }
    const result = await chrome.debugger.sendCommand({ tabId }, 'Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: true
    });
    return result.data; // base64 encoded PDF
  } finally {
    if (attached) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
}

// Add page as PDF to notebook
async function addAsPdf(notebookId, tabId, title, tokens = null) {
  const filename = (title || 'page').replace(/[^a-zA-Z0-9а-яА-ЯёЁ _\-\.]/g, '').substring(0, 100) + '.pdf';
  const pdfBase64 = await generatePdf(tabId);
  const { sourceId } = await NotebookLMAPI.addPdfSource(notebookId, pdfBase64, filename, tokens);
  return { success: true, sourceId, filename };
}

// ============================================
// Background Service Worker Logic
// ============================================

// Store for current state
let currentAuthuser = 0;

// YouTube comments parse state
let parseState = {
  active: false,
  notebookId: null,
  videoId: null,
  authuser: null,
  progress: { fetched: 0, total: null, phase: 'idle' },
  cancelToken: null,
  error: null,
  result: null
};

// Mirror of parseState in storage.session (cancelToken is not serializable).
// Survives a service worker restart, so an interrupted job can be reported
// instead of leaving the UI polling forever.
const PARSE_STATE_KEY = 'parseState';

async function persistParseState() {
  try {
    await chrome.storage.session.set({
      [PARSE_STATE_KEY]: {
        active: parseState.active,
        notebookId: parseState.notebookId || null,
        videoId: parseState.videoId,
        authuser: parseState.authuser ?? null,
        progress: parseState.progress,
        error: parseState.error,
        result: parseState.result
      }
    });
  } catch (e) {
    // storage.session unavailable — keepalive stays the primary protection
  }
}

async function readPersistedParseState() {
  try {
    const stored = await chrome.storage.session.get(PARSE_STATE_KEY);
    return stored[PARSE_STATE_KEY] || null;
  } catch (e) {
    return null;
  }
}

// Initialize on install
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    // Initialize storage
    chrome.storage.sync.set({
      selectedAccount: 0,
      lastNotebook: null,
      autoOpenNotebook: false
    });

    // Show onboarding page on first install only
    chrome.tabs.create({ url: chrome.runtime.getURL('app/onboarding.html') });
  }

  // Clean up old API key setting (no longer needed)
  chrome.storage.local.remove('youtubeApiKey');

  // Setup context menus
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'send-to-notebooklm',
      title: chrome.i18n.getMessage('contextMenu_sendPage') || '📔 Send to Gemini Notebook (NotebookLM)',
      contexts: ['page', 'link']
    });
    chrome.contextMenus.create({
      id: 'snipe-selection-to-notebooklm',
      title: chrome.i18n.getMessage('contextMenu_snipeSelection') || '✂️ Save selection to Gemini Notebook (NotebookLM)',
      contexts: ['selection']
    });
  });

  ensureMcpBridge().catch(err => console.error('MCP bridge init onInstalled error:', err));
});

chrome.runtime.onStartup.addListener(() => {
  ensureMcpBridge().catch(err => console.error('MCP bridge init onStartup error:', err));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === MCP_RECONNECT_ALARM) {
    ensureMcpBridge({ fromAlarm: true }).catch(err =>
      console.error('MCP bridge alarm reconnect error:', err)
    );
  }
});

// Flash a temporary badge on the extension action icon
function flashActionBadge(text, color = '#34C759', durationMs = 3000) {
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' });
    }, durationMs);
  } catch (e) {
    // Ignore badge errors
  }
}

// Serialized controller for the non-nagging review prompt state machine
const reviewPromptController =
  typeof ReviewPrompt !== 'undefined' &&
  ReviewPrompt &&
  typeof ReviewPrompt.createController === 'function' &&
  chrome?.storage?.local
    ? ReviewPrompt.createController(chrome.storage.local)
    : null;

// Port-backed guard so closing a popup mid-flight during claimShow or before 2.5s auto-releases the show
const activeReviewGuards = new Map();

if (chrome.runtime && chrome.runtime.onConnect && typeof chrome.runtime.onConnect.addListener === 'function') {
  chrome.runtime.onConnect.addListener(port => {
    if (!port || typeof port.name !== 'string' || !port.name.startsWith('review-prompt-guard:')) {
      return;
    }
    if (classifyMessageSender(port.sender) !== 'extension-page') {
      try { port.disconnect(); } catch (_) {}
      return;
    }
    const guardId = port.name.slice('review-prompt-guard:'.length);
    if (!guardId) return;

    const entry = { disconnected: false, confirmed: false, claim: null };
    activeReviewGuards.set(guardId, entry);

    if (port.onMessage && typeof port.onMessage.addListener === 'function') {
      port.onMessage.addListener(msg => {
        if (msg && msg.type === 'confirmed') {
          entry.confirmed = true;
          activeReviewGuards.delete(guardId);
        }
      });
    }

    if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
      port.onDisconnect.addListener(() => {
        entry.disconnected = true;
        if (!entry.confirmed && entry.claim && reviewPromptController) {
          const { claimedAt, previousState } = entry.claim;
          entry.claim = null;
          activeReviewGuards.delete(guardId);
          reviewPromptController.releaseShow(claimedAt, previousState).catch(() => {});
        } else if (entry.confirmed) {
          activeReviewGuards.delete(guardId);
        }
      });
    }
  });
}

// Record a successful user action for the non-nagging review prompt (non-fatal)
async function recordReviewSuccess() {
  try {
    if (reviewPromptController) {
      await reviewPromptController.recordSuccess();
    }
  } catch (e) {
    // Non-fatal
  }
}

// Handle messages from popup and content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  handleMessage(request, sender)
    .then(sendResponse)
    .catch(error => {
      console.error('Message handler error:', error);
      sendResponse({ error: error.message });
    });

  // Return true to indicate async response
  return true;
});

const NOTEBOOKLM_ALLOWED_HOSTS = new Set([
  'notebook.google.com',
  'notebooklm.google.com'
]);

const CONTENT_SCRIPT_ALLOWED_COMMANDS = new Set([
  'get-chat-history',
  'list-notebooks',
  'delete-sources',
  'copy-sources',
  'get-copy-plan',
  'sync-drive-sources',
  'open-export-preview',
  'save-chat-as-source'
]);

function isExtensionPageUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  const runtimeId = chrome?.runtime?.id;
  if (!runtimeId) return false;
  const rawPrefix =
    typeof chrome.runtime?.getURL === 'function'
      ? chrome.runtime.getURL('')
      : `chrome-extension://${runtimeId}/`;
  const extensionOriginPrefix = rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
  if (!url.startsWith(extensionOriginPrefix)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'chrome-extension:' && parsed.host === runtimeId;
  } catch {
    return false;
  }
}

function isNotebookLMUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.port &&
      NOTEBOOKLM_ALLOWED_HOSTS.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

// Notify NotebookLM content script of MAIN-world SPA route changes (isolated world cannot hook page history.pushState)
if (chrome?.tabs?.onUpdated?.addListener) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo?.url || !isNotebookLMUrl(changeInfo.url)) return;
    try {
      const maybePromise = chrome.tabs.sendMessage(tabId, {
        cmd: 'nlm-url-changed',
        url: changeInfo.url
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch (e) {
      // Tab may not have content script attached yet
    }
  });
}

function classifyMessageSender(sender) {
  const runtimeId = chrome?.runtime?.id;
  if (!runtimeId || !sender || typeof sender !== 'object') {
    return 'unauthorized';
  }
  if (sender.id !== runtimeId) {
    return 'unauthorized';
  }

  // Subframe senders are never trusted, with or without a tab
  if (sender.frameId !== undefined && sender.frameId !== 0) {
    return 'unauthorized';
  }

  // Privileged non-tab extension context (e.g., popup/popup.html)
  if (!sender.tab) {
    return isExtensionPageUrl(sender.url) ? 'extension-page' : 'unauthorized';
  }

  // Tab-hosted senders must originate from the top-level frame (frameId === 0)
  if (sender.frameId !== 0) {
    return 'unauthorized';
  }

  // Top-level extension page opened in a tab (e.g., app/app.html via chrome.tabs.create)
  if (isExtensionPageUrl(sender.url) && isExtensionPageUrl(sender.tab.url)) {
    return 'extension-page';
  }

  // Content script in a top-level NotebookLM tab
  if (isNotebookLMUrl(sender.url) && isNotebookLMUrl(sender.tab.url)) {
    return 'notebooklm-content-script';
  }

  return 'unauthorized';
}

function authorizeMessageSender(cmd, sender) {
  const role = classifyMessageSender(sender);
  if (role === 'extension-page') {
    return { allowed: true, role };
  }
  if (role === 'notebooklm-content-script' && CONTENT_SCRIPT_ALLOWED_COMMANDS.has(cmd)) {
    return { allowed: true, role };
  }
  return { allowed: false, role };
}

// Main message handler
async function handleMessage(request, sender) {
  const { cmd, ...params } = request || {};

  const auth = authorizeMessageSender(cmd, sender);
  if (!auth.allowed) {
    return { error: 'Unauthorized sender for command' };
  }

  // Get selected account from storage without clobbering explicit 0
  const storage = await chrome.storage.sync.get(['selectedAccount', 'selected_account']);
  const globalAuthuser = NotebookLMRPC.resolveSelectedAccountIndex(storage);
  currentAuthuser = globalAuthuser;

  // For commands coming from a NotebookLM tab, bind authuser to that tab's URL (/u/N or ?authuser=N)
  const tabBoundCommands = new Set([
    'list-notebooks',
    'create-notebook',
    'delete-source',
    'delete-sources',
    'sync-drive-sources',
    'get-notebook',
    'get-sources',
    'get-chat-history',
    'get-copy-plan',
    'copy-sources',
    'save-chat-as-source',
    'add-text-source'
  ]);
  const authuser =
    tabBoundCommands.has(cmd) && sender?.tab?.url
      ? NotebookLMRPC.resolveAuthuserFromUrl(sender.tab.url, globalAuthuser)
      : globalAuthuser;

  // Commands that don't require tokens
  const noTokenCommands = [
    'list-accounts',
    'ping',
    'get-current-tab',
    'get-all-tabs',
    'get-parse-status',
    'cancel-parse',
    'open-export-preview',
    'review-prompt-record',
    'review-prompt-claim',
    'review-prompt-release',
    'review-prompt-rate',
    'review-prompt-dismiss',
    'mcp-get-status',
    'mcp-set-enabled',
    'mcp-set-allow-delete',
    'mcp-set-allow-tab-pdf',
    'mcp-rotate-token',
    'mcp-set-port',
    'mcp-reconnect-now'
  ];

  // Ensure we have per-call immutable tokens snapshot for API calls
  let tokens = null;
  if (!noTokenCommands.includes(cmd)) {
    try {
      tokens = await NotebookLMAPI.getTokens(authuser);
    } catch (error) {
      return { error: 'Please login to NotebookLM first', err: 'Please authorize NotebookLM to continue' };
    }
  }

  switch (cmd) {
    case 'ping':
      return { ok: true };

    case 'list-accounts':
      return await listAccounts();

    case 'list-notebooks':
      return await listNotebooks(tokens);

    // Legacy command support
    case 'list-notebooklm':
      return await listNotebooksLegacy(tokens);

    case 'create-notebook':
      return await createNotebook(params.title, params.emoji, tokens);

    case 'add-source':
      return await addSource(params.notebookId, params.url, tokens, {
        tabId: Number.isInteger(params.tabId) ? params.tabId : null
      });

    case 'add-sources':
      return await addSources(params.notebookId, params.urls, tokens);

    case 'add-text-source':
      return await addTextSource(params.notebookId, params.text, params.title, tokens);

    case 'import-pending-snipe':
      return await importPendingSnipe(params.snipeKey, params.notebookId, tokens);

    case 'get-current-tab':
      return await getCurrentTab();

    case 'get-all-tabs':
      return await getAllTabs();

    case 'save-to-notebook':
      return await saveToNotebook(params, tokens);

    case 'save-to-notebooklm':
      return await saveToNotebookLMOriginal(params.title, params.urls, params.currentURL, params.notebookID, tokens);

    case 'get-notebook':
      return await getNotebook(params.notebookId, tokens);

    case 'get-sources':
      return await getSources(params.notebookId, tokens);

    case 'delete-source':
      return await deleteSource(params.notebookId, params.sourceId, tokens);

    case 'sync-drive-sources':
      return await syncDriveSources(params.notebookId, tokens);

    case 'delete-sources':
      return await deleteSources(params.notebookId, params.sourceIds, tokens);

    case 'get-chat-history':
      return await getChatHistory(params.notebookId, tokens);

    case 'open-export-preview': {
      const result = await openExportPreview(params);
      if (result && result.success) {
        await recordReviewSuccess();
      }
      return result;
    }

    case 'save-chat-as-source': {
      const result = await addTextSource(params.targetNotebookId, params.text, params.title, tokens);
      if (result && result.success && !result.error) {
        await recordReviewSuccess();
      }
      return result;
    }

    case 'copy-sources':
      return await copySources(params.sourceNotebookId, params.targetNotebookId, params.sourceIds, tokens);

    case 'get-copy-plan':
      return await getCopyPlan(params.sourceNotebookId, params.sourceIds, tokens);

    case 'get-parse-status': {
      // Fresh in-memory state + a mirror marked active = the worker died mid-job
      if (!parseState.active && parseState.videoId === null) {
        const stored = await readPersistedParseState();
        if (stored && stored.active) {
          const interrupted = {
            active: false,
            notebookId: stored.notebookId || null,
            videoId: stored.videoId,
            authuser: stored.authuser ?? null,
            progress: { ...stored.progress, phase: 'error' },
            error: { code: 'INTERRUPTED', message: 'Parsing was interrupted (service worker restarted)' },
            result: stored.result || null
          };
          // Adopt it in memory too, so later polls in this worker don't re-read
          // the stale mirror even if the write below fails
          parseState = { ...interrupted, cancelToken: null };

          // Overwrite the mirror so the interruption is reported exactly once
          try {
            await chrome.storage.session.set({ [PARSE_STATE_KEY]: interrupted });
          } catch (e) {
            // ignore
          }
          return interrupted;
        }
      }

      return {
        active: parseState.active,
        notebookId: parseState.notebookId || null,
        videoId: parseState.videoId,
        authuser: parseState.authuser,
        progress: parseState.progress,
        error: parseState.error,
        result: parseState.result
      };
    }

    case 'cancel-parse':
      if (parseState.cancelToken) {
        parseState.cancelToken.cancelled = true;
        parseState.progress.phase = 'cancelled';
        parseState.active = false;
        // Mirror right away: a worker death after cancelling must not look interrupted
        await persistParseState();
      }
      return { success: true };

    case 'add-as-pdf':
      try {
        return await addAsPdf(params.notebookId, params.tabId, params.title, tokens);
      } catch (error) {
        return { error: error.message };
      }

    case 'parse-comments':
      if (parseState.active) {
        return { error: 'Parse already in progress' };
      }
      doParseComments(params.notebookId, params.videoId, params.tabId, authuser);
      return { started: true };

    case 'review-prompt-record':
      try {
        if (!reviewPromptController) return { ok: false };
        await reviewPromptController.recordSuccess();
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }

    case 'review-prompt-claim':
      try {
        if (!reviewPromptController) return { show: false };
        const guardId = typeof params.guardId === 'string' && params.guardId ? params.guardId : null;
        const guardEntry = guardId ? activeReviewGuards.get(guardId) : null;
        if (guardEntry && guardEntry.disconnected && !guardEntry.confirmed) {
          activeReviewGuards.delete(guardId);
          return { show: false };
        }
        const claim = await reviewPromptController.claimShow(Date.now());
        if (guardId) {
          if (!claim || !claim.show) {
            activeReviewGuards.delete(guardId);
          } else {
            const latestGuard = activeReviewGuards.get(guardId);
            if (latestGuard) {
              if (latestGuard.disconnected && !latestGuard.confirmed) {
                activeReviewGuards.delete(guardId);
                await reviewPromptController.releaseShow(claim.claimedAt, claim.previousState);
                return { show: false };
              }
              latestGuard.claim = claim;
            }
          }
        }
        return claim;
      } catch (error) {
        return { show: false, error: error?.message || String(error) };
      }

    case 'review-prompt-release':
      try {
        if (!reviewPromptController) return { released: false };
        return await reviewPromptController.releaseShow(params.claimedAt, params.previousState);
      } catch (error) {
        return { released: false, ok: false, error: error?.message || String(error) };
      }

    case 'review-prompt-rate':
      try {
        if (!reviewPromptController) return { ok: false };
        return await reviewPromptController.markRated(Date.now());
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }

    case 'review-prompt-dismiss':
      try {
        if (!reviewPromptController) return { ok: false };
        return await reviewPromptController.markDismissed(Date.now());
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }

    case 'mcp-get-status':
      return await getMcpUiStatus();

    case 'mcp-set-enabled':
      return await setMcpEnabled(params.enabled);

    case 'mcp-set-allow-delete':
      return await setMcpAllowDelete(params.allowDelete);

    case 'mcp-set-allow-tab-pdf':
      return await setMcpAllowTabPdf(params.allowTabPdf);

    case 'mcp-rotate-token':
      return await rotateMcpToken();

    case 'mcp-set-port':
      return await setMcpPort(params.port);

    case 'mcp-reconnect-now':
      return await reconnectMcpNow();

    default:
      console.log('Unknown command:', cmd);
      return { error: `Unknown command: ${cmd}` };
  }
}

// List Google accounts
async function listAccounts() {
  try {
    const accounts = await NotebookLMAPI.listAccounts();
    // Return both formats for compatibility
    return { accounts, list: accounts };
  } catch (error) {
    return { error: error.message, accounts: [], list: [] };
  }
}

// List notebooks
async function listNotebooks(tokens = null) {
  try {
    const notebooks = await NotebookLMAPI.listNotebooks(tokens);
    return { notebooks };
  } catch (error) {
    return { error: error.message, notebooks: [] };
  }
}

// List notebooks in legacy format
async function listNotebooksLegacy(tokens = null) {
  try {
    const notebooks = await NotebookLMAPI.listNotebooks(tokens);
    return { list: notebooks };
  } catch (error) {
    return { err: error.message, list: [] };
  }
}

// Create new notebook
async function createNotebook(title, emoji = '📔', tokens = null) {
  try {
    const notebook = await NotebookLMAPI.createNotebook(title, emoji, tokens);
    return { notebook };
  } catch (error) {
    return { error: error.message };
  }
}

// Wait until a newly added YouTube source leaves PROCESSING/PREPARING or deadline expires
async function waitForYouTubeSourceOutcome(
  notebookId,
  sourceId,
  tokens = null,
  { maxWaitMs = 15000, pollIntervalMs = 1000 } = {}
) {
  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  const interval = Math.max(1, Number(pollIntervalMs) || 1000);
  const STATUS = NotebookLMRPC.SOURCE_STATUS || { PROCESSING: 1, READY: 2, ERROR: 3, PREPARING: 5 };

  while (true) {
    try {
      const nb = await NotebookLMAPI.getNotebook(notebookId, tokens);
      const src = nb && Array.isArray(nb.sources)
        ? nb.sources.find(s => s && s.id === sourceId)
        : null;
      if (src) {
        if (src.status === STATUS.READY) {
          return { outcome: 'ready', source: src };
        }
        if (src.status === STATUS.ERROR && (src.typeCode === 9 || src.type === 'youtube')) {
          return { outcome: 'error', source: src };
        }
      }
    } catch (e) {
      if (NotebookLMAPI.isAuthOrStaleTokenError(e)) {
        throw e;
      }
      // Transient poll error: keep polling until deadline
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { outcome: 'timeout', source: null };
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, remaining)));
  }
}

// Poll multiple pending YouTube sources under one shared wall-clock deadline until all settle
async function waitForYouTubeSourcesOutcome(
  notebookId,
  sourceIds,
  tokens = null,
  { maxWaitMs = 25000, pollIntervalMs = 1000 } = {}
) {
  const pendingIds = new Set((Array.isArray(sourceIds) ? sourceIds : []).filter(Boolean));
  const readyIds = [];
  const errorIds = [];
  if (pendingIds.size === 0) {
    return { readyIds, errorIds, timedOutIds: [] };
  }

  const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
  const interval = Math.max(1, Number(pollIntervalMs) || 1000);
  const STATUS = NotebookLMRPC.SOURCE_STATUS || { PROCESSING: 1, READY: 2, ERROR: 3, PREPARING: 5 };

  while (pendingIds.size > 0) {
    try {
      const nb = await NotebookLMAPI.getNotebook(notebookId, tokens);
      const sources = Array.isArray(nb?.sources) ? nb.sources : [];
      const byId = new Map(sources.filter(s => s && s.id).map(s => [s.id, s]));
      for (const id of [...pendingIds]) {
        const src = byId.get(id);
        if (!src) continue;
        if (src.status === STATUS.READY) {
          readyIds.push(id);
          pendingIds.delete(id);
        } else if (src.status === STATUS.ERROR && (src.typeCode === 9 || src.type === 'youtube')) {
          errorIds.push(id);
          pendingIds.delete(id);
        }
      }
      if (pendingIds.size === 0) break;
    } catch (e) {
      if (NotebookLMAPI.isAuthOrStaleTokenError(e)) {
        throw e;
      }
      // Transient poll error: keep polling until deadline
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, remaining)));
  }

  return { readyIds, errorIds, timedOutIds: [...pendingIds] };
}

// Silently extract and upload a YouTube video's transcript from the open tab
async function addYouTubeTranscriptFallback(notebookId, videoId, tabId, tokens = null, accessInfo = null) {
  if (typeof YouTubeTranscript === 'undefined' || !tabId || !videoId) {
    return { error: "Couldn't add this video" };
  }

  const extracted = await YouTubeTranscript.extractTranscriptFromTab(tabId, videoId);
  const normalized = YouTubeTranscript.normalizeSegments(extracted?.segments);
  if (normalized.length === 0) {
    return { error: "Couldn't add this video" };
  }

  const parts = YouTubeTranscript.formatTranscriptParts(
    {
      videoId,
      title: extracted?.title || accessInfo?.title || '',
      channel: extracted?.channel || accessInfo?.channel || '',
      url: `https://www.youtube.com/watch?v=${videoId}`
    },
    normalized
  );

  if (parts.length === 0) {
    return { error: "Couldn't add this video" };
  }

  for (const part of parts) {
    await NotebookLMAPI.addTextSource(notebookId, part.text, part.title, tokens);
  }
  return { success: true };
}

// Strictly match a YouTube source in NotebookLM to a specific 11-char videoId
// Explicit videoId and URL take precedence; title is consulted only when both are absent
function matchesYouTubeSourceVideoId(src, videoId) {
  if (!src || !videoId) return false;
  if (src.typeCode !== 9 && src.type !== 'youtube') return false;
  if (typeof src.videoId === 'string' && src.videoId.trim()) {
    return src.videoId.trim() === videoId;
  }
  if (typeof YouTubeTranscript !== 'undefined') {
    if (typeof src.url === 'string' && src.url.trim()) {
      const urlCandidate = YouTubeTranscript.isTranscriptFallbackCandidateUrl(src.url);
      return urlCandidate?.videoId === videoId;
    }
    const titleCandidate = src.title ? YouTubeTranscript.isTranscriptFallbackCandidateUrl(src.title) : null;
    if (titleCandidate?.videoId) {
      return titleCandidate.videoId === videoId;
    }
  }
  return false;
}

// Delete broken YouTube stub IDs with one retry when deleteSources reports partial failure or throws
async function deleteSourceIdsWithRetry(notebookId, sourceIds, tokens = null, { retryDelayMs = 500 } = {}) {
  const uniqueIds = [...new Set((Array.isArray(sourceIds) ? sourceIds : []).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const tryDelete = async () => {
    const res = await NotebookLMAPI.deleteSources(notebookId, uniqueIds, tokens);
    const failed =
      res &&
      (res.success === false ||
        Number(res.failedCount) > 0 ||
        Number(res.failed) > 0);
    return !failed;
  };

  let ok = false;
  try {
    ok = await tryDelete();
  } catch (e) {
    ok = false;
  }

  if (!ok) {
    const delay = Math.max(0, Number(retryDelayMs) || 0);
    if (delay > 0) {
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    try {
      await tryDelete();
    } catch (e) {
      // Best-effort cleanup
    }
  }
}

// Inspect notebook for ghost YouTube stubs created even when izAoDd threw empty payload or returned no IDs
async function reconcileGhostYouTubeStub(
  notebookId,
  videoId,
  tokens = null,
  { maxWaitMs = 25000, pollIntervalMs = 1000, deleteRetryDelayMs = 500 } = {}
) {
  const STATUS = NotebookLMRPC.SOURCE_STATUS || { PROCESSING: 1, READY: 2, ERROR: 3, PREPARING: 5 };
  let nb;
  try {
    nb = await NotebookLMAPI.getNotebook(notebookId, tokens);
  } catch (error) {
    if (NotebookLMAPI.isAuthOrStaleTokenError(error)) {
      throw error;
    }
    return { action: 'unknown' };
  }

  if (!nb || !nb.id || !Array.isArray(nb.sources)) {
    return { action: 'unknown' };
  }

  const sources = nb.sources;
  const matching = sources.filter(s => matchesYouTubeSourceVideoId(s, videoId));
  const errorIds = matching.filter(s => s.status === STATUS.ERROR).map(s => s.id);
  const pendingIds = matching
    .filter(s => s.status === STATUS.PROCESSING || s.status === STATUS.PREPARING)
    .map(s => s.id);
  const hasReady = matching.some(s => s.status === STATUS.READY);

  if (errorIds.length > 0) {
    await deleteSourceIdsWithRetry(notebookId, errorIds, tokens, {
      retryDelayMs: deleteRetryDelayMs
    });
  }

  if (pendingIds.length > 0) {
    const settled = await waitForYouTubeSourcesOutcome(notebookId, pendingIds, tokens, {
      maxWaitMs,
      pollIntervalMs
    });
    if (settled.errorIds.length > 0) {
      await deleteSourceIdsWithRetry(notebookId, settled.errorIds, tokens, {
        retryDelayMs: deleteRetryDelayMs
      });
    }
    if (settled.readyIds.length > 0) {
      return { action: 'ready' };
    }
    if (settled.timedOutIds.length > 0) {
      return { action: 'timeout' };
    }
    return { action: 'fallback' };
  }

  if (errorIds.length > 0) {
    return { action: 'fallback' };
  }

  if (hasReady) {
    return { action: 'ready' };
  }

  return { action: 'missing' };
}

// Add single source (with automatic silent transcript fallback for restricted YouTube videos)
async function addSource(notebookId, url, tokens = null, options = {}) {
  const tabId = Number.isInteger(options?.tabId) ? options.tabId : null;
  const ytCandidate =
    tabId && typeof YouTubeTranscript !== 'undefined'
      ? YouTubeTranscript.isTranscriptFallbackCandidateUrl(url)
      : null;

  if (!ytCandidate) {
    try {
      await NotebookLMAPI.addSource(notebookId, url, tokens);
      return { success: true };
    } catch (error) {
      return { error: error.message };
    }
  }

  let accessInfo = null;
  try {
    accessInfo = await YouTubeTranscript.getVideoAccessInfo(tabId, ytCandidate.videoId);
  } catch (e) {
    accessInfo = null;
  }

  const runTranscriptFallback = async () => {
    try {
      const rescued = await addYouTubeTranscriptFallback(
        notebookId,
        ytCandidate.videoId,
        tabId,
        tokens,
        accessInfo
      );
      return rescued && rescued.success
        ? rescued
        : { error: rescued?.error || "Couldn't add this video" };
    } catch (fallbackError) {
      if (NotebookLMAPI.isAuthOrStaleTokenError(fallbackError)) {
        return { error: fallbackError.message };
      }
      return { error: "Couldn't add this video" };
    }
  };

  // Private, unlisted, or non-crawlable videos cannot be fetched by Google's server crawler:
  // upload transcript directly without ever creating a broken YouTube stub in NotebookLM
  if (
    accessInfo?.matchesTab &&
    (accessInfo.isPrivate === true ||
      accessInfo.isUnlisted === true ||
      accessInfo.isCrawlable === false)
  ) {
    return await runTranscriptFallback();
  }

  const pollOpts = {
    maxWaitMs: options?.maxWaitMs ?? 25000,
    pollIntervalMs: options?.pollIntervalMs ?? 1000,
    deleteRetryDelayMs: options?.deleteRetryDelayMs ?? 500
  };

  let addResponse;
  try {
    addResponse = await NotebookLMAPI.addSource(notebookId, url, tokens);
  } catch (error) {
    if (NotebookLMAPI.isAuthOrStaleTokenError(error)) {
      return { error: error.message };
    }
    try {
      const ghost = await reconcileGhostYouTubeStub(notebookId, ytCandidate.videoId, tokens, pollOpts);
      if (ghost.action === 'ready' || ghost.action === 'timeout') {
        return { success: true };
      }
    } catch (ghostError) {
      if (NotebookLMAPI.isAuthOrStaleTokenError(ghostError)) {
        return { error: ghostError.message };
      }
    }
    return await runTranscriptFallback();
  }

  const addedIds = NotebookLMRPC.extractAddedSourceIds(addResponse);
  if (addedIds.length === 0) {
    try {
      const ghost = await reconcileGhostYouTubeStub(notebookId, ytCandidate.videoId, tokens, pollOpts);
      if (ghost.action === 'fallback' || ghost.action === 'missing') {
        return await runTranscriptFallback();
      }
    } catch (ghostError) {
      if (NotebookLMAPI.isAuthOrStaleTokenError(ghostError)) {
        return { error: ghostError.message };
      }
    }
    return { success: true };
  }

  const sourceId = addedIds[0];
  let pollResult;
  try {
    pollResult = await waitForYouTubeSourceOutcome(notebookId, sourceId, tokens, {
      maxWaitMs: pollOpts.maxWaitMs,
      pollIntervalMs: pollOpts.pollIntervalMs
    });
  } catch (pollError) {
    if (NotebookLMAPI.isAuthOrStaleTokenError(pollError)) {
      return { error: pollError.message };
    }
    pollResult = { outcome: 'timeout', source: null };
  }

  if (pollResult.outcome === 'error') {
    // Remove the broken YouTube stub before uploading the transcript source
    await deleteSourceIdsWithRetry(notebookId, [sourceId], tokens, {
      retryDelayMs: pollOpts.deleteRetryDelayMs
    });
    return await runTranscriptFallback();
  }

  return { success: true };
}

// Add multiple sources
async function addSources(notebookId, urls, tokens = null) {
  try {
    await NotebookLMAPI.addSources(notebookId, urls, tokens);

    // Wait for sources to be processed
    await NotebookLMAPI.waitForSources(notebookId, 30, tokens);

    const authuser = tokens ? tokens.authuser : currentAuthuser;
    return {
      success: true,
      notebookUrl: NotebookLMAPI.getNotebookUrl(notebookId, authuser)
    };
  } catch (error) {
    return { error: error.message };
  }
}

// Add text content as source
async function addTextSource(notebookId, text, title, tokens = null) {
  try {
    await NotebookLMAPI.addTextSource(notebookId, text, title, tokens);
    const authuser = tokens ? tokens.authuser : currentAuthuser;
    return {
      success: true,
      notebookUrl: NotebookLMAPI.getNotebookUrl(notebookId, authuser)
    };
  } catch (error) {
    return { error: error.message };
  }
}

// Get notebook details with sources
async function getNotebook(notebookId, tokens = null) {
  try {
    const notebook = await NotebookLMAPI.getNotebook(notebookId, tokens);
    return { notebook };
  } catch (error) {
    return { error: error.message };
  }
}

// Get sources list for a notebook
async function getSources(notebookId, tokens = null) {
  try {
    const notebook = await NotebookLMAPI.getNotebook(notebookId, tokens);
    return { sources: notebook.sources || [] };
  } catch (error) {
    return { error: error.message, sources: [] };
  }
}

// Delete single source
async function deleteSource(notebookId, sourceId, tokens = null) {
  try {
    await NotebookLMAPI.deleteSource(notebookId, sourceId, tokens);
    return { success: true };
  } catch (error) {
    return { error: error.message };
  }
}

// Delete multiple sources (batch)
async function deleteSources(notebookId, sourceIds, tokens = null) {
  try {
    const result = await NotebookLMAPI.deleteSources(notebookId, sourceIds, tokens);
    const response = {
      success: result.success,
      successCount: result.deletedCount,
      failCount: result.failedCount
    };
    // Nothing deleted at all: report as an error, callers only surface `error`
    if (result.failedCount > 0 && result.deletedCount === 0) {
      response.error = `Failed to delete ${result.failedCount} source(s)`;
    }
    return response;
  } catch (error) {
    return { error: error.message };
  }
}

// Sync all Drive sources in a notebook
async function syncDriveSources(notebookId, tokens = null) {
  try {
    const notebook = await NotebookLMAPI.getNotebook(notebookId, tokens);
    const sources = notebook.sources || [];
    if (sources.length === 0) return { error: 'No sources found' };

    const results = { synced: 0, fresh: 0, skipped: 0, errors: 0, total: sources.length };

    for (const source of sources) {
      if (!source.canSync) {
        results.skipped++;
        continue;
      }
      try {
        const isFresh = await NotebookLMAPI.checkSourceFreshness(source.id, notebookId, tokens);
        if (isFresh === null) {
          // source.canSync is true; null means unexpected/malformed freshness response
          results.errors++;
        } else if (isFresh === true) {
          results.fresh++;
        } else {
          await NotebookLMAPI.syncDriveSource(source.id, notebookId, tokens);
          results.synced++;
        }
      } catch (e) {
        console.error('Sync error for source', source.id, e);
        results.errors++;
      }
    }

    return { success: true, results };
  } catch (error) {
    return { error: error.message };
  }
}

// Copy selected sources between notebooks
async function copySources(sourceNotebookId, targetNotebookId, sourceIds, tokens = null) {
  try {
    const result = await NotebookLMAPI.copySources(sourceNotebookId, targetNotebookId, sourceIds, tokens);
    if (result && !result.error && result.copied > 0) {
      await recordReviewSuccess();
    }
    return result;
  } catch (error) {
    return { error: error.message };
  }
}

// Preview copy plan for selected sources (shows PDF text-fallback warning before copying)
async function getCopyPlan(sourceNotebookId, sourceIds, tokens = null) {
  try {
    const notebook = await NotebookLMAPI.getNotebook(sourceNotebookId, tokens);
    const requestedIds = Array.isArray(sourceIds) ? [...new Set(sourceIds)] : [];
    const sourcesById = new Map((notebook.sources || []).map(s => [s.id, s]));
    const selected = [];
    let missingCount = 0;
    for (const id of requestedIds) {
      const found = sourcesById.get(id);
      if (found) selected.push(found);
      else missingCount++;
    }
    const plan = NotebookLMRPC.buildCopySourcePlan(selected);
    const nativeCount = plan.items.filter(
      i => i.strategy === 'url' || i.strategy === 'youtube' || i.strategy === 'drive'
    ).length;
    const textCount = plan.items.filter(i => i.strategy === 'text').length;
    return {
      total: plan.items.length,
      nativeCount,
      textCount,
      textFallbackCount: plan.textFallbackCount,
      unsupportedCount: plan.unsupportedCount,
      missingCount
    };
  } catch (error) {
    return { error: error.message };
  }
}

// Get full chat history with sources & citations
async function getChatHistory(notebookId, tokens = null) {
  try {
    const history = await NotebookLMAPI.getChatHistory(notebookId, tokens);
    return history;
  } catch (error) {
    return { error: error.message };
  }
}

const EXPORT_SESSION_TTL_MS = 15 * 60 * 1000;
const EXPORT_SESSION_MAX_ENTRIES = 10;

// Store export payload in storage.session and open standalone preview/print page
async function openExportPreview(params) {
  const id = `export_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let storedPayload = false;
  try {
    const now = Date.now();
    // Prune expired export_* payloads and cap stored entries
    try {
      const allSession = await chrome.storage.session.get(null);
      const exportEntries = Object.entries(allSession || {})
        .filter(([key]) => key.startsWith('export_'))
        .map(([key, val]) => ({
          key,
          createdAt: typeof val?.createdAt === 'number' ? val.createdAt : 0
        }))
        .sort((a, b) => b.createdAt - a.createdAt);

      const keysToRemove = [];
      for (let i = 0; i < exportEntries.length; i++) {
        const entry = exportEntries[i];
        if (now - entry.createdAt > EXPORT_SESSION_TTL_MS || i >= EXPORT_SESSION_MAX_ENTRIES - 1) {
          keysToRemove.push(entry.key);
        }
      }
      if (keysToRemove.length > 0) {
        await chrome.storage.session.remove(keysToRemove);
      }
    } catch (cleanupErr) {
      // Non-fatal cleanup error
    }

    const mode = params.mode || 'preview';
    const payload = {
      title: params.title || '',
      notebookId: params.notebookId || '',
      exportedAt: params.exportedAt || new Date().toISOString(),
      createdAt: now,
      sources: Array.isArray(params.sources) ? params.sources : [],
      turns: Array.isArray(params.turns) ? params.turns : [],
      lang: params.lang || 'en',
      mode
    };
    await chrome.storage.session.set({ [id]: payload });
    storedPayload = true;
    const url = chrome.runtime.getURL(
      `app/export-preview.html?id=${encodeURIComponent(id)}&mode=${encodeURIComponent(mode)}`
    );
    try {
      await chrome.tabs.create({ url });
    } catch (tabErr) {
      await chrome.storage.session.remove(id).catch(() => {});
      storedPayload = false;
      throw tabErr;
    }
    return { success: true, id };
  } catch (error) {
    if (storedPayload) {
      await chrome.storage.session.remove(id).catch(() => {});
    }
    return { error: error.message };
  }
}

// Get current active tab
async function getCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return {
      tab: {
        id: tab.id,
        url: tab.url,
        title: tab.title,
        favIconUrl: tab.favIconUrl
      }
    };
  } catch (error) {
    return { error: error.message };
  }
}

// Get all open tabs
async function getAllTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    return {
      tabs: tabs
        .filter(tab => tab.url && tab.url.startsWith('http'))
        .map(tab => ({
          id: tab.id,
          url: tab.url,
          title: tab.title,
          favIconUrl: tab.favIconUrl,
          windowId: tab.windowId
        }))
    };
  } catch (error) {
    return { error: error.message, tabs: [] };
  }
}

// Save URL(s) to notebook (main workflow)
async function saveToNotebook({ title, urls, notebookId, createNew }, tokens = null) {
  try {
    let targetNotebookId = notebookId;

    // Create new notebook if requested
    if (createNew || !notebookId) {
      const emoji = urls.some(url => url.includes('youtube.com')) ? '📺' : '📔';
      const result = await NotebookLMAPI.createNotebook(title || 'Imported content', emoji, tokens);
      targetNotebookId = result.id;
    }

    // Add sources
    await NotebookLMAPI.addSources(targetNotebookId, urls, tokens);

    // Wait for sources to be processed
    await NotebookLMAPI.waitForSources(targetNotebookId, 30, tokens);

    // Get settings
    const settings = await chrome.storage.sync.get(['autoOpenNotebook']);
    const authuser = tokens ? tokens.authuser : currentAuthuser;

    // Open notebook if setting enabled
    if (settings.autoOpenNotebook) {
      const notebookUrl = NotebookLMAPI.getNotebookUrl(targetNotebookId, authuser);
      chrome.tabs.create({ url: notebookUrl });
    }

    return {
      success: true,
      notebookId: targetNotebookId,
      notebookUrl: NotebookLMAPI.getNotebookUrl(targetNotebookId, authuser)
    };
  } catch (error) {
    return { error: error.message };
  }
}

// Save to NotebookLM (legacy format)
async function saveToNotebookLMOriginal(title, urls, currentURL, notebookID, tokens = null) {
  try {
    // Set progress indicator in local storage
    if (currentURL) {
      await chrome.storage.local.set({ [currentURL]: { label: 'Creating Notebook...' } });
    }

    let targetNotebookId = notebookID;

    // Create new notebook if no ID provided
    if (!notebookID) {
      const result = await NotebookLMAPI.createNotebook(title || 'YouTube Videos', '📺', tokens);
      targetNotebookId = result.id;
    }

    // Update progress
    if (currentURL) {
      await chrome.storage.local.set({ [currentURL]: { label: 'Adding sources...' } });
    }

    // Add sources
    await NotebookLMAPI.addSources(targetNotebookId, urls, tokens);

    // Wait for sources to be processed
    await NotebookLMAPI.waitForSources(targetNotebookId, 30, tokens);

    // Clear progress indicators
    if (currentURL) {
      await chrome.storage.local.remove([currentURL, 'ytLinks']);
    }

    // Build authuser param for URL
    const authuser = tokens ? tokens.authuser : currentAuthuser;
    const authParam = authuser > 0 ? `?authuser=${authuser}` : '';

    return {
      url: `https://notebook.google.com/notebook/${targetNotebookId}${authParam}`
    };
  } catch (error) {
    return { err: error.message };
  }
}

// Fire-and-forget: fetch comments, format, send to NotebookLM
async function doParseComments(notebookId, videoId, tabId, pinnedAuthuser = null) {
  const cancelToken = { cancelled: false };
  let startAuthuser = pinnedAuthuser;
  if (typeof startAuthuser !== 'number') {
    const acctStorage = await chrome.storage.sync.get(['selectedAccount', 'selected_account']);
    startAuthuser = NotebookLMRPC.resolveSelectedAccountIndex(acctStorage);
  }

  const myRun = {
    active: true,
    notebookId,
    videoId,
    authuser: startAuthuser,
    progress: { fetched: 0, total: null, phase: 'fetching' },
    cancelToken,
    error: null,
    result: null
  };
  parseState = myRun;
  await persistParseState();

  // Keep the service worker alive for the whole job: extension API calls reset
  // the 30s idle timer, and with the popup closed there is no other traffic
  const keepaliveId = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  let persistedFetched = 0;

  try {
    // Phase 1: Fetch metadata from DOM (no API key needed)
    // Pass videoId as fallback in case DOM extraction fails
    const metadata = await YouTubeCommentsAPI.getVideoMetadataFromDOM(tabId, videoId);
    if (parseState !== myRun || cancelToken.cancelled) return;
    myRun.progress.total = metadata.commentCount;
    await persistParseState();

    // Load comments settings
    const settings = await chrome.storage.local.get(['commentsMode', 'commentsLimit', 'commentsIncludeReplies']);
    if (parseState !== myRun || cancelToken.cancelled) return;
    const mode = settings.commentsMode || 'top';
    const includeReplies = settings.commentsIncludeReplies !== undefined ? settings.commentsIncludeReplies : (mode === 'top');
    // For 'top' mode: maxComments=0 (YouTube limits naturally to ~1000)
    // For 'newest' mode: use configured limit
    const maxComments = mode === 'top' ? 0 : (settings.commentsLimit ?? 1000);

    // Phase 2: Fetch comments via InnerTube API
    const comments = await YouTubeCommentsAPI.fetchAllComments(videoId, {
      progressCallback: ({ fetched, phase }) => {
        if (parseState !== myRun || cancelToken.cancelled) return;
        myRun.progress.fetched = fetched;
        if (phase === 'fetching_replies') {
          myRun.progress.phase = 'fetching_replies';
        }
        // Throttled mirror: one write per 100 comments, not per page
        if (fetched - persistedFetched >= 100) {
          persistedFetched = fetched;
          persistParseState();
        }
      },
      cancelToken,
      tabId,
      mode,
      maxComments,
      includeReplies
    });

    if (parseState !== myRun || cancelToken.cancelled) return;

    // Phase 3: Format to MD
    myRun.progress.phase = 'formatting';
    await persistParseState();
    const storage = await chrome.storage.sync.get(['language']);
    if (parseState !== myRun || cancelToken.cancelled) return;
    const lang = storage.language || 'en';
    const parts = CommentsToMd.format(metadata, comments, { lang });

    if (parseState !== myRun || cancelToken.cancelled) return;

    // Phase 4: Send to NotebookLM using the account pinned when parsing started
    myRun.progress.phase = 'sending';
    await persistParseState();
    // Refresh tokens for startAuthuser before sending (parsing may have taken minutes)
    const sendTokens = await NotebookLMAPI.getTokens(startAuthuser);
    if (parseState !== myRun || cancelToken.cancelled) return;
    for (let i = 0; i < parts.length; i++) {
      if (parseState !== myRun || cancelToken.cancelled) return;
      await NotebookLMAPI.addTextSource(notebookId, parts[i].text, parts[i].title, sendTokens);
    }

    if (parseState !== myRun || cancelToken.cancelled) return;

    // Done
    myRun.progress.phase = 'done';
    myRun.result = {
      commentCount: comments.length,
      totalComments: metadata.commentCount,
      partCount: parts.length,
      videoTitle: metadata.title
    };
  } catch (e) {
    if (parseState !== myRun) return;
    console.error('doParseComments error:', e);
    myRun.progress.phase = 'error';
    myRun.error = { code: e.code || 'UNKNOWN', message: e.message };
  } finally {
    clearInterval(keepaliveId);
    if (parseState !== myRun) return;
    myRun.active = false;
    await persistParseState();
  }
}

const pendingSnipeInFlight = new Set();

// Atomic claim & import of a pending Highlight & Snipe snippet (prevents duplicate imports from duplicated tabs)
async function importPendingSnipe(snipeKey, notebookId, tokens = null) {
  const key = typeof snipeKey === 'string' && snipeKey ? snipeKey : 'pendingSnipe';
  if (!notebookId) {
    return { error: 'Notebook is required' };
  }
  if (pendingSnipeInFlight.has(key)) {
    return { error: 'Snippet was already imported', alreadyImported: true };
  }
  pendingSnipeInFlight.add(key);
  let snipeData = null;
  try {
    let stored = null;
    if (chrome.storage.session) {
      const sess = await chrome.storage.session.get(key);
      if (sess && sess[key]) {
        stored = sess[key];
        await chrome.storage.session.remove(key);
      }
    }
    if (!stored || !stored.text) {
      return { error: 'Snippet was already imported', alreadyImported: true };
    }
    snipeData = stored;

    await NotebookLMAPI.addTextSource(notebookId, snipeData.text, snipeData.title, tokens);
    const authuser = tokens ? tokens.authuser : currentAuthuser;
    return {
      success: true,
      notebookUrl: NotebookLMAPI.getNotebookUrl(notebookId, authuser)
    };
  } catch (error) {
    // Restore snippet on send failure so user can retry
    if (snipeData && chrome.storage.session) {
      try {
        await chrome.storage.session.set({ [key]: snipeData });
      } catch (restoreErr) {
        // ignore restore error
      }
    }
    return { error: error.message };
  } finally {
    pendingSnipeInFlight.delete(key);
  }
}

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'send-to-notebooklm') {
    const url = info.linkUrl || info.pageUrl;

    // Store the URL and open bulk import page
    await chrome.storage.local.set({
      pendingUrl: url,
      pendingTitle: tab?.title || ''
    });

    chrome.tabs.create({
      url: chrome.runtime.getURL(`app/app.html?url=${encodeURIComponent(url)}`)
    });
    return;
  }

  if (info.menuItemId === 'snipe-selection-to-notebooklm') {
    const syncStorage = await chrome.storage.sync.get([
      'lastNotebook',
      'selectedAccount',
      'selected_account',
      'language'
    ]);
    const lang = syncStorage.language || (chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage() : 'en');
    const pageUrl = info.frameUrl || info.pageUrl || tab?.url || '';
    const pageTitle = tab?.title || '';

    const snipe = NotebookLMExport.formatSnipeToMarkdown({
      selectionText: info.selectionText,
      pageTitle,
      pageUrl,
      savedAt: new Date().toISOString(),
      lang
    });
    if (!snipe) return;

    const lastNotebook = syncStorage.lastNotebook;
    const authuser = NotebookLMRPC.resolveSelectedAccountIndex(syncStorage);

    if (lastNotebook) {
      try {
        const tokens = await NotebookLMAPI.getTokens(authuser);
        await NotebookLMAPI.addTextSource(lastNotebook, snipe.text, snipe.title, tokens);
        await recordReviewSuccess();
        flashActionBadge('✓', '#34C759', 3000);
        return;
      } catch (error) {
        console.error('Highlight & Snipe direct send failed, falling back to app page:', error);
      }
    }

    // Fallback: preserve snippet ephemerally in storage.session under a unique per-snipe key
    const snipeId = `snipe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const storageKey = `pendingSnipe_${snipeId}`;
    const now = Date.now();
    const SNIPE_TTL_MS = 24 * 60 * 60 * 1000;
    try {
      const allSession = await chrome.storage.session.get(null);
      const staleKeys = Object.entries(allSession || {})
        .filter(
          ([k, v]) =>
            k.startsWith('pendingSnipe_') &&
            (!v || typeof v.createdAt !== 'number' || now - v.createdAt > SNIPE_TTL_MS)
        )
        .map(([k]) => k);
      if (staleKeys.length > 0) {
        await chrome.storage.session.remove(staleKeys);
      }
    } catch (cleanupErr) {
      // Non-fatal cleanup error
    }

    await chrome.storage.session.set({
      [storageKey]: {
        id: snipeId,
        title: snipe.title,
        text: snipe.text,
        pageUrl,
        pageTitle,
        createdAt: now
      }
    });
    flashActionBadge('!', '#FF9500', 3000);
    chrome.tabs.create({
      url: chrome.runtime.getURL(`app/app.html?snipeId=${encodeURIComponent(snipeId)}`)
    });
  }
});

// ============================================
// Optional Local MCP Bridge (disabled by default)
// ============================================

const MCP_RECONNECT_ALARM = 'mcp-reconnect';
const MCP_DELETE_BATCH_SIZE = 20;
const MCP_DISALLOWED_PDF_HOSTS = new Set([
  'notebook.google.com',
  'notebooklm.google.com',
  'accounts.google.com'
]);

let mcpBridgeClient = null;
let mcpConfigQueue = Promise.resolve();
const mcpPdfCaptureInFlight = new Set();

function enqueueMcpConfigOp(fn) {
  const run = mcpConfigQueue.then(fn, fn);
  mcpConfigQueue = run.catch(() => {});
  return run;
}

function makeMcpError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function normalizeHostname(hostname) {
  return String(hostname || '').toLowerCase().replace(/\.+$/, '');
}

function assertAllowedPdfTab(tab, expectedWindowId = null) {
  if (!tab || tab.id === undefined || !tab.url) {
    throw makeMcpError('NO_ACTIVE_TAB', 'No active tab found in the last-focused Chrome window');
  }
  if (tab.active === false) {
    throw makeMcpError('TAB_NOT_ALLOWED', 'Target tab is no longer active');
  }
  if (expectedWindowId !== null && tab.windowId !== undefined && tab.windowId !== expectedWindowId) {
    throw makeMcpError('TAB_NOT_ALLOWED', 'Target tab is no longer in the last-focused normal window');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(tab.url);
  } catch (e) {
    throw makeMcpError('TAB_NOT_ALLOWED', 'Active tab URL is not a valid http(s) URL');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw makeMcpError('TAB_NOT_ALLOWED', 'Only http:// and https:// tabs can be captured as PDF');
  }

  const normalizedHost = normalizeHostname(parsedUrl.hostname);
  if (!normalizedHost || MCP_DISALLOWED_PDF_HOSTS.has(normalizedHost)) {
    throw makeMcpError('TAB_NOT_ALLOWED', `Capturing ${parsedUrl.hostname} as PDF is not allowed`);
  }

  return { parsedUrl, normalizedHost };
}

function sliceSurrogateSafe(str, maxLen) {
  if (str.length <= maxLen) return str;
  let end = maxLen;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end);
}

const mcpIdempotencyStore = {
  async get(key) {
    try {
      const data = await chrome.storage.session.get(key);
      const entry = data ? data[key] || null : null;
      if (entry && typeof entry.expiresAt === 'number' && entry.expiresAt <= Date.now()) {
        await chrome.storage.session.remove(key).catch(() => {});
        return null;
      }
      return entry;
    } catch (e) {
      return null;
    }
  },
  async set(key, value) {
    try {
      await chrome.storage.session.set({ [key]: value });
    } catch (e) {
      // Ignore storage.session quota/availability errors
    }
  },
  async remove(key) {
    try {
      await chrome.storage.session.remove(key);
    } catch (e) {
      // Ignore storage.session errors
    }
  },
  async prune(now = Date.now()) {
    try {
      const all = await chrome.storage.session.get(null);
      if (!all || typeof all !== 'object') return;
      const expiredKeys = [];
      for (const [k, v] of Object.entries(all)) {
        if (k.startsWith('mcp_idem_') && (!v || typeof v.expiresAt !== 'number' || v.expiresAt <= now)) {
          expiredKeys.push(k);
        }
      }
      if (expiredKeys.length > 0) {
        await chrome.storage.session.remove(expiredKeys);
      }
    } catch (e) {
      // Ignore storage.session errors
    }
  }
};

async function readMcpConfig({ ensureToken = false } = {}) {
  const stored = await chrome.storage.local.get([
    'mcpEnabled',
    'mcpAllowDelete',
    'mcpAllowTabPdf',
    'mcpToken',
    'mcpPort'
  ]);
  let token = typeof stored.mcpToken === 'string' && stored.mcpToken.length > 0 ? stored.mcpToken : '';
  if (!token && ensureToken) {
    token = McpProtocol.generateBridgeToken();
    await chrome.storage.local.set({ mcpToken: token });
  }
  const parsedPort = Number(stored.mcpPort);
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : McpProtocol.DEFAULT_PORT;

  return {
    enabled: stored.mcpEnabled === true,
    allowDelete: stored.mcpAllowDelete === true,
    allowTabPdf: stored.mcpAllowTabPdf === true,
    token,
    port
  };
}

function assertMcpSessionActive(ctx) {
  if (ctx?.isRevoked?.()) {
    throw makeMcpError('SESSION_REVOKED', 'MCP session was revoked');
  }
}

async function getMcpAuthContext(ctx = null) {
  let authuser;
  if (ctx && ctx.accountKey !== undefined && ctx.accountKey !== null) {
    const parsed = Number(ctx.accountKey);
    authuser = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  } else {
    const storage = await chrome.storage.sync.get(['selectedAccount', 'selected_account']);
    authuser = NotebookLMRPC.resolveSelectedAccountIndex(storage);
  }
  const tokens = await NotebookLMAPI.getTokens(authuser);
  return { authuser, tokens };
}

const mcpHandlers = {
  async ping(params, ctx = null) {
    let authuser;
    if (ctx && ctx.accountKey !== undefined && ctx.accountKey !== null) {
      const parsed = Number(ctx.accountKey);
      authuser = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
    } else {
      const syncStorage = await chrome.storage.sync.get(['selectedAccount', 'selected_account']);
      authuser = NotebookLMRPC.resolveSelectedAccountIndex(syncStorage);
    }
    const localStorage = await chrome.storage.local.get(['mcpAllowDelete', 'mcpAllowTabPdf']);
    let hasSession = false;
    try {
      await NotebookLMAPI.getTokens(
        authuser,
        params?.forceRefresh === true ? { forceRefresh: true } : undefined
      );
      hasSession = true;
    } catch (e) {
      hasSession = false;
    }
    assertMcpSessionActive(ctx);
    return {
      connected: true,
      protocolVersion: McpProtocol.PROTOCOL_VERSION,
      allowDelete: localStorage.mcpAllowDelete === true,
      allowTabPdf: localStorage.mcpAllowTabPdf === true,
      accountIndex: authuser,
      hasSession
    };
  },

  async list_notebooks(params, ctx = null) {
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    const notebooks = await NotebookLMAPI.listNotebooks(tokens);
    return { notebooks };
  },

  async create_notebook(params, ctx = null) {
    if (!params || typeof params.title !== 'string' || !params.title.trim()) {
      throw makeMcpError('INVALID_PARAMS', 'title must be a non-empty string');
    }
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    const created = await NotebookLMAPI.createNotebook(params.title.trim(), '📔', tokens);
    return { id: created.id, name: created.name };
  },

  async get_sources(params, ctx = null) {
    if (!params || typeof params.notebookId !== 'string' || !params.notebookId.trim()) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId is required');
    }
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    const notebook = await NotebookLMAPI.getNotebook(params.notebookId, tokens);
    return {
      notebookId: params.notebookId,
      title: notebook.title || '',
      sources: notebook.sources || []
    };
  },

  async get_source(params, ctx = null) {
    if (!params || !params.notebookId || !params.sourceId) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId and sourceId are required');
    }
    const maxCap = McpProtocol.MAX_GET_SOURCE_MAX_CHARS || 1000000;
    if (
      params.maxChars !== undefined &&
      (!Number.isInteger(params.maxChars) || params.maxChars <= 0 || params.maxChars > maxCap)
    ) {
      throw makeMcpError('INVALID_PARAMS', `maxChars must be an integer between 1 and ${maxCap}`);
    }
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    const content = await NotebookLMAPI.getSourceContent(params.notebookId, params.sourceId, tokens);
    const maxChars =
      Number.isInteger(params.maxChars) && params.maxChars > 0
        ? params.maxChars
        : McpProtocol.DEFAULT_GET_SOURCE_MAX_CHARS;
    const fullText = typeof content?.text === 'string' ? content.text : '';
    const totalChars = fullText.length;
    const truncated = totalChars > maxChars;
    return {
      id: content?.id || params.sourceId,
      title: content?.title || '',
      text: truncated ? sliceSurrogateSafe(fullText, maxChars) : fullText,
      totalChars,
      truncated
    };
  },

  async add_url_source(params, ctx = null) {
    if (!params || !params.notebookId || !Array.isArray(params.urls) || params.urls.length === 0) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId and non-empty urls array are required');
    }
    if (params.urls.length > McpProtocol.MAX_URL_BATCH) {
      throw makeMcpError('INVALID_PARAMS', `Maximum ${McpProtocol.MAX_URL_BATCH} URLs per call`);
    }
    for (const rawUrl of params.urls) {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch (e) {
        throw makeMcpError('INVALID_PARAMS', `Invalid URL: ${rawUrl}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw makeMcpError('INVALID_PARAMS', `Unsupported URL scheme: ${parsed.protocol}`);
      }
    }
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    await NotebookLMAPI.addSources(params.notebookId, params.urls, tokens);
    const ready = await NotebookLMAPI.waitForSources(params.notebookId, 12, tokens);
    return {
      success: true,
      notebookId: params.notebookId,
      addedCount: params.urls.length,
      processingComplete: Boolean(ready),
      notebookUrl: NotebookLMAPI.getNotebookUrl(params.notebookId, tokens.authuser)
    };
  },

  async add_text_source(params, ctx = null) {
    if (!params || !params.notebookId || !params.title || typeof params.text !== 'string' || !params.text.length) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId, title, and text are required');
    }
    const byteLen = new TextEncoder().encode(params.text).byteLength;
    if (byteLen > McpProtocol.MAX_TEXT_SOURCE_BYTES) {
      throw makeMcpError('PAYLOAD_TOO_LARGE', `Text source exceeds ${McpProtocol.MAX_TEXT_SOURCE_BYTES} byte limit`);
    }
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    await NotebookLMAPI.addTextSource(params.notebookId, params.text, params.title, tokens);
    return {
      success: true,
      notebookId: params.notebookId,
      title: params.title
    };
  },

  async add_tab_pdf(params, ctx = null) {
    if (!params || !params.notebookId) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId is required');
    }
    if (Object.prototype.hasOwnProperty.call(params, 'tabId')) {
      throw makeMcpError(
        'INVALID_PARAMS',
        'tabId is not allowed; add_tab_pdf captures only the active Chrome tab'
      );
    }

    const assertTabPdfAllowed = async () => {
      const localNow = await chrome.storage.local.get(['mcpAllowTabPdf']);
      if (localNow.mcpAllowTabPdf !== true) {
        throw makeMcpError('TAB_PDF_DISABLED', 'Active tab PDF capture is disabled in extension settings');
      }
    };

    await assertTabPdfAllowed();

    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (!win || win.id === undefined) {
      throw makeMcpError('NO_ACTIVE_TAB', 'No normal Chrome window is open');
    }

    const tabs = await chrome.tabs.query({ active: true, windowId: win.id });
    const tab = tabs && tabs[0];
    assertAllowedPdfTab(tab, win.id);

    if (mcpPdfCaptureInFlight.has(tab.id)) {
      throw makeMcpError('CAPTURE_IN_PROGRESS', 'PDF capture is already running for the active tab');
    }

    const verifyFocusedTab = async phase => {
      const focusedWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      const freshTab = await chrome.tabs.get(tab.id);
      if (
        !focusedWin ||
        focusedWin.id !== win.id ||
        !freshTab ||
        freshTab.active === false ||
        (freshTab.windowId !== undefined && freshTab.windowId !== focusedWin.id)
      ) {
        throw makeMcpError(
          'WINDOW_FOCUS_CHANGED',
          `Active window or tab focus changed ${phase} PDF capture`
        );
      }
      assertAllowedPdfTab(freshTab, focusedWin.id);
      return freshTab;
    };

    mcpPdfCaptureInFlight.add(tab.id);
    let navigatedDuringCapture = false;
    let onTabUpdated = null;
    try {
      const { tokens } = await getMcpAuthContext(ctx);
      assertMcpSessionActive(ctx);

      // Re-verify last-focused normal window and active tab right before attaching debugger
      const freshTabBefore = await verifyFocusedTab('before');
      if (freshTabBefore.url !== tab.url) {
        throw makeMcpError('TAB_NAVIGATED', 'Active tab navigated before PDF capture');
      }

      const capturedUrl = freshTabBefore.url;
      const capturedTitle = freshTabBefore.title || tab.title || '';

      if (
        chrome.tabs &&
        chrome.tabs.onUpdated &&
        typeof chrome.tabs.onUpdated.addListener === 'function'
      ) {
        onTabUpdated = (updatedTabId, changeInfo) => {
          if (updatedTabId === tab.id && changeInfo && changeInfo.url && changeInfo.url !== capturedUrl) {
            navigatedDuringCapture = true;
          }
        };
        chrome.tabs.onUpdated.addListener(onTabUpdated);
      }

      const pdfBase64 = await generatePdf(tab.id, {
        beforePrintCheck: async () => {
          assertMcpSessionActive(ctx);
          await assertTabPdfAllowed();
          if (navigatedDuringCapture) {
            throw makeMcpError('TAB_NAVIGATED', 'Active tab navigated before PDF capture');
          }
          const prePrintTab = await verifyFocusedTab('before');
          if (prePrintTab.url !== capturedUrl) {
            throw makeMcpError('TAB_NAVIGATED', 'Active tab navigated before PDF capture');
          }
        }
      });

      assertMcpSessionActive(ctx);
      await assertTabPdfAllowed();

      if (navigatedDuringCapture) {
        throw makeMcpError('TAB_NAVIGATED', 'Active tab navigated during PDF capture');
      }

      // Re-verify last-focused window, active tab, and URL right after Page.printToPDF before uploading
      const freshTabAfter = await verifyFocusedTab('after');
      if (freshTabAfter.url !== capturedUrl) {
        throw makeMcpError('TAB_NAVIGATED', 'Active tab navigated during PDF capture');
      }

      assertMcpSessionActive(ctx);

      const filename =
        (capturedTitle || 'page').replace(/[^a-zA-Z0-9а-яА-ЯёЁ _\-\.]/g, '').substring(0, 100) + '.pdf';
      const { sourceId } = await NotebookLMAPI.addPdfSource(params.notebookId, pdfBase64, filename, tokens);
      return {
        sourceId,
        url: capturedUrl,
        title: capturedTitle,
        filename
      };
    } finally {
      if (
        onTabUpdated &&
        chrome.tabs &&
        chrome.tabs.onUpdated &&
        typeof chrome.tabs.onUpdated.removeListener === 'function'
      ) {
        chrome.tabs.onUpdated.removeListener(onTabUpdated);
      }
      mcpPdfCaptureInFlight.delete(tab.id);
    }
  },

  async ask_notebook(params, ctx = null) {
    if (!params || !params.notebookId || !params.question) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId and question are required');
    }
    if (params.sourceIds !== undefined) {
      if (
        !Array.isArray(params.sourceIds) ||
        params.sourceIds.length === 0 ||
        !params.sourceIds.every(s => typeof s === 'string' && s.trim().length > 0)
      ) {
        throw makeMcpError('INVALID_PARAMS', 'sourceIds must be a non-empty array of non-empty strings');
      }
    }
    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    const res = await NotebookLMAPI.askNotebook(params.notebookId, params.question, {
      sourceIds: Array.isArray(params.sourceIds) ? params.sourceIds : null,
      conversationId: params.conversationId || null,
      tokens
    });
    if (!res || typeof res.text !== 'string' || !res.text.trim()) {
      throw makeMcpError('EMPTY_ANSWER', 'NotebookLM returned an empty answer');
    }
    return {
      answer: res.text,
      conversationId: res.conversationId || null,
      turnId: res.turnId || null,
      citations: res.citations || [],
      suggestions: res.suggestions || []
    };
  },

  async delete_sources(params, ctx = null) {
    if (!params || !params.notebookId || !Array.isArray(params.sourceIds)) {
      throw makeMcpError('INVALID_PARAMS', 'notebookId and sourceIds are required');
    }
    const initialLocal = await chrome.storage.local.get(['mcpAllowDelete']);
    if (initialLocal.mcpAllowDelete !== true) {
      throw makeMcpError('DELETE_DISABLED', 'Source deletion is disabled in extension settings');
    }
    if (params.sourceIds.length === 0) {
      return { deletedCount: 0, remainingCount: 0 };
    }

    const { tokens } = await getMcpAuthContext(ctx);
    assertMcpSessionActive(ctx);
    let deletedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < params.sourceIds.length; i += MCP_DELETE_BATCH_SIZE) {
      // Live check right before sending each batch RPC (no async gap after check)
      const localNow = await chrome.storage.local.get(['mcpAllowDelete']);
      assertMcpSessionActive(ctx);
      if (localNow.mcpAllowDelete !== true) {
        if (deletedCount === 0 && failedCount === 0) {
          throw makeMcpError('DELETE_DISABLED', 'Source deletion is disabled in extension settings');
        }
        const partial = {
          deletedCount,
          remainingCount: Math.max(0, params.sourceIds.length - deletedCount),
          abortedBecauseDeleteDisabled: true
        };
        if (failedCount > 0) {
          partial.failedCount = failedCount;
        }
        return partial;
      }

      const batch = params.sourceIds.slice(i, i + MCP_DELETE_BATCH_SIZE);
      const batchPayload = [batch.map(id => [id])];
      try {
        await NotebookLMAPI.rpc('tGMBJ', batchPayload, `/notebook/${params.notebookId}`, tokens);
        deletedCount += batch.length;
      } catch (e) {
        console.error('mcp delete_sources batch failed:', e);
        failedCount += batch.length;
      }
    }

    const result = {
      deletedCount,
      remainingCount: Math.max(0, params.sourceIds.length - deletedCount)
    };
    if (failedCount > 0) {
      result.failedCount = failedCount;
    }
    return result;
  }
};
globalThis.mcpHandlers = mcpHandlers;

async function _ensureMcpBridgeUnlocked({ fromAlarm = false } = {}) {
  const cfg = await readMcpConfig({ ensureToken: false });

  if (!cfg.enabled) {
    try {
      await chrome.alarms.clear(MCP_RECONNECT_ALARM);
    } catch (e) {
      // Ignore alarms errors
    }
    if (mcpBridgeClient) {
      await mcpBridgeClient.disconnect();
    }
    return;
  }

  const readyCfg = cfg.token ? cfg : await readMcpConfig({ ensureToken: true });

  try {
    await chrome.alarms.create(MCP_RECONNECT_ALARM, { periodInMinutes: 0.5 });
  } catch (e) {
    // Ignore alarms errors
  }

  await mcpIdempotencyStore.prune();

  if (!mcpBridgeClient) {
    mcpBridgeClient = new McpBridgeClient({
      port: readyCfg.port,
      token: readyCfg.token,
      allowDelete: readyCfg.allowDelete,
      isDeleteAllowed: async () => {
        const stored = await chrome.storage.local.get(['mcpAllowDelete']);
        return stored.mcpAllowDelete === true;
      },
      allowTabPdf: readyCfg.allowTabPdf,
      isTabPdfAllowed: async () => {
        const stored = await chrome.storage.local.get(['mcpAllowTabPdf']);
        return stored.mcpAllowTabPdf === true;
      },
      getAccountKey: async () => {
        const storage = await chrome.storage.sync.get(['selectedAccount', 'selected_account']);
        return NotebookLMRPC.resolveSelectedAccountIndex(storage);
      },
      handlers: mcpHandlers,
      idempotencyStore: mcpIdempotencyStore,
      reconnectDelayMs: 2000,
      pingIntervalMs: 20000
    });
  } else {
    if (mcpBridgeClient.token !== readyCfg.token) {
      await mcpBridgeClient.rotateToken(readyCfg.token);
    }
    mcpBridgeClient.setAllowDelete(readyCfg.allowDelete);
    mcpBridgeClient.setAllowTabPdf(readyCfg.allowTabPdf);
    await mcpBridgeClient.setPort(readyCfg.port);
  }

  if (fromAlarm && mcpBridgeClient.state === 'superseded') {
    return;
  }

  await mcpBridgeClient.connect();
}

function ensureMcpBridge(opts = {}) {
  return enqueueMcpConfigOp(() => _ensureMcpBridgeUnlocked(opts));
}

async function getMcpUiStatus() {
  const cfg = await readMcpConfig({ ensureToken: true });
  const rawStatus = mcpBridgeClient
    ? mcpBridgeClient.getStatus()
    : {
        state: 'disconnected',
        connected: false,
        activeSessions: 0,
        allowDelete: cfg.allowDelete,
        allowTabPdf: cfg.allowTabPdf,
        lastError: null
      };

  return {
    enabled: cfg.enabled,
    allowDelete: cfg.allowDelete,
    allowTabPdf: cfg.allowTabPdf,
    token: cfg.token,
    port: cfg.port,
    extensionId: chrome.runtime.id,
    status: cfg.enabled
      ? rawStatus
      : { ...rawStatus, state: 'disabled', connected: false, activeSessions: 0 }
  };
}

function setMcpEnabled(enabled) {
  return enqueueMcpConfigOp(async () => {
    await chrome.storage.local.set({ mcpEnabled: Boolean(enabled) });
    await _ensureMcpBridgeUnlocked();
    return await getMcpUiStatus();
  });
}

function setMcpAllowDelete(allowDelete) {
  return enqueueMcpConfigOp(async () => {
    const next = Boolean(allowDelete);
    await chrome.storage.local.set({ mcpAllowDelete: next });
    if (mcpBridgeClient) {
      mcpBridgeClient.setAllowDelete(next);
    }
    return await getMcpUiStatus();
  });
}

function setMcpAllowTabPdf(allowTabPdf) {
  return enqueueMcpConfigOp(async () => {
    const next = Boolean(allowTabPdf);
    await chrome.storage.local.set({ mcpAllowTabPdf: next });
    if (mcpBridgeClient) {
      mcpBridgeClient.setAllowTabPdf(next);
    }
    return await getMcpUiStatus();
  });
}

function rotateMcpToken() {
  return enqueueMcpConfigOp(async () => {
    const newToken = McpProtocol.generateBridgeToken();
    await chrome.storage.local.set({ mcpToken: newToken });
    if (mcpBridgeClient) {
      await mcpBridgeClient.rotateToken(newToken);
    }
    return await getMcpUiStatus();
  });
}

function setMcpPort(port) {
  return enqueueMcpConfigOp(async () => {
    const isStrictInt =
      typeof port === 'number'
        ? Number.isInteger(port)
        : typeof port === 'string' && /^\d+$/.test(port.trim());
    const numericPort = isStrictInt ? Number(port) : NaN;
    if (!Number.isInteger(numericPort) || numericPort < 1024 || numericPort > 65535) {
      return { error: 'Port must be an integer between 1024 and 65535' };
    }
    await chrome.storage.local.set({ mcpPort: numericPort });
    if (mcpBridgeClient) {
      await mcpBridgeClient.setPort(numericPort);
    }
    return await getMcpUiStatus();
  });
}

function reconnectMcpNow() {
  return enqueueMcpConfigOp(async () => {
    if (mcpBridgeClient) {
      await mcpBridgeClient.disconnect();
    }
    await _ensureMcpBridgeUnlocked();
    return await getMcpUiStatus();
  });
}

ensureMcpBridge().catch(err => console.error('MCP bridge boot error:', err));

console.log('Add to NotebookLM: Background service worker started');
