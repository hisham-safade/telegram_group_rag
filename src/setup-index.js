import { ensureIndexConfigured } from './meili.js';
import { INDEX_NAME, getOpenAiKeySource } from './config.js';

async function main() {
  const binaryQuantized = process.argv.includes('--binary-quantized') ? true : undefined;
  const result = await ensureIndexConfigured({ force: true, binaryQuantized });
  console.log(`OpenAI key source: ${getOpenAiKeySource()}`);
  console.log(
    `Index "${INDEX_NAME}" ready (settingsUpdated=${result.updated}, hybridEnabled=${result.hybridEnabled}, binaryQuantized=${result.binaryQuantized}).`,
  );
}

main().catch((err) => {
  console.error('Failed to configure Meilisearch index:', err);
  process.exitCode = 1;
});
