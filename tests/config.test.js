import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getGroupConfig,
  loadConfiguredGroups,
  loadEnv,
  normalizeGroupKey,
  parseAllowedDomains,
  resolveGroupByChatId,
} from '../src/config.js';

function withTempEnvFile(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-rag-env-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, content, 'utf8');
  try {
    fn(envPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('normalizeGroupKey and getGroupConfig support any valid group slug', () => {
  assert.equal(normalizeGroupKey(' Support_Team '), 'support_team');
  assert.throws(() => normalizeGroupKey('bad group!'), /Invalid group key/);

  const dynamic = getGroupConfig('product_support', { env: {} });
  assert.equal(dynamic.key, 'product_support');
  assert.equal(dynamic.label, 'Product Support');
  assert.equal(dynamic.envVar, 'GROUP_PRODUCT_SUPPORT_CHAT_ID');

  const overridden = getGroupConfig('alpha', {
    env: { GROUP_ALPHA_CHAT_ID: '-100111', GROUP_ALPHA_LABEL: 'Alpha Community' },
  });
  assert.equal(overridden.label, 'Alpha Community');
  assert.equal(overridden.chatId, '-100111');
});

test('loadConfiguredGroups and resolveGroupByChatId handle env vars and JSON config', () => {
  const fakeEnv = {
    GROUP_SUPPORT_CHAT_ID: ' -100111222333 ',
    GROUP_SUPPORT_LABEL: 'Customer Support',
    TELEGRAM_GROUPS: JSON.stringify([
      { key: 'community', label: 'Community Hub', chatId: '-100444555666' },
    ]),
  };

  const groups = loadConfiguredGroups(fakeEnv);
  assert.equal(groups.length, 2);
  assert.equal(resolveGroupByChatId(-100111222333, fakeEnv), 'support');
  assert.equal(resolveGroupByChatId('-100444555666', fakeEnv), 'community');
  assert.equal(resolveGroupByChatId(-100999888777, fakeEnv), null);
  assert.equal(resolveGroupByChatId(null, fakeEnv), null);
});

test('loadEnv prefers non-placeholder .env values over OS env', () => {
  withTempEnvFile('OPENAI_API_KEY=sk-from-dotenv\n', (envPath) => {
    const osEnv = { OPENAI_API_KEY: 'sk-from-windows' };
    const targetEnv = { ...osEnv };
    const result = loadEnv({ envPath, targetEnv, osEnv });

    assert.equal(targetEnv.OPENAI_API_KEY, 'sk-from-dotenv');
    assert.equal(result.sources.OPENAI_API_KEY, '.env');
  });
});

test('loadEnv falls back to OS key when .env entry is empty or placeholder', () => {
  withTempEnvFile('OPENAI_API_KEY=paste_your_openai_key_here\n', (envPath) => {
    const osEnv = { OPENAI_API_KEY: 'sk-from-windows' };
    const targetEnv = { ...osEnv };
    const result = loadEnv({ envPath, targetEnv, osEnv });

    assert.equal(targetEnv.OPENAI_API_KEY, 'sk-from-windows');
    assert.equal(result.sources.OPENAI_API_KEY, 'windows_env');
  });

  withTempEnvFile('OPENAI_API_KEY=\n', (envPath) => {
    const osEnv = { OPENAI_API_KEY: 'sk-from-windows' };
    const targetEnv = { ...osEnv };
    const result = loadEnv({ envPath, targetEnv, osEnv });

    assert.equal(targetEnv.OPENAI_API_KEY, 'sk-from-windows');
    assert.equal(result.sources.OPENAI_API_KEY, 'windows_env');
  });
});

test('loadEnv honors USE_WINDOWS_OPENAI_KEY=true even when .env has a key', () => {
  withTempEnvFile(
    'OPENAI_API_KEY=sk-from-dotenv\nUSE_WINDOWS_OPENAI_KEY=true\n',
    (envPath) => {
      const osEnv = { OPENAI_API_KEY: 'sk-from-windows' };
      const targetEnv = { ...osEnv };
      const result = loadEnv({ envPath, targetEnv, osEnv });

      assert.equal(targetEnv.OPENAI_API_KEY, 'sk-from-windows');
      assert.equal(result.sources.OPENAI_API_KEY, 'windows_env');
    },
  );
});

test('parseAllowedDomains and GROUP_<KEY>_ALLOWED_DOMAINS normalize hostnames', () => {
  assert.deepEqual(
    parseAllowedDomains(' https://Docs.Example.org/guide , example.gov, docs.example.org '),
    ['docs.example.org', 'example.gov'],
  );

  const fakeEnv = {
    GROUP_DOCS_CHAT_ID: '-100111',
    GROUP_DOCS_ALLOWED_DOMAINS: 'https://official.example.gov/, help.example.org',
    TELEGRAM_GROUPS: JSON.stringify([
      {
        key: 'hub',
        chatId: '-100222',
        allowedDomains: ['hub.example.org'],
      },
    ]),
  };

  assert.deepEqual(getGroupConfig('docs', { env: fakeEnv }).allowedDomains, [
    'official.example.gov',
    'help.example.org',
  ]);
  assert.deepEqual(getGroupConfig('hub', { env: fakeEnv }).allowedDomains, ['hub.example.org']);
});
