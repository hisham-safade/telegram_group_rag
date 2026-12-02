import { Meilisearch } from 'meilisearch';
import { EMBEDDER_NAME, INDEX_NAME } from './config.js';

let clientInstance = null;

/**
 * Normalize MEILI_HOST so public hosts without a scheme default to https://
 * (avoiding HTTP->HTTPS redirects that strip Authorization headers), while
 * local and Railway private-internal hosts default to http://.
 */
export function normalizeMeiliHost(rawHost) {
  const trimmed = String(rawHost || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return 'http://localhost:8090';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const isLocalOrInternal =
    /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[^/]+\.railway\.internal)(:\d+)?$/i.test(trimmed);
  return `${isLocalOrInternal ? 'http' : 'https'}://${trimmed}`;
}

/**
 * Return the singleton Meilisearch client configured from environment variables.
 */
export function getMeiliClient() {
  if (!clientInstance) {
    clientInstance = new Meilisearch({
      host: normalizeMeiliHost(process.env.MEILI_HOST),
      apiKey: process.env.MEILI_KEY || undefined,
    });
  }
  return clientInstance;
}

/**
 * Return the shared Meilisearch knowledge index handle.
 */
export function getKnowledgeIndex() {
  return getMeiliClient().index(INDEX_NAME);
}

/**
 * Await a Meilisearch task and throw if the task did not succeed.
 */
export async function waitForSucceededTask(enqueuedTaskPromise,
   label = 'Meilisearch task') {
  const task = await enqueuedTaskPromise.waitTask({ timeout: 0, interval: 250 });
  if (task.status !== 'succeeded') {
    const detail = task.error?.message || JSON.stringify(task.error) || task.status;
    throw new Error(`${label} failed (uid=${task.uid}): ${detail}`);
  }

  return task;
}

function sameStringList(actual, expected) {
  const a = [...(actual ?? [])].sort();
  const b = [...(expected ?? [])].sort();
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

async function ensureVectorStoreEnabled(client) {
  try {
    const features = await client.getExperimentalFeatures();
    if (
      features &&
      Object.prototype.hasOwnProperty.call(features, 'vectorStore') &&
      !features.vectorStore
    ) {
      await client.updateExperimentalFeatures({ vectorStore: true });
      console.log('[meili] Enabled experimental vectorStore feature.');
    }
  } catch (err) {
    console.warn(`[meili] Could not verify experimental vectorStore feature: ${err.message}`);
  }
}

/**
 * Ensure the Meilisearch index exists and has filtering, sorting, and 
 * OpenAI hybrid embedder configured.
 */
export async function ensureIndexConfigured({ force = false, syncApiKey = false } = {}) {
  const client = getMeiliClient();
  const index = client.index(INDEX_NAME);

  let exists = true;
  try {
    await index.getRawInfo();
  } catch (err) {
    if (err?.cause?.code === 'index_not_found' ||
       err?.code === 'index_not_found' || err?.httpStatus === 404) {
      exists = false;
    } else {
      throw err;
    }
  }

  if (!exists) {
    await waitForSucceededTask(
      client.createIndex(INDEX_NAME, { primaryKey: 'id' }),
      `Create index ${INDEX_NAME}`,
    );
  }

  const expectedFilterable = ['groupKey', 'source', 'timestamp'];
  const expectedSortable = ['timestamp'];
  const expectedSearchable = ['text', 'authors'];
  const embeddingModel = process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small';
  const documentTemplate = '{{doc.text}}';

  const currentSettings = await index.getSettings();
  const hasOpenAiKey = Boolean(process.env.OPENAI_API_KEY?.trim());
  const currentEmbedder = currentSettings.embedders?.[EMBEDDER_NAME];

  const needsUpdate =
    force ||
    !sameStringList(currentSettings.filterableAttributes, expectedFilterable) ||
    !sameStringList(currentSettings.sortableAttributes, expectedSortable) ||
    !sameStringList(currentSettings.searchableAttributes, expectedSearchable) ||
    (hasOpenAiKey &&
      (syncApiKey ||
        !currentEmbedder ||
        currentEmbedder.model !== embeddingModel ||
        currentEmbedder.documentTemplate !== documentTemplate));

  if (!needsUpdate) {
    return { index, updated: false, hybridEnabled: Boolean(currentEmbedder) };
  }

  const nextSettings = {
    filterableAttributes: expectedFilterable,
    sortableAttributes: expectedSortable,
    searchableAttributes: expectedSearchable,
  };

  if (hasOpenAiKey) {
    await ensureVectorStoreEnabled(client);
    nextSettings.embedders = {
      [EMBEDDER_NAME]: {
        source: 'openAi',
        model: embeddingModel,
        apiKey: process.env.OPENAI_API_KEY.trim(),
        documentTemplate,
      },
    };
  } else {
    console.warn('[meili] OPENAI_API_KEY is not set; skipping OpenAI embedder setup (keyword search only).');
  }

  await waitForSucceededTask(
    index.updateSettings(nextSettings),
    `Update settings for ${INDEX_NAME}`,
  );

  return { index, updated: true, hybridEnabled: hasOpenAiKey };
}
