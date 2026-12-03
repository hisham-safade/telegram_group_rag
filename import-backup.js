import fs from 'node:fs/promises';
import path from 'node:path';
import { getGroupConfig, getOpenAiKeySource } from './src/config.js';
import { ensureIndexConfigured, waitForSucceededTask } from './src/meili.js';
import { buildChunksFromExport, estimateEmbeddingCost } from './src/telegram-parser.js';

function printUsage() {
  console.log(`Usage:
  npm run import -- --group <group_key> --file <path/to/result.json> [--label "Group Name"] [--dry-run] [--binary-quantized] [--batch-size 250] [--start-batch 1]

Options:
  --group             Target group key slug (e.g. "general", "support", "community")
  --file              Path to Telegram Desktop JSON export (result.json)
  --label             Optional display label for the group
  --dry-run           Parse and preview chunks without uploading to Meilisearch
  --binary-quantized  Enable 1-bit vector compression (ideal for 500 MB volumes)
  --batch-size        Number of chunks per upload batch (default: 250)
  --start-batch       1-based batch number to resume from (default: 1)
  --help              Show this help message`);
}

function readFlagValue(argv, index, flagName) {
  const arg = argv[index];
  if (arg === flagName && argv[index + 1] !== undefined) {
    return { value: argv[index + 1], advance: 1 };
  }
  if (arg.startsWith(`${flagName}=`)) {
    return { value: arg.slice(flagName.length + 1), advance: 0 };
  }
  return null;
}

function parseArgs(argv) {
  const opts = {
    group: null,
    file: null,
    label: null,
    dryRun: false,
    binaryQuantized: undefined,
    batchSize: 250,
    startBatch: 1,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--binary-quantized') {
      opts.binaryQuantized = true;
      continue;
    }

    const groupFlag = readFlagValue(argv, i, '--group');
    if (groupFlag) {
      opts.group = groupFlag.value;
      i += groupFlag.advance;
      continue;
    }

    const fileFlag = readFlagValue(argv, i, '--file');
    if (fileFlag) {
      opts.file = fileFlag.value;
      i += fileFlag.advance;
      continue;
    }

    const labelFlag = readFlagValue(argv, i, '--label');
    if (labelFlag) {
      opts.label = labelFlag.value;
      i += labelFlag.advance;
      continue;
    }

    const batchFlag = readFlagValue(argv, i, '--batch-size');
    if (batchFlag) {
      opts.batchSize = Number(batchFlag.value);
      i += batchFlag.advance;
      continue;
    }

    const startBatchFlag = readFlagValue(argv, i, '--start-batch');
    if (startBatchFlag) {
      opts.startBatch = Number(startBatchFlag.value);
      i += startBatchFlag.advance;
      continue;
    }

    throw new Error(`Unknown or incomplete argument: ${arg}`);
  }

  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  if (!opts.group || !opts.file) {
    printUsage();
    throw new Error('Both --group and --file are required.');
  }

  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1 || opts.batchSize > 1000) {
    throw new Error('--batch-size must be an integer between 1 and 1000.');
  }

  if (!Number.isInteger(opts.startBatch) || opts.startBatch < 1) {
    throw new Error('--start-batch must be a positive integer.');
  }

  const group = getGroupConfig(opts.group, { label: opts.label });
  const resolvedPath = path.resolve(opts.file);
  const rawContent = await fs.readFile(resolvedPath, 'utf8');
  const exportData = JSON.parse(rawContent);

  const { chatName, stats, documents } = buildChunksFromExport(exportData, group.key, {
    groupLabel: group.label,
  });

  console.log(`Parsed "${chatName}" -> group "${group.key}" (${group.label})`);
  console.log(
    `Stats: ${stats.rawCount} raw entries -> ${stats.textMessageCount} text messages -> ${stats.chunkCount} indexed chunks`,
  );

  if (documents.length === 0) {
    console.log('No usable chunks found to import.');
    return;
  }

  const estimate = estimateEmbeddingCost(documents);
  console.log(
    `Embedding estimate (${estimate.model}): ~${estimate.estimatedTokens.toLocaleString('en-US')} tokens (est. ~$${estimate.estimatedCostUsd.toFixed(4)} USD at $${estimate.pricePerMillionTokens}/1M tokens)`,
  );

  if (opts.dryRun) {
    console.log('\n[Dry Run] Sample chunks:');
    for (const sample of documents.slice(0, 3)) {
      console.log(`\n--- ${sample.id} (${sample.date || 'no date'}) ---`);
      console.log(sample.text.slice(0, 400));
    }
    return;
  }

  const { index, hybridEnabled, binaryQuantized } = await ensureIndexConfigured({
    syncApiKey: true,
    binaryQuantized: opts.binaryQuantized,
  });
  console.log(
    `Meilisearch ready (hybridEnabled=${hybridEnabled}, binaryQuantized=${binaryQuantized}, openAiKeySource=${getOpenAiKeySource()}). Uploading ${documents.length} chunks...`,
  );

  const totalBatches = Math.ceil(documents.length / opts.batchSize);
  const startIndex = (opts.startBatch - 1) * opts.batchSize;
  if (opts.startBatch > 1) {
    console.log(`Resuming from batch ${opts.startBatch}/${totalBatches}...`);
  }

  for (let i = startIndex; i < documents.length; i += opts.batchSize) {
    const batchNum = Math.floor(i / opts.batchSize) + 1;
    const batch = documents.slice(i, i + opts.batchSize);
    await waitForSucceededTask(
      index.addDocuments(batch),
      `Batch ${batchNum}/${totalBatches}`,
    );
    console.log(`Uploaded batch ${batchNum}/${totalBatches} (${batch.length} chunks)`);
  }

  console.log(`Import complete! ${documents.length} chunks indexed for "${group.label}".`);
}

main().catch((err) => {
  console.error('Import failed:', err.message || err);
  process.exitCode = 1;
});
