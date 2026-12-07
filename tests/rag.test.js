import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerQuestion,
  extractWebCitations,
  formatWebAnswer,
  parseArchiveJson,
  rerankHits,
} from '../src/rag.js';

test('rerankHits prioritizes reply threads and rich text over link-only fragments and unanswered questions', () => {
  const candidates = [
    {
      id: 'link_only',
      text: '[2023-06-11] Group Admin: https://example.com/some-long-url',
    },
    {
      id: 'unanswered_q',
      text: '[2023-06-12] Ali: How do I configure webhook authentication for the API?',
    },
    {
      id: 'rich_thread',
      text: '[2023-06-10] Omar: How do I configure webhook authentication?\n↳ [2023-06-10] Sara: Generate a signing secret in settings, pass it in the X-Signature header, and verify the HMAC-SHA256 digest before processing payloads.',
    },
  ];

  const ranked = rerankHits(candidates, 3);
  assert.equal(ranked[0].id, 'rich_thread');
  assert.equal(ranked[2].id, 'link_only');
});

test('parseArchiveJson parses direct JSON, fenced JSON, and fallback plain text', () => {
  assert.deepEqual(parseArchiveJson('{"found":true,"answer":"Verified answer."}'), {
    found: true,
    answer: 'Verified answer.',
  });
  assert.deepEqual(
    parseArchiveJson('```json\n{"found":false,"answer":"Not in records"}\n```'),
    { found: false, answer: 'Not in records' },
  );
  assert.deepEqual(parseArchiveJson('Plain response'), {
    found: true,
    answer: 'Plain response',
  });
});

test('extractWebCitations and formatWebAnswer clean tracking params and format sources', () => {
  const response = {
    output_text:
      'Not found in group records — here is what I found from web sources:\nCheck the portal ([Official Docs](https://example.gov/visa?utm_source=openai&lang=en)).',
    output: [
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            annotations: [
              {
                type: 'url_citation',
                title: 'Official Visa Portal',
                url: 'https://example.gov/visa?utm_source=openai&lang=en',
              },
              {
                type: 'url_citation',
                title: 'Duplicate Link',
                url: 'https://example.gov/visa?utm_source=openai&lang=en',
              },
            ],
          },
        ],
      },
    ],
  };

  const citations = extractWebCitations(response);
  assert.equal(citations.length, 1);
  assert.equal(citations[0].url, 'https://example.gov/visa?lang=en');

  const formatted = formatWebAnswer(response.output_text, citations);
  assert.doesNotMatch(formatted, /utm_source=openai/);
  assert.match(formatted, /Sources:\n• Official Visa Portal: https:\/\/example\.gov\/visa\?lang=en/);
});

test('answerQuestion uses archive first and skips web_search when archive answers the query', async () => {
  let webCalls = 0;
  const result = await answerQuestion({
    groupKey: 'support',
    query: 'What is the API rate limit?',
    deps: {
      env: { ENABLE_WEB_FALLBACK: 'true' },
      cache: new Map(),
      searchFn: async () => ({
        hits: [{ id: '1', date: '2026-01-01', text: 'Limit is 60 req/min.' }],
        mode: 'hybrid',
      }),
      chatCreateFn: async () => ({
        choices: [{ message: { content: JSON.stringify({ found: true, answer: '60 req/min.' }) } }],
      }),
      responsesCreateFn: async () => {
        webCalls += 1;
        return { output_text: 'Should not run', output: [] };
      },
    },
  });

  assert.equal(result.source, 'archive');
  assert.equal(result.answer, '60 req/min.');
  assert.equal(webCalls, 0);
});

test('answerQuestion falls back to web_search on archive miss, applies allowedDomains, and caches results', async () => {
  let webCalls = 0;
  let capturedParams = null;
  const cache = new Map();

  const deps = {
    env: {
      ENABLE_WEB_FALLBACK: 'true',
      GROUP_SUPPORT_CHAT_ID: '-100123',
      GROUP_SUPPORT_ALLOWED_DOMAINS: 'official.example.gov',
    },
    cache,
    searchFn: async () => ({ hits: [], mode: 'hybrid' }),
    chatCreateFn: async () => {
      throw new Error('Stage 1 chat should be skipped when hits are empty');
    },
    responsesCreateFn: async (params) => {
      webCalls += 1;
      capturedParams = params;
      return {
        output_text: 'Not found in group records — from official web:\nOfficial fee is 75 EUR.',
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                annotations: [
                  {
                    type: 'url_citation',
                    title: 'Official Portal',
                    url: 'https://official.example.gov/fees?utm_source=openai',
                  },
                ],
              },
            ],
          },
        ],
      };
    },
  };

  const first = await answerQuestion({
    groupKey: 'support',
    query: 'What is the current visa fee?',
    deps,
  });
  assert.equal(first.source, 'web');
  assert.equal(webCalls, 1);
  assert.equal(capturedParams.tool_choice, 'required');
  assert.deepEqual(capturedParams.tools[0].filters, { allowed_domains: ['official.example.gov'] });
  assert.match(first.answer, /https:\/\/official\.example\.gov\/fees/);

  const second = await answerQuestion({
    groupKey: 'support',
    query: '  what is the current visa fee? ',
    deps,
  });
  assert.equal(second.source, 'web_cache');
  assert.equal(webCalls, 1);
});

test('answerQuestion skips web fallback when ENABLE_WEB_FALLBACK=false', async () => {
  let webCalls = 0;
  const result = await answerQuestion({
    groupKey: 'support',
    query: 'Unknown question',
    deps: {
      env: { ENABLE_WEB_FALLBACK: 'false' },
      cache: new Map(),
      searchFn: async () => ({
        hits: [{ id: '1', date: '2026-01-01', text: 'Unrelated chat message.' }],
        mode: 'hybrid',
      }),
      chatCreateFn: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                found: false,
                answer: 'Not in the group records.',
              }),
            },
          },
        ],
      }),
      responsesCreateFn: async () => {
        webCalls += 1;
        return { output_text: 'Web', output: [] };
      },
    },
  });

  assert.equal(result.source, 'archive');
  assert.equal(result.answer, 'Not in the group records.');
  assert.equal(webCalls, 0);
});
