import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { Markup, Telegraf } from 'telegraf';
import {
  getConfiguredGroupSummary,
  getGroupConfig,
  getOpenAiKeySource,
  resolveGroupByChatId,
} from './src/config.js';
import { ensureIndexConfigured, getKnowledgeIndex } from './src/meili.js';
import { answerQuestion } from './src/rag.js';

dns.setDefaultResultOrder('ipv4first');

if (!process.env.TELEGRAM_BOT_TOKEN) {
  throw new Error('TELEGRAM_BOT_TOKEN is missing from .env');
}

const RESERVED_COMMANDS = new Set(['start', 'help', 'groups', 'group', 'topic', 'ask', 'chatid']);

const telegramAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  family: 4,
});
const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN, {
  telegram: { agent: telegramAgent },
});
bot.catch((err, ctx) => {
  console.error(`[bot] Update error (${ctx.updateType}):`, err?.message || err);
});

const userGroupSelection = new Map();
const pendingDmQuestions = new Map();
const warnedUnmappedChats = new Set();

let botUsername = '';
let healthServer = null;

function groupSelectionKeyboard(groups = getConfiguredGroupSummary()) {
  const buttons = groups.map((group) =>
    Markup.button.callback(group.label, `select_group:${group.key}`),
  );
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }
  return Markup.inlineKeyboard(rows);
}

function formatGroupList(groups) {
  return groups
    .map((g) => `• ${g.label} (key: ${g.key}${/^[a-z0-9_]{1,32}$/.test(g.key) ? `, /${g.key}` : ''})`)
    .join('\n');
}

function formatSenderName(from) {
  if (!from) return 'Member';
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return fullName || (from.username ? `@${from.username}` : 'Member');
}

async function replyWithRagAnswer(ctx, groupKey, query, replyToMessageId) {
  const cleanQuery = query.trim();
  if (!cleanQuery) return;

  await ctx.sendChatAction('typing');

  try {
    const { answer, hitsCount, searchMode, source } = await answerQuestion({
      groupKey,
      query: cleanQuery,
    });
    console.log(
      `[bot] Query (${groupKey}, chat=${ctx.chat.id}): "${cleanQuery.slice(0, 80)}" -> source=${source}, mode=${searchMode}, hits=${hitsCount}`,
    );
    const rawReply = answer || 'I could not generate an answer right now.';
    const replyText = rawReply.length > 4000 ? `${rawReply.slice(0, 3997)}...` : rawReply;
    const extra = {};
    if (replyToMessageId) {
      extra.reply_parameters = { message_id: replyToMessageId };
    }
    if (source === 'web' || source === 'web_cache') {
      extra.link_preview_options = { is_disabled: true };
    }
    await ctx.reply(replyText, Object.keys(extra).length ? extra : undefined);
  } catch (error) {
    console.error('[bot] Error handling query:', error);
    const extra = replyToMessageId
      ? { reply_parameters: { message_id: replyToMessageId } }
      : undefined;
    await ctx.reply('Sorry, something went wrong while searching the group knowledge base.', extra);
  }
}

async function handleRagQuery(ctx, groupKey, query) {
  await replyWithRagAnswer(ctx, groupKey, query, ctx.message.message_id);
}

async function resolveDmGroup(ctx, pendingQuery) {
  const groups = getConfiguredGroupSummary();
  if (groups.length === 0) {
    await ctx.reply(
      'No groups are configured yet. Add GROUP_<NAME>_CHAT_ID to .env and restart the bot.',
    );
    return null;
  }

  const selectedKey = userGroupSelection.get(ctx.from.id);
  if (selectedKey && groups.some((g) => g.key === selectedKey)) {
    return selectedKey;
  }

  if (groups.length === 1) {
    const onlyGroup = groups[0];
    userGroupSelection.set(ctx.from.id, onlyGroup.key);
    return onlyGroup.key;
  }

  if (pendingQuery) {
    pendingDmQuestions.set(ctx.from.id, {
      query: pendingQuery,
      messageId: ctx.message.message_id,
    });
  }
  await ctx.reply('Which group archive would you like to ask?', groupSelectionKeyboard(groups));
  return null;
}

async function selectDmGroup(ctx, rawKey) {
  if (ctx.chat.type !== 'private') {
    await ctx.reply('Group chats are automatically scoped by chat ID. Switch topics in private DM.');
    return;
  }

  const groups = getConfiguredGroupSummary();
  if (groups.length === 0) {
    await ctx.reply('No groups are configured yet. Add GROUP_<NAME>_CHAT_ID to .env.');
    return;
  }

  const targetKey = String(rawKey || '').trim().toLowerCase();
  const match = groups.find((g) => g.key === targetKey);
  if (!match) {
    await ctx.reply(
      `Choose a configured group:\n${formatGroupList(groups)}`,
      groupSelectionKeyboard(groups),
    );
    return;
  }

  userGroupSelection.set(ctx.from.id, match.key);
  await ctx.reply(`Active group set to: ${match.label}. Send your question!`);
}

async function indexLiveGroupMessage(ctx, groupKey) {
  const msg = ctx.message;
  if (!msg || msg.from?.is_bot) return;

  const text = (msg.text || '').trim();
  if (!text || text.startsWith('/')) return;

  const replyTo = msg.reply_to_message;
  const replyText = (replyTo?.text || replyTo?.caption || '').trim();
  const isUseful = text.length >= 15 || Boolean(replyText) || /https?:\/\//i.test(text);
  if (!isUseful) return;

  const group = getGroupConfig(groupKey);
  const timestamp = msg.date || Math.floor(Date.now() / 1000);
  const dateIso = new Date(timestamp * 1000).toISOString();
  const dateTag = dateIso.slice(0, 10);
  const author = formatSenderName(msg.from);
  const authors = [author];

  const lines = [];
  if (replyText && replyTo?.from?.username?.toLowerCase() !== botUsername.toLowerCase()) {
    const parentAuthor = formatSenderName(replyTo?.from);
    if (!authors.includes(parentAuthor)) {
      authors.unshift(parentAuthor);
    }
    lines.push(`[Replying to ${parentAuthor}]: ${replyText.slice(0, 400)}`);
  }
  lines.push(`[${dateTag}] ${author}: ${text}`);

  const doc = {
    id: `${group.key}_live_${msg.message_id}`,
    groupKey: group.key,
    groupLabel: group.label,
    source: 'live',
    rootMessageId: replyTo?.message_id || msg.message_id,
    messageIds: replyTo?.message_id ? [replyTo.message_id, msg.message_id] : [msg.message_id],
    authors,
    date: dateIso,
    timestamp,
    text: lines.join('\n'),
  };

  try {
    await getKnowledgeIndex().addDocuments([doc]);
  } catch (err) {
    console.error(`[bot] Failed to index live message ${doc.id}:`, err.message || err);
  }
}

bot.start(async (ctx) => {
  const groups = getConfiguredGroupSummary();

  if (ctx.chat.type === 'private') {
    if (groups.length === 0) {
      await ctx.reply(
        'Welcome! No Telegram groups are configured yet. Add GROUP_<NAME>_CHAT_ID in .env and restart the bot.',
      );
      return;
    }
    if (groups.length === 1) {
      userGroupSelection.set(ctx.from.id, groups[0].key);
      await ctx.reply(`Welcome! Active group: ${groups[0].label}. Ask me any question!`);
      return;
    }
    await ctx.reply(
      'Welcome! Choose which group knowledge base you want to query:',
      groupSelectionKeyboard(groups),
    );
    return;
  }

  const mappedKey = resolveGroupByChatId(ctx.chat.id);
  const mappedGroup = mappedKey ? getGroupConfig(mappedKey) : null;
  const status = mappedGroup
    ? `Mapped to: ${mappedGroup.label} (${mappedGroup.key})`
    : `Not mapped yet (chat ID: ${ctx.chat.id}). Use /chatid to get setup instructions.`;
  await ctx.reply(`Telegram RAG bot is active.\n${status}`);
});

bot.help(async (ctx) => {
  await ctx.reply(
    [
      'Commands:',
      '• /groups — List configured group archives',
      '• /group <key> — Switch active archive in DM',
      '• /ask <question> — Ask a question from the active group records',
      '• /chatid — Print the current chat ID for .env configuration',
      '',
      'In groups, @mention me, reply to one of my messages, or use /ask.',
    ].join('\n'),
  );
});

bot.command('groups', async (ctx) => {
  const groups = getConfiguredGroupSummary();
  if (groups.length === 0) {
    await ctx.reply('No groups configured yet. Add GROUP_<NAME>_CHAT_ID in .env.');
    return;
  }

  if (ctx.chat.type === 'private') {
    await ctx.reply(
      `Configured groups:\n${formatGroupList(groups)}`,
      groupSelectionKeyboard(groups),
    );
    return;
  }

  await ctx.reply(`Configured groups:\n${formatGroupList(groups)}`);
});

bot.command(['group', 'topic'], async (ctx) => {
  const rawArg = (ctx.message?.text || '').replace(/^\/(?:group|topic)(?:@\w+)?\s*/i, '').trim();
  await selectDmGroup(ctx, rawArg);
});

bot.command('chatid', async (ctx) => {
  const mappedKey = resolveGroupByChatId(ctx.chat.id);
  const mappedGroup = mappedKey ? getGroupConfig(mappedKey) : null;
  const title = ctx.chat.title || 'DM';
  console.log(`[bot] /chatid -> id=${ctx.chat.id}, type=${ctx.chat.type}, title="${title}"`);

  const mappingLine = mappedGroup
    ? `Mapped to: ${mappedGroup.label} (${mappedGroup.envVar})`
    : `Not mapped yet. Add to .env:\nGROUP_MYGROUP_CHAT_ID=${ctx.chat.id}\nGROUP_MYGROUP_LABEL=${title}`;

  await ctx.reply(`Chat ID: ${ctx.chat.id}\nType: ${ctx.chat.type}\n${mappingLine}`);
});

for (const group of getConfiguredGroupSummary()) {
  if (/^[a-z0-9_]{1,32}$/.test(group.key) && !RESERVED_COMMANDS.has(group.key)) {
    bot.command(group.key, async (ctx) => {
      await selectDmGroup(ctx, group.key);
    });
  }
}

bot.action(/^select_group:([a-z0-9_-]+)$/, async (ctx) => {
  const groupKey = ctx.match[1];
  const groups = getConfiguredGroupSummary();
  const group = groups.find((g) => g.key === groupKey);

  if (!group) {
    await ctx.answerCbQuery('Group is no longer configured');
    return;
  }

  const userId = ctx.from.id;
  userGroupSelection.set(userId, group.key);
  await ctx.answerCbQuery(`Selected ${group.label}`);

  const pending = pendingDmQuestions.get(userId);
  if (pending) {
    pendingDmQuestions.delete(userId);
    await ctx.editMessageText(`Selected: ${group.label}. Searching records...`);
    await replyWithRagAnswer(ctx, group.key, pending.query, pending.messageId);
    return;
  }

  await ctx.editMessageText(`Selected: ${group.label}. Ask me any question!`);
});

bot.command('ask', async (ctx) => {
  const rawText = ctx.message?.text || '';
  const query = rawText.replace(/^\/ask(?:@\w+)?\s*/i, '').trim();

  if (!query) {
    await ctx.reply('Usage: /ask <your question>');
    return;
  }

  if (ctx.chat.type === 'private') {
    const selected = await resolveDmGroup(ctx, query);
    if (!selected) return;
    await handleRagQuery(ctx, selected, query);
    return;
  }

  const groupKey = resolveGroupByChatId(ctx.chat.id);
  if (!groupKey) {
    await ctx.reply(
      `This group (${ctx.chat.id}) is not configured yet. Add GROUP_<NAME>_CHAT_ID=${ctx.chat.id} to .env.`,
    );
    return;
  }

  await handleRagQuery(ctx, groupKey, query);
});

bot.on('text', async (ctx) => {
  const text = ctx.message.text || '';
  if (text.startsWith('/')) {
    return;
  }

  if (ctx.chat.type === 'private') {
    const selected = await resolveDmGroup(ctx, text.trim());
    if (!selected) return;
    await handleRagQuery(ctx, selected, text);
    return;
  }

  const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
  if (!isGroup) return;

  const groupKey = resolveGroupByChatId(ctx.chat.id);
  if (!groupKey) {
    if (!warnedUnmappedChats.has(ctx.chat.id)) {
      warnedUnmappedChats.add(ctx.chat.id);
      console.warn(
        `[bot] Received message from unmapped group chat ${ctx.chat.id} ("${ctx.chat.title || 'untitled'}"). Add GROUP_<NAME>_CHAT_ID=${ctx.chat.id} to .env.`,
      );
    }
    return;
  }

  const lowerBot = botUsername.toLowerCase();
  const isMentioned = Boolean(lowerBot) && text.toLowerCase().includes(`@${lowerBot}`);
  const isReplyToBot =
    Boolean(lowerBot) &&
    ctx.message.reply_to_message?.from?.username?.toLowerCase() === lowerBot;

  if (!isMentioned && !isReplyToBot) {
    await indexLiveGroupMessage(ctx, groupKey);
    return;
  }

  const escapedUsername = botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const query = text.replace(new RegExp(`@${escapedUsername}`, 'gi'), '').trim();
  if (!query) return;

  await handleRagQuery(ctx, groupKey, query);
});

function startHealthServer() {
  const port = Number(process.env.PORT || (process.env.RAILWAY_ENVIRONMENT ? 3000 : 0));
  if (!Number.isInteger(port) || port <= 0) {
    return null;
  }

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', bot: botUsername || null }));
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`Healthcheck HTTP server listening on port ${port}`);
  });
  return server;
}

async function start() {
  healthServer = startHealthServer();

  const { hybridEnabled } = await ensureIndexConfigured({ syncApiKey: true });
  console.log(
    `Meilisearch index ready (hybridEnabled=${hybridEnabled}, openAiKeySource=${getOpenAiKeySource()}).`,
  );

  const configuredGroups = getConfiguredGroupSummary();
  if (configuredGroups.length === 0) {
    console.warn('No Telegram groups configured yet. Set GROUP_<NAME>_CHAT_ID in .env.');
  } else {
    for (const summary of configuredGroups) {
      console.log(
        `Group "${summary.key}" (${summary.label}): ${summary.chatId ? `chat ${summary.chatId}` : `not set (${summary.envVar})`}`,
      );
    }
  }

  console.log('Connecting to Telegram...');
  const info = await bot.telegram.getMe();
  botUsername = info.username || '';
  console.log(`Bot connected as @${botUsername}`);

  await bot.launch(() => {
    console.log(
      `Bot is active and polling Telegram! Send /chatid inside a group or DM @${botUsername}.`,
    );
  });
}

function shutdown(signal) {
  if (healthServer) {
    healthServer.close();
  }
  bot.stop(signal);
}

start().catch((err) => {
  console.error('Failed to start bot:', err);
  process.exit(1);
});

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
