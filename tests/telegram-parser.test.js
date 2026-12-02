import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChunksFromExport,
  estimateEmbeddingCost,
  extractPlainText,
} from '../src/telegram-parser.js';

test('extractPlainText handles strings and rich entity arrays', () => {
  assert.equal(extractPlainText('  Hello Community  '), 'Hello Community');
  assert.equal(
    extractPlainText([
      'Check ',
      { type: 'bold', text: 'Documentation' },
      ' at ',
      { type: 'text_link', text: 'official portal', href: 'https://example.org/docs' },
      ' or ask ',
      { type: 'mention', text: '@mod' },
    ]),
    'Check Documentation at official portal (https://example.org/docs) or ask @mod',
  );
  assert.equal(extractPlainText(null), '');
});

test('buildChunksFromExport merges reply threads across intervening messages and filters noise', () => {
  const sampleExport = {
    name: 'Product Support Group',
    type: 'public_supergroup',
    messages: [
      { id: 1, type: 'service', action: 'create_group', text: '' },
      {
        id: 10,
        type: 'message',
        date: '2026-01-10T10:00:00',
        date_unixtime: '1768039200',
        from: 'Omar',
        text: 'What are the API rate limits for the free plan?',
      },
      {
        id: 11,
        type: 'message',
        date: '2026-01-10T10:01:00',
        date_unixtime: '1768039260',
        from: 'Lina',
        text: 'ok',
      },
      {
        id: 12,
        type: 'message',
        date: '2026-01-10T12:30:00',
        date_unixtime: '1768048200',
        from: 'Sara',
        reply_to_message_id: 10,
        text: 'The free tier allows 60 requests per minute per API key.',
      },
      {
        id: 13,
        type: 'message',
        date: '2026-01-10T12:35:00',
        date_unixtime: '1768048500',
        from: 'Omar',
        reply_to_message_id: 12,
        text: 'Thanks, does the paid tier increase burst limits?',
      },
    ],
  };

  const result = buildChunksFromExport(sampleExport, 'support');
  assert.equal(result.chatName, 'Product Support Group');
  assert.equal(result.stats.rawCount, 5);
  assert.equal(result.stats.textMessageCount, 4);
  // Short standalone "ok" (id 11) should be filtered out; ids 10, 12, 13 form 1 thread chunk
  assert.equal(result.documents.length, 1);

  const doc = result.documents[0];
  assert.equal(doc.id, 'support_msg_10');
  assert.equal(doc.groupKey, 'support');
  assert.deepEqual(doc.messageIds, [10, 12, 13]);
  assert.deepEqual(doc.authors, ['Omar', 'Sara']);
  assert.match(doc.text, /API rate limits/);
  assert.match(doc.text, /60 requests per minute/);
  assert.match(doc.text, /burst limits/);
});

test('buildChunksFromExport groups nearby standalone messages and splits oversized threads', () => {
  const sampleExport = {
    name: 'Community Chat',
    messages: [
      {
        id: 100,
        type: 'message',
        date: '2026-02-01T09:00:00',
        date_unixtime: '1769936400',
        from: 'Ali',
        text: 'Weekly community calls happen every Thursday at 17:00 UTC.',
      },
      {
        id: 101,
        type: 'message',
        date: '2026-02-01T09:02:00',
        date_unixtime: '1769936520',
        from: 'Ali',
        text: 'Recordings and notes are posted in the pinned announcement thread.',
      },
      {
        id: 200,
        type: 'message',
        date: '2026-02-02T09:00:00',
        date_unixtime: '1770022800',
        from: 'Mona',
        text: 'Where can contributors submit bug reports or feature proposals?',
      },
      {
        id: 201,
        type: 'message',
        date: '2026-02-02T09:05:00',
        date_unixtime: '1770023100',
        from: 'Radu',
        reply_to_message_id: 200,
        text: 'A'.repeat(180),
      },
    ],
  };

  const result = buildChunksFromExport(sampleExport, 'community', { maxChunkChars: 170 });
  const standaloneDoc = result.documents.find((d) => d.id === 'community_msg_100');
  assert.ok(standaloneDoc);
  assert.deepEqual(standaloneDoc.messageIds, [100, 101]);

  const threadPart0 = result.documents.find((d) => d.id === 'community_msg_200');
  const threadPart1 = result.documents.find((d) => d.id === 'community_msg_200_p1');
  assert.ok(threadPart0);
  assert.ok(threadPart1);
  assert.match(threadPart1.text, /^Topic -> /);
});

test('buildChunksFromExport throws clear error for full-account export', () => {
  assert.throws(
    () => buildChunksFromExport({ chats: { list: [{ name: 'Group A' }] } }, 'support'),
    /full-account Telegram export/i,
  );
});

test('estimateEmbeddingCost estimates ASCII, non-ASCII, and USD cost accurately', () => {
  const docs = [
    { text: 'a'.repeat(400) },
    { text: 'م'.repeat(180) },
  ];
  const estimate = estimateEmbeddingCost(docs, { model: 'text-embedding-3-small' });
  assert.equal(estimate.documentCount, 2);
  assert.equal(estimate.asciiChars, 400);
  assert.equal(estimate.nonAsciiChars, 180);
  assert.equal(estimate.estimatedTokens, 200);
  assert.ok(Math.abs(estimate.estimatedCostUsd - 0.000004) < 1e-9);
});
