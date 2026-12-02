import { Meilisearch } from 'meilisearch';
import './src/config.js';

const client = new Meilisearch({
  host: process.env.MEILI_HOST || 'http://localhost:8090',
  apiKey: process.env.MEILI_KEY || undefined,
});

async function run() {
  const index = client.index('group_knowledge');
  const now = Math.floor(Date.now() / 1000);

  const response = await index.addDocuments([
    {
      id: 'general_seed_1',
      groupKey: 'general',
      groupLabel: 'General Community',
      source: 'seed',
      timestamp: now,
      date: new Date(now * 1000).toISOString(),
      text: 'Group Rule: No promotional links or spam allowed.',
    },
    {
      id: 'general_seed_2',
      groupKey: 'general',
      groupLabel: 'General Community',
      source: 'seed',
      timestamp: now,
      date: new Date(now * 1000).toISOString(),
      text: 'Support Schedule: Moderators reply daily from 9 AM to 6 PM UTC.',
    },
    {
      id: 'general_seed_3',
      groupKey: 'general',
      groupLabel: 'General Community',
      source: 'seed',
      timestamp: now,
      date: new Date(now * 1000).toISOString(),
      text: 'Project Files: All links and documentation are in the pinned message.',
    },
  ]);

  console.log('Uploaded sample data! Task details:', response);
}

run().catch(console.error);
