# telegram_group_rag

Turn any Telegram group's chat history into an AI RAG Q&A bot (**Node.js**, **Meilisearch**, **OpenAI**). Import exported Telegram Desktop JSON backups (`result.json`), index new messages live, keep multiple groups separate, and answer users in their own language.

## Features

- **Multi-group isolation:** Connect 1 or many Telegram groups via `.env` (`GROUP_<KEY>_CHAT_ID` or `TELEGRAM_GROUPS`), with strict `groupKey` filtering so answers never leak across groups.
- **Thread-aware Telegram backup importer:** Parses Telegram Desktop `result.json` exports, flattens rich text entities and polls, groups delayed reply chains with their parent topics, merges short consecutive messages into time-bounded chunks, and filters out low-signal chatter.
- **Hybrid semantic + keyword RAG:** Uses Meilisearch + OpenAI `text-embedding-3-small` embeddings with candidate over-fetching and reranking (`rerankHits`) to prioritize Q&A threads and detailed answers over link-only fragments, falling back to keyword search if needed.
- **Automatic web search fallback:** If the group archive has no answer, automatically searches the web via OpenAI `web_search` (preferring official sources, or restricted per group via `GROUP_<KEY>_ALLOWED_DOMAINS`), cites clean links, and caches briefly in memory without polluting Meilisearch.
- **Same-language answers:** Uses `gpt-4o-mini` (configurable) to reply in the same language as the user's question, grounded strictly in retrieved group records.
- **Dry-run cost estimator:** Preview parsed chunk counts, estimated embedding tokens, and estimated USD cost before uploading anything.
- **Live group indexing:** Continuously indexes new substantive messages and reply threads from configured groups.
- **Railway-ready:** Includes `.gitignore`, `railway.json`, and an optional `/health` HTTP endpoint when `PORT` or `RAILWAY_ENVIRONMENT` is set.

## Requirements

- **Node.js** `>= 20`
- **Meilisearch** (`>= 1.x` with embedder support; tested with `v1.59.0`)
- **Telegram Bot Token** from `@BotFather`
- **OpenAI API Key**

## Quick Start

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Create `.env` from `.env.example`:**
   ```bash
   cp .env.example .env
   ```
   Fill in `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY` (or leave blank to inherit your OS environment variable), `MEILI_HOST`, and `MEILI_KEY`.

3. **Start the bot and get your group Chat ID(s):**
   ```bash
   npm start
   ```
   Add your bot to each Telegram group, run `/chatid` inside the group, and copy the ID into `.env`:
   ```env
   GROUP_SUPPORT_CHAT_ID=-1001234567890
   GROUP_SUPPORT_LABEL=Product Support

   GROUP_COMMUNITY_CHAT_ID=-1009876543210
   GROUP_COMMUNITY_LABEL=Community Chat
   ```
   *(Or pass a single JSON array via `TELEGRAM_GROUPS` — useful on Railway/Docker.)*

   > **Note for live indexing:** Disable **Group Privacy** in `@BotFather` (`/mybots` → **Bot Settings** → **Group Privacy** → **Turn off**) or make the bot a group administrator so it receives regular messages in addition to commands and `@mentions`.

4. **Preview & import a Telegram Desktop JSON backup (`result.json`):**
   ```bash
   # Preview chunks and estimated embedding cost without uploading
   npm run import -- --group support --file ./backups/support/result.json --dry-run

   # Upload to Meilisearch
   npm run import -- --group support --file ./backups/support/result.json
   ```

5. **Restart the bot** (`npm start`) after updating `.env`.

## Bot Commands

- `/start` — Select a group archive in DM (auto-selected if only one group is configured) or check mapping status in a group.
- `/groups` — List all configured group archives.
- `/group <key>` (or `/<key>`) — Switch the active group archive in DM.
- `/ask <question>` — Query the group's archive from a group or DM.
- `/chatid` — Display the current chat's ID and `.env` setup snippet.

In mapped groups, the bot answers when **@mentioned**, **replied to**, or called with `/ask`.

## Deploying to Railway

1. Create a Railway project with a **Meilisearch** service (`getmeili/meilisearch:v1.59.0`, persistent volume mounted at `/meili_data`, and `MEILI_MASTER_KEY`).
2. Add a second service from this GitHub repository (uses `railway.json` and `npm start`).
3. Set `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`, `MEILI_HOST` (e.g. `http://meilisearch.railway.internal:7700`), `MEILI_KEY`, and your `GROUP_<KEY>_CHAT_ID` / `TELEGRAM_GROUPS` variables in Railway.
4. Import your `result.json` backup(s) into Railway's Meilisearch instance (pass `--binary-quantized` and set `MEILI_BINARY_QUANTIZED=true` if using a 500 MB volume), and stop any local `npm start` process so only one instance polls Telegram.

## Testing

```bash
npm test
```

