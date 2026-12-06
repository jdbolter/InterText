'use strict';

// H-039: a local model (LM Studio) for the draft and the revision pass, switched on by
// INTERTEXT_LOCAL_MODEL and otherwise absent.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  DEFAULT_BASE_URL,
  fromChatCompletion,
  localClient,
  localModelSetting,
  stripThinking,
  toChatCompletion,
} = require('../../api/_lib/local-model');

test('off unless INTERTEXT_LOCAL_MODEL is set; the address defaults to LM Studio', () => {
  assert.equal(localModelSetting({}), null);
  assert.equal(localModelSetting({ INTERTEXT_LOCAL_MODEL: '  ' }), null);
  assert.deepEqual(localModelSetting({ INTERTEXT_LOCAL_MODEL: ' hemmingway-1 ' }), { model: 'hemmingway-1', baseURL: DEFAULT_BASE_URL });
  assert.deepEqual(
    localModelSetting({ INTERTEXT_LOCAL_MODEL: 'm', INTERTEXT_LOCAL_BASE_URL: 'http://127.0.0.1:5000/v1/' }),
    { model: 'm', baseURL: 'http://127.0.0.1:5000/v1' },
  );
});

test('the Anthropic parameters become a chat completion: system blocks joined, Anthropic-only parts dropped', () => {
  const body = toChatCompletion({
    model: 'claude-sonnet-5-5',
    max_tokens: 4096,
    thinking: { type: 'adaptive' },
    tools: [{ type: 'web_search_20260318', name: 'web_search' }],
    system: [
      { type: 'text', text: 'Instructions.' },
      { type: 'text', text: 'The passage.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Go on.' },
    ],
    messages: [
      { role: 'user', content: 'Go on.' },
      { role: 'assistant', content: [{ type: 'text', text: 'A reply.' }, { type: 'web_search_tool_result', content: [] }] },
      { role: 'user', content: [{ type: 'text', text: 'Why?' }] },
    ],
  }, 'hemmingway-1');
  assert.deepEqual(body, {
    model: 'hemmingway-1',
    stream: false,
    max_tokens: 4096,
    messages: [
      { role: 'system', content: 'Instructions.\n\nThe passage.\n\nGo on.' },
      { role: 'user', content: 'Go on.' },
      { role: 'assistant', content: 'A reply.' },
      { role: 'user', content: 'Why?' },
    ],
  });
});

test('the reply comes back in the Anthropic shape, without any thinking aloud', () => {
  assert.equal(stripThinking('<think>Plan.</think>\n\nThe reply.'), 'The reply.');
  assert.equal(stripThinking('Plan without an opening tag.</think>The reply.'), 'The reply.');
  assert.deepEqual(fromChatCompletion({
    choices: [{ message: { content: '<think>x</think>A reply [[CITE:a|1]].' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 900, completion_tokens: 40 },
  }), {
    content: [{ type: 'text', text: 'A reply [[CITE:a|1]].' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 900, output_tokens: 40 },
  });
  assert.deepEqual(fromChatCompletion({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }).content, []);
});

test('the client posts to the server and reports a refusal with its status', async () => {
  const sent = [];
  const ok = localClient({ model: 'm', baseURL: 'http://x/v1' }, { fetchImpl: async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'Hello.' } }] }) };
  } });
  const r = await ok.messages.create({ system: 'S.', messages: [{ role: 'user', content: 'Hi.' }], max_tokens: 10 });
  assert.equal(sent[0].url, 'http://x/v1/chat/completions');
  assert.equal(sent[0].body.model, 'm');
  assert.equal(r.content[0].text, 'Hello.');
  const refused = localClient({ model: 'm', baseURL: 'http://x/v1' }, { fetchImpl: async () => ({ ok: false, status: 404, text: async () => 'model not loaded' }) });
  await assert.rejects(refused.messages.create({ messages: [] }), (err) => err.status === 404 && /model not loaded/.test(err.message));
});

// The handler: with the setting on, the draft and the revision both go to the local model, without the
// web-search tool, and the response names the model; the Anthropic client is not called.
test('with INTERTEXT_LOCAL_MODEL set, the draft and the revision go to the local model', async () => {
  const cwd = process.cwd();
  process.chdir(path.join(__dirname, '..', '..'));
  const handler = require('../../api/chat');
  const localCalls = [];
  handler.setClient({ messages: { create: async () => { throw new Error('the Anthropic client was called'); } } });
  handler.setLocalClient({ messages: { create: async (params) => {
    localCalls.push(params);
    return { content: [{ type: 'text', text: 'A reply about the world.' }], usage: { input_tokens: 10, output_tokens: 5 } };
  } } });
  process.env.INTERTEXT_LOCAL_MODEL = 'hemmingway-1';
  const out = { code: 200, body: null, status(c) { out.code = c; return out; }, json(b) { out.body = b; return out; } };
  try {
    await handler({ method: 'POST', body: {
      textId: 'digital-plenitude', sectionIndex: 0, edition: 'original', message: 'Does the museum still decide?',
      sectionHistory: [], history: [], shownImages: [], shownMedia: [],
    } }, out);
  } finally {
    delete process.env.INTERTEXT_LOCAL_MODEL;
    handler.setLocalClient(null);
    process.chdir(cwd);
  }
  assert.equal(out.code, 200, JSON.stringify(out.body));
  assert.equal(localCalls.length, 2, 'the draft, then its revision');
  assert.ok(localCalls.every(c => c.model === 'hemmingway-1'));
  assert.equal(localCalls[0].tools, undefined, 'no web search for the local model');
  assert.equal(localCalls[1].thinking, undefined, 'no Anthropic thinking setting for the revision');
  assert.equal(out.body.localModel, 'hemmingway-1');
  assert.equal(out.body.revision.model, 'hemmingway-1');
});
