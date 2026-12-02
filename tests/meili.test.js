import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMeiliHost } from '../src/meili.js';

test('normalizeMeiliHost defaults public domains to https and internal/local hosts to http', () => {
  assert.equal(normalizeMeiliHost(''), 'http://localhost:8090');
  assert.equal(normalizeMeiliHost('localhost:8090'), 'http://localhost:8090');
  assert.equal(
    normalizeMeiliHost('meilisearch.railway.internal:7700'),
    'http://meilisearch.railway.internal:7700',
  );
  assert.equal(
    normalizeMeiliHost('meilisearch-v190-production.up.railway.app/'),
    'https://meilisearch-v190-production.up.railway.app',
  );
  assert.equal(
    normalizeMeiliHost('https://example.up.railway.app/'),
    'https://example.up.railway.app',
  );
});

