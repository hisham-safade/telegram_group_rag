import OpenAI from 'openai';
import { EMBEDDER_NAME, getGroupConfig, parseAllowedDomains } from './config.js';
import { getKnowledgeIndex } from './meili.js';

const MAX_WEB_CACHE_ENTRIES = 200;
const defaultWebCache = new Map();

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
 * Parse Stage 1 JSON output `{ found, answer }` safely, tolerating code fences.
 */
export function parseArchiveJson(rawContent) {
  const text = String(rawContent || '').trim();
  if (!text) {
    return { found: false, answer: '' };
  }

  const unfenced = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(unfenced);
    if (parsed && typeof parsed === 'object') {
      const answer = String(parsed.answer || '').trim();
      const found = Boolean(parsed.found) && Boolean(answer);
      return { found, answer };
    }
  } catch {
    return { found: true, answer: unfenced };
  }

  return { found: false, answer: '' };
}

function cleanCitationUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || '').trim());
    if (url.searchParams.get('utm_source') === 'openai') {
      url.searchParams.delete('utm_source');
    }
    return url.toString();
  } catch {
    return String(rawUrl || '').trim();
  }
}

function hostnameLabel(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Extract unique, cleaned web citations from an OpenAI Responses API payload.
 */
export function extractWebCitations(response, maxCitations = 4) {
  const outputItems = Array.isArray(response?.output) ? response.output : [];
  const seen = new Set();
  const citations = [];

  for (const item of outputItems) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      const annotations = Array.isArray(part?.annotations) ? part.annotations : [];
      for (const ann of annotations) {
        if (ann?.type !== 'url_citation' || !ann.url) continue;
        const url = cleanCitationUrl(ann.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);

        const rawTitle = String(ann.title || '').replace(/^#+\s*/, '').trim();
        citations.push({
          title: rawTitle || hostnameLabel(url),
          url,
        });
        if (citations.length >= maxCitations) {
          return citations;
        }
      }
    }
  }

  // Fallback to web_search_call.action.sources if no inline annotations were returned
  if (citations.length === 0) {
    for (const item of outputItems) {
      if (item?.type !== 'web_search_call') continue;
      const sources = Array.isArray(item.action?.sources) ? item.action.sources : [];
      for (const src of sources) {
        if (!src?.url) continue;
        const url = cleanCitationUrl(src.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        citations.push({ title: hostnameLabel(url), url });
        if (citations.length >= maxCitations) {
          return citations;
        }
      }
    }
  }

  return citations;
}

/**
 * Format a web fallback response cleanly for Telegram plain-text replies.
 */
export function formatWebAnswer(rawText, citations) {
  let body = String(rawText || '').trim();
  if (!body) {
    return '';
  }

  if (citations.length > 0) {
    // Strip inline markdown links ([label](url)) and bold markers for clean plain-text Telegram output
    body = body
      .replace(/\(\[([^\]]+)\]\(https?:\/\/[^)]+\)\)/gi, '')
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gi, '$1')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/(?:\n|\r)+(?:Source links|Sources):?\s*$/i, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const sourceLines = citations.map((c) => `• ${c.title}: ${c.url}`).join('\n');
    return `${body}\n\nSources:\n${sourceLines}`;
  }

  return body.replace(/\*\*([^*\n]+)\*\*/g, '$1');
}

function getWebCacheTtlMs(env = process.env) {
  const raw = Number(env.WEB_CACHE_TTL_MINUTES ?? 15);
  if (!Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return raw * 60 * 1000;
}

function buildWebCacheKey(groupKey, query, allowedDomains) {
  const domainScope = allowedDomains.length ? allowedDomains.join(',') : '*';
  return `${groupKey}::${domainScope}::${query.trim().toLowerCase()}`;
}

function getCachedWebResult(cache, key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function setCachedWebResult(cache, key, value, ttlMs) {
  if (ttlMs <= 0) return;
  if (cache.size >= MAX_WEB_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, { ...value, expiresAt: Date.now() + ttlMs });
}

async function evaluateArchive({
  group,
  query,
  hits,
  chatModel,
  chatCreateFn,
}) {
  if (!hits.length) {
    return { found: false, answer: '' };
  }

  const context = formatContext(hits);
  const completion = await chatCreateFn({
    model: chatModel,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `You are a helpful AI assistant for the "${group.label}" Telegram group.
Evaluate whether the retrieved Context below contains enough information to answer the user's question accurately.
Return ONLY a JSON object with exactly two fields: {"found": boolean, "answer": string}.

Rules:
1. Reply in the EXACT SAME language as the user's question.
2. Base your answer ONLY on the retrieved group records in the Context section below. Never invent policies, fees, deadlines, or facts from memory.
3. If the Context clearly answers the question, set "found": true and put a clear, concise answer (using short bullet points and record dates when helpful) in "answer".
4. If the Context does not contain enough information to answer the question, set "found": false and set "answer" to a short polite message in the user's language stating that this information is not in the group records.

Context (${group.label}):
${context}`,
      },
      { role: 'user', content: query },
    ],
    temperature: 0.2,
    max_tokens: 450,
  });

  return parseArchiveJson(completion.choices?.[0]?.message?.content);
}

async function buildNotFoundReply({ group, query, chatModel, chatCreateFn }) {
  try {
    const completion = await chatCreateFn({
      model: chatModel,
      messages: [
        {
          role: 'system',
          content: `Reply in the EXACT SAME language as the user's message with a single short sentence saying you don't have information about that in the "${group.label}" group records.`,
        },
        { role: 'user', content: query },
      ],
      temperature: 0.1,
      max_tokens: 90,
    });
    return (
      completion.choices?.[0]?.message?.content?.trim() ||
      'I do not have information on that in the group records.'
    );
  } catch {
    return 'I do not have information on that in the group records.';
  }
}

async function searchWebFallback({
  group,
  query,
  allowedDomains,
  env,
  cache,
  responsesCreateFn,
}) {
  const ttlMs = getWebCacheTtlMs(env);
  const cacheKey = buildWebCacheKey(group.key, query, allowedDomains);
  const cached = ttlMs > 0 ? getCachedWebResult(cache, cacheKey) : null;
  if (cached) {
    return {
      answer: cached.answer,
      citations: cached.citations,
      source: 'web_cache',
    };
  }

  const webTool = {
    type: 'web_search',
    search_context_size: 'medium',
  };
  if (allowedDomains.length > 0) {
    webTool.filters = { allowed_domains: allowedDomains };
  }

  const webModel = env.WEB_SEARCH_MODEL || env.OPENAI_CHAT_MODEL || 'gpt-4o-mini';
  const response = await responsesCreateFn({
    model: webModel,
    tools: [webTool],
    tool_choice: 'required',
    include: ['web_search_call.action.sources'],
    instructions: `You are answering a question for the "${group.label}" Telegram group because the saved group chat archive did not contain the answer.
Rules:
1. Reply in the EXACT SAME language as the user's question.
2. Prefer official, authoritative sources (government portals, ministries, embassies, universities, or official documentation) over third-party blogs or agencies.
3. Start your reply with a brief clear note in the user's language meaning: "Not found in group records — here is what I found from web sources:"
4. Keep the answer concise, accurate, and practical, using short bullet points when helpful.
5. Do NOT include inline markdown links or raw URLs in the body; source links will be listed below automatically.
6. If reliable information cannot be verified from search results, say so clearly in the user's language.`,
    input: query,
    max_output_tokens: 600,
  });

  const citations = extractWebCitations(response);
  const answer = formatWebAnswer(response?.output_text, citations);
  if (!answer) {
    throw new Error('Empty response from OpenAI web_search');
  }

  setCachedWebResult(cache, cacheKey, { answer, citations }, ttlMs);
  return {
    answer,
    citations,
    source: 'web',
  };
}

/**
 * Retrieve relevant records for a Telegram group and generate a grounded answer
 * in the user's language, falling back to OpenAI web_search when enabled and needed.
 */
export async function answerQuestion({ groupKey, groupLabel, query, deps = {} }) {
  const env = deps.env || process.env;
  const group = getGroupConfig(groupKey, { env, label: groupLabel });
  const searchFn = deps.searchFn || searchGroupKnowledge;
  const chatCreateFn =
    deps.chatCreateFn || ((params) => getOpenAIClient().chat.completions.create(params));
  const responsesCreateFn =
    deps.responsesCreateFn || ((params) => getOpenAIClient().responses.create(params));
  const cache = deps.cache || defaultWebCache;

  const chatModel = env.OPENAI_CHAT_MODEL || 'gpt-4o-mini';
  const { hits, mode } = await searchFn(group.key, query);

  const archiveResult = await evaluateArchive({
    group,
    query,
    hits,
    chatModel,
    chatCreateFn,
  });

  if (archiveResult.found) {
    return {
      answer: archiveResult.answer,
      hitsCount: hits.length,
      searchMode: mode,
      source: 'archive',
      citations: [],
      group,
    };
  }

  const webFallbackEnabled =
    String(env.ENABLE_WEB_FALLBACK ?? 'true')
      .trim()
      .toLowerCase() !== 'false';

  if (webFallbackEnabled) {
    const fallbackDomains = group.allowedDomains?.length
      ? group.allowedDomains
      : parseAllowedDomains(env.WEB_ALLOWED_DOMAINS);
    try {
      const webResult = await searchWebFallback({
        group,
        query,
        allowedDomains: fallbackDomains,
        env,
        cache,
        responsesCreateFn,
      });
      return {
        answer: webResult.answer,
        hitsCount: hits.length,
        searchMode: mode,
        source: webResult.source,
        citations: webResult.citations,
        group,
      };
    } catch (err) {
      console.warn(`[rag] Web fallback failed (${err.message}); returning archive not-found reply.`);
    }
  }

  const notFoundAnswer =
    archiveResult.answer || (await buildNotFoundReply({ group, query, chatModel, chatCreateFn }));
  return {
    answer: notFoundAnswer,
    hitsCount: hits.length,
    searchMode: mode,
    source: 'archive',
    citations: [],
    group,
  };
}
