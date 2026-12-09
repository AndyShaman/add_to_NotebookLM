const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const NotebookLMRPC = require('../lib/notebooklm-rpc.js');

function wrapBatchExecute(rpcId, innerData) {
  const frame = JSON.stringify([['wrb.fr', rpcId, JSON.stringify(innerData), null, null, null, 'generic']]);
  return `)]}'\n\n${frame.length}\n${frame}\n`;
}

function makeCitationEntry(chunkId, sourceId, excerptText) {
  return [
    [chunkId],
    [
      null,
      null,
      0.95,
      [[null, 0, excerptText.length]],
      [[[[0, excerptText.length, [[[0, excerptText.length, [excerptText]]]]]]]],
      [[[sourceId]]]
    ]
  ];
}

describe('NotebookLMRPC', () => {
  describe('resolveSelectedAccountIndex', () => {
    it('preserves explicit 0 without falling back to legacy selected_account', () => {
      assert.equal(NotebookLMRPC.resolveSelectedAccountIndex({ selectedAccount: 0, selected_account: 2 }), 0);
    });

    it('falls back to legacy selected_account when selectedAccount is nullish', () => {
      assert.equal(NotebookLMRPC.resolveSelectedAccountIndex({ selectedAccount: undefined, selected_account: 2 }), 2);
      assert.equal(NotebookLMRPC.resolveSelectedAccountIndex({ selectedAccount: null, selected_account: 1 }), 1);
    });

    it('defaults to 0 when storage is empty and keeps explicit positive values', () => {
      assert.equal(NotebookLMRPC.resolveSelectedAccountIndex({}), 0);
      assert.equal(NotebookLMRPC.resolveSelectedAccountIndex({ selectedAccount: 3, selected_account: 1 }), 3);
    });
  });

  describe('parseNotebookDetails', () => {
    it('parses all v1.4 source types including YouTube meta[5], Sheets meta[9], and gemini_chat', () => {
      const sourcesRaw = [
        [['s1'], 'Doc Source', [['doc-id-1', 'rev', 16], null, null, null, 1], [null, 2]],
        [['s2'], 'Slides Source', [['slide-id-2'], null, null, null, 2], [null, 2]],
        [['s3'], 'PDF Source', [null, null, null, null, 3, null, null, null], [null, 2]],
        [['s4'], 'Pasted Text', [null, null, null, null, 4], [null, 2]],
        [['s5'], 'Web Page', [null, null, null, null, 5, null, null, ['https://example.com/']], [null, 2]],
        [['s8'], 'Generated Text', [null, null, null, null, 8], [null, 2]],
        [
          ['s9'],
          'YouTube Video',
          [null, null, null, null, 9, ['https://www.youtube.com/watch?v=p2ODNFUvwi4', 'p2ODNFUvwi4', 'Channel'], null, null],
          [null, 2]
        ],
        [
          ['s14'],
          'Google Sheet',
          [null, null, null, null, 14, null, null, null, null, ['sheet-id-14', 13, 'application/vnd.google-apps.spreadsheet', '']],
          [null, 2]
        ],
        [['s18'], 'Gemini Chat Source', [null, null, null, null, 18], [null, 2]]
      ];

      const responseText = wrapBatchExecute('rLM1Ne', [['Test Notebook', sourcesRaw, 'nb-uuid-1']]);
      const details = NotebookLMRPC.parseNotebookDetails(responseText);

      assert.equal(details.id, 'nb-uuid-1');
      assert.equal(details.title, 'Test Notebook');
      assert.equal(details.sources.length, 9);

      const byId = Object.fromEntries(details.sources.map(s => [s.id, s]));

      assert.deepEqual(
        {
          type: byId.s1.type,
          typeCode: byId.s1.typeCode,
          driveDocId: byId.s1.driveDocId,
          driveMimeType: byId.s1.driveMimeType,
          canSync: byId.s1.canSync
        },
        {
          type: 'google_docs',
          typeCode: 1,
          driveDocId: 'doc-id-1',
          driveMimeType: 'application/vnd.google-apps.document',
          canSync: true
        }
      );

      assert.deepEqual(
        {
          type: byId.s2.type,
          typeCode: byId.s2.typeCode,
          driveDocId: byId.s2.driveDocId,
          driveMimeType: byId.s2.driveMimeType,
          canSync: byId.s2.canSync
        },
        {
          type: 'google_slides',
          typeCode: 2,
          driveDocId: 'slide-id-2',
          driveMimeType: 'application/vnd.google-apps.presentation',
          canSync: true
        }
      );

      assert.deepEqual(
        {
          type: byId.s3.type,
          typeCode: byId.s3.typeCode,
          url: byId.s3.url,
          driveDocId: byId.s3.driveDocId,
          canSync: byId.s3.canSync
        },
        {
          type: 'pdf',
          typeCode: 3,
          url: null,
          driveDocId: null,
          canSync: false
        }
      );

      assert.equal(byId.s4.type, 'pasted_text');
      assert.equal(byId.s4.typeCode, 4);
      assert.equal(byId.s4.canSync, false);

      assert.equal(byId.s5.type, 'web_page');
      assert.equal(byId.s5.typeCode, 5);
      assert.equal(byId.s5.url, 'https://example.com/');

      assert.equal(byId.s8.type, 'generated_text');
      assert.equal(byId.s8.typeCode, 8);

      assert.equal(byId.s9.type, 'youtube');
      assert.equal(byId.s9.typeCode, 9);
      assert.equal(byId.s9.url, 'https://www.youtube.com/watch?v=p2ODNFUvwi4');

      assert.deepEqual(
        {
          type: byId.s14.type,
          typeCode: byId.s14.typeCode,
          driveDocId: byId.s14.driveDocId,
          driveMimeType: byId.s14.driveMimeType,
          canSync: byId.s14.canSync
        },
        {
          type: 'google_sheets',
          typeCode: 14,
          driveDocId: 'sheet-id-14',
          driveMimeType: 'application/vnd.google-apps.spreadsheet',
          canSync: true
        }
      );

      assert.equal(byId.s18.type, 'gemini_chat');
      assert.equal(byId.s18.typeCode, 18);
    });
  });

  describe('extractSourceTextFromHizoJc', () => {
    it('extracts clean text from nested offset blocks and strips styles and lh3 image URLs', () => {
      const innerData = [
        [['src-1'], 'Title', []],
        null,
        null,
        [
          [
            [[0, 6, [[[0, 6, ['Tab 1\n']]]]], [6, 20, [[[6, 12, ['Hello ', [true]]], [12, 20, ['world!\n']]]]]],
            [[20, 21, [[[20, 21, ['https://lh3.googleusercontent.com/fake-img-token']]]]]]
          ]
        ]
      ];
      const responseText = wrapBatchExecute('hizoJc', innerData);
      const result = NotebookLMRPC.extractSourceTextFromHizoJc(responseText);

      assert.deepEqual(result, {
        id: 'src-1',
        title: 'Title',
        text: 'Tab 1\nHello world!'
      });
    });

    it('returns empty structure without throwing on empty or malformed input', () => {
      assert.deepEqual(NotebookLMRPC.extractSourceTextFromHizoJc(''), { id: null, title: '', text: '' });
      assert.deepEqual(NotebookLMRPC.extractSourceTextFromHizoJc('not-valid-json'), { id: null, title: '', text: '' });
      assert.deepEqual(NotebookLMRPC.extractSourceTextFromHizoJc(null), { id: null, title: '', text: '' });
    });
  });

  describe('buildDriveSourcePayload & buildDriveAddRpcParams', () => {
    it('builds exact verified izAoDd Drive descriptor and RPC params', () => {
      const payload = NotebookLMRPC.buildDriveSourcePayload(
        'doc-123',
        'application/vnd.google-apps.document',
        'My Doc'
      );
      assert.deepEqual(payload, [
        [['doc-123', 'application/vnd.google-apps.document', 1, 'My Doc'], null, null, null, null, null, null, null, null, null, 1]
      ]);

      const params = NotebookLMRPC.buildDriveAddRpcParams(
        'nb-999',
        'doc-123',
        'application/vnd.google-apps.document',
        'My Doc'
      );
      assert.deepEqual(params, [
        [[['doc-123', 'application/vnd.google-apps.document', 1, 'My Doc'], null, null, null, null, null, null, null, null, null, 1]],
        'nb-999',
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]]
      ]);
    });
  });

  describe('buildCopySourcePlan', () => {
    it('classifies mixed source types and counts text_fallback and unsupported items', () => {
      const sources = [
        { id: '1', type: 'web_page', url: 'https://example.com' },
        { id: '2', type: 'youtube', url: 'https://www.youtube.com/watch?v=abc12345678' },
        { id: '3', type: 'google_docs', driveDocId: 'd1', driveMimeType: 'application/vnd.google-apps.document' },
        { id: '4', type: 'google_slides', driveDocId: 'd2', driveMimeType: 'application/vnd.google-apps.presentation' },
        { id: '5', type: 'google_sheets', driveDocId: 'd3', driveMimeType: 'application/vnd.google-apps.spreadsheet' },
        { id: '6', type: 'pasted_text' },
        { id: '7', type: 'generated_text' },
        { id: '8', type: 'gemini_chat' },
        { id: '9', type: 'pdf' },
        { id: '10', type: 'uploaded_file' },
        { id: '11', type: 'image' }
      ];

      const plan = NotebookLMRPC.buildCopySourcePlan(sources);
      assert.equal(plan.textFallbackCount, 2);
      assert.equal(plan.unsupportedCount, 1);

      const strategies = plan.items.map(item => item.strategy);
      assert.deepEqual(strategies, [
        'url',
        'youtube',
        'drive',
        'drive',
        'drive',
        'text',
        'text',
        'text',
        'text_fallback',
        'text_fallback',
        'unsupported'
      ]);
    });
  });

  describe('parseConversationList', () => {
    it('parses hPTbtc conversation list response', () => {
      const responseText = wrapBatchExecute('hPTbtc', [
        [['conv-uuid-1', [1770184209, 0], [1770399815, 0]]]
      ]);

      const list = NotebookLMRPC.parseConversationList(responseText);
      assert.deepEqual(list, [
        { id: 'conv-uuid-1', createdAt: 1770184209, updatedAt: 1770399815 }
      ]);
    });
  });

  describe('parseConversationHistory', () => {
    it('reverses reverse-chronological turns into chronological order and resolves citations', () => {
      const sourcesById = {
        'src-a': { id: 'src-a', title: 'Source A', url: 'https://a.test' },
        'src-b': { id: 'src-b', title: 'Source B', url: 'https://b.test' }
      };

      const m4_3_turn1 = [
        makeCitationEntry('chk-1', 'src-a', 'Quoted snippet A'),
        makeCitationEntry('chk-2', 'src-b', 'Quoted snippet B')
      ];

      // Google khqZz returns newest turns first; user & assistant may share the exact same unix timestamp
      const turnsNewestFirst = [
        ['t-model-2', [1770184300, 0], 2, null, [['Second answer.', null, ['conv-1', 't-model-2', 1], null, [[], null, null, [], 1]]]],
        ['t-user-2', [1770184300, 0], 1, 'Second question?'],
        ['t-model-1', [1770184200, 0], 2, null, [['Answer text [1] and [2].', null, ['conv-1', 't-model-1', 1], null, [[], null, null, m4_3_turn1, 1]]]],
        ['t-user-1', [1770184200, 0], 1, 'First question?']
      ];

      const responseText = wrapBatchExecute('khqZz', [turnsNewestFirst]);
      const history = NotebookLMRPC.parseConversationHistory(responseText, sourcesById);

      assert.equal(history.length, 4);
      assert.deepEqual(
        history.map(t => ({ id: t.id, role: t.role })),
        [
          { id: 't-user-1', role: 'user' },
          { id: 't-model-1', role: 'assistant' },
          { id: 't-user-2', role: 'user' },
          { id: 't-model-2', role: 'assistant' }
        ]
      );

      assert.equal(history[0].text, 'First question?');
      assert.deepEqual(history[1], {
        id: 't-model-1',
        timestamp: 1770184200,
        role: 'assistant',
        text: 'Answer text [1] and [2].',
        citations: [
          {
            index: 1,
            sourceId: 'src-a',
            sourceTitle: 'Source A',
            sourceUrl: 'https://a.test',
            excerpt: 'Quoted snippet A'
          },
          {
            index: 2,
            sourceId: 'src-b',
            sourceTitle: 'Source B',
            sourceUrl: 'https://b.test',
            excerpt: 'Quoted snippet B'
          }
        ]
      });
    });
  });

  describe('buildAskRequest & parseAskStreamResponse', () => {
    it('builds the exact Ask RPC params array', () => {
      const req = NotebookLMRPC.buildAskRequest(
        'nb-1',
        ['src-a', 'src-b'],
        'Explain this',
        'conv-1',
        null
      );
      assert.deepEqual(req, [
        [[['src-a']], [['src-b']]],
        'Explain this',
        null,
        [2, null, [1], [1]],
        'conv-1',
        null,
        null,
        'nb-1',
        1
      ]);
    });

    it('extracts the final complete answer, ignoring thinking traces and partial chunks', () => {
      const sourcesById = {
        'src-a': { id: 'src-a', title: 'Source A', url: 'https://a.test' }
      };

      const thinkingInner = [
        ['Thinking trace that must not win', null, ['conv-1', 'turn-0', 1], null, [[], null, null, null, 2]],
        null,
        null,
        null,
        false
      ];
      const partialInner = [
        ['Partial answer', null, ['conv-1', 'turn-1', 1], null, [[], null, null, null, 1]],
        null,
        null,
        null,
        false
      ];
      const finalInner = [
        [
          'Complete final Markdown answer [1].',
          null,
          ['conv-1', 'turn-1', 1],
          null,
          [[], null, null, [makeCitationEntry('chk-1', 'src-a', 'Final quote')], 1]
        ],
        null,
        [['Follow-up 1?', 'Follow-up 2?']],
        null,
        true
      ];

      const streamText =
        wrapBatchExecute(null, thinkingInner) +
        wrapBatchExecute(null, partialInner) +
        wrapBatchExecute(null, finalInner);

      const result = NotebookLMRPC.parseAskStreamResponse(streamText, sourcesById);
      assert.equal(result.text, 'Complete final Markdown answer [1].');
      assert.equal(result.conversationId, 'conv-1');
      assert.equal(result.turnId, 'turn-1');
      assert.deepEqual(result.suggestions, ['Follow-up 1?', 'Follow-up 2?']);
      assert.deepEqual(result.citations, [
        {
          index: 1,
          sourceId: 'src-a',
          sourceTitle: 'Source A',
          sourceUrl: 'https://a.test',
          excerpt: 'Final quote'
        }
      ]);
    });
  });

  describe('detectYouTubePage', () => {
    it('recognizes Shorts, watch, playlist, channel, and rejects unsupported hosts', () => {
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/shorts/abc12345678'), {
        type: 'video',
        isShorts: true,
        videoId: 'abc12345678'
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/shorts/abc12345678?feature=share'), {
        type: 'video',
        isShorts: true,
        videoId: 'abc12345678'
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/watch?v=abc12345678'), {
        type: 'video',
        isShorts: false,
        videoId: 'abc12345678'
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/watch?v=abc12345678&list=PL123'), {
        type: 'playlist_video',
        isShorts: false,
        videoId: 'abc12345678'
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/playlist?list=PL123'), {
        type: 'playlist',
        isShorts: false,
        videoId: null
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/@channel/videos'), {
        type: 'channel',
        isShorts: false,
        videoId: null
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://m.youtube.com/shorts/abc12345678'), {
        type: 'video',
        isShorts: true,
        videoId: 'abc12345678'
      });
      assert.equal(NotebookLMRPC.detectYouTubePage('https://example.com/shorts/abc12345678'), null);
    });
  });
});
