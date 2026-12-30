// YouTube transcript extraction fallback for unlisted/private/restricted videos
// Dual-environment UMD-style export (MV3 Service Worker, Browser, Node.js)

const YouTubeTranscript = {
  MAX_WORDS_PER_PART: 400000,
  DEFAULT_EXTRACT_TIMEOUT_MS: 7000,

  // Return { videoId, isShorts } for single YouTube video URLs, or null otherwise
  isTranscriptFallbackCandidateUrl(url) {
    if (!url || typeof url !== 'string') return null;
    let urlObj;
    try {
      urlObj = new URL(url);
    } catch (e) {
      return null;
    }

    if (urlObj.protocol !== 'https:' && urlObj.protocol !== 'http:') {
      return null;
    }

    const host = urlObj.hostname.toLowerCase();
    const pathname = urlObj.pathname;

    if (host === 'youtu.be') {
      const m = pathname.match(/^\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
      return m ? { videoId: m[1], isShorts: false } : null;
    }

    if (host !== 'www.youtube.com' && host !== 'youtube.com' && host !== 'm.youtube.com') {
      return null;
    }

    const shortsMatch = pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
    if (shortsMatch) {
      return { videoId: shortsMatch[1], isShorts: true };
    }

    const liveMatch = pathname.match(/^\/live\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
    if (liveMatch) {
      return { videoId: liveMatch[1], isShorts: false };
    }

    if (pathname === '/watch' || pathname.startsWith('/watch/')) {
      const vid = urlObj.searchParams.get('v') || '';
      if (/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return { videoId: vid, isShorts: false };
      }
    }

    return null;
  },

  normalizeSegments(rawSegments) {
    if (!Array.isArray(rawSegments)) return [];
    const out = [];
    for (const seg of rawSegments) {
      if (!seg || typeof seg !== 'object') continue;
      const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const timestamp = String(seg.timestamp || '').replace(/\s+/g, ' ').trim();
      out.push({ timestamp, text });
    }
    return out;
  },

  _countWords(str) {
    if (!str) return 0;
    const trimmed = str.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  },

  _buildHeader(titleLine, url, channel) {
    const headerLines = [`# ${titleLine}`, ''];
    if (url) headerLines.push(`URL: ${url}`);
    if (channel) headerLines.push(`Channel: ${channel}`);
    headerLines.push('', '');
    return headerLines.join('\n');
  },

  // Format normalized transcript segments into one or more NotebookLM text sources
  // Guarantees every part stays within maxWordsPerPart (including its part header)
  // Returns [{ title, text }]
  formatTranscriptParts(metadata, rawSegments, { maxWordsPerPart = this.MAX_WORDS_PER_PART } = {}) {
    const segments = this.normalizeSegments(rawSegments);
    if (segments.length === 0) return [];

    const videoId = metadata?.videoId || '';
    const baseTitle =
      (metadata?.title && String(metadata.title).trim()) ||
      (videoId ? `YouTube Video (${videoId})` : 'YouTube Video');
    const url =
      (metadata?.url && String(metadata.url).trim()) ||
      (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '');
    const channel = metadata?.channel ? String(metadata.channel).trim() : '';

    const singleHeader = this._buildHeader(baseTitle, url, channel);
    // Reserve header word budget for multi-part headers ("# <title> (Part 99/99)") on every part
    const multiHeaderSample = this._buildHeader(`${baseTitle} (Part 99/99)`, url, channel);
    const limit = Math.max(50, Number(maxWordsPerPart) || this.MAX_WORDS_PER_PART);
    const reservedHeaderWords = Math.max(
      this._countWords(singleHeader),
      this._countWords(multiHeaderSample)
    );

    const lines = segments.map(seg => (seg.timestamp ? `[${seg.timestamp}] ${seg.text}` : seg.text));

    // Check if everything fits in a single part using the single-part header
    const singleHeaderWords = this._countWords(singleHeader);
    const totalLineWords = lines.reduce((sum, l) => sum + this._countWords(l), 0);
    if (singleHeaderWords + totalLineWords <= limit) {
      return [{ title: baseTitle, text: singleHeader + lines.join('\n') }];
    }

    const groups = [];
    let current = [];
    let currentWords = reservedHeaderWords;

    for (const line of lines) {
      const lineWords = this._countWords(line);
      if (currentWords + lineWords > limit && current.length > 0) {
        groups.push(current);
        current = [];
        currentWords = reservedHeaderWords;
      }
      current.push(line);
      currentWords += lineWords;
    }
    if (current.length > 0) {
      groups.push(current);
    }

    if (groups.length === 1) {
      return [{ title: baseTitle, text: singleHeader + groups[0].join('\n') }];
    }

    return groups.map((group, idx) => {
      const partHeader = this._buildHeader(`${baseTitle} (Part ${idx + 1}/${groups.length})`, url, channel);
      return {
        title: `${baseTitle} (Part ${idx + 1})`,
        text: partHeader + group.join('\n')
      };
    });
  },

  // Probe the open YouTube tab for video access metadata (isPrivate, isUnlisted, isCrawlable)
  async getVideoAccessInfo(tabId, expectedVideoId) {
    if (!tabId || !expectedVideoId || typeof chrome === 'undefined' || !chrome.scripting) {
      return null;
    }
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: targetVideoId => {
          const shortsMatch = window.location.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
          const liveMatch = window.location.pathname.match(/^\/live\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
          const urlVideoId = shortsMatch
            ? shortsMatch[1]
            : liveMatch
              ? liveMatch[1]
              : (new URLSearchParams(window.location.search).get('v') || '');
          const matchesTab = Boolean(urlVideoId && urlVideoId === targetVideoId);
          if (!matchesTab) {
            return { videoId: urlVideoId, matchesTab: false };
          }

          const candidates = [];
          for (const playerId of ['movie_player', 'shorts-player']) {
            try {
              const playerEl = document.getElementById(playerId);
              if (playerEl && typeof playerEl.getPlayerResponse === 'function') {
                candidates.push(playerEl.getPlayerResponse());
              }
            } catch (_) {}
          }
          const watchFlexy = document.querySelector('ytd-watch-flexy');
          const pageData = watchFlexy?.data || watchFlexy?.__data || null;
          if (pageData?.playerResponse) candidates.push(pageData.playerResponse);
          if (window.ytInitialPlayerResponse) candidates.push(window.ytInitialPlayerResponse);

          const pr = candidates.find(c => c?.videoDetails?.videoId === targetVideoId) || {};
          const vd = pr?.videoDetails || {};
          const mf = pr?.microformat?.playerMicroformatRenderer || {};

          return {
            videoId: targetVideoId,
            title: vd.title || document.title.replace(/\s*-\s*YouTube\s*$/, '').trim() || '',
            channel: vd.author || '',
            isPrivate: vd.isPrivate === true,
            isUnlisted: mf.isUnlisted === true,
            isCrawlable: vd.isCrawlable !== false,
            matchesTab: true
          };
        },
        args: [expectedVideoId]
      });
      return results?.[0]?.result || null;
    } catch (e) {
      return null;
    }
  },

  // Extract visible transcript segments from YouTube's transcript / "In this video" side panel
  // Locale-independent: triggers YouTube's own description transcript button and reads ONLY
  // currently expanded transcript panels (avoiding stale hidden DOM from prior SPA videos)
  async extractTranscriptFromTab(tabId, expectedVideoId, { timeoutMs = this.DEFAULT_EXTRACT_TIMEOUT_MS } = {}) {
    if (!tabId || !expectedVideoId || typeof chrome === 'undefined' || !chrome.scripting) {
      return { videoId: expectedVideoId || '', title: '', channel: '', segments: [], error: 'NO_TAB' };
    }

    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: async (targetVideoId, maxWaitMs) => {
          const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

          const getUrlVideoId = () => {
            const shortsMatch = window.location.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
            if (shortsMatch) return shortsMatch[1];
            const liveMatch = window.location.pathname.match(/^\/live\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
            if (liveMatch) return liveMatch[1];
            return new URLSearchParams(window.location.search).get('v') || '';
          };

          if (getUrlVideoId() !== targetVideoId) {
            return { videoId: targetVideoId, title: '', channel: '', segments: [], error: 'VIDEO_MISMATCH' };
          }

          const candidates = [];
          for (const playerId of ['movie_player', 'shorts-player']) {
            try {
              const playerEl = document.getElementById(playerId);
              if (playerEl && typeof playerEl.getPlayerResponse === 'function') {
                candidates.push(playerEl.getPlayerResponse());
              }
            } catch (_) {}
          }
          const watchFlexy = document.querySelector('ytd-watch-flexy');
          const pageData = watchFlexy?.data || watchFlexy?.__data || null;
          if (pageData?.playerResponse) candidates.push(pageData.playerResponse);
          if (window.ytInitialPlayerResponse) candidates.push(window.ytInitialPlayerResponse);

          const pr = candidates.find(c => c?.videoDetails?.videoId === targetVideoId) || {};
          const vd = pr?.videoDetails || {};
          const title = vd.title || document.title.replace(/\s*-\s*YouTube\s*$/, '').trim() || '';
          const channel = vd.author || '';

          const isTranscriptPanel = panel => {
            if (!panel) return false;
            const targetId = panel.getAttribute('target-id') || '';
            if (
              targetId === 'engagement-panel-searchable-transcript' ||
              targetId === 'engagement-panel-timeline-view-consolidated' ||
              targetId === 'PAmodern_transcript_view'
            ) {
              return true;
            }
            const pData = panel.data || panel.__data || null;
            const tag =
              (typeof pData?.panelIdentifier === 'string'
                ? pData.panelIdentifier
                : pData?.panelIdentifier?.tag) ||
              pData?.identifier?.tag ||
              '';
            if (
              tag === 'engagement-panel-searchable-transcript' ||
              tag === 'engagement-panel-timeline-view-consolidated' ||
              tag === 'PAmodern_transcript_view'
            ) {
              return true;
            }
            return Boolean(
              panel.querySelector('transcript-segment-view-model, ytd-transcript-segment-renderer')
            );
          };

          const isPanelExpanded = panel => {
            if (!panel) return false;
            const vis = panel.getAttribute('visibility');
            if (vis !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') return false;
            if (panel.hidden || panel.getAttribute('aria-hidden') === 'true') return false;
            return true;
          };

          const getPanelBoundVideoId = panel => {
            if (!panel) return null;
            const pData = panel.data || panel.__data || null;
            return (
              pData?.videoId ||
              pData?.currentVideoId ||
              pData?.content?.transcriptRenderer?.videoId ||
              null
            );
          };

          const panelHasConfirmedVideoId = panel => {
            const boundVideoId = getPanelBoundVideoId(panel);
            return Boolean(boundVideoId && boundVideoId === targetVideoId);
          };

          const panelMatchesTargetVideo = (panel, { requireBoundVideoId = false } = {}) => {
            if (!panel) return false;
            const boundVideoId = getPanelBoundVideoId(panel);
            if (requireBoundVideoId && boundVideoId !== targetVideoId) return false;
            if (boundVideoId && boundVideoId !== targetVideoId) return false;
            const flexyVideoId = pageData?.playerResponse?.videoDetails?.videoId || null;
            if (flexyVideoId && flexyVideoId !== targetVideoId) return false;
            return true;
          };

          const getAllTranscriptPanels = () =>
            Array.from(document.querySelectorAll('ytd-engagement-panel-section-list-renderer')).filter(
              isTranscriptPanel
            );

          const getExpandedTranscriptPanels = () =>
            getAllTranscriptPanels().filter(isPanelExpanded);

          const extractRawPanelSegments = (panel, { allowHidden = false } = {}) => {
            if (!panel || (!allowHidden && !isPanelExpanded(panel))) return [];

            const modern = panel.querySelectorAll('transcript-segment-view-model');
            if (modern.length > 0) {
              const items = [];
              modern.forEach(el => {
                const ts = el.querySelector('.ytwTranscriptSegmentViewModelTimestamp')?.textContent?.trim() || '';
                const txtEl =
                  el.querySelector('span.ytAttributedStringHost') ||
                  el.querySelector('[role="text"]');
                const text = txtEl ? txtEl.textContent?.trim() || '' : '';
                if (text) items.push({ timestamp: ts, text });
              });
              if (items.length > 0) return items;
            }

            const legacy = panel.querySelectorAll('ytd-transcript-segment-renderer');
            if (legacy.length > 0) {
              const items = [];
              legacy.forEach(el => {
                const ts = el.querySelector('.segment-timestamp')?.textContent?.trim() || '';
                const text = el.querySelector('.segment-text')?.textContent?.trim() || '';
                if (text) items.push({ timestamp: ts, text });
              });
              if (items.length > 0) return items;
            }

            return [];
          };

          const serializeSegments = items => items.map(i => `${i.timestamp}|${i.text}`).join('\n');

          const readSegmentsFromPanel = (panel, options = {}) => {
            if (!panelMatchesTargetVideo(panel, options)) return [];
            return extractRawPanelSegments(panel);
          };

          // Fast path: ONLY if a transcript panel is ALREADY expanded AND explicitly bound to targetVideoId
          for (const panel of getExpandedTranscriptPanels()) {
            const items = readSegmentsFromPanel(panel, { requireBoundVideoId: true });
            if (items.length > 0) {
              return { videoId: targetVideoId, title, channel, segments: items };
            }
          }

          // Snapshot pre-click UI state and non-empty text across ALL transcript panels (both hidden and expanded)
          const previouslyExpandedTranscriptPanels = new Set(getExpandedTranscriptPanels());
          const staleTexts = new Set();
          for (const panel of getAllTranscriptPanels()) {
            const raw = extractRawPanelSegments(panel, { allowHidden: true });
            if (raw.length > 0) {
              staleTexts.add(serializeSegments(raw));
            }
          }
          const panelsOpenedByUs = new Set();
          let openedByUs = false;

          const readFreshExpandedSegments = () => {
            for (const panel of getExpandedTranscriptPanels()) {
              if (!previouslyExpandedTranscriptPanels.has(panel)) {
                panelsOpenedByUs.add(panel);
              }
              const items = readSegmentsFromPanel(panel);
              if (items.length === 0) continue;
              if (panelHasConfirmedVideoId(panel) || !staleTexts.has(serializeSegments(items))) {
                return items;
              }
            }
            return [];
          };

          try {
            // Expand video description so the locale-independent transcript section button is interactive
            const expandBtn = document.querySelector(
              'ytd-text-inline-expander #expand, #description-inline-expander #expand, #expand'
            );
            if (expandBtn && typeof expandBtn.click === 'function') {
              expandBtn.click();
              await sleep(450);
            }

            const transcriptBtn =
              document.querySelector('ytd-video-description-transcript-section-renderer button') ||
              document.querySelector('ytd-video-description-transcript-section-renderer tp-yt-paper-button');

            if (!transcriptBtn) {
              return { videoId: targetVideoId, title, channel, segments: [], error: 'NO_TRANSCRIPT' };
            }

            openedByUs = true;
            transcriptBtn.click();

            const deadline = Date.now() + Math.max(1500, Number(maxWaitMs) || 7000);
            let segments = [];
            let lastCount = 0;
            let stablePolls = 0;

            while (Date.now() < deadline) {
              await sleep(250);
              if (getUrlVideoId() !== targetVideoId) {
                return { videoId: targetVideoId, title, channel, segments: [], error: 'VIDEO_MISMATCH' };
              }
              const current = readFreshExpandedSegments();
              if (current.length > 0) {
                segments = current;
                if (current.length === lastCount) {
                  stablePolls += 1;
                  if (stablePolls >= 2) break;
                } else {
                  lastCount = current.length;
                  stablePolls = 0;
                }
              }
            }

            if (segments.length === 0) {
              return { videoId: targetVideoId, title, channel, segments: [], error: 'NO_TRANSCRIPT' };
            }

            return { videoId: targetVideoId, title, channel, segments };
          } finally {
            // Restore UI cleanliness: close ONLY a panel WE opened and ONLY while still on targetVideoId
            if (openedByUs && getUrlVideoId() === targetVideoId) {
              try {
                for (const panel of getExpandedTranscriptPanels()) {
                  if (panelsOpenedByUs.has(panel) || !previouslyExpandedTranscriptPanels.has(panel)) {
                    const closeBtn = panel.querySelector(
                      '#visibility-button button, ytd-engagement-panel-title-header-renderer #visibility-button button, button.yt-icon-button'
                    );
                    if (closeBtn && typeof closeBtn.click === 'function') {
                      closeBtn.click();
                    }
                  }
                }
              } catch (e) {
                // Non-fatal UI restore failure
              }
            }
          }
        },
        args: [expectedVideoId, timeoutMs]
      });

      return (
        results?.[0]?.result || {
          videoId: expectedVideoId,
          title: '',
          channel: '',
          segments: [],
          error: 'NO_TRANSCRIPT'
        }
      );
    } catch (e) {
      return {
        videoId: expectedVideoId,
        title: '',
        channel: '',
        segments: [],
        error: e?.message || 'EXTRACT_ERROR'
      };
    }
  }
};

if (typeof globalThis !== 'undefined') globalThis.YouTubeTranscript = YouTubeTranscript;
if (typeof module !== 'undefined' && module.exports) module.exports = YouTubeTranscript;
