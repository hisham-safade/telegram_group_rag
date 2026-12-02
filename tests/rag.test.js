import test from 'node:test';
import assert from 'node:assert/strict';
import { rerankHits } from '../src/rag.js';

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
