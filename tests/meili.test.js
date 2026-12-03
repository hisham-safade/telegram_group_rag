import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEmbedderConfig, normalizeMeiliHost } from '../src/meili.js';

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

test('buildEmbedderConfig handles MEILI_BINARY_QUANTIZED and preserves existing quantized state', () => {
  const enabled = buildEmbedderConfig({
    apiKey: 'sk-test',
    env: { MEILI_BINARY_QUANTIZED: 'true' },
  });
  assert.equal(enabled.binaryQuantized, true);
  assert.equal(enabled.dimensions, undefined);

  const preserved = buildEmbedderConfig({
    apiKey: 'sk-test',
    currentEmbedder: { binaryQuantized: true, dimensions: 512 },
    env: {},
  });
  assert.equal(preserved.binaryQuantized, true);
  assert.equal(preserved.dimensions, 512);

  const disabled = buildEmbedderConfig({
    apiKey: 'sk-test',
    currentEmbedder: { binaryQuantized: true },
    env: { MEILI_BINARY_QUANTIZED: 'false' },
  });
  assert.equal(disabled.binaryQuantized, undefined);
});
