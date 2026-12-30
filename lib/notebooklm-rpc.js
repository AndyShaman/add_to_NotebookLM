// Pure RPC parsing & payload builders for Gemini Notebook (NotebookLM)
// Dual-environment UMD-style export (MV3 Service Worker, Browser, Node.js)

const NotebookLMRPC = {
  SOURCE_STATUS: {
    PROCESSING: 1,
    READY: 2,
    ERROR: 3,
    PREPARING: 5
  },

  // Resolve selected Google account index without clobbering explicit 0
  resolveSelectedAccountIndex(storage) {
    return (storage && (storage.selectedAccount ?? storage.selected_account)) ?? 0;
  },

  // Resolve Google authuser index from a NotebookLM tab URL (?authuser=N or /u/N)
  resolveAuthuserFromUrl(url, fallback = 0) {
    const safeFallback =
      typeof fallback === 'number' && Number.isInteger(fallback) && fallback >= 0 ? fallback : 0;
    if (!url || typeof url !== 'string') return safeFallback;

    let urlObj;
    try {
      urlObj = new URL(url);
    } catch (e) {
      return safeFallback;
    }

    const host = urlObj.hostname.toLowerCase();
    if (host !== 'notebook.google.com' && host !== 'notebooklm.google.com') {
      return safeFallback;
    }

    const queryAuth = urlObj.searchParams.get('authuser');
    if (queryAuth !== null && /^\d+$/.test(queryAuth.trim())) {
      return parseInt(queryAuth.trim(), 10);
    }

    const pathMatch = urlObj.pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    if (pathMatch) {
      return parseInt(pathMatch[1], 10);
    }

    // Bare notebook.google.com / notebooklm.google.com URL without /u/N or ?authuser=N always maps to Google account 0
    return 0;
  },

  // Extract parsed inner JSON from the first wrb.fr frame in a batchexecute response
  _extractWrbInner(responseText) {
    if (!responseText || typeof responseText !== 'string') return null;
    const lines = responseText.split('\n');
    for (const line of lines) {
      if (!line.includes('wrb.fr')) continue;
      try {
        const parsed = JSON.parse(line);
        if (!Array.isArray(parsed)) continue;
        const frame = parsed.find(
          f => Array.isArray(f) && f[0] === 'wrb.fr' && typeof f[2] === 'string'
        );
        if (frame) {
          return JSON.parse(frame[2]);
        }
      } catch (e) {
        // Ignore non-JSON lines and continue scanning
      }
    }
    return null;
  },

  _isIgnoredAstString(str) {
    return (
      str.startsWith('https://lh3.googleusercontent.com/') ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)
    );
  },

  // Recursively extract plain text from Google's offset-annotated AST nodes
  // Strips numbers, booleans, style tuples (["Google Sans Text", 400]), internal UUIDs, and lh3 image URLs
  _collectAstText(node, out) {
    if (node == null) return;
    if (typeof node === 'string') {
      if (!this._isIgnoredAstString(node)) {
        out.push(node);
      }
      return;
    }
    if (!Array.isArray(node)) return;

    // Leaf/container offset segment: [startNum, endNum, contentArray, ...]
    if (
      node.length >= 3 &&
      typeof node[0] === 'number' &&
      typeof node[1] === 'number' &&
      Array.isArray(node[2])
    ) {
      const content = node[2];
      if (typeof content[0] === 'string') {
        if (!this._isIgnoredAstString(content[0])) {
          out.push(content[0]);
        }
        return;
      }
      this._collectAstText(content, out);
      return;
    }

    // Style tuple such as ["Google Sans Text", 400]
    if (node.length >= 2 && typeof node[0] === 'string' && typeof node[1] === 'number') {
      return;
    }

    for (const item of node) {
      this._collectAstText(item, out);
    }
  },

  _extractAstText(node) {
    const out = [];
    this._collectAstText(node, out);
    return out
      .join('')
      .replace(/\r\n|\u000b/g, '\n')
      .replace(/[ \t\r\n]+$/, '');
  },

  // Parse notebook details (rLM1Ne)
  parseNotebookDetails(responseText) {
    try {
      const innerData = this._extractWrbInner(responseText);
      if (!innerData || !Array.isArray(innerData[0])) {
        return { id: null, title: '', sources: [] };
      }

      const notebookData = innerData[0];
      const sourcesArray = Array.isArray(notebookData[1]) ? notebookData[1] : [];

      const typeNames = {
        1: 'google_docs',
        2: 'google_slides',
        3: 'pdf',
        4: 'pasted_text',
        5: 'web_page',
        8: 'generated_text',
        9: 'youtube',
        11: 'uploaded_file',
        13: 'image',
        14: 'google_sheets',
        18: 'gemini_chat'
      };

      const sources = sourcesArray
        .filter(source => source && Array.isArray(source[0]) && source[0][0])
        .map(source => {
          const sourceId = source[0][0];
          const title = source[1] || 'Untitled';
          const metadata = Array.isArray(source[2]) ? source[2] : [];
          const sourceType = metadata[4] || 0;

          const driveDocId =
            Array.isArray(metadata[0]) && metadata[0][0]
              ? metadata[0][0]
              : Array.isArray(metadata[9]) && metadata[9][0]
                ? metadata[9][0]
                : null;

          let driveMimeType = null;
          if (sourceType === 1) {
            driveMimeType = 'application/vnd.google-apps.document';
          } else if (sourceType === 2) {
            driveMimeType = 'application/vnd.google-apps.presentation';
          } else if (sourceType === 14) {
            driveMimeType =
              (Array.isArray(metadata[9]) && metadata[9][2]) ||
              metadata[19] ||
              'application/vnd.google-apps.spreadsheet';
          }

          let url = null;
          let videoId = null;
          if (sourceType === 9) {
            url = Array.isArray(metadata[5]) ? metadata[5][0] || null : null;
            videoId =
              Array.isArray(metadata[5]) && typeof metadata[5][1] === 'string' && metadata[5][1]
                ? metadata[5][1]
                : null;
          } else {
            url = Array.isArray(metadata[7]) ? metadata[7][0] || null : null;
          }

          const status =
            Array.isArray(source[3]) && typeof source[3][1] === 'number'
              ? source[3][1]
              : this.SOURCE_STATUS.READY;

          return {
            id: sourceId,
            title,
            type: typeNames[sourceType] || 'unknown',
            typeCode: sourceType,
            url,
            videoId,
            driveDocId,
            driveMimeType,
            canSync: driveDocId != null && (sourceType === 1 || sourceType === 2 || sourceType === 14),
            status
          };
        });

      return {
        id: notebookData[2] || null,
        title: notebookData[0] || '',
        sources
      };
    } catch (error) {
      return { id: null, title: '', sources: [] };
    }
  },

  // Extract newly added source UUIDs from izAoDd response
  extractAddedSourceIds(responseText) {
    try {
      const inner = this._extractWrbInner(responseText);
      const sourceList = Array.isArray(inner?.[0]) ? inner[0] : [];
      const ids = [];
      for (const entry of sourceList) {
        const id = Array.isArray(entry) && Array.isArray(entry[0]) ? entry[0][0] : null;
        if (typeof id === 'string' && id.trim()) {
          ids.push(id.trim());
        }
      }
      return ids;
    } catch (error) {
      return [];
    }
  },

  // Extract source text from hizoJc response
  extractSourceTextFromHizoJc(responseText) {
    try {
      const inner = this._extractWrbInner(responseText);
      if (!inner) {
        return { id: null, title: '', text: '' };
      }

      const id = inner?.[0]?.[0]?.[0] || null;
      const title = typeof inner?.[0]?.[1] === 'string' ? inner[0][1] : '';
      const text = this._extractAstText(inner?.[3]);

      return { id, title, text };
    } catch (error) {
      return { id: null, title: '', text: '' };
    }
  },

  // Build Drive source descriptor payload for izAoDd
  buildDriveSourcePayload(driveDocId, mimeType, title) {
    return [
      [[driveDocId, mimeType, 1, title], null, null, null, null, null, null, null, null, null, 1]
    ];
  },

  // Build full izAoDd RPC params for adding a Google Drive source
  buildDriveAddRpcParams(notebookId, driveDocId, mimeType, title) {
    return [
      this.buildDriveSourcePayload(driveDocId, mimeType, title),
      notebookId,
      [2],
      [1, null, null, null, null, null, null, null, null, null, [1]]
    ];
  },

  // Classify sources for cross-notebook copy
  buildCopySourcePlan(sources) {
    const items = [];
    let textFallbackCount = 0;
    let unsupportedCount = 0;

    for (const source of Array.isArray(sources) ? sources : []) {
      let strategy = 'unsupported';

      if (
        (source.type === 'web_page' && source.url) ||
        (source.type === 'pdf' && source.url && /^https?:\/\//i.test(source.url))
      ) {
        strategy = 'url';
      } else if (source.type === 'youtube' && source.url) {
        strategy = 'youtube';
      } else if (
        (source.type === 'google_docs' ||
          source.type === 'google_slides' ||
          source.type === 'google_sheets') &&
        source.driveDocId
      ) {
        strategy = 'drive';
      } else if (
        source.type === 'pasted_text' ||
        source.type === 'generated_text' ||
        source.type === 'gemini_chat'
      ) {
        strategy = 'text';
      } else if (source.type === 'pdf' || source.type === 'uploaded_file') {
        strategy = 'text_fallback';
        textFallbackCount++;
      } else {
        strategy = 'unsupported';
        unsupportedCount++;
      }

      items.push({ source, strategy });
    }

    return { items, textFallbackCount, unsupportedCount };
  },

  // Parse hPTbtc conversation list
  parseConversationList(responseText) {
    try {
      const inner = this._extractWrbInner(responseText);
      const rawList = Array.isArray(inner?.[0]) ? inner[0] : [];
      return rawList
        .filter(item => Array.isArray(item) && item[0])
        .map(item => ({
          id: item[0],
          createdAt: item[1]?.[0] || 0,
          updatedAt: item[2]?.[0] || 0
        }));
    } catch (error) {
      return [];
    }
  },

  // Parse citation entries from m4_3 array
  _parseCitations(rawCitations, sourcesById = {}) {
    if (!Array.isArray(rawCitations)) return [];
    return rawCitations.map((cit, i) => {
      const sourceId = cit?.[1]?.[5]?.[0]?.[0]?.[0] || null;
      const source = sourceId && sourcesById ? sourcesById[sourceId] : null;
      const excerpt = this._extractAstText(cit?.[1]?.[4]).trim();
      return {
        index: i + 1,
        sourceId,
        sourceTitle: source?.title || null,
        sourceUrl: source?.url || null,
        excerpt
      };
    });
  },

  // Parse khqZz conversation history into chronological turns with resolved citations
  parseConversationHistory(responseText, sourcesById = {}) {
    try {
      const inner = this._extractWrbInner(responseText);
      const rawTurns = Array.isArray(inner?.[0]) ? inner[0] : [];
      const chronological = [...rawTurns].reverse();
      const turns = [];

      for (const turn of chronological) {
        if (!Array.isArray(turn)) continue;
        const id = turn[0] || null;
        const timestamp = turn[1]?.[0] || 0;
        const roleCode = turn[2];

        if (roleCode === 1) {
          turns.push({
            id,
            timestamp,
            role: 'user',
            text: typeof turn[3] === 'string' ? turn[3] : ''
          });
        } else if (roleCode === 2) {
          const payload = turn[4]?.[0];
          const text = typeof payload?.[0] === 'string' ? payload[0] : '';
          const citations = this._parseCitations(payload?.[4]?.[3], sourcesById);
          turns.push({
            id,
            timestamp,
            role: 'assistant',
            text,
            citations
          });
        }
      }

      return turns;
    } catch (error) {
      return [];
    }
  },

  // Build GenerateFreeFormStreamed request params array
  buildAskRequest(notebookId, sourceIds, question, conversationId, history = null) {
    const sourceSpecs = (Array.isArray(sourceIds) ? sourceIds : []).map(id => [[id]]);
    return [
      sourceSpecs,
      question,
      history,
      [2, null, [1], [1]],
      conversationId || null,
      null,
      null,
      notebookId,
      1
    ];
  },

  // Parse GenerateFreeFormStreamed response frames and pick final complete answer
  parseAskStreamResponse(responseText, sourcesById = {}) {
    const empty = {
      text: '',
      conversationId: null,
      turnId: null,
      citations: [],
      suggestions: []
    };
    if (!responseText || typeof responseText !== 'string') return empty;

    let finalCandidate = null;
    let latestCandidate = null;

    for (const line of responseText.split('\n')) {
      if (!line.includes('wrb.fr')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (e) {
        continue;
      }
      if (!Array.isArray(parsed)) continue;

      for (const frame of parsed) {
        if (!Array.isArray(frame) || frame[0] !== 'wrb.fr' || typeof frame[2] !== 'string') {
          continue;
        }
        let inner;
        try {
          inner = JSON.parse(frame[2]);
        } catch (e) {
          continue;
        }
        const chunk = inner?.[0];
        if (!Array.isArray(chunk)) continue;

        const text = typeof chunk[0] === 'string' ? chunk[0] : '';
        const meta = chunk[4];
        const status = Array.isArray(meta) ? meta[4] : null;

        // Status 2 indicates thinking trace — skip
        if (status === 2) continue;
        if (!text) continue;

        const candidate = {
          text,
          conversationId: chunk[2]?.[0] || null,
          turnId: chunk[2]?.[1] || null,
          citations: this._parseCitations(meta?.[3], sourcesById),
          suggestions: Array.isArray(inner[2]?.[0]) ? inner[2][0] : []
        };

        latestCandidate = candidate;
        if (inner[4] === true || inner[5] === true) {
          finalCandidate = candidate;
        }
      }
    }

    return finalCandidate || latestCandidate || empty;
  },

  // Detect YouTube page type (www.youtube.com, youtube.com, m.youtube.com, including /shorts/<id>)
  detectYouTubePage(url) {
    if (!url || typeof url !== 'string') return null;
    let urlObj;
    try {
      urlObj = new URL(url);
    } catch (e) {
      return null;
    }

    const host = urlObj.hostname.toLowerCase();
    if (
      (urlObj.protocol !== 'https:' && urlObj.protocol !== 'http:') ||
      (host !== 'www.youtube.com' && host !== 'youtube.com' && host !== 'm.youtube.com')
    ) {
      return null;
    }

    const isDesktopYoutube = host === 'www.youtube.com';
    const pathname = urlObj.pathname;

    const shortsMatch = pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
    if (shortsMatch) {
      return {
        type: 'video',
        isShorts: true,
        videoId: shortsMatch[1]
      };
    }

    const liveMatch = pathname.match(/^\/live\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
    if (liveMatch) {
      return {
        type: 'video',
        isShorts: false,
        videoId: liveMatch[1]
      };
    }

    if (isDesktopYoutube && (pathname === '/playlist' || pathname.startsWith('/playlist/'))) {
      return {
        type: 'playlist',
        isShorts: false,
        videoId: null
      };
    }

    if (pathname === '/watch' || pathname.startsWith('/watch/')) {
      const videoId = urlObj.searchParams.get('v') || null;
      if (isDesktopYoutube && urlObj.searchParams.has('list')) {
        return {
          type: 'playlist_video',
          isShorts: false,
          videoId
        };
      }
      return {
        type: 'video',
        isShorts: false,
        videoId
      };
    }

    if (
      isDesktopYoutube &&
      (pathname.startsWith('/@') ||
        pathname.startsWith('/channel/') ||
        pathname.startsWith('/c/'))
    ) {
      return {
        type: 'channel',
        isShorts: false,
        videoId: null
      };
    }

    return null;
  }
};

if (typeof globalThis !== 'undefined') globalThis.NotebookLMRPC = NotebookLMRPC;
if (typeof module !== 'undefined' && module.exports) module.exports = NotebookLMRPC;
