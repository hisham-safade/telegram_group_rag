import { ensureIndexConfigured } from './meili.js';
import { INDEX_NAME, getOpenAiKeySource } from './config.js';

async function main() {
  const result = await ensureIndexConfigured({ force: true });
  console.log(`OpenAI key source: ${getOpenAiKeySource()}`);
  console.log(
    `Index "${INDEX_NAME}" ready (settingsUpdated=${result.updated}, hybridEnabled=${result.hybridEnabled}).`,
  );
}

main().catch((err) => {
  console.error('Failed to configure Meilisearch index:', err);
  process.exitCode = 1;
});
