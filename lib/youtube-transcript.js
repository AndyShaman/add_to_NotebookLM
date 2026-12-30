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

  // Format normalized transcript segments into one or more NotebookLM text sources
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

    const headerLines = [`# ${baseTitle}`, ''];
    if (url) headerLines.push(`URL: ${url}`);
    if (channel) headerLines.push(`Channel: ${channel}`);
    headerLines.push('', '');
    const header = headerLines.join('\n');

    const lines = segments.map(seg => (seg.timestamp ? `[${seg.timestamp}] ${seg.text}` : seg.text));
    const limit = Math.max(50, Number(maxWordsPerPart) || this.MAX_WORDS_PER_PART);

    const groups = [];
    let current = [];
    let currentWords = this._countWords(header);

    for (const line of lines) {
      const lineWords = this._countWords(line);
      if (currentWords + lineWords > limit && current.length > 0) {
        groups.push(current);
        current = [];
        currentWords = 0;
      }
      current.push(line);
      currentWords += lineWords;
    }
    if (current.length > 0) {
      groups.push(current);
    }

    if (groups.length === 1) {
      return [{ title: baseTitle, text: header + groups[0].join('\n') }];
    }

    return groups.map((group, idx) => {
      const partHeaderLines = [
        `# ${baseTitle} (Part ${idx + 1}/${groups.length})`,
        ''
      ];
      if (url) partHeaderLines.push(`URL: ${url}`);
      if (channel) partHeaderLines.push(`Channel: ${channel}`);
      partHeaderLines.push('', '');
      return {
        title: `${baseTitle} (Part ${idx + 1})`,
        text: partHeaderLines.join('\n') + group.join('\n')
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
          const urlVideoId = shortsMatch
            ? shortsMatch[1]
            : (new URLSearchParams(window.location.search).get('v') || '');
          const matchesTab = Boolean(urlVideoId && urlVideoId === targetVideoId);
          if (!matchesTab) {
            return { videoId: urlVideoId, matchesTab: false };
          }

          const watchFlexy = document.querySelector('ytd-watch-flexy');
          const pageData = watchFlexy?.data || watchFlexy?.__data || null;
          const candidatePr =
            pageData?.playerResponse ||
            (window.ytInitialPlayerResponse?.videoDetails?.videoId === targetVideoId
              ? window.ytInitialPlayerResponse
              : null) ||
            {};
          const pr = candidatePr?.videoDetails?.videoId === targetVideoId ? candidatePr : {};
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
  // Locale-independent: triggers YouTube's own description transcript button and reads both
  // modern <transcript-segment-view-model> and legacy <ytd-transcript-segment-renderer> nodes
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
            return new URLSearchParams(window.location.search).get('v') || '';
          };

          if (getUrlVideoId() !== targetVideoId) {
            return { videoId: targetVideoId, title: '', channel: '', segments: [], error: 'VIDEO_MISMATCH' };
          }

          const watchFlexy = document.querySelector('ytd-watch-flexy');
          const pageData = watchFlexy?.data || watchFlexy?.__data || null;
          const candidatePr =
            pageData?.playerResponse ||
            (window.ytInitialPlayerResponse?.videoDetails?.videoId === targetVideoId
              ? window.ytInitialPlayerResponse
              : null) ||
            {};
          const pr = candidatePr?.videoDetails?.videoId === targetVideoId ? candidatePr : {};
          const vd = pr?.videoDetails || {};
          const title = vd.title || document.title.replace(/\s*-\s*YouTube\s*$/, '').trim() || '';
          const channel = vd.author || '';

          const readDomSegments = () => {
            const modern = document.querySelectorAll('transcript-segment-view-model');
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

            const legacy = document.querySelectorAll('ytd-transcript-segment-renderer');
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

          // Fast path: transcript panel is already open and populated
          const existing = readDomSegments();
          if (existing.length > 0) {
            return { videoId: targetVideoId, title, channel, segments: existing };
          }

          // Remember which engagement panels were already expanded before we touch the UI
          const getExpandedPanels = () =>
            Array.from(document.querySelectorAll('ytd-engagement-panel-section-list-renderer')).filter(
              p => p.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
            );
          const previouslyExpanded = new Set(getExpandedPanels());

          // Expand video description so the locale-independent transcript section button is interactive
          const expandBtn = document.querySelector('ytd-text-inline-expander #expand, #description-inline-expander #expand, #expand');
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
            const current = readDomSegments();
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

          // Restore UI cleanliness: close any engagement panel that WE opened
          try {
            const nowExpanded = getExpandedPanels();
            for (const panel of nowExpanded) {
              if (!previouslyExpanded.has(panel)) {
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

          if (segments.length === 0) {
            return { videoId: targetVideoId, title, channel, segments: [], error: 'NO_TRANSCRIPT' };
          }

          return { videoId: targetVideoId, title, channel, segments };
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
