import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dns.setDefaultResultOrder('ipv4first');

const PLACEHOLDER_RE = /^(paste_your_|your_.*_here$|changeme$|replace_me$)/i;
const VALID_GROUP_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const GROUP_CHAT_ID_VAR_RE = /^GROUP_([A-Z0-9_]+)_CHAT_ID$/;

function isPlaceholderOrEmpty(value) {
  const trimmed = String(value ?? '').trim();
  return !trimmed || PLACEHOLDER_RE.test(trimmed);
}

/**
 * Load environment variables from `.env` while keeping Windows/OS fallback easy:
 * - Real non-empty values in `.env` override OS/Windows environment variables.
 * - Blank, commented-out, or placeholder values in `.env` fall back to OS/Windows variables.
 * - Setting `USE_WINDOWS_OPENAI_KEY=true` forces using the OS/Windows `OPENAI_API_KEY`.
 */
export function loadEnv({
  envPath = path.resolve('.env'),
  targetEnv = process.env,
  osEnv = { ...process.env },
} = {}) {
  let parsed = {};
  if (envPath && fs.existsSync(envPath)) {
    parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
  }

  const useWindowsOpenAiKey =
    String(parsed.USE_WINDOWS_OPENAI_KEY ?? osEnv.USE_WINDOWS_OPENAI_KEY ?? '')
      .trim()
      .toLowerCase() === 'true';

  const sources = {};

  for (const [key, rawVal] of Object.entries(parsed)) {
    const val = String(rawVal ?? '').trim();

    if (key === 'OPENAI_API_KEY' && useWindowsOpenAiKey) {
      if (!isPlaceholderOrEmpty(osEnv.OPENAI_API_KEY)) {
        targetEnv.OPENAI_API_KEY = String(osEnv.OPENAI_API_KEY).trim();
        sources.OPENAI_API_KEY = 'windows_env';
      } else {
        delete targetEnv.OPENAI_API_KEY;
      }
      continue;
    }

    if (!isPlaceholderOrEmpty(val)) {
      targetEnv[key] = val;
      sources[key] = '.env';
    } else if (!isPlaceholderOrEmpty(osEnv[key])) {
      targetEnv[key] = String(osEnv[key]).trim();
      sources[key] = 'windows_env';
    } else {
      delete targetEnv[key];
    }
  }

  for (const key of ['OPENAI_API_KEY', 'TELEGRAM_BOT_TOKEN', 'MEILI_HOST', 'MEILI_KEY']) {
    if (!sources[key] && !isPlaceholderOrEmpty(targetEnv[key])) {
      sources[key] = 'windows_env';
    }
  }

  return { sources, useWindowsOpenAiKey };
}

const initialEnvLoad = loadEnv();

export const INDEX_NAME = 'group_knowledge';
export const EMBEDDER_NAME = 'openai';

/**
 * Validate and normalize a group key slug (lowercase letters, digits, '-' or '_').
 */
export function normalizeGroupKey(rawKey) {
  const key = String(rawKey || '').trim().toLowerCase();
  if (!VALID_GROUP_KEY_RE.test(key)) {
    throw new Error(
      `Invalid group key "${rawKey}". Use 1-49 lowercase letters, digits, hyphens, or underscores (starting with a letter or digit).`,
    );
  }
  return key;
}

/**
 * Convert a slug like "product_support" into a readable label ("Product Support").
 */
export function humanizeGroupKey(key) {
  return String(key || '')
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Normalize a comma-separated string or array of domains into clean lowercase hostnames.
 */
export function parseAllowedDomains(rawDomains) {
  const list = Array.isArray(rawDomains)
    ? rawDomains
    : String(rawDomains || '').split(',');

  const cleaned = list
    .map((entry) =>
      String(entry || '')
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .split('/')[0]
        .replace(/^\.+|\.+$/g, ''),
    )
    .filter(Boolean);

  return [...new Set(cleaned)];
}

/**
 * Load all configured Telegram groups from `TELEGRAM_GROUPS` JSON and `GROUP_<KEY>_CHAT_ID` env vars.
 */
export function loadConfiguredGroups(env = process.env) {
  const groupsByKey = new Map();

  if (env.TELEGRAM_GROUPS && String(env.TELEGRAM_GROUPS).trim()) {
    let parsed;
    try {
      parsed = JSON.parse(String(env.TELEGRAM_GROUPS));
    } catch (err) {
      throw new Error(`Invalid TELEGRAM_GROUPS JSON: ${err.message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error('TELEGRAM_GROUPS must be a JSON array of { key, label?, chatId? } objects.');
    }

    for (const item of parsed) {
      if (!item || typeof item !== 'object' || !item.key) continue;
      const key = normalizeGroupKey(item.key);
      const chatId = item.chatId !== undefined && item.chatId !== null
        ? String(item.chatId).trim() || null
        : null;
      const label = String(item.label || '').trim() || humanizeGroupKey(key);
      const allowedDomains = parseAllowedDomains(item.allowedDomains);
      groupsByKey.set(key, {
        key,
        label,
        chatId,
        allowedDomains,
        envVar: `GROUP_${key.toUpperCase()}_CHAT_ID`,
      });
    }
  }

  for (const [envVar, rawVal] of Object.entries(env)) {
    const match = envVar.match(GROUP_CHAT_ID_VAR_RE);
    if (!match) continue;

    const rawSuffix = match[1];
    const key = normalizeGroupKey(rawSuffix.toLowerCase());
    const chatId = String(rawVal || '').trim() || null;
    const labelVar = `GROUP_${rawSuffix}_LABEL`;
    const domainsVar = `GROUP_${rawSuffix}_ALLOWED_DOMAINS`;
    const explicitLabel = String(env[labelVar] || '').trim();
    const explicitDomains = parseAllowedDomains(env[domainsVar]);
    const existing = groupsByKey.get(key);

    groupsByKey.set(key, {
      key,
      label: explicitLabel || existing?.label || humanizeGroupKey(key),
      chatId: chatId || existing?.chatId || null,
      allowedDomains: explicitDomains.length ? explicitDomains : existing?.allowedDomains || [],
      envVar,
    });
  }

  return [...groupsByKey.values()];
}

/**
 * Describe where the active OPENAI_API_KEY was loaded from ('.env', 'windows_env', or 'not set').
 */
export function getOpenAiKeySource() {
  return initialEnvLoad.sources.OPENAI_API_KEY || 'not set';
}

/**
 * Return metadata for a group key, using configured group info if present or building defaults for any valid slug.
 */
export function getGroupConfig(groupKey, { env = process.env, label } = {}) {
  const key = normalizeGroupKey(groupKey);
  const configured = loadConfiguredGroups(env).find((g) => g.key === key);
  const explicitLabel = String(label || '').trim();

  if (configured) {
    return explicitLabel ? { ...configured, label: explicitLabel } : configured;
  }

  return {
    key,
    label: explicitLabel || humanizeGroupKey(key),
    chatId: null,
    allowedDomains: [],
    envVar: `GROUP_${key.toUpperCase()}_CHAT_ID`,
  };
}

/**
 * Resolve a Telegram chat ID to its configured group key (or null if unmapped).
 */
export function resolveGroupByChatId(chatId, env = process.env) {
  if (chatId === undefined || chatId === null) {
    return null;
  }
  const normalized = String(chatId).trim();
  if (!normalized) {
    return null;
  }

  for (const group of loadConfiguredGroups(env)) {
    if (group.chatId && group.chatId === normalized) {
      return group.key;
    }
  }
  return null;
}

/**
 * Summarize all configured Telegram groups from the environment.
 */
export function getConfiguredGroupSummary(env = process.env) {
  return loadConfiguredGroups(env);
}
