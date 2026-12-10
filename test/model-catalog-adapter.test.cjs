'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ModelAdapter } = require('../adapters/obsidian-model');

test('ModelAdapter fetches the authenticated live DeepSeek model directory', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        object: 'list',
        data: [{
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          context_window: 1048576,
          max_output_tokens: 393216,
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
          effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
          api_capabilities: { anthropic_messages: { system_prompt_update: 'in-history' } },
        }],
      }),
    };
  };
  try {
    const adapter = new ModelAdapter({ secrets: { current: () => 'test-secret' } });
    const result = await adapter.fetchModelCatalog();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.deepseek.com/models');
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-secret');
    assert.equal(result.models[0].contextWindow, 1048576);
    assert.equal(result.models[0].maxOutputTokens, 393216);
    assert.equal(result.models[0].apiCapabilities.anthropic_messages.system_prompt_update, 'in-history');
    assert.equal(typeof result.fetchedAt, 'string');
  } finally {
    global.fetch = originalFetch;
  }
});

test('ModelAdapter does not call the network when no API key is configured', async () => {
  const originalFetch = global.fetch;
  let called = false;
  global.fetch = async () => { called = true; throw new Error('must not fetch'); };
  try {
    const adapter = new ModelAdapter({ secrets: { current: () => '' } });
    await assert.rejects(adapter.fetchModelCatalog(), /未配置 API Key/);
    assert.equal(called, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('ModelAdapter forwards external cancellation through its own controller', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
  });
  try {
    const adapter = new ModelAdapter({ secrets: { current: () => 'test-secret' } });
    const controller = new AbortController();
    const pending = adapter.fetchModelCatalog({ signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, /request aborted/);
  } finally {
    global.fetch = originalFetch;
  }
});
