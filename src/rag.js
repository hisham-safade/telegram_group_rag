import OpenAI from 'openai';
import { EMBEDDER_NAME, getGroupConfig } from './config.js';
import { getKnowledgeIndex } from './meili.js';

let openaiClient = null;

function getOpenAIClient() {
  if (!openaiClient) {
    openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return openaiClient;
}

function stripChunkMetadata(text) {
  return String(text || '')
    .replace(/^Topic -> /gm, '')
    .replace(/^(?:↳\s*)?\[\d{4}-\d{2}-\d{2}\]\s*[^:\n]+:\s*/gm, '')
    .replace(/https?:\/\/\S+/gi, '')
    .trim();
}

/**
 * Re-rank Meilisearch candidates so substantive answers and reply threads rank ahead
 * of bare URL drops, short fragments, and unanswered single-line questions.
 */
export function rerankHits(hits, limit = 10) {
  if (!Array.isArray(hits) || hits.length === 0) {
    return [];
  }

  return hits
    .map((hit, idx) => {
      const text = String(hit?.text || '');
      const body = stripChunkMetadata(text);
      const hasReply = text.includes('\n↳ ');
      const lineCount = text.split('\n').length;
      const isUnansweredQuestion =
        !hasReply && lineCount === 1 && /[?؟]\s*$/.test(body) && body.length < 180;

      let score = 1 / (1 + idx * 0.05);
      if (body.length < 40) {
        score -= 1.0;
      } else if (body.length >= 280) {
        score += 0.4;
      } else if (body.length >= 110) {
        score += 0.25;
      }

      if (hasReply) {
        score += 0.35;
      }
      if (isUnansweredQuestion) {
        score -= 0.45;
      }

      return { hit, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.hit);
}

/**
 * Search Meilisearch for chunks belonging strictly to the given groupKey.
 * Over-fetches candidates and reranks them to prioritize informative threads.
 */
export async function searchGroupKnowledge(
  groupKey,
  query,
  { limit = 10, candidateLimit = 60, semanticRatio = 0.72 } = {},
) {
  const group = getGroupConfig(groupKey);
  const index = getKnowledgeIndex();
  const filter = `groupKey = "${group.key}"`;
  const fetchLimit = Math.max(candidateLimit, limit);

  try {
    const res = await index.search(query, {
      filter,
      limit: fetchLimit,
      hybrid: {
        embedder: EMBEDDER_NAME,
        semanticRatio,
      },
    });
    return { hits: rerankHits(res.hits || [], limit), mode: 'hybrid' };
  } catch (err) {
    console.warn(`[rag] Hybrid search failed (${err.message}); falling back to keyword search.`);
    const res = await index.search(query, {
      filter,
      limit: fetchLimit,
    });
    return { hits: rerankHits(res.hits || [], limit), mode: 'keyword' };
  }
}

function formatContext(hits, maxTotalChars = 9500) {
  if (!hits.length) {
    return 'No matching records found in this group archive.';
  }

  const blocks = [];
  let totalChars = 0;

  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    const dateLabel = hit.date ? String(hit.date).slice(0, 10) : 'unknown date';
    const block = `[Record ${i + 1} | Date: ${dateLabel}]\n${hit.text}`;
    if (totalChars + block.length > maxTotalChars && blocks.length > 0) {
      break;
    }
    blocks.push(block);
    totalChars += block.length;
  }

  return blocks.join('\n\n---\n\n');
}

/**
 * Retrieve relevant records for a Telegram group and generate a grounded answer
 * in the user's language.
 */
export async function answerQuestion({ groupKey, groupLabel, query }) {
  const group = getGroupConfig(groupKey, { label: groupLabel });
  const { hits, mode } = await searchGroupKnowledge(group.key, query);
  const context = formatContext(hits);
  const model = process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini';

  const completion = await getOpenAIClient().chat.completions.create({
    model,
    messages: [
      {
        role: 'system',
        content: `You are a helpful AI assistant for the "${group.label}" Telegram group.
Rules:
1. Reply in the EXACT SAME language as the user's question.
2. Base your answer ONLY on the retrieved group records in the Context section below. Never invent policies, fees, deadlines, or facts from memory.
3. Keep the answer clear, accurate, and concise. Use short bullet points when listing steps or details, and mention dates from the records when helpful.
4. If the Context does not contain enough information to answer the question, state clearly (in the user's language) that you do not have that information in the group records.

Context (${group.label}):
${context}`,
      },
      { role: 'user', content: query },
    ],
    temperature: 0.2,
    max_tokens: 450,
  });

  const answer = completion.choices[0]?.message?.content?.trim() || '';
  return {
    answer,
    hitsCount: hits.length,
    searchMode: mode,
    group,
  };
}
