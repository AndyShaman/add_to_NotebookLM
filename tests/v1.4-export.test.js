const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const NotebookLMExport = require('../lib/notebooklm-export.js');

function createMockNode({
  nodeType = 1,
  tagName = 'DIV',
  className = '',
  textContent = '',
  attrs = {},
  childNodes = []
} = {}) {
  return {
    nodeType,
    tagName,
    className,
    textContent,
    childNodes,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    }
  };
}

function createTextNode(text) {
  return {
    nodeType: 3,
    textContent: text,
    childNodes: []
  };
}

describe('NotebookLMExport', () => {
  const sampleSources = [
    { id: 'src-1', title: 'Architecture Guide', url: 'https://example.com/arch', type: 'web_page' },
    { id: 'src-2', title: 'Local Notes', url: null, type: 'pasted_text' }
  ];

  const sampleTurns = [
    {
      id: 'turn-1',
      timestamp: 1770184209,
      role: 'user',
      text: 'How does the sync work?'
    },
    {
      id: 'turn-2',
      timestamp: 1770184210,
      role: 'assistant',
      text: 'Sync runs via Drive [1] and local fallback [2].',
      citations: [
        {
          index: 1,
          sourceId: 'src-1',
          sourceTitle: 'Architecture Guide',
          sourceUrl: 'https://example.com/arch',
          excerpt: 'Drive sync keeps Google Docs up to date.'
        },
        {
          index: 2,
          sourceId: 'src-2',
          sourceTitle: 'Local Notes',
          sourceUrl: null,
          excerpt: 'Fallback extracts plain text.'
        }
      ]
    }
  ];

  describe('formatChatToMarkdown', () => {
    it('formats full chat with sources, turns, and citations in EN', () => {
      const md = NotebookLMExport.formatChatToMarkdown({
        title: 'My Research Notebook',
        notebookId: 'nb-123',
        exportedAt: '2026-12-09T12:00:00Z',
        sources: sampleSources,
        turns: sampleTurns,
        lang: 'en'
      });

      assert.match(md, /^# My Research Notebook/m);
      assert.match(md, /Sources/i);
      assert.match(md, /\[Architecture Guide\]\(https:\/\/example\.com\/arch\)/);
      assert.match(md, /Local Notes/);
      assert.match(md, /User/i);
      assert.match(md, /Gemini Notebook/);
      assert.match(md, /How does the sync work\?/);
      assert.match(md, /Sync runs via Drive \[1\] and local fallback \[2\]\./);
      assert.match(md, /\[1\].*Architecture Guide/);
      assert.match(md, /Drive sync keeps Google Docs up to date\./);
      assert.equal(md.includes('undefined'), false);
    });

    it('formats full chat in RU locale', () => {
      const md = NotebookLMExport.formatChatToMarkdown({
        title: 'Рабочий блокнот',
        notebookId: 'nb-ru',
        exportedAt: '2026-12-09T12:00:00Z',
        sources: sampleSources,
        turns: sampleTurns,
        lang: 'ru'
      });

      assert.match(md, /^# Рабочий блокнот/m);
      assert.match(md, /Источники/);
      assert.match(md, /Пользователь/);
      assert.match(md, /Gemini Notebook/);
      assert.match(md, /Цитаты/);
      assert.equal(md.includes('undefined'), false);
    });

    it('handles empty sources and turns without citations cleanly', () => {
      const md = NotebookLMExport.formatChatToMarkdown({
        title: 'Empty Chat',
        notebookId: 'nb-empty',
        exportedAt: '2026-12-09T12:00:00Z',
        sources: [],
        turns: [
          { id: 't1', timestamp: 1770184209, role: 'user', text: 'Ping?' },
          { id: 't2', timestamp: 1770184210, role: 'assistant', text: 'Pong.', citations: [] }
        ],
        lang: 'en'
      });

      assert.match(md, /^# Empty Chat/m);
      assert.match(md, /Ping\?/);
      assert.match(md, /Pong\./);
      assert.equal(md.includes('undefined'), false);
      assert.equal(md.includes('[object Object]'), false);
    });
  });

  describe('formatAnswerToMarkdown', () => {
    it('formats Q&A answer with resolved citations and concise title <= 100 chars', () => {
      const longTitle = 'A'.repeat(140);
      const res = NotebookLMExport.formatAnswerToMarkdown({
        title: longTitle,
        question: 'What is the main takeaway?',
        answer: 'Main point [1].',
        citations: [sampleTurns[1].citations[0]],
        sources: sampleSources,
        exportedAt: '2026-12-09T12:00:00Z',
        lang: 'en'
      });

      assert.equal(typeof res.title, 'string');
      assert.ok(res.title.length > 0 && res.title.length <= 100);
      assert.match(res.text, /What is the main takeaway\?/);
      assert.match(res.text, /Main point \[1\]\./);
      assert.match(res.text, /Architecture Guide/);
      assert.match(res.text, /Drive sync keeps Google Docs up to date\./);
    });

    it('formats answer-only when question is omitted', () => {
      const res = NotebookLMExport.formatAnswerToMarkdown({
        answer: 'Standalone answer.',
        citations: [],
        sources: [],
        exportedAt: '2026-12-09T12:00:00Z',
        lang: 'ru'
      });

      assert.ok(res.title.length > 0 && res.title.length <= 100);
      assert.match(res.text, /Standalone answer\./);
      assert.equal(res.text.includes('undefined'), false);
    });
  });

  describe('formatChatToPrintableHtml', () => {
    it('renders complete printable HTML with @media print and markdown elements', () => {
      const richTurns = [
        { id: 't1', timestamp: 1770184209, role: 'user', text: 'Show **markdown**' },
        {
          id: 't2',
          timestamp: 1770184210,
          role: 'assistant',
          text: [
            '### Summary',
            '',
            '- **Bold** and *italic* with `inlineCode` [1]',
            '',
            '1. First item',
            '',
            '> Quoted note',
            '',
            '```js',
            'const x = 1;',
            '```'
          ].join('\n'),
          citations: [sampleTurns[1].citations[0]]
        }
      ];

      const html = NotebookLMExport.formatChatToPrintableHtml({
        title: 'Printable Notebook',
        notebookId: 'nb-print',
        exportedAt: '2026-12-09T12:00:00Z',
        sources: sampleSources,
        turns: richTurns,
        lang: 'en'
      });

      assert.match(html, /^<!DOCTYPE html>/i);
      assert.match(html, /@media print/);
      assert.match(html, /Printable Notebook/);
      assert.match(html, /<h3[^>]*>Summary<\/h3>/);
      assert.match(html, /<strong>Bold<\/strong>/);
      assert.match(html, /<em>italic<\/em>/);
      assert.match(html, /<code>inlineCode<\/code>/);
      assert.match(html, /<pre><code/);
      assert.match(html, /<ul>/);
      assert.match(html, /<ol>/);
      assert.match(html, /<blockquote>/);
      assert.match(html, /Drive sync keeps Google Docs up to date\./);
    });

    it('escapes HTML and blocks javascript: URLs across all fields (XSS safety)', () => {
      const xssHtml = NotebookLMExport.formatChatToPrintableHtml({
        title: '<script>alert(1)</script>',
        notebookId: 'nb-xss',
        exportedAt: '2026-12-09T12:00:00Z',
        sources: [
          {
            id: 'src-xss',
            title: '<img src=x onerror=alert(1)>',
            url: 'javascript:alert(1)',
            type: 'web_page'
          }
        ],
        turns: [
          {
            id: 't1',
            timestamp: 1770184209,
            role: 'user',
            text: '<script>alert(1)</script> [click](javascript:alert(1))'
          },
          {
            id: 't2',
            timestamp: 1770184210,
            role: 'assistant',
            text: '<img src=x onerror=alert(1)> [bad](javascript:alert(1)) [1]',
            citations: [
              {
                index: 1,
                sourceId: 'src-xss',
                sourceTitle: '<script>alert(1)</script>',
                sourceUrl: 'javascript:alert(1)',
                excerpt: '<img src=x onerror=alert(1)>'
              }
            ]
          }
        ],
        lang: 'en'
      });

      assert.equal(xssHtml.includes('<script>alert(1)</script>'), false);
      assert.equal(xssHtml.includes('<img src=x onerror=alert(1)>'), false);
      assert.equal(/href\s*=\s*["']\s*javascript:/i.test(xssHtml), false);
      assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.match(xssHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
    });
  });

  describe('formatSnipeToMarkdown', () => {
    it('formats selection text with page title, URL, and date', () => {
      const res = NotebookLMExport.formatSnipeToMarkdown({
        selectionText: '  First highlighted line.\nSecond highlighted line.  ',
        pageTitle: 'Interesting Article',
        pageUrl: 'https://example.com/article',
        savedAt: '2026-12-09T12:00:00Z',
        lang: 'en'
      });

      assert.ok(res);
      assert.match(res.title, /Interesting Article/);
      assert.match(res.text, /> First highlighted line\./);
      assert.match(res.text, /> Second highlighted line\./);
      assert.match(res.text, /https:\/\/example\.com\/article/);
      assert.match(res.text, /2026-12-09/);
    });

    it('returns null for empty or whitespace-only selection', () => {
      assert.equal(
        NotebookLMExport.formatSnipeToMarkdown({
          selectionText: '',
          pageTitle: 'Page',
          pageUrl: 'https://example.com',
          savedAt: '2026-12-09T12:00:00Z',
          lang: 'en'
        }),
        null
      );
      assert.equal(
        NotebookLMExport.formatSnipeToMarkdown({
          selectionText: '   \n\t  ',
          pageTitle: 'Page',
          pageUrl: 'https://example.com',
          savedAt: '2026-12-09T12:00:00Z',
          lang: 'ru'
        }),
        null
      );
    });
  });

  describe('cleanDomTextStripLockIcons & convertChatViewerNodeToMarkdown', () => {
    it('strips mat-icon lock text and converts DOM tree to clean Markdown', () => {
      const headingNode = createMockNode({
        tagName: 'PARAGRAPH-ELEMENT-VIEW',
        childNodes: [
          createMockNode({
            tagName: 'DIV',
            className: 'paragraph heading3',
            childNodes: [
              createTextNode('Heading'),
              createMockNode({
                tagName: 'MAT-ICON',
                className: 'mat-icon',
                textContent: 'lock',
                childNodes: [createTextNode('lock')]
              })
            ]
          })
        ]
      });

      const listItemNode = createMockNode({
        tagName: 'PARAGRAPH-ELEMENT-VIEW',
        childNodes: [
          createMockNode({
            tagName: 'DIV',
            className: 'paragraph list-item',
            childNodes: [
              createMockNode({
                tagName: 'B',
                childNodes: [createTextNode('Bold')]
              }),
              createTextNode(' '),
              createMockNode({
                tagName: 'CODE',
                childNodes: [createTextNode('code')]
              }),
              createTextNode(' text '),
              createMockNode({
                tagName: 'BUTTON',
                attrs: { 'data-testid': 'citation-marker' },
                textContent: '1',
                childNodes: [createTextNode('1')]
              }),
              createMockNode({
                tagName: 'MAT-ICON',
                textContent: 'lock',
                childNodes: [createTextNode('lock')]
              })
            ]
          })
        ]
      });

      const rootNode = createMockNode({
        tagName: 'DIV',
        childNodes: [headingNode, listItemNode]
      });

      const stripped = NotebookLMExport.cleanDomTextStripLockIcons([headingNode, listItemNode]);
      assert.equal(stripped.includes('lock'), false);
      assert.match(stripped, /Heading/);
      assert.match(stripped, /Bold/);

      const markdown = NotebookLMExport.convertChatViewerNodeToMarkdown(rootNode);
      assert.equal(markdown.includes('lock'), false);
      assert.match(markdown, /### Heading/);
      assert.match(markdown, /- \*\*Bold\*\* `code` text \[1\]/);
    });
  });
});
