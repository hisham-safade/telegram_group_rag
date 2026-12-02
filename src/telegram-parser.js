import { getGroupConfig } from './config.js';

const DEFAULT_MAX_CHUNK_CHARS = 1500;
const DEFAULT_WINDOW_SECONDS = 300;
const DEFAULT_THREAD_SPLIT_GAP_SECONDS = 48 * 3600;
const DEFAULT_MIN_CHUNK_CHARS = 15;

/**
 * Flatten Telegram Desktop's `text` (string or mixed text/entity array) into plain text.
 */
export function extractPlainText(textField) {
  if (typeof textField === 'string') {
    return textField.trim();
  }
  if (!Array.isArray(textField)) {
    return '';
  }

  const parts = textField.map((part) => {
    if (typeof part === 'string') {
      return part;
    }
    if (!part || typeof part !== 'object') {
      return '';
    }
    const text = typeof part.text === 'string' ? part.text : '';
    if (part.type === 'text_link' && part.href && part.href !== text) {
      return `${text} (${part.href})`;
    }
    return text;
  });

  return parts.join('').replace(/\r\n/g, '\n').trim();
}

function extractPollText(poll) {
  if (!poll || typeof poll !== 'object') {
    return '';
  }
  const question = poll.question ? `Poll: ${poll.question}` : '';
  const answers = Array.isArray(poll.answers)
    ? poll.answers.map((a) => (a?.text ? `- ${a.text}` : '')).filter(Boolean)
    : [];
  return [question, ...answers].filter(Boolean).join('\n').trim();
}

function parseTimestamp(msg) {
  if (msg.date_unixtime !== undefined && msg.date_unixtime !== null) {
    const num = Number(msg.date_unixtime);
    if (Number.isFinite(num) && num > 0) {
      return Math.floor(num);
    }
  }
  if (msg.date) {
    const ms = Date.parse(msg.date);
    if (Number.isFinite(ms)) {
      return Math.floor(ms / 1000);
    }
  }
  return 0;
}

function normalizeMessage(raw) {
  if (!raw || raw.type !== 'message' || raw.id === undefined || raw.id === null) {
    return null;
  }

  const bodyText = extractPlainText(raw.text ?? raw.text_entities);
  const pollText = extractPollText(raw.poll);
  const combinedText = [bodyText, pollText].filter(Boolean).join('\n').trim();

  if (!combinedText) {
    return null;
  }

  const author = String(raw.from || raw.actor || 'Member').trim() || 'Member';
  const forwardedPrefix = raw.forwarded_from ? `[Forwarded from ${raw.forwarded_from}] ` : '';
  const timestamp = parseTimestamp(raw);
  const dateIso =
    typeof raw.date === 'string' && raw.date
      ? raw.date
      : timestamp > 0
        ? new Date(timestamp * 1000).toISOString()
        : '';

  return {
    id: raw.id,
    replyToId: raw.reply_to_message_id ?? null,
    author,
    timestamp,
    dateIso,
    rawText: `${forwardedPrefix}${combinedText}`.replace(/\n{3,}/g, '\n\n').trim(),
  };
}

function formatLine(msg, { isReply = false } = {}) {
  const dateTag = msg.dateIso ? msg.dateIso.slice(0, 10) : '';
  const prefix = isReply ? '↳ ' : '';
  return dateTag
    ? `${prefix}[${dateTag}] ${msg.author}: ${msg.rawText}`
    : `${prefix}${msg.author}: ${msg.rawText}`;
}

function findRootId(msg, byId) {
  const visited = new Set([msg.id]);
  let current = msg;
  while (current.replyToId !== null && byId.has(current.replyToId)) {
    if (visited.has(current.replyToId)) {
      break;
    }
    visited.add(current.replyToId);
    current = byId.get(current.replyToId);
  }
  return current.id;
}

function isUsefulChunk(messages, minChars) {
  const totalRawLength = messages.reduce((sum, m) => sum + m.rawText.length, 0);
  if (totalRawLength >= minChars) {
    return true;
  }
  return messages.some((m) => /https?:\/\//i.test(m.rawText));
}

function createDocument({ group, rootId, partIndex, messages, rootContextLine = null }) {
  const lines = [];
  if (rootContextLine) {
    lines.push(rootContextLine);
  }
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    const isReply = i > 0 && m.replyToId !== null;
    lines.push(formatLine(m, { isReply }));
  }

  const authors = [...new Set(messages.map((m) => m.author))];
  const first = messages[0];
  const last = messages[messages.length - 1];
  const safeRootId = String(rootId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const suffix = partIndex > 0 ? `_p${partIndex}` : '';

  return {
    id: `${group.key}_msg_${safeRootId}${suffix}`,
    groupKey: group.key,
    groupLabel: group.label,
    source: 'backup',
    rootMessageId: rootId,
    messageIds: messages.map((m) => m.id),
    authors,
    date: last.dateIso || first.dateIso,
    timestamp: last.timestamp || first.timestamp,
    text: lines.join('\n'),
  };
}

/**
 * Extract the messages array from a Telegram Desktop JSON export.
 */
export function extractMessagesFromExport(exportData) {
  if (!exportData || typeof exportData !== 'object') {
    throw new Error('Invalid Telegram export JSON: expected an object.');
  }
  if (Array.isArray(exportData.messages)) {
    return {
      chatName: exportData.name || 'Telegram Group',
      messages: exportData.messages,
    };
  }
  if (Array.isArray(exportData.chats?.list)) {
    const names = exportData.chats.list.map((c) => c.name || c.id).join(', ');
    throw new Error(
      `This looks like a full-account Telegram export containing multiple chats (${names}). Export the individual group as JSON (result.json).`,
    );
  }
  throw new Error('Could not find a "messages" array in the Telegram JSON file.');
}

/**
 * Convert Telegram export messages into reply-thread and conversation-window chunks ready for Meilisearch.
 */
export function buildChunksFromExport(
  exportData,
  groupKey,
  {
    groupLabel,
    maxChunkChars = DEFAULT_MAX_CHUNK_CHARS,
    windowSeconds = DEFAULT_WINDOW_SECONDS,
    threadSplitGapSeconds = DEFAULT_THREAD_SPLIT_GAP_SECONDS,
    minChunkChars = DEFAULT_MIN_CHUNK_CHARS,
  } = {},
) {
  const group = getGroupConfig(groupKey, { label: groupLabel });
  const { chatName, messages: rawMessages } = extractMessagesFromExport(exportData);

  const normalized = [];
  const byId = new Map();

  for (const raw of rawMessages) {
    const msg = normalizeMessage(raw);
    if (!msg) continue;
    normalized.push(msg);
    byId.set(msg.id, msg);
  }

  // Sort chronologically by timestamp then message id
  normalized.sort((a, b) => (a.timestamp - b.timestamp) || ((Number(a.id) - Number(b.id)) || 0));

  // Map each message to its reply-thread root
  const threads = new Map();
  const rootOfMsg = new Map();
  for (const msg of normalized) {
    const rootId = findRootId(msg, byId);
    rootOfMsg.set(msg.id, rootId);
    if (!threads.has(rootId)) {
      threads.set(rootId, []);
    }
    threads.get(rootId).push(msg);
  }

  const documents = [];
  const standaloneMessages = [];

  for (const [rootId, threadMsgs] of threads.entries()) {
    // Messages that neither received replies nor replied to an in-export parent go to window grouping
    if (threadMsgs.length === 1) {
      standaloneMessages.push(threadMsgs[0]);
      continue;
    }

    const rootMsg = byId.get(rootId);
    const rootContextLine = rootMsg ? `Topic -> ${formatLine(rootMsg)}` : null;

    let currentBatch = [];
    let currentChars = 0;
    let partIndex = 0;

    for (const msg of threadMsgs) {
      const lineLen = formatLine(msg, { isReply: msg.id !== rootId }).length;
      const prev = currentBatch[currentBatch.length - 1];
      const gap = prev && msg.timestamp && prev.timestamp ? msg.timestamp - prev.timestamp : 0;

      const exceedsSize = currentBatch.length > 0 && currentChars + lineLen > maxChunkChars;
      const exceedsTimeGap = currentBatch.length > 0 && gap > threadSplitGapSeconds;

      if (exceedsSize || exceedsTimeGap) {
        if (isUsefulChunk(currentBatch, minChunkChars)) {
          documents.push(
            createDocument({
              group,
              rootId,
              partIndex,
              messages: currentBatch,
              rootContextLine: partIndex > 0 ? rootContextLine : null,
            }),
          );
          partIndex += 1;
        }
        currentBatch = [];
        currentChars = partIndex > 0 && rootContextLine ? rootContextLine.length : 0;
      }

      currentBatch.push(msg);
      currentChars += lineLen;
    }

    if (currentBatch.length > 0 && isUsefulChunk(currentBatch, minChunkChars)) {
      documents.push(
        createDocument({
          group,
          rootId,
          partIndex,
          messages: currentBatch,
          rootContextLine: partIndex > 0 ? rootContextLine : null,
        }),
      );
    }
  }

  // Group standalone chronological messages into short conversation windows
  let windowBatch = [];
  let windowChars = 0;

  const flushWindow = () => {
    if (windowBatch.length > 0 && isUsefulChunk(windowBatch, minChunkChars)) {
      documents.push(
        createDocument({
          group,
          rootId: windowBatch[0].id,
          partIndex: 0,
          messages: windowBatch,
        }),
      );
    }
    windowBatch = [];
    windowChars = 0;
  };

  for (const msg of standaloneMessages) {
    const lineLen = formatLine(msg).length;
    const prev = windowBatch[windowBatch.length - 1];
    const gap = prev && msg.timestamp && prev.timestamp ? msg.timestamp - prev.timestamp : 0;

    if (
      windowBatch.length > 0 &&
      (gap > windowSeconds || windowChars + lineLen > maxChunkChars)
    ) {
      flushWindow();
    }

    windowBatch.push(msg);
    windowChars += lineLen;
  }
  flushWindow();

  documents.sort((a, b) => a.timestamp - b.timestamp);

  return {
    chatName,
    stats: {
      rawCount: rawMessages.length,
      textMessageCount: normalized.length,
      chunkCount: documents.length,
    },
    documents,
  };
}

const EMBEDDING_PRICE_PER_MILLION = {
  'text-embedding-3-small': 0.02,
  'text-embedding-3-large': 0.13,
  'text-embedding-ada-002': 0.1,
};

/**
 * Estimate token usage and one-time OpenAI embedding cost for parsed documents.
 * Uses distinct ASCII (~4 chars/token) and non-ASCII (~1.8 chars/token) heuristics
 * and respects Meilisearch's documentTemplateMaxBytes cap.
 */
export function estimateEmbeddingCost(
  documents,
  {
    model = process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
    maxBytesPerDoc = 4000,
    pricePerMillionTokens,
  } = {},
) {
  let totalChars = 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;

  for (const doc of documents) {
    let text = String(doc?.text || '');
    if (maxBytesPerDoc > 0 && Buffer.byteLength(text, 'utf8') > maxBytesPerDoc) {
      text = Buffer.from(text, 'utf8').subarray(0, maxBytesPerDoc).toString('utf8');
    }
    totalChars += text.length;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) <= 0x7f) {
        asciiChars += 1;
      } else {
        nonAsciiChars += 1;
      }
    }
  }

  const estimatedTokens = Math.ceil(asciiChars / 4 + nonAsciiChars / 1.8);
  const unitPrice =
    pricePerMillionTokens ??
    EMBEDDING_PRICE_PER_MILLION[model] ??
    EMBEDDING_PRICE_PER_MILLION['text-embedding-3-small'];
  const estimatedCostUsd = (estimatedTokens / 1_000_000) * unitPrice;

  return {
    model,
    documentCount: documents.length,
    totalChars,
    asciiChars,
    nonAsciiChars,
    estimatedTokens,
    pricePerMillionTokens: unitPrice,
    estimatedCostUsd,
  };
}
