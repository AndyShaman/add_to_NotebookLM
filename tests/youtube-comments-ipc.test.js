const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const API_SOURCE = fs.readFileSync(path.join(ROOT, 'lib/youtube-comments-api.js'), 'utf8');

function loadYouTubeCommentsAPI(executeScriptImpl) {
  const context = {
    chrome: {
      scripting: {
        executeScript: executeScriptImpl
      }
    },
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams
  };
  vm.createContext(context);
  vm.runInContext(`${API_SOURCE}\nthis.YouTubeCommentsAPI = YouTubeCommentsAPI;`, context);
  return context.YouTubeCommentsAPI;
}

// Simulate Chrome MAIN-world executeScript: serialize func without outer closures
// and run it inside an isolated VM context with only window and fetch.
function createMainWorldExecuteScript(fetchImpl, onIpcReturn) {
  return async ({ target, world, func, args }) => {
    assert.equal(world, 'MAIN');
    assert.ok(target && typeof target.tabId === 'number');

    const mainWorldContext = {
      window: { location: { origin: 'https://www.youtube.com' } },
      fetch: fetchImpl,
      Set,
      Math,
      String,
      Number,
      Boolean,
      Array,
      Object,
      JSON,
      parseInt,
      parseFloat
    };
    vm.createContext(mainWorldContext);
    const serialized = `(${func.toString()})`;
    const isolatedFn = vm.runInContext(serialized, mainWorldContext);
    const rawReturn = await isolatedFn(...args);

    // Simulate structured-clone / JSON IPC boundary
    const ipcPayload = JSON.parse(JSON.stringify(rawReturn));
    if (onIpcReturn) onIpcReturn(ipcPayload);
    return [{ result: ipcPayload }];
  };
}

function buildComprehensiveInnerTubeFixture() {
  return {
    responseContext: {
      serviceTrackingParams: [
        { service: 'GFEEDBACK', params: [{ key: 'logged_in', value: '1' }] },
        { service: 'CSI', params: [{ key: 'c', value: 'WEB' }] }
      ],
      mainAppWebResponseContext: { loggedOut: false, trackingParam: 'x'.repeat(256) }
    },
    trackingParams: 'CAEQl98BIhMI' + 'A'.repeat(120),
    frameworkUpdates: {
      entityBatchUpdate: {
        mutations: [
          {
            entityKey: 'comment-entity-1',
            type: 'ENTITY_MUTATION_TYPE_REPLACE',
            payload: {
              commentEntityPayload: {
                key: 'comment-entity-1',
                properties: {
                  commentId: 'UgxTopEntity1',
                  content: { content: 'Modern entity top-level comment' },
                  publishedTime: '2 days ago',
                  replyLevel: 0
                },
                author: {
                  channelId: 'UC111',
                  displayName: '@AliceEntity',
                  avatarThumbnailUrl: 'https://yt3.ggpht.com/avatar-alice-' + 'z'.repeat(100)
                },
                toolbar: {
                  likeCountNotliked: '1.2K',
                  likeCountLiked: '1.2K',
                  replyCount: '5'
                },
                loggingDirectives: { trackingParams: 'T'.repeat(120) }
              }
            }
          },
          // Duplicate commentId should be deduplicated
          {
            entityKey: 'comment-entity-1-dup',
            payload: {
              commentEntityPayload: {
                properties: {
                  commentId: 'UgxTopEntity1',
                  content: { content: 'Duplicate should be ignored' },
                  publishedTime: '2 days ago'
                },
                author: { displayName: '@Duplicate' },
                toolbar: { likeCountNotliked: '999' }
              }
            }
          },
          // Reply via entity payload (dot in commentId) with likeCountLiked fallback & Cyrillic М
          {
            entityKey: 'comment-entity-reply-1',
            payload: {
              commentEntityPayload: {
                properties: {
                  commentId: 'UgxTopEntity1.ReplyA',
                  content: { content: 'Reply with Cyrillic thousand suffix' },
                  publishedTime: '1 day ago'
                },
                author: { displayName: '@BobCyrillic' },
                toolbar: {
                  likeCountNotliked: '',
                  likeCountLiked: '1,5 М'
                }
              }
            }
          },
          // Entity with M (millions) like count
          {
            entityKey: 'comment-entity-2',
            payload: {
              commentEntityPayload: {
                properties: {
                  commentId: 'UgxTopEntity2',
                  content: { content: 'Viral comment' },
                  publishedTime: '3 weeks ago'
                },
                author: { displayName: '@ViralUser' },
                toolbar: {
                  likeCountNotliked: '2.3M'
                }
              }
            }
          },
          // Non-comment mutation should be skipped
          {
            entityKey: 'toolbar-state-1',
            payload: {
              engagementToolbarStateEntityPayload: { likeState: 'TOOLBAR_LIKE_STATE_INDIFFERENT' }
            }
          },
          // Missing commentId should be skipped
          {
            entityKey: 'comment-entity-empty',
            payload: {
              commentEntityPayload: {
                properties: { content: { content: 'No ID' } },
                author: { displayName: '@Ghost' }
              }
            }
          }
        ]
      }
    },
    onResponseReceivedEndpoints: [
      {
        reloadContinuationItemsCommand: {
          targetId: 'comments-section',
          continuationItems: [
            // Legacy commentThreadRenderer with commentRenderer, viewReplies (runs), contents + subThreads
            {
              commentThreadRenderer: {
                comment: {
                  commentRenderer: {
                    commentId: 'UgxLegacyThread1',
                    authorText: { simpleText: '@LegacyAuthor' },
                    contentText: {
                      runs: [
                        { text: 'Hello ' },
                        { text: 'world!' }
                      ]
                    },
                    voteCount: { simpleText: '42' },
                    publishedTimeText: { runs: [{ text: '5 hours ago' }] },
                    replyCount: 1,
                    authorThumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/legacy', width: 88, height: 88 }] },
                    actionMenu: { menuRenderer: { items: [{ a: 1 }, { b: 2 }] } }
                  }
                },
                replies: {
                  commentRepliesRenderer: {
                    viewReplies: {
                      buttonRenderer: {
                        text: { runs: [{ text: 'View ' }, { text: '1,234' }, { text: ' replies' }] }
                      }
                    },
                    contents: [
                      {
                        continuationItemRenderer: {
                          continuationEndpoint: {
                            continuationCommand: { token: 'REPLY_TOKEN_1' }
                          }
                        }
                      },
                      {
                        continuationItemRenderer: {
                          button: {
                            buttonRenderer: {
                              command: {
                                continuationCommand: { token: 'REPLY_TOKEN_BTN_2' }
                              }
                            }
                          }
                        }
                      }
                    ]
                  }
                }
              }
            },
            // Modern thread with commentViewModel (no legacy commentRenderer) and subThreads reply continuation
            {
              commentThreadRenderer: {
                commentViewModel: { commentId: 'UgxTopEntity1' },
                replies: {
                  commentRepliesRenderer: {
                    viewReplies: {
                      buttonRenderer: {
                        text: { simpleText: '12 replies' }
                      }
                    },
                    subThreads: [
                      {
                        continuationItemRenderer: {
                          continuationEndpoint: {
                            continuationCommand: { token: 'REPLY_TOKEN_SUBTHREAD_3' }
                          }
                        }
                      },
                      // Duplicate token should be deduplicated
                      {
                        continuationItemRenderer: {
                          continuationEndpoint: {
                            continuationCommand: { token: 'REPLY_TOKEN_1' }
                          }
                        }
                      }
                    ]
                  }
                }
              }
            },
            // Next-page continuation (both endpoint and button, with one duplicate)
            {
              continuationItemRenderer: {
                continuationEndpoint: {
                  continuationCommand: { token: 'NEXT_TOP_PAGE_1' }
                },
                button: {
                  buttonRenderer: {
                    command: {
                      continuationCommand: { token: 'NEXT_TOP_PAGE_BTN_2' }
                    }
                  }
                }
              }
            },
            {
              continuationItemRenderer: {
                continuationEndpoint: {
                  continuationCommand: { token: 'NEXT_TOP_PAGE_1' }
                }
              }
            }
          ]
        }
      },
      // Reply page endpoint with standalone commentRenderer and reply continuation
      {
        appendContinuationItemsAction: {
          targetId: 'comment-replies-item-UgxLegacyThread1',
          continuationItems: [
            {
              commentRenderer: {
                commentId: 'StandaloneReplyNoDot',
                authorText: { simpleText: '@StandaloneReplier' },
                contentText: { simpleText: 'Standalone reply in replies section' },
                voteCount: { simpleText: '3.5k' },
                publishedTimeText: { runs: [{ text: '2 hours ago' }] },
                replyCount: 0
              }
            },
            {
              continuationItemRenderer: {
                button: {
                  buttonRenderer: {
                    command: {
                      continuationCommand: { token: 'MORE_REPLIES_TOKEN_4' }
                    }
                  }
                }
              }
            }
          ]
        }
      }
    ]
  };
}

function buildHeavyPageFixture(commentCount = 20) {
  const mutations = [];
  const continuationItems = [];

  for (let i = 0; i < commentCount; i++) {
    const id = `UgxHeavyComment_${i}`;
    mutations.push({
      entityKey: `E_${id}`,
      type: 'ENTITY_MUTATION_TYPE_REPLACE',
      payload: {
        commentEntityPayload: {
          key: `E_${id}`,
          properties: {
            commentId: id,
            content: { content: `Comment body number ${i} with useful discussion text.` },
            publishedTime: `${i + 1} days ago`,
            replyLevel: 0,
            toolbarStateKey: `TSK_${id}`
          },
          author: {
            channelId: `UC_CHANNEL_${i}`,
            displayName: `@User${i}`,
            avatarThumbnailUrl: `https://yt3.ggpht.com/ytc/AIdro_${'x'.repeat(180)}_${i}`,
            isVerified: false,
            isCreator: false,
            channelCommand: {
              clickTrackingParams: 'C'.repeat(200),
              browseEndpoint: { browseId: `UC_CHANNEL_${i}`, canonicalBaseUrl: `/@User${i}` }
            }
          },
          toolbar: {
            likeCountNotliked: `${i * 10}`,
            likeCountLiked: `${i * 10 + 1}`,
            replyCount: `${i % 3}`,
            likeButtonA11y: `Like this comment along with ${i * 10} other people`,
            dislikeButtonA11y: 'Dislike this comment',
            heartActiveTooltip: 'Heart',
            engagementToolbar: { metadata: 'M'.repeat(400) }
          },
          avatar: {
            image: {
              sources: [
                { url: `https://yt3.ggpht.com/a1_${'y'.repeat(180)}`, width: 48, height: 48 },
                { url: `https://yt3.ggpht.com/a2_${'y'.repeat(180)}`, width: 88, height: 88 },
                { url: `https://yt3.ggpht.com/a3_${'y'.repeat(180)}`, width: 176, height: 176 }
              ]
            }
          },
          loggingDirectives: {
            trackingParams: 'L'.repeat(240),
            visibility: { types: '12' }
          }
        }
      }
    });

    continuationItems.push({
      commentThreadRenderer: {
        commentViewModel: {
          commentKey: `E_${id}`,
          toolbarStateKey: `TSK_${id}`,
          rendererContext: { loggingContext: { loggingDirectives: { trackingParams: 'R'.repeat(200) } } }
        },
        trackingParams: 'T'.repeat(200),
        actionMenu: { menuRenderer: { items: [{ text: 'Report', trackingParams: 'P'.repeat(200) }] } }
      }
    });
  }

  continuationItems.push({
    continuationItemRenderer: {
      continuationEndpoint: {
        clickTrackingParams: 'K'.repeat(200),
        continuationCommand: { token: 'NEXT_HEAVY_PAGE_TOKEN' }
      }
    }
  });

  return {
    responseContext: {
      serviceTrackingParams: Array.from({ length: 12 }, (_, idx) => ({
        service: `SVC_${idx}`,
        params: [{ key: 'payload', value: 'S'.repeat(300) }]
      })),
      mainAppWebResponseContext: { trackingParam: 'W'.repeat(400) }
    },
    trackingParams: 'G'.repeat(300),
    frameworkUpdates: { entityBatchUpdate: { mutations } },
    onResponseReceivedEndpoints: [
      {
        appendContinuationItemsAction: {
          targetId: 'comments-section',
          continuationItems
        }
      }
    ]
  };
}

describe('YouTubeCommentsAPI MAIN-world projection before IPC', () => {
  const ytConfig = {
    INNERTUBE_API_KEY: 'TEST_KEY',
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.20260101' } },
    tabId: 7
  };

  it('produces identical output to _parseInnerTubeResponse across entity, legacy, reply, localized like, and continuation cases', async () => {
    const fixture = buildComprehensiveInnerTubeFixture();

    const api = loadYouTubeCommentsAPI(
      createMainWorldExecuteScript(async (url, opts) => {
        assert.equal(url, 'https://www.youtube.com/youtubei/v1/next?key=TEST_KEY');
        assert.equal(opts.method, 'POST');
        assert.equal(opts.credentials, 'include');
        return {
          ok: true,
          status: 200,
          json: async () => fixture
        };
      })
    );

    const projectedFromMainWorld = await api._fetchCommentPage('CONT_TOKEN_0', ytConfig);
    const parsedFromRawFallback = structuredClone(api._parseInnerTubeResponse(fixture, 'top'));

    assert.deepEqual(projectedFromMainWorld, parsedFromRawFallback);

    // Verify specific edge cases explicitly
    const byId = new Map(projectedFromMainWorld.comments.map(c => [c.id, c]));
    assert.equal(projectedFromMainWorld.comments.length, 5);

    assert.deepEqual(byId.get('UgxTopEntity1'), {
      id: 'UgxTopEntity1',
      author: '@AliceEntity',
      text: 'Modern entity top-level comment',
      likeCount: 1200,
      publishedAt: '2 days ago',
      isReply: false,
      replyCount: 0
    });

    assert.deepEqual(byId.get('UgxTopEntity1.ReplyA'), {
      id: 'UgxTopEntity1.ReplyA',
      author: '@BobCyrillic',
      text: 'Reply with Cyrillic thousand suffix',
      likeCount: 1500,
      publishedAt: '1 day ago',
      isReply: true,
      replyCount: 0
    });

    assert.deepEqual(byId.get('UgxTopEntity2'), {
      id: 'UgxTopEntity2',
      author: '@ViralUser',
      text: 'Viral comment',
      likeCount: 2300000,
      publishedAt: '3 weeks ago',
      isReply: false,
      replyCount: 0
    });

    assert.deepEqual(byId.get('UgxLegacyThread1'), {
      id: 'UgxLegacyThread1',
      author: '@LegacyAuthor',
      text: 'Hello world!',
      likeCount: 42,
      publishedAt: '5 hours ago',
      isReply: false,
      replyCount: 1234
    });

    assert.deepEqual(byId.get('StandaloneReplyNoDot'), {
      id: 'StandaloneReplyNoDot',
      author: '@StandaloneReplier',
      text: 'Standalone reply in replies section',
      likeCount: 3500,
      publishedAt: '2 hours ago',
      isReply: true,
      replyCount: 0
    });

    assert.deepEqual(projectedFromMainWorld.continuations, [
      { token: 'REPLY_TOKEN_1', type: 'replies' },
      { token: 'REPLY_TOKEN_BTN_2', type: 'replies' },
      { token: 'REPLY_TOKEN_SUBTHREAD_3', type: 'replies' },
      { token: 'NEXT_TOP_PAGE_1', type: 'top' },
      { token: 'NEXT_TOP_PAGE_BTN_2', type: 'top' },
      { token: 'MORE_REPLIES_TOKEN_4', type: 'replies' }
    ]);
  });

  it('passes pre-parsed { comments, continuations } straight through _parseInnerTubeResponse without re-parsing', async () => {
    const fixture = buildComprehensiveInnerTubeFixture();
    const api = loadYouTubeCommentsAPI(
      createMainWorldExecuteScript(async () => ({
        ok: true,
        status: 200,
        json: async () => fixture
      }))
    );

    const projected = await api._fetchCommentPage('CONT_TOKEN_0', ytConfig);
    const passthrough = api._parseInnerTubeResponse(projected, 'top');

    assert.strictEqual(passthrough.comments, projected.comments);
    assert.strictEqual(passthrough.continuations, projected.continuations);
    assert.deepEqual(structuredClone(passthrough), structuredClone(api._parseInnerTubeResponse(fixture, 'top')));
  });

  it('dramatically reduces IPC serialized byte size and strips all raw InnerTube keys', async () => {
    const heavyFixture = buildHeavyPageFixture(20);
    const rawBytes = Buffer.byteLength(JSON.stringify(heavyFixture), 'utf8');

    let capturedIpcPayload = null;
    const api = loadYouTubeCommentsAPI(
      createMainWorldExecuteScript(
        async () => ({
          ok: true,
          status: 200,
          json: async () => heavyFixture
        }),
        (ipcPayload) => {
          capturedIpcPayload = ipcPayload;
        }
      )
    );

    const projected = await api._fetchCommentPage('HEAVY_TOKEN', ytConfig);
    const projectedJson = JSON.stringify(capturedIpcPayload);
    const projectedBytes = Buffer.byteLength(projectedJson, 'utf8');

    assert.equal(projected.comments.length, 20);
    assert.deepEqual(projected.continuations, [{ token: 'NEXT_HEAVY_PAGE_TOKEN', type: 'top' }]);

    // Assert dramatic payload reduction (>90% reduction on heavy InnerTube response)
    assert.ok(
      projectedBytes < rawBytes * 0.1,
      `Expected projected IPC bytes (${projectedBytes}) to be < 10% of raw bytes (${rawBytes})`
    );

    // Assert raw InnerTube keys never cross IPC
    const forbiddenKeys = [
      'responseContext',
      'frameworkUpdates',
      'onResponseReceivedEndpoints',
      'trackingParams',
      'avatarThumbnailUrl',
      'actionMenu',
      'engagementToolbar',
      'loggingDirectives'
    ];
    for (const key of forbiddenKeys) {
      assert.equal(
        projectedJson.includes(`"${key}"`),
        false,
        `Raw InnerTube key "${key}" must not cross IPC boundary`
      );
    }

    // Assert exact 7-field schema on every comment
    const expectedCommentKeys = ['author', 'id', 'isReply', 'likeCount', 'publishedAt', 'replyCount', 'text'];
    for (const comment of projected.comments) {
      assert.deepEqual(Object.keys(comment).sort(), expectedCommentKeys);
    }
  });

  it('preserves retry backoff for 429/500/503 and NETWORK_ERROR handling', async () => {
    let calls = 0;
    const statuses = [429, 503, 200];
    const api = loadYouTubeCommentsAPI(
      createMainWorldExecuteScript(async () => {
        const status = statuses[calls++];
        if (status === 200) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ frameworkUpdates: { entityBatchUpdate: { mutations: [] } } })
          };
        }
        return { ok: false, status };
      })
    );
    api._delay = async () => {};

    const result = await api._fetchCommentPage('RETRY_TOKEN', ytConfig);
    assert.equal(calls, 3);
    assert.deepEqual(result, { comments: [], continuations: [] });

    // Non-retryable 403 should fail immediately with NETWORK_ERROR
    const api403 = loadYouTubeCommentsAPI(
      createMainWorldExecuteScript(async () => ({ ok: false, status: 403 }))
    );
    api403._delay = async () => {};
    await assert.rejects(
      () => api403._fetchCommentPage('FORBIDDEN_TOKEN', ytConfig),
      (err) => err.code === 'NETWORK_ERROR' && /HTTP 403/.test(err.message)
    );
  });
});
